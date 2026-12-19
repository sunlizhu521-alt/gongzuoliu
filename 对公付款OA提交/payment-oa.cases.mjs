import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { preparePayment } from './payment-oa.mjs';
import { suggestPaymentDate } from './payment-date.mjs';
import { matchPayables } from './payment-data.mjs';

const oaUrl = 'https://oa-payment.test/';
const requestUrl = '/spa/workflow/static4form/index.html#/main/workflow/req?iscreate=1&workflowid=315';
const trustedScanner = 'https://inc.mypiaojia.com/corpInvoice/';
const title = '对公付款申请流程';
const file = (name, mimeType = 'application/pdf') => ({ name, mimeType, buffer: Buffer.from('fixture') });
let browser;

before(async () => {
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
});
after(() => browser?.close());

const picker = (id, label, previous = '') => `
  <div data-fieldmark="${id}">
    <button type="button" role="combobox"><span class="ant-select-selection-selected-value">${previous}</span></button>
    <div class="ant-select-dropdown ant-select-dropdown-hidden" hidden><button type="button" role="menuitem">${label}</button></div>
  </div>`;

const lookup = (id, title, options, previous = '') => `
  <div data-fieldmark="${id}">
    <span class="ant-select-selection__choice__content">${previous}</span><button type="button" class="lookup-open">浏览</button>
    <section role="dialog" aria-label="示例－${title}" hidden>
      ${options.map(option => `<div class="wea-url">${option}</div>`).join('')}
      <button type="button" class="cancel">取消</button>
    </section>
  </div>`;

const invoiceDetails = [
  { number: '11111111111111111111', grossCents: 14250 },
  { number: '22222222222222222222', grossCents: 47500 },
];
const unrelated = { number: '33333333333333333333', grossCents: 14250 };

function scanner({ existing = false, resultText = '识别完成，成功2张，失败0张', imported = invoiceDetails,
  tickets = [unrelated, invoiceDetails[1], invoiceDetails[0]], preselected = '', filterOnly = false, masked = false } = {}) {
  const table = (list, picker) => `
    <table><thead><tr><th>选择</th><th>发票号码</th><th>发票金额</th></tr></thead>
      <tbody>${list.map(({ number, grossCents }) => `<tr>
        <td>${picker ? `<input type="checkbox" ${number === preselected ? 'checked' : ''}>` : ''}</td>
        <td>${number}</td><td>￥${(grossCents / 100).toFixed(2)}</td>
      </tr>`).join('')}</tbody>
    </table>`;
  return `<!doctype html><meta charset="utf-8">
    <button id="entry">发票录入</button>
    <div id="import" hidden><input type="file" multiple><button id="start">开始识别</button></div>
    <div id="result" role="dialog" hidden>${resultText}${table(imported, false)}<button>确定</button></div>
    <div id="list">
      <input type="text" placeholder="请输入搜索内容">
      ${table(tickets, true)}
      <div id="no-results" hidden>暂无数据</div>
      <div id="selected"></div><div id="total"></div>
      <button id="cancel">取消</button><button id="confirm">确定</button>
    </div>
    <section role="dialog" hidden id="detail"><div>发票详情</div><span></span><button>关闭</button></section>
    <script>
      window.scans = [];
      window.steps = [];
      const result = document.querySelector('#result');
      const list = document.querySelector('#list');
      const entry = document.querySelector('#import');
      window.entryClicks = 0;
      document.querySelector('#entry').onclick = () => { window.entryClicks++; list.hidden = true; entry.hidden = false; };
      document.querySelector('#start').onclick = () => {
        window.scans.push([...document.querySelector('input').files].map(file => file.name));
        setTimeout(() => { entry.hidden = true; result.hidden = false; }, 100);
      };
      const rows = [...list.querySelectorAll('tbody tr')];
      const identities = new Map(rows.map(tr => [tr, tr.cells[1].textContent]));
      if (${masked}) rows.forEach((tr, i) => {
        const cell = tr.cells[1];
        tr.dataset.rowKey = 'ticket-' + i;
        cell.textContent = '1234******';
        if (i === 1) {
          cell.onmouseenter = () => { cell.title = identities.get(tr); };
          cell.onmouseleave = () => { cell.title = ''; };
        } else {
          const detail = document.querySelector('#detail');
          cell.innerHTML = '<button type="button">查看详情</button>';
          cell.firstChild.onclick = () => {
            detail.hidden = false;
            detail.querySelector('span').textContent = '发票号码 ' + identities.get(tr);
            detail.querySelector('button').onclick = () => {
              detail.hidden = true;
              tr.parentNode.append(tr);
            };
          };
        }
      });
      let available = ${existing};
      const checked = () => rows.filter(row => available && row.querySelector('input').checked);
      function recount() {
        const selected = checked();
        document.querySelector('#selected').textContent = '已选' + selected.length + '条';
        document.querySelector('#total').textContent = '总金额:' +
          selected.reduce((total, tr) => total + Number(tr.cells[2].textContent.slice(1)), 0).toFixed(2);
      }
      const search = list.querySelector('[type=text]');
      function filter() {
        rows.forEach(row => { row.hidden = !available || !identities.get(row).includes(search.value); });
        document.querySelector('#no-results').hidden = rows.some(row => !row.hidden);
      }
      search.onkeydown = event => {
        if (event.key !== 'Enter') return;
        list.setAttribute('aria-busy', 'true');
        setTimeout(() => { filter(); list.removeAttribute('aria-busy'); }, 350);
      };
      result.querySelector('button').onclick = () => {
        window.steps.push('recognition');
        result.hidden = true;
        available = true;
        search.value = '';
        filter();
        list.hidden = false;
        if (${filterOnly}) rows.slice(1).forEach(row => { row.hidden = true; });
        recount();
      };
      list.onchange = recount;
      filter();
      recount();
      document.querySelector('#confirm').onclick = () => {
        window.steps.push('picker');
        window.parent.postMessage(checked().map(tr => [identities.get(tr), tr.cells[2].textContent.slice(1)]), '${new URL(oaUrl).origin}');
      };
    </script>`;
}

const profile = {
  department: '生产部', site: '其他', brand: '其他品牌', shop: '其他',
  productLine: '其他', costDepartment: '生产部', subject: '材料采购',
};

