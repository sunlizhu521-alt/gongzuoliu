import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { chromium } from 'playwright';
import { readPurchaseContract } from './contract-document.mjs';
import { checkDraftReady, fillContractReview, saveContractReview, uploadContractAttachments } from './contract-form.mjs';
import { serveAssistant } from './contract-assistant.mjs';

const oaUrl = 'http://oa.test/wui/index.html';
const contractTitle = '创建 - 合同评审流程';
const stockOaNumber = 'MDST-WCBH20991231999';
const stockOaTitle = '备货需求流程-测试库存';
const stockWorkflow = { number: stockOaNumber, title: stockOaTitle, id: '970000001' };
const stockDetailPath = '/spa/workflow/static4form/index.html';
const scenarioFields = {
  标题: '合同评审流程-测试合同',
  我司合同签订主体: '测试签约主体',
  '客户/供应商': '测试供应商',
  合同类型: '普通合同',
  币种: '人民币',
  合计金额: '0.00',
  印章名称: '测试合同章',
};
let browser;

before(async () => {
  browser = await chromium.launch({
    headless: true,
    channel: process.env.PLAYWRIGHT_CHANNEL || undefined,
  });
});

after(async () => {
  await browser?.close();
});

function lookupField(id, label) {
  return `<tr><td>${label}</td><td>
    <div><ul></ul><button type="button" data-lookup="${id}">搜索</button></div>
    <input type="hidden" id="${id}">
  </td></tr>`;
}

function selectCell(id) {
  return `<td><div role="combobox" tabindex="0" aria-expanded="false" aria-controls="${id}-options" style="min-height: 28px">
    <div class="ant-select-selection__rendered"><span class="ant-select-selection-selected-value"></span></div>
  </div><input type="hidden" id="${id}"></td>`;
}

function selectOptions(id, options) {
  return `<ul id="${id}-options" role="listbox" hidden>
    ${options.map(option => `<li role="option" class="ant-select-dropdown-menu-item">${option}</li>`).join('')}
  </ul>`;
}

function stockDetail(url, stockResults) {
  if (url.pathname !== stockDetailPath || !url.searchParams.has('requestid')) return null;
  const record = stockResults.find(item => (item.popupId ?? item.id) === url.searchParams.get('requestid'));
  return record
    ? `<title>备货需求流程</title><table><tbody><tr><td>流程编号</td><td>${record.number}</td></tr></tbody></table>`
    : '<title>未找到模拟流程</title>';
}

