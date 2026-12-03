import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { preparePayment } from './payment-oa.mjs';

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

const scanner = `<!doctype html><meta charset="utf-8">
  <button id="entry">发票录入</button>
  <div id="import" hidden><input type="file" multiple><button id="start">开始识别</button></div>
  <script>
    window.scans = [];
    document.querySelector('#entry').onclick = () => { document.querySelector('#import').hidden = false; };
    document.querySelector('#start').onclick = () => {
      window.scans.push([...document.querySelector('input').files].map(file => file.name));
    };
  </script>`;

function request({ scannerUrl = trustedScanner, type = '', paid = '', attachment = '', companyOptions = ['示例业务公司'], currency = '', prepayment = '', paymentDate = '' } = {}) {
  return `<!doctype html><meta charset="utf-8"><title>创建 - ${title}</title>
    <button type="button" role="tab">流程图</button><button type="button" role="tab" id="form">流程表单</button>
    <div class="wf-req-form-content" style="display:none">
      <table><tbody><tr><td>申请人</td><td><a href="#">示例申请人</a></td></tr></tbody></table>
      <input id="requestname" value="${title}-示例申请人">
      <input id="field6722" value="原有订单">
      <input id="field6735"><input id="field6744"><textarea id="field6747"></textarea>
      <input id="field6739" value="${paid}">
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
      for (const button of document.querySelectorAll('.lookup-open')) {
        const lookup = button.parentElement;
        const dialog = lookup.querySelector('[role=dialog]');
        button.onclick = () => { dialog.hidden = false; };
        dialog.querySelector('.cancel').onclick = () => { dialog.hidden = true; };
        for (const option of dialog.querySelectorAll('.wea-url')) option.onclick = () => {
          lookup.querySelector('.ant-select-selection__choice__content').textContent = option.textContent;
          dialog.hidden = true;
        };
      }
      const calendar = document.querySelector('.ant-calendar');
      document.querySelector('.picker-icon').onclick = () => { calendar.hidden = false; };
      calendar.querySelector('.ant-calendar-next-month-btn').onclick = () => { calendar.querySelector('td').title = '2026-12-6'; };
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
    const body = path.endsWith('static/index.html') ? catalog : path === '/corpInvoice/' ? scanner : request(opts);
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
  });
  return context;
}

const fields = {
  title: '示例采购付款', payee: '示例公司', order: '示例订单', contractAmount: '100.00',
  notes: '示例付款说明', paymentAmount: '39.00', apNumber: '示例应付单', company: '示例业务公司',
  currency: '人民币', prepayment: '否', date: '2026-12-06',
};

test('fills verified controls, uploads ordinary attachments, and starts scanning without saving or submitting', async t => {
  const context = await scenario(t, { paid: '42.00' });
  const statuses = [];
  const invoices = [file('发票1.pdf'), file('发票2.pdf')];
  const result = await preparePayment(context, {
    oaUrl, fields, invoices, attachments: [file('合同.pdf'), file('入库单.pdf'), ...invoices],
  }, (message, state) => statuses.push({ message, ...state }));
  const form = context.pages().find(page => page.url().includes('static4form/'));
  assert.equal(await form.locator('#requestname').inputValue(), '示例采购付款');
  assert.equal(await form.locator('#field6722').inputValue(), '原有订单');
  assert.equal(await form.locator('#field6735').inputValue(), '100.00');
  assert.equal(await form.locator('#field6744').inputValue(), '示例公司');
  assert.equal(await form.locator('#field6739').inputValue(), '42.00');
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
  assert.deepEqual(statuses.map(({ filesMayHaveBeenSent }) => filesMayHaveBeenSent), [false, false, true, true, true]);
  assert.deepEqual(result.attachmentNames, ['合同.pdf', '入库单.pdf', '发票1.pdf', '发票2.pdf']);
  assert.equal(result.scanStarted, true);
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
  assert.deepEqual(transferFlags, [false, false]);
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
  assert.equal(await frame.locator('input').evaluate(input => input.files.length), 0);
  assert.deepEqual(transferFlags, [false, false, false]);
});