function expenseControls(manualNumber, oldBrand) {
  return `<div data-fieldmark="field8727_0"><input value="${manualNumber}"></div>
    <div data-fieldmark="field8296_0"><input value="142.50"></div>
    <div data-fieldmark="field6739">142.50</div>
    ${[
      ['8294', '费用归属部门', profile.department], ['8290', '站点', profile.site],
      ['8291', '品牌名称', profile.brand], ['8292', '店铺名称', profile.shop],
      ['8293', '产品线', profile.productLine], ['9811', '费用承担部门', profile.costDepartment],
      ['8295', '费用类型', profile.subject],
    ].map(([id, title, value]) => `<div data-fieldmark="field${id}_0">
      <span class="ant-select-selection__choice__content">${id === '8291' ? oldBrand : ''}</span>
      <button type="button" class="lookup-open">选择</button>
      <section role="dialog" aria-label="样本--${title}" hidden>
        <input type="text">${id === '8294' ? '<input type="text"><button type="button" class="dept">搜 索</button>' : ''}
        <table><thead><tr><th>${title}</th><th>编码</th><th>是否启用</th></tr></thead><tbody hidden>
          <tr><td><span class="wea-url">无关选项</span></td><td>其他</td><td>是</td></tr>
          <tr><td><span class="wea-url">${value}</span></td><td>CODE</td><td>是</td></tr>
        </tbody></table><button type="button" class="cancel">取消</button>
      </section></div>`).join('')}`;
}

