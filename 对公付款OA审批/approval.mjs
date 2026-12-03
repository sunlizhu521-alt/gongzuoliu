import { isWorkflowPage } from '../下载备货&发货OA流程/oa-reader.mjs';
import { normalizeAmount } from './workbook.mjs';

const timeout = 8000;
const workflow = '对公付款申请流程';
const attachmentTypes = ['发票', '入库单', '合同'];
const signFrame = '#cke_wea_rich_text_remark iframe.cke_wysiwyg_frame:visible';

export function paymentOpinion(date = new Date()) {
  const today = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
  return `${today} 付款申请单签字`;
}

function assertRequest(page, origin, requestId) {
  if (isWorkflowPage(page.url(), origin)) {
    const params = new URLSearchParams(new URL(page.url()).hash.split('?')[1]);
    if (params.getAll('requestid').length === 1 && params.get('requestid') === String(requestId) &&
        !params.has('iscreate')) return;
  }
  throw new Error('当前窗口已离开此笔待办付款单。');
}

function visible(locator) {
  return locator.filter({ visible: true });
}

async function one(locator, message) {
  await locator.first().waitFor({ timeout }).catch(() => { throw new Error(message); });
  if (await locator.count() !== 1) throw new Error(message);
  return locator;
}

function approvalButton(page) {
  return visible(page.getByRole('button', { name: /^批\s*准$/u }).and(page.locator('button[title="批准"]')));
}

function attachmentCategory(name) {
  const types = attachmentTypes.filter(type => name.includes(type));
  if (types.length !== 1 || /(?:无|缺|未附|未提供|待补|无需)\s*(?:发票|入库单|合同|附件)|(?:发票|入库单|合同)\s*(?:缺失|未附|未提供|待补)/u.test(name)) return '';
  return types[0];
}

export async function inspectPayment(page, origin, requestId, payment) {
  assertRequest(page, origin, requestId);
  const tab = await one(visible(page.getByRole('tab', { name: '流程表单', exact: true })), '找不到唯一的 OA 流程表单。');
  if (await tab.getAttribute('aria-selected') !== 'true') await tab.click({ timeout });
  const form = await one(visible(page.locator('.wf-req-form-content')), '找不到唯一的 OA 表单内容。');
  const field = async (label, mark) => {
    const labelCell = form.locator('td').filter({ hasText: new RegExp(`^\\s*${label}\\s*$`, 'u') });
    const value = labelCell.locator('xpath=following-sibling::td[1]').locator(`[data-fieldmark="${mark}"]`);
    return one(visible(value), `找不到唯一的 OA 字段「${label}」。`);
  };
  const number = (await (await field('流程编号', 'field6714')).innerText({ timeout })).trim();
  assertRequest(page, origin, requestId);
  if (number !== payment.number || !(await page.title()).trim().startsWith(workflow)) {
    throw new Error('打开的表单流程类型或流程编号与待办记录不符。');
  }

  const [supplier, amountText, currency, attachments] = await Promise.all([
    field('收款单位', 'field6744').then(value => value.innerText({ timeout })).then(value => value.trim()),
    field('付款金额', 'field6739').then(value => value.innerText({ timeout })).then(value => value.trim()),
    field('币种', 'field6736').then(value => value.innerText({ timeout })).then(value => value.trim()),
    field('附件', 'field6748').then(value => visible(value.locator('a.wea-field-link[title]'))
      .evaluateAll(links => links.map(link => link.title.trim()).filter(Boolean))),
  ]);
  const issues = [];
  if (!supplier || supplier !== payment.supplier) issues.push(`供应商不一致（Excel「${payment.supplier}」，OA「${supplier || '空白'}」）`);
  const amount = normalizeAmount(amountText);
  if (!amount || amount !== payment.amount) issues.push(`付款金额不一致（Excel ${payment.amount}，OA ${amountText || '空白'}）`);
  if (currency !== '人民币') issues.push(`OA 币种需人工核对（${currency || '空白'}）`);
  const matches = issues.length === 0;
  const found = new Set(attachments.map(attachmentCategory));
  const missing = attachmentTypes.filter(type => !found.has(type));
  if (missing.length) issues.push(`附件文件名未能确认：${missing.join('、')}`);
  const approve = approvalButton(page);
  if (await approve.count() !== 1 || !await approve.isEnabled({ timeout })) issues.push('OA 未显示唯一可用的「批准」按钮');
  assertRequest(page, origin, requestId);
  return { matches, issues };
}

function opinionBody(page) {
  return page.frameLocator(signFrame).locator('body[contenteditable="true"]');
}

async function assertOpinion(body, opinion) {
  if ((await body.innerText({ timeout })).trim() !== opinion) throw new Error('OA 签字意见与本次签字内容不一致。');
}

export async function fillPaymentOpinion(page, origin, requestId, payment) {
  const { matches, issues } = await inspectPayment(page, origin, requestId, payment);
  if (!matches) throw new Error(issues.join('；'));
  const approve = await one(approvalButton(page), '没有找到当前待办的「批准」按钮。');
  if (!await approve.isEnabled({ timeout })) throw new Error('OA 当前待办的「批准」按钮不可用。');
  if (!await page.locator(signFrame).count()) {
    const entry = visible(page.locator('.wf-req-sign-input').filter({ has: page.getByText('签字意见', { exact: true }) }));
    await (await one(entry, '找不到唯一的 OA「签字意见」入口。')).click({ timeout });
  }
  await one(page.locator(signFrame), '找不到唯一的 OA 签字编辑器。');
  const body = await one(visible(opinionBody(page)), 'OA 签字编辑器不可用。');
  assertRequest(page, origin, requestId);
  const opinion = paymentOpinion();
  const current = (await body.innerText({ timeout })).trim();
  if (current !== opinion) {
    const hasContent = current || await body.locator('img, video, audio, iframe, object, table, a, input, [contenteditable="false"]').count();
    if (hasContent) throw new Error('OA 已有其他签字意见，请人工处理。');
    await body.fill(opinion, { timeout });
    await body.blur({ timeout });
  }
  await assertOpinion(body, opinion);
  return opinion;
}

export async function approvePayment(page, origin, requestId, payment, opinion) {
  const { issues } = await inspectPayment(page, origin, requestId, payment);
  if (issues.length) throw new Error(issues.join('；'));
  if (opinion !== paymentOpinion()) throw new Error('签字日期已变化，请人工核对。');
  await assertOpinion(opinionBody(page), opinion);
  const approve = await one(approvalButton(page), '没有找到唯一的「批准」按钮。');
  assertRequest(page, origin, requestId);
  await approve.click({ timeout });
}