function fixture({ title, supplier, currencies, details = '人工补录的说明', requestId = 12345, stockResults = [stockWorkflow] }) {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="UTF-8"><title>${title}</title></head>
<body>
  <h1>${title}</h1>
  <button type="button" id="save">保 存</button>
  <button type="button" id="submit">提 交</button>
  <form><table><tbody>
    <tr><td>标题</td><td><input id="requestname" value="合同评审流程-测试账户"></td></tr>
    <tr><td>申请人</td><td><a>测试账户</a></td></tr>
    <tr><td>关联采购备货流程</td><td>
      <div><ul id="stock-workflow-link"></ul><button id="stock-workflow-open" type="button">搜索</button></div>
      <input id="stock-workflow-value" type="hidden">
    </td></tr>
    ${lookupField('company', '我司合同签订主体')}
    <tr><td>客户/供应商</td><td><input id="supplier" value="${supplier}"></td></tr>
    <tr><td>合同类型</td>${selectCell('contract-type')}</tr>
    <tr><td>合同性质</td>${selectCell('contract-nature')}</tr>
    <tr><td>采购合同账期</td>${selectCell('payment-mode')}<td>无账期</td>${selectCell('payment-immediate')}</tr>
    <tr><td>有账期</td>${selectCell('payment-term')}</tr>
    <tr><td>预付款比例</td>${selectCell('advance-option')}</tr>
    <tr><td>是否是内部交易合同</td>${selectCell('internal-option')}</tr>
    ${lookupField('currency', '币种')}
    <tr><td>合计金额</td><td><input id="amount"></td><td>金额大写</td><td></td></tr>
    <tr><td>合同详情</td><td><textarea id="details">${details}</textarea></td></tr>
    <tr><td class="etype_2">审批补充信息</td><td><input id="approval-note" value="已核对"><span>*</span></td></tr>
    <tr><td>附件</td><td>
      <button type="button" id="upload">上传附件</button><input id="attachment-input" type="file" hidden>
      <div id="attachments"></div>
    </td></tr>
    ${lookupField('stamp', '印章名称')}
  </tbody></table></form>
  ${selectOptions('contract-type', ['普通合同', '框架合同'])}
  ${selectOptions('contract-nature', ['原材料/成品采购合同'])}
  ${selectOptions('payment-mode', ['有账期', '无账期'])}
  ${selectOptions('payment-immediate', ['提货时付清'])}
  ${selectOptions('payment-term', ['票到30天', '票到60天', '票到120天'])}
  ${selectOptions('advance-option', ['预付款0%（货到付款）'])}
  ${selectOptions('internal-option', ['否', '是'])}
  <div class="ant-modal" role="dialog" hidden>
    <input type="text"><button type="button">搜索</button>
    <table><tbody></tbody></table>
    <button id="cancel" type="button">取 消</button>
  </div>
  <div class="ant-modal" id="stock-workflow-picker" role="dialog" hidden>
    <button id="stock-workflow-advanced" class="wea-workflow-serch-condition" type="button">高级搜索</button>
    <input id="requestmark" type="hidden">
    <div id="stock-workflow-filters" hidden>
      <button type="button">高级搜索</button>
      <div class="wea-form-item"><label class="wea-form-item-label" title="编号">编号</label><input id="requestmark" type="text"></div>
      <button id="stock-workflow-search" type="button">搜 索</button>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:20px">
      <section aria-label="流程搜索结果">
        <ul class="wea-crm-list-wrapper"></ul><span id="stock-workflow-total">共0条</span>
      </section>
      <section aria-label="已选择"><h3>已选择</h3><div class="sortable-list"></div></section>
    </div>
    <div class="ant-modal-footer">
      <button id="stock-workflow-confirm" type="button" disabled>确 定(0)</button>
      <button id="stock-workflow-cancel" type="button">取消</button>
    </div>
  </div>
  <script>
    const choices = ${JSON.stringify({ company: ['测试签约主体'], currency: currencies, stamp: ['测试合同章'] })};
    window.saveCount = 0;
    window.submitCount = 0;
    window.stockWorkflowActions = [];
    document.querySelector('#save').onclick = () => {
      window.saveCount += 1;
      window.stockWorkflowActions.push('save');
      window.location.hash = '/main/workflow/req?requestid=${requestId}';
    };
    document.querySelector('#submit').onclick = () => window.submitCount += 1;

    const attachmentInput = document.querySelector('#attachment-input');
    document.querySelector('#upload').onclick = () => attachmentInput.click();
    attachmentInput.onchange = () => {
      const link = document.createElement('a');
      link.textContent = attachmentInput.files[0].name;
      document.querySelector('#attachments').append(link);
    };

    for (const combobox of document.querySelectorAll('[role=combobox]')) {
      const dropdown = document.getElementById(combobox.getAttribute('aria-controls'));
      combobox.onclick = () => {
        dropdown.hidden = !dropdown.hidden;
        combobox.setAttribute('aria-expanded', String(!dropdown.hidden));
      };
      dropdown.onclick = (event) => {
        const choice = event.target.closest('[role=option]');
        if (!choice) return;
        combobox.querySelector('.ant-select-selection-selected-value').textContent = choice.textContent;
        combobox.nextElementSibling.value = choice.textContent;
        dropdown.hidden = true;
        combobox.setAttribute('aria-expanded', 'false');
      };
    }

    const modal = document.querySelector('.ant-modal');
    const rows = modal.querySelector('tbody');
    let result;
    for (const lookup of document.querySelectorAll('[data-lookup]')) {
      lookup.onclick = () => {
        result = lookup.dataset.lookup;
        rows.replaceChildren();
        for (const choice of choices[result]) {
          const row = rows.insertRow();
          row.insertCell().textContent = choice;
          row.onclick = () => {
            const selected = document.createElement('a');
            selected.textContent = choice;
            lookup.parentElement.querySelector('ul').replaceChildren(selected);
            document.getElementById(result).value = choice;
            modal.hidden = true;
          };
        }
        modal.hidden = false;
      };
    }
    document.querySelector('#cancel').onclick = () => modal.hidden = true;

    const stockPicker = document.querySelector('#stock-workflow-picker');
    const stockFilters = document.querySelector('#stock-workflow-filters');
    const stockNumber = stockFilters.querySelector('input#requestmark');
    const stockList = stockPicker.querySelector('.wea-crm-list-wrapper');
    const stockTotal = document.querySelector('#stock-workflow-total');
    const stockSelected = stockPicker.querySelector('.sortable-list');
    const stockConfirm = document.querySelector('#stock-workflow-confirm');
    const stockResults = ${JSON.stringify(stockResults)};
    let selectedWorkflow;
    document.querySelector('#stock-workflow-open').onclick = () => {
      window.stockWorkflowActions.push('open');
      stockPicker.hidden = false;
    };
    document.querySelector('#stock-workflow-advanced').onclick = () => {
      window.stockWorkflowActions.push('advanced');
      stockFilters.hidden = false;
    };
    document.querySelector('#stock-workflow-search').onclick = () => {
      const number = stockNumber.value;
      window.stockWorkflowActions.push('search:' + number);
      stockFilters.hidden = true;
      stockList.replaceChildren();
      stockList.setAttribute('aria-busy', 'true');
      stockTotal.hidden = true;
      setTimeout(() => {
        const matches = stockResults.filter(item => (item.searchNumber ?? item.number) === number);
        for (const workflow of matches) {
          const item = document.createElement('li');
          const heading = document.createElement('div');
          heading.className = 'item-top';
          const caption = document.createElement('span');
          caption.textContent = workflow.title;
          heading.append(caption);
          item.append(heading);
          item.ondblclick = () => {
            window.stockWorkflowActions.push('dblclick:' + workflow.number);
            selectedWorkflow = workflow;
            const selected = document.createElement('div');
            selected.className = 'item-wrap';
            selected.append(heading);
            stockSelected.replaceChildren(selected);
            item.remove();
            stockConfirm.textContent = '确 定(1)';
            stockConfirm.disabled = false;
          };
          stockList.append(item);
        }
        stockTotal.textContent = '共' + matches.length + '条';
        stockTotal.hidden = false;
        stockList.removeAttribute('aria-busy');
      }, 50);
    };
    stockConfirm.onclick = () => {
      window.stockWorkflowActions.push('confirm:' + selectedWorkflow.number);
      const link = document.createElement('a');
      link.textContent = selectedWorkflow.title;
      link.title = selectedWorkflow.title;
      link.onclick = () => {
        const id = selectedWorkflow.popupId ?? selectedWorkflow.id;
        window.stockWorkflowActions.push('detail:' + id);
        window.open('${stockDetailPath}?requestid=' + id + '#/main/workflow/req?requestid=' + id);
      };
      const chip = document.createElement('li');
      chip.className = 'ant-select-selection__choice__content';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'ant-select-selection__choice__remove';
      remove.textContent = '移除';
      remove.onclick = () => {
        window.stockWorkflowActions.push('remove');
        chip.remove();
        document.querySelector('#stock-workflow-value').value = '';
      };
      chip.append(link, remove);
      document.querySelector('#stock-workflow-link').replaceChildren(chip);
      document.querySelector('#stock-workflow-value').value = selectedWorkflow.id;
      stockPicker.hidden = true;
    };
    document.querySelector('#stock-workflow-cancel').onclick = () => stockPicker.hidden = true;
  </script>
</body></html>`;
}

async function openFixture(t, {
  title = contractTitle,
  supplier = '',
  currencies = ['人民币', '美元'],
  stockResults = [stockWorkflow],
  hash = '#/main/workflow/req?iscreate=1',
} = {}) {
  const context = await browser.newContext();
  t.after(() => context.close());
  await context.route('**/*', (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: stockDetail(new URL(route.request().url()), stockResults) ?? fixture({ title, supplier, currencies, stockResults }),
  }));
  const page = await context.newPage();
  page.setDefaultTimeout(2000);
  await page.goto(`${oaUrl}${hash}`);
  return page;
}

function fill(page, options = {}) {
  return fillContractReview(page, { oaUrl, fields: scenarioFields, attachments: [], ...options });
}

async function verifyNoSubmit(page) {
  assert.equal(await page.evaluate(() => window.submitCount), 0);
}

test('fills the correct new form, preserves a zero amount and omitted notes, and leaves submit untouched', async (t) => {
  const page = await openFixture(t);
  assert.deepEqual((await fill(page)).manual, []);
  assert.equal(await page.locator('#requestname').inputValue(), scenarioFields.标题);
  assert.equal(await page.locator('#supplier').inputValue(), scenarioFields['客户/供应商']);
  assert.match(await page.locator('#amount').inputValue(), /^0(?:\.0{1,2})?$/);
  assert.equal(await page.locator('#details').inputValue(), '人工补录的说明');
  assert.equal(await page.locator('#company').inputValue(), scenarioFields.我司合同签订主体);
  assert.equal(await page.locator('#currency').inputValue(), scenarioFields.币种);
  assert.equal(await page.locator('#stamp').inputValue(), scenarioFields.印章名称);
  assert.equal(await page.locator('#contract-type').inputValue(), scenarioFields.合同类型);
  assert.deepEqual((await fill(page)).manual, []);
  await verifyNoSubmit(page);
});

test('replaces the OA default title when filling alone leaves it as a suffix', async (t) => {
  const page = await openFixture(t);
  const title = page.locator('#requestname');
  await title.evaluate(input => {
    const original = input.value;
    let selectedWithKeyboard = false;
    input.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') selectedWithKeyboard = true;
    });
    input.addEventListener('input', () => {
      if (!selectedWithKeyboard) input.value += original;
      selectedWithKeyboard = false;
    });
  });
  const expected = '【示例】测试合同V2.1';
  const { manual } = await fill(page, { fields: { 标题: expected } });
  assert.deepEqual(manual, []);
  assert.equal(await title.inputValue(), expected);
  await verifyNoSubmit(page);
});

test('fills the actual payment term when another field displays the same text as its label', async (t) => {
  const page = await openFixture(t);
  const { manual } = await fill(page, { fields: { 采购合同账期: '有账期', 有账期: '票到30天' } });
  assert.deepEqual(manual, []);
  assert.equal(await page.locator('#payment-mode').inputValue(), '有账期');
  assert.equal(await page.locator('#payment-term').inputValue(), '票到30天');
  assert.equal(await page.locator('#payment-immediate').inputValue(), '');
  await verifyNoSubmit(page);
});

test('rejects a different origin before filling fields', async (t) => {
  const page = await openFixture(t);
  await assert.rejects(fill(page, { oaUrl: 'http://other.test/wui/index.html' }));
  assert.equal(await page.locator('#supplier').inputValue(), '');
  await verifyNoSubmit(page);
});

test('rejects a non-create form before filling fields', async (t) => {
  const page = await openFixture(t, { hash: '#/main/workflow/req?requestid=1' });
  await assert.rejects(fill(page));
  assert.equal(await page.locator('#supplier').inputValue(), '');
  await verifyNoSubmit(page);
});

test('rejects a different workflow even when it is a new form', async (t) => {
  const page = await openFixture(t, { title: '创建 - 其他流程' });
  await assert.rejects(fill(page));
  assert.equal(await page.locator('#supplier').inputValue(), '');
  await verifyNoSubmit(page);
});

test('preserves a manually populated field with a different value', async (t) => {
  const page = await openFixture(t, { supplier: '人工选择的供应商' });
  const { manual } = await fill(page);
  assert.ok(manual.some(({ name }) => name === '客户/供应商'));
  assert.equal(await page.locator('#supplier').inputValue(), '人工选择的供应商');
  assert.match(await page.locator('#amount').inputValue(), /^0(?:\.0{1,2})?$/);
  await verifyNoSubmit(page);
});

test('leaves a missing or ambiguous lookup to the operator', async (t) => {
  for (const currencies of [['美元'], ['人民币', '人民币']]) {
    const page = await openFixture(t, { currencies });
    const { manual } = await fill(page);
    assert.ok(manual.some(({ name }) => name === '币种'));
    assert.equal(await page.locator('#currency').inputValue(), '');
    await verifyNoSubmit(page);
  }
});

test('allows draft saving once the required selections, stock workflow, and attachment are present', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'oa-contract-attachment-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filename = '模拟合同附件.txt';
  const file = join(dir, filename);
  await writeFile(file, '模拟附件内容');
  const page = await openFixture(t);
  const input = { oaUrl, fields: { ...scenarioFields, 关联采购备货流程: stockOaNumber }, attachments: [file] };

  assert.deepEqual(new Set(await checkDraftReady(page, input)), new Set([
    '我司合同签订主体', '币种', '印章名称', '关联采购备货流程', `附件 ${filename}`,
    '标题', '客户/供应商', '合同类型', '合计金额',
  ]));
  assert.deepEqual((await fillContractReview(page, input)).manual, []);
  assert.equal(await page.locator('#stock-workflow-link a').innerText(), stockOaTitle);
  assert.equal(page.context().pages().length, 1);
  assert.deepEqual(await checkDraftReady(page, input), [`附件 ${filename}`]);
  assert.deepEqual(await uploadContractAttachments(page, input), []);
  assert.equal(await page.locator('#attachments a').innerText(), filename);
  assert.deepEqual(await checkDraftReady(page, input), []);
  const value = page.locator('#stock-workflow-value');
  const selectedId = await value.inputValue();
  await value.evaluate(input => { input.value = '73000'; });
  assert.deepEqual(await checkDraftReady(page, input), ['关联采购备货流程']);
  await value.evaluate((input, id) => { input.value = id; }, selectedId);
  assert.deepEqual(await checkDraftReady(page, input), []);
  assert.equal(await saveContractReview(page, oaUrl), '12345');
  assert.equal(await page.evaluate(() => window.saveCount), 1);
  await verifyNoSubmit(page);
});

test('leaves the stock workflow unlinked when its exact number is missing or duplicated', async (t) => {
  const duplicate = { ...stockWorkflow, title: '备货需求流程-重复编号', id: '970000002' };
  for (const stockResults of [[], [stockWorkflow, duplicate]]) {
    const page = await openFixture(t, { stockResults });
    const { manual } = await fill(page, { fields: { 关联采购备货流程: stockOaNumber } });
    assert.equal(manual.length, 1);
    assert.equal(manual[0].name, '关联采购备货流程');
    assert.equal(await page.locator('#stock-workflow-link a').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.stockWorkflowActions), ['open', 'advanced', `search:${stockOaNumber}`]);
    await verifyNoSubmit(page);
  }
});

test('blocks saving when the unique stock result opens a different OA number or record ID', async (t) => {
  const wrongNumber = { ...stockWorkflow, number: 'MDST-WCBH20991231998', searchNumber: stockOaNumber };
  const wrongRecord = { ...stockWorkflow, popupId: '970000003' };
  const input = { oaUrl, fields: { ...scenarioFields, 关联采购备货流程: stockOaNumber }, attachments: [] };
  for (const result of [wrongNumber, wrongRecord]) {
    const page = await openFixture(t, { stockResults: [result] });
    const { manual } = await fillContractReview(page, input);
    assert.equal(manual.length, 1);
    assert.equal(manual[0].name, '关联采购备货流程');
    assert.deepEqual(await checkDraftReady(page, input), ['关联采购备货流程']);
    assert.deepEqual(await page.evaluate(() => window.stockWorkflowActions), [
      'open', 'advanced', `search:${stockOaNumber}`, `dblclick:${result.number}`,
      `confirm:${result.number}`, `detail:${result.popupId ?? result.id}`, 'remove',
    ]);
    assert.equal(await page.locator('#stock-workflow-link a').count(), 0);
    assert.equal(page.context().pages().length, 1);
    assert.equal(await page.evaluate(() => window.saveCount), 0);
    await verifyNoSubmit(page);
  }
});

test('checks a manually chosen stock workflow on resume and accepts only the requested OA number', async (t) => {
  const field = '关联采购备货流程';
  const wrong = { number: 'MDST-WCBH20991231998', title: '备货需求流程-其他库存', id: '970000002' };
  const input = { oaUrl, fields: { ...scenarioFields, [field]: stockOaNumber }, attachments: [] };
  for (const result of [stockWorkflow, wrong]) {
    const page = await openFixture(t, { stockResults: [result] });
    assert.deepEqual((await fill(page)).manual, []);
    await page.locator('#stock-workflow-open').click();
    await page.locator('#stock-workflow-advanced').click();
    await page.locator('#stock-workflow-filters input#requestmark').fill(result.number);
    await page.locator('#stock-workflow-search').click();
    await page.locator('.wea-crm-list-wrapper > li').dblclick();
    await page.locator('#stock-workflow-confirm').click();

    assert.deepEqual(await checkDraftReady(page, input), [field]);
    const expectedMissing = result.number === stockOaNumber ? [] : [field];
    assert.deepEqual(await checkDraftReady(page, input, { verifyManualStock: true }), expectedMissing);
    assert.deepEqual(await checkDraftReady(page, input), expectedMissing);
    assert.equal(await page.locator('#stock-workflow-link a').innerText(), result.title);
    assert.deepEqual(await page.evaluate(() => window.stockWorkflowActions), [
      'open', 'advanced', `search:${result.number}`, `dblclick:${result.number}`,
      `confirm:${result.number}`, `detail:${result.id}`,
    ]);
    assert.equal(page.context().pages().length, 1);
    assert.equal(await page.evaluate(() => window.saveCount), 0);
    await verifyNoSubmit(page);
  }
});

test('reports a visible OA-mandatory field that is still blank', async (t) => {
  const page = await openFixture(t);
  const input = { oaUrl, fields: scenarioFields, attachments: [] };
  assert.deepEqual((await fillContractReview(page, input)).manual, []);
  assert.deepEqual(await checkDraftReady(page, input), []);
  await page.locator('#approval-note').clear();
  assert.deepEqual(await checkDraftReady(page, input), ['审批补充信息']);
  assert.equal(await page.evaluate(() => window.saveCount), 0);
  await verifyNoSubmit(page);
});

test('saves a new contract review once and leaves submission to the operator', async (t) => {
  const page = await openFixture(t);
  assert.equal(await saveContractReview(page, oaUrl), '12345');
  assert.equal(await page.locator('#submit').isVisible(), true);
  await assert.rejects(saveContractReview(page, oaUrl));
  assert.equal(await page.evaluate(() => window.saveCount), 1);
  await verifyNoSubmit(page);
});

test('rejects saving from a different origin or an existing form without clicking', async (t) => {
  const wrongOrigin = await openFixture(t);
  await assert.rejects(saveContractReview(wrongOrigin, 'http://other.test/wui/index.html'));
  const existing = await openFixture(t, { hash: '#/main/workflow/req?requestid=1' });
  await assert.rejects(saveContractReview(existing, oaUrl));
  for (const page of [wrongOrigin, existing]) {
    assert.equal(await page.evaluate(() => window.saveCount), 0);
    await verifyNoSubmit(page);
  }
});

function purchaseContractFile({ filename, supplier, amount, terms, stockNumber, withMaterials = false, advance }) {
  const lines = ['采购合同', '甲方：测试签约主体', `乙方：${supplier}`, `合计：人民币${amount}元`, `付款方式：${terms}`];
  if (advance !== undefined) lines.push(`预付款比例：${advance}`);
  if (stockNumber) lines.push(`备货OA号：${stockNumber}`);
  const paragraphs = lines
    .map(line => `<w:p><w:r><w:t>${line}</w:t></w:r></w:p>`).join('');
  const materials = withMaterials ? '<w:tbl>' + [['物料名称', '型号', '采购数量'], ['测试物料', 'TEST-A', '1']]
    .map(row => `<w:tr>${row.map(cell => `<w:tc><w:p><w:r><w:t>${cell}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`)
    .join('') + '</w:tbl>' : '';
  const contents = zipSync({
    '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs}${materials}</w:body></w:document>`),
  });
  return {
    name: filename,
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer: Buffer.from(contents),
  };
}

test('leaves payment terms for review when the contract gives different payment deadlines', () => {
  const file = purchaseContractFile({
    filename: '示例采购合同.docx', supplier: '测试供应商', amount: '125.50',
    terms: '收到发票之日起120天内支付一半货款，剩余款项于验收后30天内付清。',
  });
  const { fields, notices } = readPurchaseContract(file.name, file.buffer);
  assert.equal(fields.有账期, undefined);
  assert.ok(notices.some(notice => notice.includes('账期')));
});

test('recognizes full payment before shipment without a separate credit-term or prepayment field', () => {
  for (const terms of ['双方约定先款后货。', '付清全部货款后发货。', '☑先款后货 □货到付款']) {
    const file = purchaseContractFile({
      filename: '示例采购合同.docx', supplier: '测试供应商', amount: '125.50', terms,
    });
    const { fields } = readPurchaseContract(file.name, file.buffer);
    assert.equal(fields.采购合同账期, '无账期', terms);
    assert.equal(fields.预付款比例, '预付款100%（款到发货）', terms);
  }
});

test('ignores unchecked and negated prepayment terms', () => {
  for (const terms of ['□先款后货 ☑货到付款', '本合同不采用先款后货。']) {
    const file = purchaseContractFile({
      filename: '示例采购合同.docx', supplier: '测试供应商', amount: '125.50', terms,
    });
    const { fields } = readPurchaseContract(file.name, file.buffer);
    assert.equal(fields.采购合同账期, undefined, terms);
    assert.equal(fields.预付款比例, undefined, terms);
  }
});

test('preserves a partial 30 percent prepayment when the balance is due after shipment', () => {
  const file = purchaseContractFile({
    filename: '示例采购合同.docx', supplier: '测试供应商', amount: '125.50',
    terms: '预付款为30%，卖方收到预付款后发货，买方于验收后30天内付清尾款。',
  });
  const { fields } = readPurchaseContract(file.name, file.buffer);
  assert.equal(fields.预付款比例, '预付款小于等于30%');
  assert.notEqual(fields.采购合同账期, '无账期');
});

test('saves separate OA drafts through the local assistant before and after a manual submit', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'oa-assistant-test-'));
  const settings = join(directory, 'settings.json');
  const context = await browser.newContext();
  let assistant;
  t.after(async () => {
    await context.close();
    await assistant?.close();
    await rm(directory, { recursive: true, force: true });
  });

  const formUrl = 'http://oa.test/spa/workflow/static4form/index.html#/main/workflow/req?iscreate=1';
  const formPath = new URL(formUrl).pathname;
  let requestId = 12345;
  await context.route('http://oa.test/**', (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path !== '/wui/index.html' && path !== formPath) return route.fulfill({ status: 404 });
    return route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: stockDetail(url, [stockWorkflow]) ?? (path === '/wui/index.html'
        ? `<a href="${formUrl}" target="_blank">合同评审流程</a>`
        : fixture({ title: contractTitle, supplier: '', currencies: ['人民币'], details: '', requestId: requestId++ })),
    });
  });

  assistant = await serveAssistant(context, settings);
  const stateUrl = new URL('/api/state', assistant.url);
  assert.equal((await fetch(stateUrl)).status, 403);

  const wizard = await context.newPage();
  await wizard.goto(assistant.url);
  await wizard.getByRole('heading', { name: 'OA 合同评审', exact: true }).waitFor();
  await wizard.locator('#oa-url').fill(oaUrl);

  const filename = '示例采购合同.docx';
  const title = '示例采购合同';
  const terms = '验收完成并收到发票后30个工作日内支付全部货款。';
  await wizard.locator('#contract-file').setInputFiles(purchaseContractFile({
    filename, supplier: '测试供应商', amount: '125.50', terms, stockNumber: stockOaNumber,
  }));
  await wizard.locator('#import-status').filter({ hasText: /文件已读取/ }).waitFor({ timeout: 10000 });
  await wizard.locator('#company').fill(scenarioFields.我司合同签订主体);
  await wizard.locator('#stamp').fill(scenarioFields.印章名称);
  await wizard.locator('#supplier').fill(scenarioFields['客户/供应商']);
  await wizard.locator('#amount').fill('125.50');
  await wizard.locator('#currency').fill(scenarioFields.币种);
  await wizard.locator('#contract-type').selectOption('普通合同');
  await wizard.locator('#contract-nature').selectOption('原材料/成品采购合同');
  assert.equal(await wizard.locator('#payment').inputValue(), '有账期');
  assert.equal(await wizard.locator('#terms').inputValue(), '票到30天');
  assert.equal(await wizard.locator('#stock-oa-status').inputValue(), 'yes');
  assert.equal(await wizard.locator('#stock-oa-number').inputValue(), stockOaNumber);
  await wizard.locator('#details').fill(terms);

  const response = wizard.waitForResponse(result => new URL(result.url()).pathname === '/api/run');
  await wizard.getByRole('button', { name: '填表并保存' }).click();
  assert.equal((await response).status(), 200);
  await wizard.locator('#request-id').filter({ hasText: '草稿记录 ID 12345' }).waitFor({ timeout: 20000 });

  const filledForm = context.pages().find(page => page.url().includes('/main/workflow/req?requestid=12345'));
  assert.ok(filledForm);
  assert.equal(await filledForm.locator('#requestname').inputValue(), title);
  assert.equal(await filledForm.locator('#attachments a').innerText(), filename);
  assert.equal(await filledForm.locator('#payment-term').inputValue(), '票到30天');
  assert.equal(await filledForm.locator('#details').inputValue(), terms);
  assert.equal(await filledForm.locator('#stock-workflow-link a').innerText(), stockOaTitle);
  assert.deepEqual(await filledForm.evaluate(() => window.stockWorkflowActions), [
    'open', 'advanced', `search:${stockOaNumber}`, `dblclick:${stockOaNumber}`,
    `confirm:${stockOaNumber}`, `detail:${stockWorkflow.id}`, 'save',
  ]);
  assert.equal(await filledForm.evaluate(() => window.saveCount), 1);
  await verifyNoSubmit(filledForm);

  await filledForm.locator('#submit').click();
  assert.equal(await filledForm.evaluate(() => window.submitCount), 1);
  await wizard.bringToFront();

  const nextFile = '第二份采购合同V2.1.docx';
  const nextTitle = '第二份采购合同V2.1';
  const nextSupplier = '另一家测试供应商';
  const nextTerms = '双方每月1日-10日对账，甲方自收到该发票之日起 120 天内以银行转账付款。';
  const fileChooser = wizard.waitForEvent('filechooser');
  await wizard.getByRole('button', { name: '继续处理下一份' }).click();
  const chooser = await fileChooser;
  assert.equal(await wizard.locator('#request-id').textContent(), '草稿记录 ID 12345');
  await chooser.setFiles(purchaseContractFile({
    filename: nextFile, supplier: nextSupplier, amount: '378.90', terms: nextTerms,
  }));
  await wizard.locator('#request-id').waitFor({ state: 'hidden' });
  assert.equal(await wizard.locator('#oa-url').inputValue(), oaUrl);
  assert.equal(await wizard.locator('#supplier').inputValue(), nextSupplier);
  assert.equal(await wizard.locator('#amount').inputValue(), '378.90');
  assert.equal(await wizard.locator('#payment').inputValue(), '有账期');
  assert.equal(await wizard.locator('#terms').inputValue(), '票到120天');
  assert.equal(await wizard.locator('#stock-oa-status').inputValue(), '');
  assert.equal(await wizard.locator('#stock-oa-number').inputValue(), '');
  await wizard.locator('#stock-oa-status').selectOption('no');
  await wizard.locator('#stamp').fill(scenarioFields.印章名称);
  await wizard.getByRole('button', { name: '填表并保存' }).click();
  await wizard.locator('#request-id').filter({ hasText: '草稿记录 ID 12346' }).waitFor({ timeout: 20000 });

  const nextForm = context.pages().find(page => page.url().includes('/main/workflow/req?requestid=12346'));
  assert.ok(nextForm);
  assert.equal(await nextForm.locator('#requestname').inputValue(), nextTitle);
  assert.equal(await nextForm.locator('#supplier').inputValue(), nextSupplier);
  assert.equal(await nextForm.locator('#attachments a').innerText(), nextFile);
  assert.equal(await nextForm.locator('#payment-term').inputValue(), '票到120天');
  assert.equal(await nextForm.locator('#stock-workflow-link a').count(), 0);
  assert.deepEqual(await nextForm.evaluate(() => window.stockWorkflowActions), ['save']);
  assert.equal(await nextForm.evaluate(() => window.saveCount), 1);
  await verifyNoSubmit(nextForm);
  assert.equal(await filledForm.locator('#requestname').inputValue(), title);
  assert.equal(await filledForm.locator('#attachments a').innerText(), filename);
  assert.equal(await filledForm.evaluate(() => window.saveCount), 1);
  assert.equal(await filledForm.evaluate(() => window.submitCount), 1);
  assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), { oaUrl });
});