function request({ existing = false, priorAP = '', priorBrand = '', scannerUrl = trustedScanner, type = '', paid = '', attachment = '', companyOptions = ['示例业务公司'], currency = '', prepayment = '', paymentDate = '', bankOptions = [['示例银行支行', '012345678901']], slowBank = false, quickOnly = false, priorAccount = '', priorRate = '', incorrectDetail = false,
  bankMode = 'linked', shortName = false, codeOnly = false, priorCostDepartment = '', clearDepartment = false,
  linkedAP, onRefill = '', invoiceLabel } = {}) {
  return `<!doctype html><meta charset="utf-8"><title>创建 - ${title}</title>
    <button type="button" role="tab">流程图</button><button type="button" role="tab" id="form">流程表单</button>
    <div class="wf-req-form-content" style="display:none">
      <table><tbody><tr><td>申请人</td><td><a href="#">示例申请人</a></td></tr></tbody></table>
      <input id="requestname" value="${title}-示例申请人">
      <input id="field6722" value="${existing ? '' : '原有订单'}">
      <input id="field6735"><input id="field6744"><textarea id="field6747"></textarea>
      <input id="field6739" value="${paid}"><input id="field6738" value="${priorRate}">
      <input id="field6746" value="${priorAccount}">
      <div data-fieldmark="field10971">${bankMode === 'editable' ? '<input id="field10971">' : ''}</div>
      <div data-fieldmark="field10980">
        <span class="ant-select-selection__choice__content">${bankMode === 'preselected' ? bankOptions[0][0] : ''}</span><button class="lookup-open">浏览</button>
        <section role="dialog" aria-label="示例－收款银行名称" hidden>
          <input type="text" id="search" placeholder="搜索银行名称" ${slowBank ? 'hidden' : ''}>
          ${existing ? '<button class="advanced">高级搜索</button><div hidden><span>联行号：</span><input id="code"></div>' : ''}
          <button class="query" ${existing ? 'hidden' : ''}>查询</button>
          <table hidden><thead><tr><th>银行名称</th><th>联行号</th></tr></thead><tbody>${bankOptions.map(([name, code]) =>
            `<tr><td class="wea-url">${shortName ? name.slice(0, 2) + '…' : name}</td><td>${code}</td></tr>`).join('')}</tbody></table>
          <button type="button" class="cancel">取消</button>
        </section>
      </div>
      ${picker('field8323', '货品采购付款', type)}${picker('field6741', '是')}
      ${lookup('field6720', '公司', companyOptions)}${lookup('field6736', '币种', ['人民币'], currency)}${picker('field6734', '否', prepayment)}
      <div data-fieldmark="field6733">
        <div class="wea-date-picker"><span class="text">${paymentDate || '请选择日期'}</span><button class="picker-icon">日历</button></div>
        <input type="hidden" id="field6733" value="${paymentDate}">
        <div class="ant-calendar" hidden>
          <button class="ant-calendar-prev-month-btn" type="button">上个月</button>
          <button class="ant-calendar-next-month-btn" type="button">下个月</button>
          <table><tbody><tr><td title="2026-11-6"><a class="ant-calendar-date">6</a></td></tr></tbody></table>
        </div>
      </div>
      <div data-fieldmark="field6748"><button type="button">附件</button><input type="file" hidden><div class="wea-upload-list">${attachment}</div></div>
      <div id="oTable0_locked"><button type="button" id="scan">发票扫描</button></div>
      ${existing ? expenseControls(priorAP, priorBrand) : ''}
    </div>
    <button type="button" id="save">保存</button><button type="button" id="submit">提交</button>
    <script>
      window.actionCounts = { save: 0, submit: 0, upload: 0 };
      window.uploadOverlap = false;
      window.scanOpenedDuringUpload = false;
      let pending = 0;
      document.querySelector('#form').onclick = () => { document.querySelector('.wf-req-form-content').style.display = 'block'; };
      for (const button of document.querySelectorAll('[role=combobox]')) {
        const menu = button.nextElementSibling;
        const item = menu.firstElementChild;
        button.onclick = () => { menu.hidden = false; menu.classList.remove('ant-select-dropdown-hidden'); };
        item.onclick = () => { button.firstElementChild.textContent = item.textContent; menu.hidden = true; menu.classList.add('ant-select-dropdown-hidden'); };
      }
      const banks = ${JSON.stringify(bankOptions)};
      window.bankQueries = [];
      window.bankPicks = [];
      for (const button of document.querySelectorAll('.lookup-open')) {
        const lookup = button.parentElement;
        const dialog = lookup.querySelector('[role=dialog]');
        button.onclick = () => { dialog.hidden = false; };
        dialog.querySelector('.cancel').onclick = () => { dialog.hidden = true; };
        const selected = lookup.querySelector('.ant-select-selection__choice__content');
        if (lookup.dataset.fieldmark !== 'field10980') {
          for (const option of dialog.querySelectorAll('.wea-url')) option.onclick = () => {
            dialog.hidden = true;
            selected.textContent = option.textContent;
          };
          continue;
        }
        document.querySelector('#field6746').oninput = () => { window.nameAtAccountEntry ??= selected.textContent; };
        for (const row of dialog.querySelectorAll('tbody tr')) {
          const [name, code, returnedName = name] = banks[row.sectionRowIndex];
          row.onclick = event => {
            if (window.bankQueries.at(-1) === name) pick(event);
          };
          row.ondblclick = pick;
          function pick(event) {
            window.bankPicks.push([event.type, event.isTrusted, code]);
            dialog.hidden = true;
            const line = document.querySelector('[data-fieldmark="field10971"]');
            const mode = ${JSON.stringify(bankMode)};
            const link = () => {
              selected.textContent = returnedName;
              if (mode === 'blank' || mode === 'editable') return;
              line.textContent = mode === 'conflict' ? '111111111111' : mode === 'tail' ? code.slice(-4) : code;
            };
            if (mode === 'transition') {
              selected.textContent = code;
              line.textContent = code;
              setTimeout(link, 450);
            } else if (mode === 'delayed') setTimeout(link, 350);
            else link();
            if (mode === 'cleared') document.querySelector('#field6746').onblur = () => {
              setTimeout(() => { line.textContent = ''; }, 80);
            };
          }
        }
      }
      if (${existing}) {
        document.querySelector('.advanced').onclick = () => {
          document.querySelector('#code').parentElement.hidden = false;
          document.querySelector('.query').hidden = false;
        };
        for (const dialog of document.querySelectorAll('[data-fieldmark$="_0"] section')) {
          const input = dialog.querySelector('input');
          const search = () => {
            if (input.value === dialog.querySelector('tbody tr:last-child span').textContent) dialog.querySelector('tbody').hidden = false;
          };
          if (dialog.querySelector('.dept')) dialog.querySelector('.dept').onclick = search;
          else input.onkeydown = e => { if (e.key === 'Enter') search(); };
        }
        const costDepartment = document.querySelector('[data-fieldmark=field9811_0] span');
        costDepartment.textContent = ${JSON.stringify(priorCostDepartment)};
        document.querySelector('[data-fieldmark=field8294_0] tbody tr:last-child span').addEventListener('click', () => {
          costDepartment.textContent = '生产部';
        });
        if (${clearDepartment}) document.querySelector('[data-fieldmark=field8295_0] tbody tr:last-child span').addEventListener('click', () => {
          document.querySelector('[data-fieldmark=field8294_0] span').textContent = '';
        });
        const ap = document.querySelector('[data-fieldmark=field8727_0] input');
        window.apWrites = 0;
        ap.oninput = () => {
          if (++window.apWrites !== 2) return;
          if (${onRefill === 'clearAP'}) setTimeout(() => { ap.value = ''; }, 100);
          if (${onRefill === 'clearBrand'}) document.querySelector('[data-fieldmark=field8291_0] span').textContent = '';
        };
        if (${linkedAP !== undefined}) document.querySelector('[data-fieldmark=field8295_0] tbody tr:last-child span').addEventListener('click', () => {
          setTimeout(() => { ap.value = ${JSON.stringify(linkedAP)}; }, 100);
        });
      }
      const quick = document.querySelector('#search');
      const advanced = document.querySelector('#code');
      function findBank(input) {
        const value = input.value;
        if (!value) return;
        window.bankQueries.push(value);
        if (input === advanced && ${quickOnly}) return;
        // OA may return additional rows, including another branch with the same name.
        const byCode = /^[0-9]{12}$/.test(value);
        const byName = !${codeOnly} && banks.some(([name]) => name === value);
        document.querySelector('[role=dialog] table').hidden = !byCode && !byName;
      }
      document.querySelector('.query').onclick = () => findBank(advanced?.value ? advanced : quick);
      for (const input of [quick, advanced].filter(Boolean)) input.onkeydown = event => {
        if (event.key === 'Enter') findBank(input);
      };
      if (${slowBank}) document.querySelector('[data-fieldmark="field10980"] button').addEventListener('click', () => {
        setTimeout(() => { document.querySelector('#search').hidden = false; }, 350);
      });
      window.onmessage = event => {
        if (event.origin !== '${new URL(trustedScanner).origin}') return;
        document.querySelector('#myIframe').hidden = true;
        event.data.forEach(([number, amount], i) => {
          const row = document.createElement('div');
          row.innerHTML = '<div data-fieldmark="field10270_' + i + '"><span class="ant-select-selection__choice__content">' + number +
            '</span><input type="hidden" value="internal-id"></div><div data-fieldmark="field10109_' + i +
            '"><input type="hidden" value="' + (${incorrectDetail} ? '9.50' : amount) + '"></div>';
          const label = ${JSON.stringify(invoiceLabel)};
          if (label) {
            const span = row.querySelector('span');
            span.parentElement.style.minHeight = '1em';
            span.title = label.title;
            span.textContent = label.text;
          }
          document.body.append(row);
        });
      };
      const calendar = document.querySelector('.ant-calendar');
      document.querySelector('.picker-icon').onclick = () => { calendar.hidden = false; };
      calendar.querySelector('.ant-calendar-next-month-btn').onclick = () => {
        const cell = calendar.querySelector('td');
        cell.title = cell.title === '2026-11-6' ? '2026-12-6' : '2027-1-21';
      };
      calendar.querySelector('.ant-calendar-date').onclick = event => {
        const date = event.target.parentElement.title;
        document.querySelector('.wea-date-picker .text').textContent = date;
        document.querySelector('#field6733').value = date;
        calendar.hidden = true;
      };
      document.querySelector('#save').onclick = () => { window.actionCounts.save++; };
      document.querySelector('#submit').onclick = () => { window.actionCounts.submit++; };
      const input = document.querySelector('[data-fieldmark=field6748] input');
      input.onchange = () => {
        window.actionCounts.upload++;
        if (pending) window.uploadOverlap = true;
        pending++;
        const filename = input.files[0].name;
        const queued = document.createElement('span');
        queued.textContent = filename;
        document.querySelector('.wea-upload-list').append(queued);
        input.value = '';
        setTimeout(() => {
          const anchor = document.createElement('a');
          anchor.title = filename;
          anchor.textContent = filename + ' (10 KB)';
          queued.replaceWith(anchor);
          pending--;
        }, 300);
      };
      document.querySelector('#scan').onclick = () => {
        window.scanOpenedDuringUpload = pending > 0;
        const frame = document.createElement('iframe');
        frame.id = 'myIframe';
        frame.src = ${JSON.stringify(scannerUrl)};
        document.body.append(frame);
      };
    </script>`;
}

async function scenario(t, opts = {}) {
  const context = await browser.newContext();
  t.after(() => context.close());
  await context.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    const catalog = `<!doctype html><meta charset="utf-8"><a title="${title}" target="_blank" href="${opts.requestUrl ?? requestUrl}">${title}</a>`;
    const body = path.endsWith('static/index.html') ? catalog : path === '/corpInvoice/' ? scanner(opts) : request(opts);
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
  });
  return context;
}

const fields = {
  title: '示例采购付款', payee: '示例公司', order: '示例订单', contractAmount: '100.00',
  notes: '示例付款说明', paymentAmount: '39.00', apNumber: '示例应付单', company: '示例业务公司',
  bankName: '示例银行支行', bankAccount: '00012345678901234567', bankCode: '012345678901', exchangeRate: '1',
  currency: '人民币', prepayment: '否', date: '2026-12-06',
};

