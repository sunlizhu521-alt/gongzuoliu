import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { approvePayment, fillPaymentOpinion, inspectPayment, paymentOpinion } from './approval.mjs';

const origin = 'https://oa-approval.example.invalid';
const requestId = '482';
const payment = { row: 2, number: 'DGFK-TEST-002', supplier: '示例供应商有限公司', amount: '1234.50' };
const allAttachments = ['示例发票.pdf', '示例入库单.pdf', '示例合同.pdf'];
let browser;

before(async () => {
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
});
after(() => browser?.close());

async function form(t, {
  number = payment.number,
  supplier = payment.supplier,
  amount = '1,234.50',
  currency = '人民币',
  files = allAttachments,
  opinion = '',
} = {}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  const field = (label, id, value) => `<tr><td>${label}</td><td><div data-fieldmark="${id}">${value}</div></td></tr>`;
  const file = name => `<a class="wea-field-link" href="#" title="${name}">${name}</a>`;
  await page.route(`${origin}/**`, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
    <!doctype html><title>对公付款申请流程-虚构场景</title>
    <style>[data-fieldmark] { min-height: 1em; }</style>
    <button id="approve" title="批准" type="button">批 准</button><output id="clicks">0</output>
    <button role="tab" aria-selected="true">流程表单</button>
    <section class="wf-req-form-content"><table>
      ${field('流程编号', 'field6714', number)}
      ${field('收款单位', 'field6744', supplier)}
      ${field('付款金额', 'field6739', amount)}
      ${field('币种', 'field6736', currency)}
      ${field('付款说明', 'field6747', '合同、发票、入库单请查看附件')}
      ${field('附件', 'field6748', files.map(file).join(''))}
    </table></section>
    <div class="wf-req-sign-input"><span class="sign-label">签字意见</span></div>
    <div id="cke_wea_rich_text_remark" hidden>
      <iframe class="cke_wysiwyg_frame" srcdoc='<body contenteditable="true"><p>${opinion || '<br>'}</p></body>'></iframe>
    </div>
    <script>
      document.querySelector('.wf-req-sign-input').onclick = () => {
        document.querySelector('#cke_wea_rich_text_remark').hidden = false;
      };
      document.querySelector('#approve').onclick = () => {
        const clicks = document.querySelector('#clicks');
        clicks.textContent = Number(clicks.textContent) + 1;
      };
    </script>` }));
  await page.goto(`${origin}/spa/workflow/static4form/index.html#/main/workflow/req?requestid=${requestId}`);
  return page;
}

function opinionBody(page) {
  return page.frameLocator('#cke_wea_rich_text_remark iframe.cke_wysiwyg_frame').locator('body');
}

test('使用北京时间跨日生成付款签字', () => {
  assert.equal(paymentOpinion(new Date('2026-12-03T15:59:59Z')), '2026-12-03 付款申请单签字');
  assert.equal(paymentOpinion(new Date('2026-12-03T16:00:00Z')), '2026-12-04 付款申请单签字');
});

test('待审批单三项附件齐全且付款信息相符，填写并批准一次', async t => {
  const page = await form(t);
  const result = await inspectPayment(page, origin, requestId, payment);
  assert.equal(result.matches, true);
  assert.deepEqual(result.issues, []);
  assert.equal(await opinionBody(page).isVisible(), false);
  const opinion = await fillPaymentOpinion(page, origin, requestId, payment);
  assert.match(opinion, /^\d{4}-\d{2}-\d{2} 付款申请单签字$/u);
  assert.equal((await opinionBody(page).innerText()).trim(), opinion);
  await approvePayment(page, origin, requestId, payment, opinion);
  assert.equal(await page.locator('#clicks').innerText(), '1');
});

for (const [label, values] of [
  ['供应商名称不一致', { supplier: '示例供应商有限公司分公司' }],
  ['付款金额相差一分', { amount: '1234.49' }],
  ['付款金额为空', { amount: '' }],
  ['付款金额为零', { amount: '0.00' }],
  ['币种不一致', { currency: '美元' }],
  ['流程编号不一致', { number: 'DGFK-TEST-003' }],
]) {
  test(`${label}时拦截签字和审批`, async t => {
    const page = await form(t, values);
    await assert.rejects(() => fillPaymentOpinion(page, origin, requestId, payment));
    await assert.rejects(() => approvePayment(page, origin, requestId, payment, paymentOpinion()));
    assert.equal(await opinionBody(page).isVisible(), false);
    assert.equal(await page.locator('#clicks').innerText(), '0');
  });
}

test('缺少入库单时只填写意见，再由用户判断', async t => {
  const page = await form(t, { files: ['示例发票.pdf', '示例合同.pdf'] });
  const result = await inspectPayment(page, origin, requestId, payment);
  assert.equal(result.matches, true);
  assert.match(result.issues.join(' '), /入库单/u);
  const opinion = await fillPaymentOpinion(page, origin, requestId, payment);
  assert.equal((await opinionBody(page).innerText()).trim(), opinion);
  await assert.rejects(() => approvePayment(page, origin, requestId, payment, opinion));
  assert.equal(await page.locator('#clicks').innerText(), '0');
});

test('缺件说明与混合文件名需要人工判断', async t => {
  const page = await form(t, { files: ['无发票说明.pdf', '示例合同.pdf', '发票入库单.pdf'] });
  const { issues } = await inspectPayment(page, origin, requestId, payment);
  assert.match(issues.join(' '), /发票、入库单/u);
  const opinion = await fillPaymentOpinion(page, origin, requestId, payment);
  await assert.rejects(() => approvePayment(page, origin, requestId, payment, opinion));
  assert.equal(await page.locator('#clicks').innerText(), '0');
});

test('保留不同的现有意见，拦截批准', async t => {
  const page = await form(t, { opinion: '人工意见待核实' });
  await assert.rejects(() => fillPaymentOpinion(page, origin, requestId, payment));
  assert.equal((await opinionBody(page).innerText()).trim(), '人工意见待核实');
  await assert.rejects(() => approvePayment(page, origin, requestId, payment, paymentOpinion()));
  assert.equal(await page.locator('#clicks').innerText(), '0');
});

test('签字后金额变动时重新核对并拦截批准', async t => {
  const page = await form(t);
  const opinion = await fillPaymentOpinion(page, origin, requestId, payment);
  await page.locator('[data-fieldmark="field6739"]').evaluate(field => { field.textContent = '1234.51'; });
  await assert.rejects(() => approvePayment(page, origin, requestId, payment, opinion));
  assert.equal(await page.locator('#clicks').innerText(), '0');
});