async function startMockDraftAssistant(t, { transform = html => html, log, paymentConfirmations } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'oa-draft-test-'));
  const settings = join(directory, 'settings.json');
  const context = await browser.newContext();
  const formUrl = 'http://oa.test/spa/workflow/static4form/index.html#/main/workflow/req?iscreate=1';
  let formCount = 0;
  let assistant;
  t.after(async () => {
    await context.close();
    await assistant?.close();
    await rm(directory, { recursive: true, force: true });
  });
  if (paymentConfirmations) {
    await writeFile(join(directory, 'contract-payment-confirmations.json'), JSON.stringify(paymentConfirmations));
  }

  await context.route('http://oa.test/**', route => {
    const url = new URL(route.request().url());
    const respond = body => route.fulfill({ contentType: 'text/html; charset=utf-8', body });
    if (url.pathname === '/wui/index.html') return respond(`<a href="${formUrl}" target="_blank">合同评审流程</a>`);
    const stock = stockDetail(url, [stockWorkflow]);
    if (stock) return respond(stock);
    const requestId = 31001 + formCount;
    formCount += 1;
    return respond(transform(fixture({ title: contractTitle, supplier: '', currencies: ['人民币'], details: '', requestId }), requestId));
  });

  async function restart() {
    await assistant?.close();
    assistant = await serveAssistant(context, settings, { log });
  }
  await restart();

  async function api(path, { method = 'GET', body, headers = {} } = {}) {
    const origin = new URL(assistant.url);
    const response = await fetch(new URL(path, origin), {
      method, body, headers: { 'x-workflow-token': origin.hash.slice(1), ...headers },
    });
    return { status: response.status, body: await response.json() };
  }
  const send = (path, body) => api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const contract = purchaseContractFile({ filename: '测试合同.docx', supplier: '测试供应商', amount: '82.50', terms: '货到付款。' });
  const importContract = (file = contract, headers = {}) => api('/api/import', {
    method: 'POST', body: file.buffer, headers: { 'x-file-name': encodeURIComponent(file.name), ...headers },
  });
  const run = (number, extra = {}) => send('/api/run', {
    oaUrl, fields: { ...scenarioFields, 合计金额: '82.50', ...(number ? { 关联采购备货流程: number } : {}), ...extra },
    stockOa: number ? 'yes' : 'no',
  });
  async function waitForState(state) {
    const deadline = Date.now() + 20000;
    let last;
    do {
      last = (await api('/api/state')).body;
      if (last.state === state) return last;
      await new Promise(resolve => setTimeout(resolve, 70));
    } while (Date.now() < deadline);
    assert.fail(`等待 ${state}，实际状态 ${JSON.stringify(last)}`);
  }
  async function openWizard() {
    const wizard = await context.newPage();
    await wizard.goto(assistant.url);
    return wizard;
  }
  return { context, restart, send, run, importContract, waitForState, openWizard, formCount: () => formCount };
}