for (const foreign of [false, true]) {
  test(foreign ? 'stops at a portal on a different origin' : 'returns to the catalog once after login lands on the OA portal',
    { timeout: 20_000 }, async t => {
      const context = await scenario(t);
      const home = new URL('/wui/index.html#/main/portal', foreign ? 'https://other.test' : oaUrl);
      let visits = 0;
      await context.route(url => url.pathname === '/spa/workflow/static/index.html', route => {
        if (++visits > 1) return route.fallback();
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: `<input type="password" name="userpassword"><a href="${home}">登录</a>`,
        });
      });
      await context.route(url => url.pathname === home.pathname, route => route.fulfill({
        contentType: 'text/html; charset=utf-8', body: '<input placeholder="请输入关键词搜索">',
      }));
      const login = context.waitForEvent('page').then(page => page.getByRole('link', { name: '登录' }).click());
      const running = Promise.all([login, preparePayment(context, { oaUrl, fields, invoices: [], attachments: [] })]);
      if (foreign) {
        await assert.rejects(running, /公司 OA 地址发生变化/);
        assert.equal(visits, 1);
        assert.equal(context.pages().length, 1);
        return;
      }
      await running;
      assert.equal(visits, 2);
      assert.equal(context.pages().length, 2);
      const form = context.pages().find(page => page.url().includes('static4form/'));
      assert.equal(await form.locator('#requestname').inputValue(), fields.title);
      assert.deepEqual(await form.evaluate(() => window.actionCounts), { save: 0, submit: 0, upload: 0 });
    });
}

test('fills verified controls, uploads ordinary attachments, and verifies only the uploaded invoices without saving or submitting', async t => {
  const context = await scenario(t, { paid: '42.00' });
  const statuses = [];
  const invoices = [file('发票1.pdf'), file('发票2.pdf')];
  const result = await preparePayment(context, {
    oaUrl, fields, invoices, invoiceDetails, attachments: [file('合同.pdf'), file('入库单.pdf'), ...invoices],
  }, (message, state) => statuses.push({ message, ...state }));
  const form = context.pages().find(page => page.url().includes('static4form/'));
  assert.equal(await form.locator('#requestname').inputValue(), '示例采购付款');
  assert.equal(await form.locator('#field6722').inputValue(), '原有订单');
  assert.equal(await form.locator('#field6735').inputValue(), '100.00');
  assert.equal(await form.locator('#field6744').inputValue(), '示例公司');
  assert.equal(await form.locator('#field6739').inputValue(), '42.00');
  assert.equal(await form.locator('#field6738').inputValue(), '1');
  assert.equal(await form.locator('#field6746').inputValue(), fields.bankAccount);
  assert.equal(await form.locator('[data-fieldmark=field10980] .ant-select-selection__choice__content').textContent(), fields.bankName);
  const frame = form.frames().find(frame => frame.url() === trustedScanner);
  assert.deepEqual(await frame.evaluate(() => window.steps), ['recognition', 'picker']);
  assert.deepEqual(await form.locator('[data-fieldmark^="field10270_"]').allTextContents(), [invoiceDetails[1].number, invoiceDetails[0].number]);
  assert.equal(result.invoiceCount, 2);
  assert.equal(result.scanVerified, true);
  assert.deepEqual(result.invoiceReceipts, ['新录入 2 张，引用已有 0 张', '尾号 11111，142.50 元', '尾号 22222，475.00 元']);
  assert.equal(await form.locator('[data-fieldmark="field8323"] [role="combobox"]').textContent(), '货品采购付款');
  assert.equal(await form.locator('[data-fieldmark="field6741"] [role="combobox"]').textContent(), '是');
  for (const label of ['业务所属公司', '币种', '是否为预付款', '要求付款日期']) {
    assert.ok(result.filled.includes(label));
    assert.ok(!result.manual.some(entry => entry.startsWith(label)));
  }
  assert.equal(await form.locator('#field6733').inputValue(), '2026-12-6');
  assert.deepEqual(await form.frames().find(frame => frame.url() === trustedScanner).evaluate(() => window.scans), [['发票1.pdf', '发票2.pdf']]);
  assert.deepEqual(await form.evaluate(() => window.actionCounts), { save: 0, submit: 0, upload: 4 });
  assert.equal(await form.evaluate(() => window.uploadOverlap || window.scanOpenedDuringUpload), false);
  assert.ok(result.manual.includes('合同/订单号：已有其他内容，原值已保留'));
  assert.ok(statuses.some(({ message }) => message.includes('发票扫描')));
  const firstUpload = statuses.findIndex(s => s.message.includes('普通附件 1/4'));
  assert.ok(firstUpload > 0);
  assert.ok(statuses.every((s, i) => s.filesMayHaveBeenSent === (i >= firstUpload)));
  const steps = statuses.map(s => s.message).join(' ');
  assert.match(steps, /回读收款银行.*普通附件 4\/4.*识别和查验.*识别窗口.*确认引用.*分摊金额/);
  assert.match(steps, /收款银行行号已回读核对.*普通附件 1\/4/);
  assert.doesNotMatch(steps, /\.pdf|000123456|111111111111|012345678901/);
  assert.deepEqual(result.attachmentNames, ['合同.pdf', '入库单.pdf', '发票1.pdf', '发票2.pdf']);
  assert.equal(result.scanStarted, true);
});

test('仅本单手动提交后的新增明确回执有效，忽略旧提示、保存与通用成功，允许手动纠错', async t => {
  const context = await scenario(t);
  const events = [];
  await preparePayment(context, { oaUrl, fields, invoices: [], attachments: [], onSubmission: s => events.push(s) });
  const page = context.pages().find(p => p.url().includes('static4form/'));
  const toast = text => page.evaluate(value => {
    const el = document.createElement('div');
    el.className = 'ant-message-notice-content';
    el.textContent = value;
    document.body.append(el);
  }, text);
  assert.deepEqual(await page.evaluate(() => window.actionCounts), { save: 0, submit: 0, upload: 0 });
  await page.locator('#save').click();
  await toast('流程提交成功！');
  await page.evaluate(() => document.querySelector('#submit').click());
  assert.deepEqual(events, []);
  await page.locator('#submit').click();
  await toast('保存成功');
  await toast('操作成功');
  await toast('附件提交成功');
  assert.equal(events.length, 1);
  assert.match(events[0], /等待 OA 回执/);
  await toast('提交失败：缺少必填项');
  await page.locator('#submit').click();
  await toast('流程提交成功！');
  await page.close();
  assert.equal(events.length, 4);
  assert.match(events[1], /^提交失败/);
  assert.match(events[3], /^提交成功/);
});

