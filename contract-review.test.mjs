import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { fillContractReview, saveContractReview } from './contract-form.mjs';

const oaUrl = 'http://oa.test/wui/index.html';
const contractTitle = '创建 - 合同评审流程';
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

function fixture({ title, supplier, currencies }) {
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
    ${lookupField('company', '我司合同签订主体')}
    <tr><td>客户/供应商</td><td><input id="supplier" value="${supplier}"></td></tr>
    <tr><td>合同类型</td><td>
      <div><div role="combobox" tabindex="0" aria-expanded="false" aria-controls="contract-types" style="min-height: 28px">
        <div class="ant-select-selection__rendered"><span class="ant-select-selection-selected-value"></span></div>
      </div><input type="hidden" id="contract-type"></div>
      <ul id="contract-types" role="listbox" hidden>
        <li role="option" class="ant-select-dropdown-menu-item">普通合同</li>
        <li role="option" class="ant-select-dropdown-menu-item">框架合同</li>
      </ul>
    </td></tr>
    ${lookupField('currency', '币种')}
    <tr><td>合计金额</td><td><input id="amount"></td><td>金额大写</td><td></td></tr>
    <tr><td>合同详情</td><td><textarea id="details">人工补录的说明</textarea></td></tr>
    <tr><td>附件</td><td><button type="button">上传附件</button><input type="file" hidden></td></tr>
    ${lookupField('stamp', '印章名称')}
  </tbody></table></form>
  <div class="ant-modal" role="dialog" hidden>
    <input type="text"><button type="button">搜索</button>
    <table><tbody></tbody></table>
    <button id="cancel" type="button">取 消</button>
  </div>
  <script>
    const choices = ${JSON.stringify({ company: ['测试签约主体'], currency: currencies, stamp: ['测试合同章'] })};
    window.saveCount = 0;
    window.submitCount = 0;
    document.querySelector('#save').onclick = () => {
      window.saveCount += 1;
      window.location.hash = '/main/workflow/req?requestid=12345';
    };
    document.querySelector('#submit').onclick = () => window.submitCount += 1;

    const dropdown = document.querySelector('#contract-types');
    const combobox = document.querySelector('[role=combobox]');
    combobox.onclick = () => {
      dropdown.hidden = !dropdown.hidden;
      combobox.setAttribute('aria-expanded', String(!dropdown.hidden));
    };
    dropdown.onclick = (event) => {
      const choice = event.target.closest('[role=option]');
      if (!choice) return;
      combobox.querySelector('.ant-select-selection-selected-value').textContent = choice.textContent;
      document.querySelector('#contract-type').value = choice.textContent;
      dropdown.hidden = true;
      combobox.setAttribute('aria-expanded', 'false');
    };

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
  </script>
</body></html>`;
}

async function openFixture(t, {
  title = contractTitle,
  supplier = '',
  currencies = ['人民币', '美元'],
  hash = '#/main/workflow/req?iscreate=1',
} = {}) {
  const context = await browser.newContext();
  t.after(() => context.close());
  await context.route('**/*', (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: fixture({ title, supplier, currencies }),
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