test('reviews the source title and amount again before resuming a draft save', async t => {
  const app = await startMockDraftAssistant(t, {
    transform: html => html.replace('id="amount">', 'id="amount" value="999.99">')
      .replace('value="合同评审流程-测试账户"', 'value="错误标题"'),
  });
  assert.equal((await app.importContract()).status, 200);
  assert.equal((await app.run()).status, 200);
  const warning = await app.waitForState('needs-input');
  assert.match(warning.message, /合计金额/);
  assert.match(warning.message, /标题/);
  assert.equal((await app.send('/api/resume')).status, 200);
  await app.waitForState('needs-input');

  const page = app.context.pages().find(current => current.url().includes('iscreate=1'));
  assert.equal(await page.evaluate(() => window.saveCount), 0);
  await page.locator('#amount').fill('82.5');
  await page.locator('#requestname').fill('测试合同');
  assert.equal((await app.send('/api/resume')).status, 200);
  assert.equal((await app.waitForState('saved')).requestId, '31001');
  assert.equal(await page.evaluate(() => window.saveCount), 1);
  await verifyNoSubmit(page);
});

test('corrects a mistyped stock OA number in the original form and saves once', async t => {
  const logs = [];
  const app = await startMockDraftAssistant(t, { log: line => logs.push(line) });
  const mistyped = 'MDST-WCBH20991231998';
  assert.equal((await app.importContract()).status, 200);
  assert.equal((await app.run(mistyped)).status, 200);
  const warning = await app.waitForState('needs-input');
  assert.equal(warning.stockNumber, mistyped);
  assert.equal((await app.send('/api/revise-stock', { stockOa: 'yes', number: '' })).status, 400);
  assert.equal((await app.waitForState('needs-input')).stockNumber, mistyped);
  assert.equal((await app.send('/api/revise-stock', { stockOa: 'yes', number: stockOaNumber })).status, 200);
  assert.equal((await app.waitForState('saved')).requestId, '31001');
  assert.equal(app.formCount(), 1);
  const page = app.context.pages().find(current => current.url().includes('requestid=31001'));
  assert.equal(await page.locator('#stock-workflow-link a').innerText(), stockOaTitle);
  assert.equal(await page.evaluate(() => window.saveCount), 1);
  await verifyNoSubmit(page);
  assert.ok(logs.includes('【合同评审】测试合同 · 正在填写 OA 表单并上传附件。'));
  assert.ok(logs.includes('【合同评审】测试合同 · 已暂停，请在助手窗口查看待核对项目。'));
  assert.ok(logs.includes('【合同评审】测试合同 · 已保存草稿 ID 31001。请在 OA 复核。'));
  assert.ok(logs.every(line => !line.includes(mistyped) && !line.includes(oaUrl)));
});