test('手动点击后无回执，超时或跳转到带 requestid 的页面都不能判成功', async t => {
  const context = await scenario(t);
  const events = [];
  await preparePayment(context, { oaUrl, fields, invoices: [], attachments: [], onSubmission: s => events.push(s) });
  const page = context.pages().find(p => p.url().includes('static4form/'));
  await page.clock.install();
  await page.locator('#submit').click();
  await page.clock.fastForward(61000);
  await page.locator('#submit').click();
  await page.evaluate(() => { location.hash = '/main/workflow/req?requestid=123'; });
  await page.close();
  assert.equal(events.length, 4);
  assert.match(events[1], /未能确认/);
  assert.match(events[3], /未能确认/);
  assert.doesNotMatch(events.join(''), /提交成功/);
});

test('fills and verifies the computed payment date across the year boundary', async t => {
  const context = await scenario(t);
  const { date } = suggestPaymentDate([{ date: '2026-12-09' }], [{ term: { days: 30, workdays: true } }]);
  const result = await preparePayment(context, { oaUrl, fields: { ...fields, date }, invoices: [], attachments: [] });
  const form = context.pages().find(page => page.url().includes('static4form/'));
  assert.ok(result.filled.includes('要求付款日期'));
  assert.equal(await form.locator('#field6733').inputValue(), '2027-1-21');
});

test('closes an ambiguous lookup and preserves existing optional values', async t => {
  const context = await scenario(t, {
    companyOptions: ['示例业务公司', '示例业务公司'], currency: '美元', prepayment: '是', paymentDate: '2026-12-07',
  });
  const result = await preparePayment(context, { oaUrl, fields, invoices: [], attachments: [] });
  const form = context.pages().find(page => page.url().includes('static4form/'));
  assert.ok(!(await form.getByRole('dialog').first().isVisible()));
  assert.equal(await form.locator('[data-fieldmark="field6736"] .ant-select-selection__choice__content').textContent(), '美元');
  assert.equal(await form.locator('[data-fieldmark="field6734"] [role="combobox"]').textContent(), '是');
  assert.equal(await form.locator('#field6733').inputValue(), '2026-12-07');
  assert.ok(result.manual.some(entry => entry.startsWith('业务所属公司：未找到唯一')));
  assert.ok(result.manual.includes('币种：已有其他内容，原值已保留'));
  assert.ok(result.manual.includes('是否为预付款：已有其他内容，原值已保留'));
  assert.ok(result.manual.includes('要求付款日期：已有其他内容，原值已保留'));
  assert.equal(await form.locator('#field6744').inputValue(), '示例公司');
});

test('does not send duplicate file names to OA', async t => {
  const context = await scenario(t);
  await assert.rejects(preparePayment(context, {
    oaUrl, fields, invoices: [file('发票.pdf')], attachments: [file('发票.PDF')],
  }), /同名文件/);
  assert.equal(context.pages().length, 0);
});

test('stops at a conflicting ordinary attachment and keeps the original', async t => {
  const context = await scenario(t, { attachment: '<a>合同.pdf</a>' });
  const transferFlags = [];
  await assert.rejects(preparePayment(context, {
    oaUrl, fields, invoices: [], attachments: [file('合同.pdf')],
  }, (message, state) => transferFlags.push(state.filesMayHaveBeenSent)), /OA 已有同名附件/);
  const form = context.pages().find(page => page.url().includes('static4form/'));
  assert.equal(await form.locator('.wea-upload-list').textContent(), '合同.pdf');
  assert.deepEqual(await form.evaluate(() => window.actionCounts), { save: 0, submit: 0, upload: 0 });
  assert.deepEqual(transferFlags, [false, false, false, false]);
});

test('rejects a foreign scanner and leaves invoice files untouched', async t => {
  const context = await scenario(t, { scannerUrl: 'https://untrusted.test/corpInvoice/' });
  const transferFlags = [];
  await assert.rejects(preparePayment(context, {
    oaUrl, fields, invoices: [file('发票.pdf')], attachments: [],
  }, (message, state) => transferFlags.push(state.filesMayHaveBeenSent)), /无法核验发票扫描窗口的地址/);
  const form = context.pages().find(page => page.url().includes('static4form/'));
  await form.frameLocator('iframe#myIframe').locator('#entry').waitFor();
  const frame = form.frames().find(frame => frame.url().endsWith('/corpInvoice/'));
  assert.deepEqual(await frame.evaluate(() => window.scans), []);
  assert.equal(await frame.locator('input[type=file]').evaluate(input => input.files.length), 0);
  assert.deepEqual(transferFlags, [false, false, false, false, false]);
});

test('按完整行号查询，只双击行号唯一匹配的银行并保留原汇率', async t => {
  const context = await scenario(t, { priorRate: '7.2560', bankOptions: [
    [fields.bankName, '999999999999'], [fields.bankName, fields.bankCode],
  ] });
  const result = await preparePayment(context, { oaUrl, fields, invoices: [], attachments: [] });
  const form = context.pages().find(page => page.url().includes('static4form/'));
  assert.equal(await form.evaluate(() => window.bankQueries[0]), fields.bankCode);
  assert.deepEqual(await form.evaluate(() => window.bankPicks), [['dblclick', true, fields.bankCode]]);
  assert.equal(await form.locator('#field6738').inputValue(), '7.2560');
  assert.equal(await form.locator('#field6746').inputValue(), fields.bankAccount);
  assert.ok(result.manual.some(s => s.startsWith('汇率')));
  assert.equal(result.scanVerified, false);
});

for (const mode of [{ slowBank: true }, { existing: true, quickOnly: true }]) {
  test('银行查询等待迟到的输入框或改用行号快搜 ' + JSON.stringify(mode), async t => {
    const context = await scenario(t, mode);
    const result = await preparePayment(context, { oaUrl, fields, invoices: [], attachments: [] });
    assert.ok(result.filled.includes('收款银行名称'));
    const form = context.pages().find(p => p.url().includes('static4form/'));
    assert.equal(await form.evaluate(() => window.bankQueries[0]), fields.bankCode);
    assert.deepEqual(await form.evaluate(() => window.bankPicks), [['dblclick', true, fields.bankCode]]);
    assert.equal(await form.locator('#field6746').inputValue(), fields.bankAccount);
    assert.deepEqual(await form.evaluate(() => window.actionCounts), { save: 0, submit: 0, upload: 0 });
  });
}

for (const bankMode of ['blank', 'conflict', 'tail', 'cleared']) {
  test('银行行号空白、冲突或联动清空时不上传 ' + bankMode, async t => {
    const context = await scenario(t, { bankMode });
    await assert.rejects(preparePayment(context, {
      oaUrl, fields, invoices: [], attachments: [file('合同.pdf')],
    }), /银行信息未核验.*行号/);
    const form = context.pages().find(p => p.url().includes('static4form/'));
    if (bankMode === 'conflict' || bankMode === 'tail') assert.equal(await form.locator('#field6746').inputValue(), '');
    assert.deepEqual(await form.evaluate(() => window.actionCounts), { save: 0, submit: 0, upload: 0 });
  });
}

for (const bankMode of ['editable', 'delayed', 'preselected', 'transition']) {
  test('列表银行名称截短且无完整标题，双击行号后精确核对三项 ' + bankMode, async t => {
    const context = await scenario(t, { bankMode, shortName: true, codeOnly: bankMode === 'editable' });
    const result = await preparePayment(context, { oaUrl, fields, invoices: [], attachments: [] });
    const form = context.pages().find(p => p.url().includes('static4form/'));
    assert.ok(result.filled.includes('收款银行行号'));
    assert.equal(await form.evaluate(() => window.bankQueries[0]), fields.bankCode);
    assert.deepEqual(await form.evaluate(() => window.bankPicks), [['dblclick', true, fields.bankCode]]);
    assert.equal(await form.locator('[data-fieldmark=field10980] .ant-select-selection__choice__content').innerText(), fields.bankName);
    assert.equal(await form.locator('#field6746').inputValue(), fields.bankAccount);
    assert.equal(await form.locator('[data-fieldmark=field10971]').evaluate(e => e.querySelector('input')?.value ?? e.textContent), fields.bankCode);
    if (bankMode === 'transition') assert.equal(await form.evaluate(() => window.nameAtAccountEntry), fields.bankName);
  });
}

test('银行行号分组显示和全角数字与原始维度表逐位一致', async t => {
  const context = await scenario(t, { bankOptions: [[fields.bankName, '０１２３ ４５６７ ８９０１']] });
  const result = await preparePayment(context, { oaUrl, fields, invoices: [], attachments: [] });
  assert.ok(result.filled.includes('收款银行行号'));
});

test('无维度表行号时只选精确全名并单列行号人工核对项', async t => {
  const context = await scenario(t, { bankOptions: [
    [fields.bankName + '营业部', '999999999999'], [fields.bankName, fields.bankCode],
  ] });
  const result = await preparePayment(context, { oaUrl, fields: { ...fields, bankCode: '' }, invoices: [], attachments: [] });
  const form = context.pages().find(p => p.url().includes('static4form/'));
  assert.equal(await form.evaluate(() => window.bankQueries[0]), fields.bankName);
  assert.equal(await form.locator('[data-fieldmark=field10980] .ant-select-selection__choice__content').innerText(), fields.bankName);
  assert.equal(await form.locator('#field6746').inputValue(), fields.bankAccount);
  assert.ok(!result.filled.includes('收款银行行号'));
  assert.ok(result.manual.some(m => m.includes('行号')));
});

for (const [bankName, returnedName] of [
  [fields.bankName, '示例银行甲地清算中心'], [fields.bankName, '示例银行乙地分行'], ['', '示例银行丙地分行'],
]) {
  test('行号唯一时直接采用 OA 返回的银行名称 ' + returnedName, async t => {
    const context = await scenario(t, { bankOptions: [['列表简称', fields.bankCode, returnedName]], codeOnly: true });
    const result = await preparePayment(context, { oaUrl, fields: { ...fields, bankName }, invoices: [], attachments: [] });
    const form = context.pages().find(p => p.url().includes('static4form/'));
    assert.equal(await form.evaluate(() => window.bankQueries[0]), fields.bankCode);
    assert.deepEqual(await form.evaluate(() => window.bankPicks), [['dblclick', true, fields.bankCode]]);
    assert.equal(result.selectedBankName, returnedName);
    assert.equal(await form.locator('[data-fieldmark=field10980] .ant-select-selection__choice__content').innerText(), returnedName);
    assert.equal(await form.locator('[data-fieldmark=field10971]').innerText(), fields.bankCode);
    assert.equal(await form.locator('#field6746').inputValue(), fields.bankAccount);
    assert.ok(result.filled.includes('收款账号'));
    assert.ok(!result.manual.some(item => /银行名称|银行显示名|清算中心/.test(item)));
    assert.deepEqual(await form.evaluate(() => window.actionCounts), { save: 0, submit: 0, upload: 0 });
  });
}

test('不同银行名且未联动行号时，不自行补号或填写账号', async t => {
  const context = await scenario(t, { bankOptions: [['示例银行清算中心', fields.bankCode]], bankMode: 'editable' });
  await assert.rejects(preparePayment(context, {
    oaUrl, fields, invoices: [], attachments: [file('合同.pdf')],
  }), /银行信息未核验.*行号/);
  const form = context.pages().find(p => p.url().includes('static4form/'));
  assert.deepEqual(await form.evaluate(() => window.bankPicks), [['dblclick', true, fields.bankCode]]);
  assert.equal(await form.locator('#field10971').inputValue(), '');
  assert.equal(await form.locator('#field6746').inputValue(), '');
  assert.deepEqual(await form.evaluate(() => window.actionCounts), { save: 0, submit: 0, upload: 0 });
});

for (const returnedName of ['', fields.bankCode]) {
  test('银行行号已联动但名称' + (returnedName ? '仅为数字' : '为空') + '，不填账号、不上传', async t => {
    const context = await scenario(t, { bankOptions: [[fields.bankName, fields.bankCode, returnedName]], codeOnly: true });
    await assert.rejects(preparePayment(context, {
      oaUrl, fields, invoices: [], attachments: [file('合同.pdf')],
    }), /银行信息未核验/);
    const form = context.pages().find(p => p.url().includes('static4form/'));
    assert.deepEqual(await form.evaluate(() => window.bankPicks), [['dblclick', true, fields.bankCode]]);
    assert.equal(await form.locator('#field6746').inputValue(), '');
    assert.deepEqual(await form.evaluate(() => window.actionCounts), { save: 0, submit: 0, upload: 0 });
  });
}