test('requires explicit input for ambiguous payment fields before opening an OA form', async t => {
  const app = await startMockDraftAssistant(t);
  for (const [terms, field] of [
    ['□票到30天 □货到付款', '采购合同账期'],
    ['预付款比例由双方另行确定。', '预付款比例'],
  ]) {
    const contract = purchaseContractFile({ filename: '待核对合同.docx', supplier: '测试供应商', amount: '82.50', terms });
    const imported = await app.importContract(contract);
    assert.equal(imported.body.fields[field], '');
    const blocked = await app.run();
    assert.equal(blocked.status, 400);
    assert.match(blocked.body.error, new RegExp(field));
    assert.equal(app.formCount(), 0);
    await app.waitForState('idle');
  }
});

test('uses a confirmed prepayment only for identical contract bytes and pauses the next file', async t => {
  const common = {
    filename: '付款待核对.docx', supplier: '测试供应商', terms: '验收完成并收到发票后30个工作日内支付全部货款。',
    stockNumber: stockOaNumber, withMaterials: true, advance: '30%',
  };
  const original = purchaseContractFile({ ...common, amount: '82.50' });
  const revised = purchaseContractFile({ ...common, amount: '82.51' });
  const { fields } = readPurchaseContract(original.name, original.buffer);
  assert.equal(fields.预付款比例, '');
  assert.equal(fields.采购合同账期, '有账期');
  assert.equal(fields.有账期, '票到30天');
  const fingerprint = createHash('sha256').update(original.buffer).digest('hex');
  const confirmed = '预付款0%（货到付款）';
  const app = await startMockDraftAssistant(t, {
    transform: html => html.replace('"stamp":["测试合同章"]', '"stamp":["测试合同章","测试签约主体-合同章"]'),
    paymentConfirmations: { advanceByFileSha256: { [fingerprint]: confirmed } },
  });
  const wizard = await app.openWizard();
  await wizard.locator('#oa-url').fill(oaUrl);
  const renamed = { ...original, name: '改名后的同一合同.docx' };
  await wizard.locator('#contract-file').setInputFiles([renamed, revised]);
  await wizard.getByText('文件已读取，请核对识别结果和带星号的字段。').waitFor();
  assert.equal(await wizard.locator('#payment').inputValue(), '有账期');
  assert.equal(await wizard.locator('#terms').inputValue(), '票到30天');
  assert.equal(await wizard.locator('#advance').inputValue(), confirmed);

  await wizard.locator('#run').click();
  await wizard.locator('#workflow-status').filter({ hasText: /批次停在当前合同.*预付款比例/ }).waitFor({ timeout: 15000 });
  assert.match(await wizard.locator('#queue-status').textContent(), /第 2 \/ 2 份.*付款待核对\.docx/);
  assert.equal(await wizard.locator('#amount').inputValue(), '82.51');
  assert.equal(await wizard.locator('#payment').inputValue(), '有账期');
  assert.equal(await wizard.locator('#terms').inputValue(), '票到30天');
  assert.equal(await wizard.locator('#advance').inputValue(), '');
  assert.equal(app.formCount(), 1);

  const saved = app.context.pages().find(page => page.url().includes('requestid=31001'));
  assert.ok(saved);
  assert.equal(await saved.locator('#attachments a').textContent(), renamed.name);
  assert.equal(await saved.locator('#payment-mode').inputValue(), '有账期');
  assert.equal(await saved.locator('#payment-term').inputValue(), '票到30天');
  assert.equal(await saved.locator('#advance-option').inputValue(), confirmed);
  assert.equal(await saved.evaluate(() => window.saveCount), 1);
  await verifyNoSubmit(saved);
});

test('blocks retrying a missing acknowledgment in the current session but starts fresh after restart', async t => {
  const app = await startMockDraftAssistant(t, {
    transform: (html, requestId) => html.replace(
      `window.location.hash = '/main/workflow/req?requestid=${requestId}';`,
      `void window.recordDraft(${requestId}); ${requestId === 31001 ? 'window.close();' :
        `window.location.hash = '/main/workflow/req?requestid=${requestId}';`}`,
    ),
  });
  const saved = [];
  await app.context.exposeBinding('recordDraft', (_, id) => saved.push(id));
  assert.equal((await app.importContract()).status, 200);
  assert.equal((await app.run()).status, 200);
  await app.waitForState('save-uncertain');
  assert.deepEqual(saved, [31001]);

  assert.equal((await app.importContract()).status, 200);
  const repeated = await app.run();
  assert.equal(repeated.body.state, 'save-uncertain');
  assert.equal(app.formCount(), 1);
  assert.deepEqual(saved, [31001]);

  await app.restart();
  assert.equal((await app.waitForState('idle')).requestId, undefined);
  assert.equal(app.formCount(), 1);
  assert.equal((await app.importContract()).status, 200);
  assert.equal((await app.run()).status, 200);
  assert.equal((await app.waitForState('saved')).requestId, '31002');
  assert.deepEqual(saved, [31001, 31002]);
  assert.equal((await app.importContract()).status, 200);
  const acknowledged = await app.run();
  assert.equal(acknowledged.body.requestId, '31002');
  assert.equal(acknowledged.body.state, 'saved');
  assert.equal(app.formCount(), 2);
  const nextForm = app.context.pages().find(current => current.url().includes('requestid=31002'));
  await verifyNoSubmit(nextForm);
});