for (const [reason, bankOptions] of [
  ['行号不符', [[fields.bankName, '999999999999']]],
  ['仅有尾号', [[fields.bankName, fields.bankCode.slice(-4)]]],
  ['同名同号', [[fields.bankName, fields.bankCode], [fields.bankName, fields.bankCode]]],
  ['异名同号', [['另一家银行支行', fields.bankCode], [fields.bankName, fields.bankCode]]],
]) {
  test('银行查询结果' + reason + '时不选行、不填账号、不上传', async t => {
    const context = await scenario(t, { bankOptions, codeOnly: true });
    const steps = [];
    await assert.rejects(preparePayment(context, {
      oaUrl, fields, invoices: [], attachments: [file('合同.pdf')],
    }, message => steps.push(message)), error => {
      assert.match(error.message, bankOptions.length > 1 ? /银行信息未核验.*行号未唯一/ : /银行信息未核验/);
      assert.ok(!error.message.includes(fields.bankCode));
      return true;
    });
    assert.doesNotMatch(steps.join(' '), /另一家银行支行|8901|012345678901/);
    const form = context.pages().find(p => p.url().includes('static4form/'));
    assert.equal(await form.evaluate(() => window.bankQueries[0]), fields.bankCode);
    assert.deepEqual(await form.evaluate(() => window.bankPicks), []);
    assert.equal(await form.locator('#field6746').inputValue(), '');
    assert.deepEqual(await form.evaluate(() => window.actionCounts), { save: 0, submit: 0, upload: 0 });
  });
}

test('stops before upload when bank account conflicts', async t => {
  const context = await scenario(t, { priorAccount: '00006789' });
  await assert.rejects(preparePayment(context, {
    oaUrl, fields, invoices: [], attachments: [file('合同.pdf')],
  }), /收款账号已有其他内容/);
  const form = context.pages().find(page => page.url().includes('static4form/'));
  assert.equal(await form.locator('#field6746').inputValue(), '00006789');
  assert.deepEqual(await form.evaluate(() => window.actionCounts), { save: 0, submit: 0, upload: 0 });
});

const payment = { oaUrl, fields, invoices: [file('A.pdf'), file('B.pdf')], invoiceDetails, attachments: [] };

test('只引用缺完整票号或明确金额时，不打开 OA 或上传附件', async t => {
  const context = await scenario(t);
  const invoice = file('票.xml', 'application/xml');
  for (const detail of [null, { number: '123', grossCents: 14250 }, { ...invoiceDetails[0], grossCents: null }]) {
    await assert.rejects(preparePayment(context, {
      ...payment, existingInvoicesOnly: true, invoices: [invoice], invoiceDetails: [detail], attachments: [file('合同.pdf'), invoice],
    }), /只引用/);
    assert.equal(context.pages().length, 0);
  }
});

for (const found of [false, true]) {
  test('只引用已有发票，' + (found ? '核对票号并回读七项费用归属' : '只有同额异号票时停止'), async t => {
    const bill = { ...invoiceDetails[0], seller: fields.payee };
    const context = await scenario(t, { existing: true, tickets: found ? [unrelated, bill] : [unrelated] });
    const running = preparePayment(context, {
      ...payment, existingInvoicesOnly: true, fields: { ...fields, paymentAmount: '142.50' },
      invoices: [file('票.pdf')], invoiceDetails: [bill], attachments: [file('合同.pdf'), file('票.pdf')],
    }, undefined, async () => ({ values: profile, count: 2 }));
    const result = found ? await running : await assert.rejects(running, /只引用/);
    const form = context.pages().find(page => page.url().includes('static4form/'));
    const frame = form.frames().find(frame => frame.url() === trustedScanner);
    assert.equal(await frame.evaluate(() => window.entryClicks), 0);
    assert.deepEqual(await frame.evaluate(() => window.scans), []);
    assert.deepEqual(await frame.evaluate(() => window.steps), found ? ['picker'] : []);
    assert.deepEqual(await form.evaluate(() => window.actionCounts), { save: 0, submit: 0, upload: 2 });
    assert.deepEqual(await form.locator('.wea-upload-list a').evaluateAll(links => links.map(a => a.title)), ['合同.pdf', '票.pdf']);
    assert.equal(await form.evaluate(() => window.uploadOverlap || window.scanOpenedDuringUpload), false);
    if (!found) return;
    assert.deepEqual(result.invoiceReceipts, ['新录入 0 张，引用已有 1 张', '尾号 11111，142.50 元']);
    assert.deepEqual(await form.locator('[data-fieldmark^="field10270_"]').allTextContents(), [bill.number]);
    const selected = id => form.locator('[data-fieldmark="field' + id + '_0"] .ant-select-selection__choice__content').innerText();
    assert.deepEqual(await Promise.all(['8294','8290','8291','8292','8293','9811','8295'].map(selected)), Object.values(profile));
    assert.ok(result.filled.some(item => item.includes('费用归属')));
  });
}

for (const [name, options] of [
  ['七项完整回读', {}],
  ['省略号前后均与完整标题一致', { invoiceLabel: { text: '1111111111…1111', title: invoiceDetails[0].number } }],
  ['仅标题显示完整发票号码', { invoiceLabel: { text: '', title: invoiceDetails[0].number } }],
  ['科目清空应付单号时恢复本次填写值', { linkedAP: '' }],
  ['保留手工品牌和应付单号', { priorAP: '人工已填', priorBrand: '人工品牌' }],
  ['已有其他费用承担部门时跳过整行', { priorCostDepartment: '人工部门' }],
  ['选择费用科目导致部门被清空', { clearDepartment: true }],
  ['缺少费用科目时只填另外六项', { missingSubject: true }],
]) {
  test('已有发票、银行高级搜索和多应付单号，费用归属' + name, async t => {
    const context = await scenario(t, { existing: true, ...options });
    const bill = { ...invoiceDetails[0], seller: fields.payee };
    const payable = matchPayables([[{ number: 'AP00001', supplier: fields.payee, grossCents: 10000 }],
      [{ number: 'AP00003', supplier: fields.payee, grossCents: 4250 }]], [bill], fields.payee);
    const result = await preparePayment(context, {
      oaUrl, fields: { ...fields, paymentAmount: '142.50' }, invoices: [file('票.pdf')], invoiceDetails: [bill],
      attachments: [file('合同.pdf'), file('票.pdf')], payable,
    }, undefined, async query => {
      assert.deepEqual(query, { payee: fields.payee, company: fields.company, applicant: '示例申请人' });
      const values = { ...profile };
      if (options.missingSubject) delete values.subject;
      return { values, count: 2, reason: options.missingSubject ? '费用科目不一致，请手填费用科目。' : '' };
    });
    const form = context.pages().find(page => page.url().includes('static4form/'));
    assert.equal(await form.evaluate(() => window.bankQueries[0]), fields.bankCode);
    const frame = form.frames().find(frame => frame.url() === trustedScanner);
    assert.deepEqual(await frame.evaluate(() => window.scans), []);
    assert.deepEqual(await frame.evaluate(() => window.steps), ['picker']);
    assert.deepEqual(result.invoiceReceipts, ['新录入 0 张，引用已有 1 张', '尾号 11111，142.50 元']);
    assert.deepEqual(await form.evaluate(() => window.actionCounts), { save: 0, submit: 0, upload: 2 });
    assert.ok(await form.locator('#field6747').isEditable());
    assert.ok(result.filled.includes('付款金额已核对'));
    assert.equal(await form.locator('[data-fieldmark="field8727_0"] input').inputValue(), options.priorAP || 'AP00001/AP00003');
    if (options.linkedAP === '') assert.equal(await form.evaluate(() => window.apWrites), 2);
    const selected = id => form.locator('[data-fieldmark="field' + id + '_0"] .ant-select-selection__choice__content').innerText();
    const actual = await Promise.all(['8294','8290','8291','8292','8293','9811','8295'].map(selected));
    const prior = options.priorBrand || options.priorCostDepartment;
    const expected = prior ? ['', '', options.priorBrand || '', '', '', options.priorCostDepartment || '', ''] : Object.values(profile);
    if (options.clearDepartment) expected[0] = '';
    if (options.missingSubject) expected[6] = '';
    assert.deepEqual(actual, expected, result.manual.join(' '));
    assert.equal(result.filled.includes('应付单号'), !options.priorAP);
    if (options.priorAP) assert.match(result.manual.join(' '), /保留原值/);
    if (prior || options.clearDepartment) {
      assert.ok(!result.filled.some(item => item.includes('费用归属')));
      assert.match(result.manual.join(' '), /费用归属|部门|品牌/);
    } else if (options.missingSubject) {
      assert.match(result.manual.join(' '), /费用科目/);
    } else {
      assert.ok(result.filled.some(item => item.includes('费用归属')));
      assert.equal(result.manual.length, 1);
    }
    assert.match(result.message, /未保存、未提交/);
  });
}