async function openWizardFixture(t, api) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const origin = 'http://localhost';
  const pages = {
    '/': await readFile(new URL('./assistant.html', import.meta.url)),
    '/assistant.js': await readFile(new URL('./assistant.js', import.meta.url)),
  };
  await context.route(`${origin}/**`, async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (pages[path]) {
      return route.fulfill({ body: pages[path], contentType: path === '/' ? 'text/html; charset=utf-8' : 'text/javascript' });
    }
    return route.fulfill({ json: await api(path, request) });
  });
  const page = await context.newPage();
  await page.goto(`${origin}/#test-session`);
  return page;
}

test('corrects the stock number in place and preserves edits during status polling', async t => {
  const original = 'MDST-WCBH20991231000';
  const correction = 'MDST-WCBH20991231002';
  const actions = [];
  let current = { state: 'needs-input', stockOa: 'yes', stockNumber: original, message: 'OA 未查到备货号' };
  const wizard = await openWizardFixture(t, (path, request) => {
    if (path === '/api/revise-stock') {
      actions.push(request.postDataJSON());
      current = { state: 'saved', requestId: '98765' };
    }
    return current;
  });
  const number = wizard.locator('#revision-stock-number');
  await number.waitFor();
  assert.equal(await number.inputValue(), original);
  assert.equal(await wizard.locator('#contract-file').isDisabled(), true);
  await number.fill(correction);
  await wizard.waitForResponse(response => new URL(response.url()).pathname === '/api/state');
  assert.equal(await number.inputValue(), correction);
  await wizard.getByRole('button', { name: '更正备货并复查' }).click();
  await wizard.getByText('草稿记录 ID 98765').waitFor();
  assert.deepEqual(actions, [{ stockOa: 'yes', number: correction }]);
  assert.equal(await wizard.locator('#stock-revision').isVisible(), false);
});

test('allows a different contract after uncertain save and requires an explicitly ambiguous payment term', async t => {
  const wizard = await openWizardFixture(t, (path) => {
    if (path === '/api/import') {
      return { fields: { ...scenarioFields, 采购合同账期: '', 预付款比例: '' }, notices: ['请确认付款条款。'] };
    }
    return { state: 'save-uncertain', oaUrl, message: '保存结果待确认。' };
  });
  const next = wizard.getByRole('button', { name: '处理其他合同' });
  await next.waitFor();
  assert.equal(await wizard.getByRole('button', { name: '填表并保存' }).isVisible(), false);
  assert.equal(await wizard.getByRole('button', { name: '复查并保存' }).isVisible(), false);
  assert.equal(await wizard.locator('#contract-file').isVisible(), false);

  const waitingForFile = wizard.waitForEvent('filechooser');
  await next.click();
  await (await waitingForFile).setFiles(purchaseContractFile({ filename: '另一份模拟合同.docx', supplier: '测试供应商', amount: '0.00', terms: '' }));
  await wizard.getByText('文件已读取，请核对识别结果和带星号的字段。').waitFor();
  assert.equal(await wizard.locator('#contract-file').isVisible(), true);
  assert.equal(await wizard.locator('#payment').getAttribute('required'), '');
  assert.equal(await wizard.locator('#payment').inputValue(), '');
  assert.equal(await wizard.locator('#advance').inputValue(), '');
});

test('ignores a late status reply from the previous contract after importing another', async t => {
  const previous = { state: 'needs-input', stockOa: 'yes', stockNumber: stockOaNumber, oaUrl };
  let polls = 0;
  let notifyPoll;
  let releasePoll;
  const pollStarted = new Promise(resolve => { notifyPoll = resolve; });
  const latePoll = new Promise(resolve => { releasePoll = resolve; });
  const wizard = await openWizardFixture(t, async path => {
    if (path === '/api/revise-stock') return { state: 'saved', requestId: '98765' };
    if (path === '/api/import') return { fields: { ...scenarioFields, 合计金额: '88.00' } };
    if (polls++ > 0) {
      notifyPoll();
      await latePoll;
    }
    return previous;
  });
  await wizard.locator('#revision-stock-number').waitFor();
  await pollStarted;
  await wizard.getByRole('button', { name: '更正备货并复查' }).click();
  await wizard.getByText('草稿记录 ID 98765').waitFor();
  await wizard.locator('#contract-file').setInputFiles(purchaseContractFile({
    filename: '下一份测试合同.docx', supplier: '测试供应商', amount: '88.00', terms: '',
  }));
  await wizard.getByText('文件已读取，请核对识别结果和带星号的字段。').waitFor();
  const lateResponse = wizard.waitForResponse(response => new URL(response.url()).pathname === '/api/state');
  releasePoll();
  await (await lateResponse).finished();
  await wizard.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await wizard.locator('#stock-revision').isVisible(), false);
  assert.equal(await wizard.locator('#request-id').isVisible(), false);
  assert.equal(await wizard.locator('#amount').inputValue(), '88.00');
  assert.equal(await wizard.locator('#amount').isEnabled(), true);
});

const batchFields = {
  ...scenarioFields,
  合同性质: '原材料/成品采购合同',
  采购合同账期: '有账期',
  有账期: '票到30天',
  关联采购备货流程: stockOaNumber,
};

function batchFiles(filenames, amounts = []) {
  return filenames.map((filename, index) => purchaseContractFile({
    filename, supplier: `测试供应商${index + 1}`, amount: amounts[index] ?? '10.00', terms: '',
  }));
}

test('one click saves the whole batch in order and uses a fresh ID for each file selection', async t => {
  const filenames = ['同名测试合同.docx', '已有草稿的合同.docx', '同名测试合同.docx'];
  const amounts = ['42.00', '0.00', '88.00'];
  const documents = batchFiles(filenames, amounts);
  const receipts = ['78101', '76002', '78102'];
  const imports = [];
  const selections = [];
  const positions = [];
  const saves = [];
  const operations = [];
  const wizard = await openWizardFixture(t, (path, request) => {
    if (path === '/api/import') {
      const index = imports.length;
      imports.push(request.postDataBuffer());
      selections.push(request.headers()['x-contract-selection']);
      positions.push(request.headers()['x-contract-position']);
      operations.push('import ' + index);
      return { fields: { ...batchFields, 合计金额: amounts[index] ?? amounts[0] } };
    }
    if (path === '/api/run') {
      const index = saves.length;
      const input = request.postDataJSON();
      assert.equal(input.batch, true);
      saves.push(input);
      operations.push('run ' + index);
      const requestId = receipts[index];
      return { state: 'saved', requestId, message: index === 1 ? `这份合同已有草稿记录 ${requestId}。` : '' };
    }
    assert.equal(path, '/api/state');
    return { state: 'idle', oaUrl };
  });

  await wizard.locator('#contract-file').setInputFiles(documents);
  await wizard.getByText('文件已读取，请核对识别结果和带星号的字段。').waitFor();
  assert.match(await wizard.locator('#queue-status').textContent(), /第 1 \/ 3 份/);
  assert.deepEqual(imports, [documents[0].buffer]);
  assert.deepEqual(saves, []);
  assert.equal(await wizard.locator('#amount').inputValue(), amounts[0]);

  await wizard.locator('#run').click();
  const results = wizard.locator('#queue-results');
  await results.getByText('3. 同名测试合同.docx · 草稿记录 ID 78102', { exact: true }).waitFor();
  assert.deepEqual(operations, ['import 0', 'run 0', 'import 1', 'run 1', 'import 2', 'run 2']);
  assert.deepEqual(imports, documents.map(document => document.buffer));
  assert.match(selections[0], /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu);
  assert.deepEqual(selections, documents.map(() => selections[0]));
  assert.deepEqual(positions, ['1/3', '2/3', '3/3']);
  assert.deepEqual(saves.map(save => save.fields.合计金额), amounts);
  assert.deepEqual(await results.locator('li').allTextContents(), filenames.map((file, index) =>
    `${index + 1}. ${file} · 草稿记录 ID ${receipts[index]}`));

  const nextImport = wizard.waitForResponse(response => new URL(response.url()).pathname === '/api/import');
  await wizard.locator('#contract-file').setInputFiles(documents);
  await (await nextImport).finished();
  assert.equal(selections.length, 4);
  assert.match(selections[3], /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu);
  assert.notEqual(selections[3], selections[0]);
  assert.equal(positions[3], '1/3');
});

test('uses the first chosen classification as batch defaults while reading each amount separately', async t => {
  const filenames = ['首份框架合同.docx', '零金额合同.docx', '金额待核对合同.docx'];
  const amounts = ['17.25', '0.00', ''];
  const imports = [];
  const saves = [];
  const wizard = await openWizardFixture(t, (path, request) => {
    if (path === '/api/import') {
      const name = decodeURIComponent(request.headers()['x-file-name']);
      imports.push(name);
      const index = filenames.indexOf(name);
      const recognized = index === 0 || index === 1;
      return {
        fields: {
          ...batchFields,
          合同类型: recognized ? batchFields.合同类型 : undefined,
          合同性质: recognized ? batchFields.合同性质 : undefined,
          合计金额: amounts[index] ?? '8.50',
        },
        inferredClassification: index === 1 ? ['合同类型', '合同性质'] : undefined,
      };
    }
    if (path === '/api/run') {
      const input = request.postDataJSON();
      assert.equal(input.batch, true);
      saves.push(input.fields);
      return input.fields.合计金额
        ? { state: 'saved', requestId: String(78500 + saves.length) }
        : { error: '请核对当前合同的合计金额。' };
    }
    assert.equal(path, '/api/state');
    return { state: 'idle', oaUrl };
  });

  const picker = wizard.locator('#contract-file');
  await picker.setInputFiles(batchFiles(filenames, amounts));
  await wizard.getByText('文件已读取，请核对识别结果和带星号的字段。').waitFor();
  await wizard.locator('#contract-type').selectOption('框架合同');
  await wizard.locator('#contract-nature').selectOption('其他');
  await wizard.getByRole('button', { name: '批量保存草稿', exact: true }).click();

  await wizard.getByText(/请核对当前合同的合计金额/).waitFor();
  assert.deepEqual(imports, filenames);
  assert.deepEqual(saves.map(fields => [fields.合同类型, fields.合同性质, fields.合计金额]), [
    ['框架合同', '其他', '17.25'],
    ['框架合同', '其他', '0.00'],
    ['框架合同', '其他', undefined],
  ]);
  assert.equal(await wizard.locator('#amount').inputValue(), '');
  await wizard.locator('#amount').fill('32.10');
  await wizard.getByRole('button', { name: '批量保存草稿', exact: true }).click();
  await wizard.locator('#queue-results').getByText('3. 金额待核对合同.docx · 草稿记录 ID 78504', { exact: true }).waitFor();
  assert.equal(saves.at(-1).合计金额, '32.10');

  await picker.setInputFiles(batchFiles(['新批次首份.docx', '新批次次份.docx']));
  await wizard.getByText('文件已读取，请核对识别结果和带星号的字段。').waitFor();
  assert.equal(await wizard.locator('#contract-type').inputValue(), '');
  assert.equal(await wizard.locator('#contract-nature').inputValue(), '');
  assert.equal(await wizard.locator('#amount').inputValue(), '8.50');
  assert.equal(saves.length, 4);
});

test('pauses on a source classification that differs from the first selection without changing the batch defaults', async t => {
  const filenames = ['首份采购合同.docx', '不同分类合同.docx', '沿用初选的合同.docx'];
  const imports = [];
  const saves = [];
  const classification = [
    [batchFields.合同类型, batchFields.合同性质],
    ['软件系统类合同', '其他'],
    [undefined, undefined],
  ];
  const wizard = await openWizardFixture(t, (path, request) => {
    if (path === '/api/import') {
      const name = decodeURIComponent(request.headers()['x-file-name']);
      imports.push(name);
      const [合同类型, 合同性质] = classification[filenames.indexOf(name)];
      return { fields: { ...batchFields, 合同类型, 合同性质 } };
    }
    if (path === '/api/run') {
      const input = request.postDataJSON();
      assert.equal(input.batch, true);
      saves.push([input.fields.合同类型, input.fields.合同性质]);
      return { state: 'saved', requestId: String(78600 + saves.length) };
    }
    assert.equal(path, '/api/state');
    return { state: 'idle', oaUrl };
  });

  await wizard.locator('#contract-file').setInputFiles(batchFiles(filenames));
  await wizard.getByText('文件已读取，请核对识别结果和带星号的字段。').waitFor();
  const run = wizard.getByRole('button', { name: '批量保存草稿', exact: true });
  await run.click();
  await wizard.locator('#queue-status').filter({ hasText: /第 2 \/ 3 份/ }).waitFor();
  await wizard.locator('#workflow-status, #import-notices').filter({ hasText: /不一致|冲突/ }).first().waitFor();
  assert.deepEqual(imports, filenames.slice(0, 2));
  assert.deepEqual(saves, [classification[0]]);
  assert.equal(await wizard.locator('#contract-type').inputValue(), classification[1][0]);
  assert.equal(await wizard.locator('#contract-nature').inputValue(), classification[1][1]);

  await run.click();
  await wizard.locator('#queue-results').getByText('3. 沿用初选的合同.docx · 草稿记录 ID 78603', { exact: true }).waitFor();
  assert.deepEqual(imports, filenames);
  assert.deepEqual(saves, [classification[0], classification[1], classification[0]]);
});

test('stops batch on missing data, then uses manual correction and OA review to resume', async t => {
  const filenames = ['第一份.docx', '待补合同.docx', '最后一份.docx'];
  const imports = [];
  const operations = [];
  let state = { state: 'idle', oaUrl };
  const wizard = await openWizardFixture(t, (path, request) => {
    if (path === '/api/import') {
      const index = imports.length;
      imports.push(decodeURIComponent(request.headers()['x-file-name']));
      operations.push('import ' + index);
      return { fields: { ...batchFields, 关联采购备货流程: index === 1 ? '' : stockOaNumber } };
    }
    if (path === '/api/run') {
      const index = imports.length - 1;
      operations.push('run ' + index);
      const input = request.postDataJSON();
      assert.equal(input.batch, true);
      if (index === 1) {
        if (!input.stockOa) return { error: '请确认这份合同是否有备货 OA 号。' };
        assert.equal(input.stockOa, 'no');
        return (state = { state: 'needs-input', message: 'OA 要求核对合同。' });
      }
      return (state = { state: 'saved', requestId: String(78201 + index) });
    }
    if (path === '/api/resume') {
      operations.push('resume');
      return (state = { state: 'saved', requestId: '78202' });
    }
    assert.equal(path, '/api/state');
    return state;
  });
  const run = wizard.locator('#run');
  await wizard.locator('#contract-file').setInputFiles(batchFiles(filenames));
  await wizard.getByText('文件已读取，请核对识别结果和带星号的字段。').waitFor();
  await run.click();
  await wizard.locator('#queue-status').filter({ hasText: /第 2 \/ 3 份/ }).waitFor();
  await wizard.getByText(/请确认这份合同是否有备货 OA 号/).waitFor();
  assert.deepEqual(imports, filenames.slice(0, 2));
  assert.deepEqual(operations, ['import 0', 'run 0', 'import 1', 'run 1']);
  assert.equal(await wizard.locator('#stock-oa-status').inputValue(), '');

  await wizard.locator('#stock-oa-status').selectOption('no');
  await run.click();
  await wizard.getByText(/OA 要求核对合同/).waitFor();
  assert.deepEqual(imports, filenames.slice(0, 2));
  assert.deepEqual(operations, ['import 0', 'run 0', 'import 1', 'run 1', 'run 1']);
  await wizard.locator('#resume').click();
  await wizard.locator('#queue-results').getByText('3. 最后一份.docx · 草稿记录 ID 78203', { exact: true }).waitFor();
  assert.deepEqual(imports, filenames);
  assert.deepEqual(operations, ['import 0', 'run 0', 'import 1', 'run 1', 'run 1', 'resume', 'import 2', 'run 2']);
});

test('stops the batch on uncertain save or import failure until the user chooses to continue', async t => {
  const filenames = ['待核对回执.docx', '导入失败.docx', '后续文件.docx'];
  const imports = [];
  let saveAttempts = 0;
  const wizard = await openWizardFixture(t, (path, request) => {
    if (path === '/api/import') {
      const name = decodeURIComponent(request.headers()['x-file-name']);
      imports.push(name);
      if (name === filenames[1]) return { error: '无法解析此合同' };
      return { fields: batchFields };
    }
    if (path === '/api/run') {
      saveAttempts += 1;
      return { state: 'save-uncertain', message: '保存结果待确认。' };
    }
    assert.equal(path, '/api/state');
    return { state: 'idle', oaUrl };
  });
  const run = wizard.locator('#run');
  await wizard.locator('#contract-file').setInputFiles(batchFiles(filenames));
  await wizard.getByText('文件已读取，请核对识别结果和带星号的字段。').waitFor();
  await run.click();
  const continueAfterUncertain = wizard.getByRole('button', { name: '处理队列中的下一份' });
  await continueAfterUncertain.waitFor();
  assert.deepEqual(imports, filenames.slice(0, 1));
  assert.equal(await run.isVisible(), false);

  await continueAfterUncertain.click();
  await wizard.getByText('无法解析此合同').waitFor();
  assert.deepEqual(imports, filenames.slice(0, 2));
  assert.equal(saveAttempts, 1);
  assert.ok(await wizard.getByRole('button', { name: '跳过此文件，继续下一份' }).isVisible());
  assert.deepEqual(await wizard.locator('#queue-results li').allTextContents(), [
    '1. 待核对回执.docx · 保存结果待核对',
    '2. 导入失败.docx · 读取失败',
  ]);
});