for (const text of ['333333…', unrelated.number]) {
  test('票号文字与标题冲突时不写入应付单号或费用归属 ' + text, async t => {
    const bill = invoiceDetails[0];
    const context = await scenario(t, { existing: true, invoiceLabel: { text, title: bill.number } });
    await assert.rejects(preparePayment(context, {
      ...payment, existingInvoicesOnly: true, invoices: [file('票.pdf')], invoiceDetails: [bill], payable: { number: 'AP00001' },
    }, undefined, async () => ({ values: profile })), /发票号码.*不一致/);
    const form = context.pages().find(page => page.url().includes('static4form/'));
    assert.equal(await form.evaluate(() => window.apWrites), 0);
    assert.equal(await form.locator('[data-fieldmark=field8294_0] span').first().innerText(), '');
    assert.deepEqual(await form.evaluate(() => window.actionCounts), { save: 0, submit: 0, upload: 0 });
  });
}

for (const [name, options, expectedAP, writes] of [
  ['原值相同但非本次写入，不擅自重填', { priorAP: 'AP00001', linkedAP: '' }, '', 0],
  ['出现其他单号时保留并提示', { linkedAP: 'AP00002' }, 'AP00002', 1],
  ['补填后再清空时停止并提示', { linkedAP: '', onRefill: 'clearAP' }, '', 2],
  ['补填后品牌被清空时重新核验七项', { linkedAP: '', onRefill: 'clearBrand' }, 'AP00001', 2],
]) {
  test('应付单联动' + name, async t => {
    const context = await scenario(t, { existing: true, ...options });
    const result = await preparePayment(context, {
      ...payment, existingInvoicesOnly: true, invoices: [file('票.pdf')], invoiceDetails: [invoiceDetails[0]],
      fields: { ...fields, paymentAmount: '142.50' }, payable: { number: 'AP00001' },
    }, undefined, async () => ({ values: profile }));
    const form = context.pages().find(page => page.url().includes('static4form/'));
    assert.equal(await form.locator('[data-fieldmark=field8727_0] input').inputValue(), expectedAP);
    assert.equal(await form.evaluate(() => window.apWrites), writes);
    assert.equal(result.filled.includes('应付单号'), expectedAP === 'AP00001');
    assert.equal(result.manual.some(m => m.includes('应付单号')), expectedAP !== 'AP00001');
    assert.equal(result.filled.some(m => m.includes('费用归属')), options.onRefill !== 'clearBrand');
    assert.equal(result.manual.some(m => m.includes('品牌')), options.onRefill === 'clearBrand');
    assert.deepEqual(await form.evaluate(() => window.actionCounts), { save: 0, submit: 0, upload: 0 });
  });
}

test('can use the verified recognition table for image invoices, also across filtered results', async t => {
  const context = await scenario(t, { filterOnly: true });
  const result = await preparePayment(context, {
    ...payment, invoices: [file('A.jpg', 'image/jpeg'), file('B.png', 'image/png')], invoiceDetails: [null, null],
  });
  assert.equal(result.scanVerified, true);
  assert.equal(result.invoiceCount, 2);
});

test('verifies masked invoice numbers by hover and row details despite reordering and equal amounts', async t => {
  const context = await scenario(t, { masked: true, imported: [] });
  const result = await preparePayment(context, payment);
  assert.equal(result.invoiceCount, 2);
  assert.equal(result.scanVerified, true);
  const form = context.pages().find(page => page.url().includes('static4form/'));
  assert.deepEqual(await form.locator('[data-fieldmark^="field10270_"]').allTextContents(), [invoiceDetails[1].number, invoiceDetails[0].number]);
});

for (const [name, opts, error, steps] of [
  ['partially failed recognition', { resultText: '识别完成，成功1张，失败1张' }, /识别失败/, []],
  ['a different recognized invoice', { imported: [unrelated, invoiceDetails[1]] }, /号码与本次上传不一致/, []],
  ['a duplicate number in the picker', { tickets: [...invoiceDetails, invoiceDetails[0]] }, /重复票号/, ['recognition']],
  ['an unrelated preselected ticket', { preselected: unrelated.number }, /其他发票被选中/, ['recognition']],
  ['a different picker amount', { tickets: [invoiceDetails[0], { ...invoiceDetails[1], grossCents: 0 }] },
    /发票金额不符/, ['recognition']],
  ['mismatched OA details after confirmation', { incorrectDetail: true }, /明细的发票号码或金额未通过/, ['recognition', 'picker']],
]) {
  test('stops on ' + name, async t => {
    const context = await scenario(t, opts);
    await assert.rejects(preparePayment(context, payment), error);
    const form = context.pages().find(page => page.url().includes('static4form/'));
    const frame = form.frames().find(frame => frame.url() === trustedScanner);
    assert.deepEqual(await frame.evaluate(() => window.steps), steps);
    assert.deepEqual(await form.evaluate(() => window.actionCounts), { save: 0, submit: 0, upload: 0 });
  });
}