test('stops on a broken file reached by automatic advancement', async t => {
  const filenames = ['已保存.docx', '打不开.docx', '未处理.docx'];
  const imports = [];
  let saves = 0;
  const wizard = await openWizardFixture(t, (path, request) => {
    if (path === '/api/import') {
      const name = decodeURIComponent(request.headers()['x-file-name']);
      imports.push(name);
      return name === filenames[1] ? { error: '无法解析本批合同。' } : { fields: batchFields };
    }
    if (path === '/api/run') {
      saves += 1;
      return { state: 'saved', requestId: '78401' };
    }
    assert.equal(path, '/api/state');
    return { state: 'idle', oaUrl };
  });
  await wizard.locator('#contract-file').setInputFiles(batchFiles(filenames));
  await wizard.getByText('文件已读取，请核对识别结果和带星号的字段。').waitFor();
  await wizard.getByRole('button', { name: '批量保存草稿', exact: true }).click();
  await wizard.getByText('无法解析本批合同。', { exact: true }).waitFor();
  assert.match(await wizard.locator('#queue-status').innerText(), /第 2 \/ 3 份.*打不开/);
  assert.deepEqual(imports, filenames.slice(0, 2));
  assert.equal(saves, 1);
  assert.deepEqual(await wizard.locator('#queue-results li').allTextContents(), [
    '1. 已保存.docx · 草稿记录 ID 78401',
    '2. 打不开.docx · 读取失败',
  ]);
});

test('keeps the batch stopped after status polling fails even if a receipt arrives later', async t => {
  const filenames = ['回执核对.docx', '下一份.docx'];
  const imports = [];
  let statusPolls = 0;
  let running = false;
  let allowReceipt;
  const receiptMayArrive = new Promise(resolve => { allowReceipt = resolve; });
  t.after(() => allowReceipt());
  const wizard = await openWizardFixture(t, async (path, request) => {
    if (path === '/api/import') {
      imports.push(decodeURIComponent(request.headers()['x-file-name']));
      return { fields: batchFields };
    }
    if (path === '/api/run') {
      running = true;
      return { state: 'running' };
    }
    assert.equal(path, '/api/state');
    if (!running) return { state: 'idle', oaUrl };
    if (++statusPolls === 1) return { error: '暂时无法查询保存状态。' };
    await receiptMayArrive;
    return { state: 'saved', requestId: '78301' };
  });
  await wizard.locator('#contract-file').setInputFiles(batchFiles(filenames));
  await wizard.getByText('文件已读取，请核对识别结果和带星号的字段。').waitFor();
  await wizard.locator('#run').click();
  await wizard.getByText(/暂时无法查询保存状态/).waitFor();
  assert.deepEqual(imports, filenames.slice(0, 1));

  allowReceipt();
  await wizard.locator('#request-id').filter({ hasText: '78301' }).waitFor();
  await wizard.evaluate(() => new Promise(requestAnimationFrame));
  assert.deepEqual(imports, filenames.slice(0, 1));
  assert.match(await wizard.locator('#queue-status').textContent(), /第 1 \/ 2 份/);
});

test('batch skips historical receipts, reuses a same-selection receipt and only saves drafts', async t => {
  const app = await startMockDraftAssistant(t, {
    transform: html => html.replace('"stamp":["测试合同章"]', '"stamp":["测试合同章","测试签约主体-合同章"]'),
  });
  const files = ['首份测试合同.docx', '已有草稿测试合同.docx', '末份测试合同.docx'].map((filename, index) =>
    purchaseContractFile({
      filename, supplier: `测试供应商${index + 1}`, amount: ['42.00', '82.50', '0.00'][index],
      terms: '验收完成并收到发票后30个工作日内支付全部货款。',
      stockNumber: stockOaNumber, withMaterials: true,
    }));
  assert.equal((await app.importContract(files[1])).status, 200);
  assert.equal((await app.run(stockOaNumber)).status, 200);
  assert.equal((await app.waitForState('saved')).requestId, '31001');

  const wizard = await app.openWizard();
  const repeated = { ...files[1], name: '同批重复附件.docx' };
  await wizard.locator('#contract-file').setInputFiles([files[0], files[1], repeated, files[2]]);
  await wizard.getByText('文件已读取，请核对识别结果和带星号的字段。').waitFor();
  await wizard.locator('#run').click();
  const results = wizard.locator('#queue-results');
  await results.getByText('4. 末份测试合同.docx · 草稿记录 ID 31004', { exact: true }).waitFor({ timeout: 30000 });
  assert.deepEqual(await results.locator('li').allTextContents(), [
    '1. 首份测试合同.docx · 草稿记录 ID 31002',
    '2. 已有草稿测试合同.docx · 草稿记录 ID 31003',
    '3. 同批重复附件.docx · 草稿记录 ID 31003',
    '4. 末份测试合同.docx · 草稿记录 ID 31004',
  ]);
  assert.equal(app.formCount(), 4);
  for (const [requestId, file] of [[31001, files[1]], [31002, files[0]], [31003, files[1]], [31004, files[2]]]) {
    const form = app.context.pages().find(current => current.url().includes(`requestid=${requestId}`));
    assert.ok(form);
    assert.equal(await form.locator('#attachments a').textContent(), file.name);
    assert.equal(await form.evaluate(() => window.saveCount), 1);
    await verifyNoSubmit(form);
  }
});

for (const skipMiddle of [false, true]) {
  const kind = skipMiddle ? 'partial' : 'complete';
  test(`logs the ${kind} batch summary only once after the last confirmed draft`, async t => {
    const logs = [];
    const app = await startMockDraftAssistant(t, { log: line => logs.push(line) });
    const files = ['第一份.test.docx', '中间一份.test.docx', '最后一份.test.docx'];
    const amounts = ['74.50', '82.50', '85.50'];
    const documents = batchFiles(files, amounts);
    const selection = 'a08fd4ed-e975-421f-aeaa-56d2862ac949';
    const positionHeaders = index => ({ 'x-contract-selection': selection, 'x-contract-position': `${index + 1}/3` });
    const summaries = () => logs.filter(line => /^【合同评审】本批已(?:完成|结束)/.test(line));
    const savedIds = [];

    for (const [index, file] of documents.entries()) {
      if (skipMiddle && index === 1) {
        const invalid = { ...file, buffer: Buffer.from('无法解析的模拟附件') };
        assert.equal((await app.importContract(invalid, positionHeaders(index))).status, 400);
        assert.deepEqual(summaries(), []);
        continue;
      }
      assert.equal((await app.importContract(file, positionHeaders(index))).status, 200);
      assert.equal((await app.run(undefined, { 合计金额: amounts[index] })).status, 200);
      const saved = await app.waitForState('saved');
      savedIds.push(saved.requestId);
      assert.ok(logs.includes(`【合同评审】${files[index].replace(/\.docx$/, '')} · 已保存草稿 ID ${saved.requestId}。请在 OA 复核。`));
      if (index < documents.length - 1) {
        assert.equal(saved.batchMessage, undefined);
        assert.deepEqual(summaries(), []);
      }
    }

    const expected = skipMiddle
      ? '本批已结束，已确认 2/3 份合同的草稿，另有 1 份待处理。请在 OA 复核。'
      : '本批已完成，已确认 3/3 份合同的草稿。请在 OA 复核。';
    assert.equal((await app.waitForState('saved')).batchMessage, expected);
    assert.deepEqual(summaries(), [`【合同评审】${expected}`]);
    assert.equal(savedIds.length, skipMiddle ? 2 : 3);

    const lastIndex = documents.length - 1;
    assert.equal((await app.importContract(documents[lastIndex], positionHeaders(lastIndex))).status, 200);
    const replay = await app.run(undefined, { 合计金额: amounts[lastIndex] });
    assert.equal(replay.body.state, 'saved');
    assert.equal(replay.body.requestId, savedIds.at(-1));
    assert.deepEqual(summaries(), [`【合同评审】${expected}`]);
    assert.equal(app.formCount(), savedIds.length);
    for (const id of savedIds) {
      const form = app.context.pages().find(page => page.url().includes(`requestid=${id}`));
      assert.ok(form);
      assert.equal(await form.evaluate(() => window.saveCount), 1);
      await verifyNoSubmit(form);
    }
  });
}
