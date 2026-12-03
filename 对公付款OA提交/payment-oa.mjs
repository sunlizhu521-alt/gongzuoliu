import { extname } from 'node:path';

const WORKFLOW = '对公付款申请流程';
const CATALOG_PATH = '/spa/workflow/static/index.html';
const CATALOG_HASH = '#/main/workflow/add?jumpTab=3';
const FORM_PATH = '/spa/workflow/static4form/index.html';
const CONTROL_TIMEOUT = 5000;
const SCANNER_ORIGIN = 'https://inc.mypiaojia.com';
const FIELD_LABELS = {
  title: '请求标题', order: '合同/订单号', contractAmount: '合同金额',
  payee: '收款单位', notes: '付款说明或合同条款',
};
const MANUAL_FIELDS = [
  '核对收款银行及账号、应付单、费用分摊和实际付款金额',
  '核对附件，确认后在 OA 保存或提交',
];
const INVOICE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.pdf', '.ofd', '.xml']);

function newFormUrl(url, origin) {
  const [route, query] = url.hash.slice(1).split('?');
  const params = new URLSearchParams(query);
  return url.origin === origin && url.pathname === FORM_PATH && route === '/main/workflow/req' &&
    params.get('iscreate') === '1' && params.get('workflowid') === '315' &&
    !/^[1-9]\d*$/.test(params.get('requestid') ?? '');
}

async function assertNewForm(page, origin) {
  if (!newFormUrl(new URL(page.url()), origin) || await page.title() !== `创建 - ${WORKFLOW}`) {
    throw new Error('当前页面不是已核验的新建对公付款申请表单，请在 OA 检查。');
  }
}

function visible(locator) {
  return locator.filter({ visible: true });
}

async function requireOne(locator, message, timeout = CONTROL_TIMEOUT) {
  await locator.first().waitFor({ state: 'visible', timeout }).catch(() => { throw new Error(message); });
  if (await locator.count() !== 1) throw new Error(message);
  return locator;
}

async function openPaymentForm(context, origin) {
  const url = new URL(`${CATALOG_PATH}${CATALOG_HASH}`, origin);
  const catalog = await context.newPage();
  await catalog.bringToFront();
  await catalog.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {
    throw new Error('无法打开公司 OA，请检查地址和网络连接。');
  });
  const link = await requireOne(visible(catalog.locator(`a[title="${WORKFLOW}"]`)),
    '未找到唯一的「对公付款申请流程」。请确认已在公司 OA 登录且有发起权限。', 180000);
  if (new URL(catalog.url()).origin !== origin) throw new Error('公司 OA 地址发生变化，请在 OA 检查。');
  const [page] = await Promise.all([
    catalog.waitForEvent('popup', { timeout: 12000 }),
    link.click({ timeout: CONTROL_TIMEOUT }),
  ]).catch(() => { throw new Error('未能打开对公付款申请表单，请检查 OA 页面。'); });
  await page.waitForURL(candidate => newFormUrl(candidate, origin), { timeout: 15000 }).catch(() => {
    throw new Error('对公付款申请窗口未进入已核验的新建流程。');
  });
  await page.waitForFunction(title => document.title === title, `创建 - ${WORKFLOW}`, { timeout: 15000 }).catch(() => {
    throw new Error('对公付款申请表单标题未能核验。');
  });
  await page.bringToFront();
  const content = visible(page.locator('.wf-req-form-content'));
  if (!await content.first().isVisible()) {
    for (const name of ['流程图', '流程表单']) {
      await assertNewForm(page, origin);
      const tab = await requireOne(visible(page.getByRole('tab', { name, exact: true })), '没有找到 OA 流程表单标签。');
      await tab.click({ timeout: CONTROL_TIMEOUT });
    }
  }
  await requireOne(content, 'OA 对公付款表单未显示。');
  return page;
}

function centsText(value) {
  const text = value.normalize('NFKC').trim();
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(text)) return text;
  const [whole, cents = ''] = text.replaceAll(',', '').split('.');
  return `${whole.replace(/^0+(?=\d)/, '')}.${cents.padEnd(2, '0')}`;
}

async function defaultTitle(page, current) {
  const applicants = await visible(page.locator('td').filter({ hasText: /^\s*申请人\s*$/ })
    .locator('xpath=following-sibling::td[1]').locator('a')).allTextContents();
  return applicants.length === 1 && current === `${WORKFLOW}-${applicants[0].trim()}`;
}

async function fillText(page, selector, value, key) {
  const equal = key === 'contractAmount'
    ? (left, right) => centsText(left) === centsText(right)
    : (left, right) => left === right;
  const input = await requireOne(visible(page.locator(selector)), '请在 OA 填写');
  const current = (await input.inputValue({ timeout: CONTROL_TIMEOUT })).trim();
  if (equal(current, value)) return;
  if (current && !(key === 'title' && await defaultTitle(page, current))) throw new Error('已有其他内容，原值已保留');
  if (!await input.isEditable({ timeout: CONTROL_TIMEOUT })) throw new Error('请在 OA 填写');
  await input.fill(value, { timeout: CONTROL_TIMEOUT });
  await input.blur({ timeout: CONTROL_TIMEOUT });
  if (!equal((await input.inputValue({ timeout: CONTROL_TIMEOUT })).trim(), value)) throw new Error('请核对 OA 显示值');
}

async function choose(page, field, value) {
  const control = await requireOne(visible(page.locator(`[data-fieldmark="${field}"]`)
    .getByRole('combobox')), '请在 OA 选择');
  const selected = () => visible(control.locator('.ant-select-selection-selected-value, .ant-select-selection-item'))
    .allTextContents().then(values => values.map(text => text.trim()).filter(Boolean));
  const current = await selected();
  if (current.length === 1 && current[0] === value) return;
  if (current.length) throw new Error('已有其他内容，原值已保留');
  await control.click({ timeout: CONTROL_TIMEOUT });
  const item = await requireOne(visible(page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden)')
    .getByRole('menuitem', { name: value, exact: true })), '未找到对应选项，请在 OA 核对');
  await item.click({ timeout: CONTROL_TIMEOUT });
  const chosen = await selected();
  if (chosen.length !== 1 || chosen[0] !== value) throw new Error('请核对 OA 已选项目');
}

async function chooseLookup(page, field, dialogName, value) {
  const scope = page.locator(`[data-fieldmark="${field}"]`);
  const selection = () => visible(scope.locator('.ant-select-selection__choice__content'))
    .allTextContents().then(values => values.map(text => text.trim()).filter(Boolean));
  const current = await selection();
  if (current.length === 1 && current[0] === value) return;
  if (current.length) throw new Error('已有其他内容，原值已保留');

  const button = await requireOne(visible(scope.getByRole('button')), '未找到查询入口，请在 OA 选择');
  await button.click({ timeout: CONTROL_TIMEOUT });
  const dialog = await requireOne(visible(page.getByRole('dialog', { name: dialogName })), '未看到对应查询窗口');
  try {
    const option = await requireOne(visible(dialog.locator('.wea-url').and(dialog.getByText(value, { exact: true }))),
      '未找到唯一的同名选项，请在 OA 核对');
    await option.click({ timeout: CONTROL_TIMEOUT });
    await dialog.waitFor({ state: 'hidden', timeout: CONTROL_TIMEOUT });
  } finally {
    if (await dialog.count() === 1) {
      const cancel = visible(dialog.getByRole('button', { name: /^\s*取\s*消\s*$/ }));
      const close = visible(dialog.locator('button.ant-modal-close'));
      if (await cancel.count() === 1) await cancel.click({ timeout: CONTROL_TIMEOUT });
      else if (await close.count() === 1) await close.click({ timeout: CONTROL_TIMEOUT });
      else await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden', timeout: CONTROL_TIMEOUT });
    }
  }
  const chosen = await selection();
  if (chosen.length !== 1 || chosen[0] !== value) throw new Error('请核对 OA 已选项目');
}

function canonicalDate(value) {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value.trim());
  if (!match) return '';
  const date = `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date ? '' : date;
}

async function chooseDate(page, date) {
  if (canonicalDate(date) !== date) throw new Error('请核对日期格式');
  const scope = page.locator('[data-fieldmark="field6733"]');
  const read = () => scope.locator('.wea-date-picker .text, input#field6733').evaluateAll(elements => elements
    .map(element => (element.tagName === 'INPUT' ? element.value : element.textContent).trim())
    .filter(value => value && !/^请选择(?:日期)?$/.test(value)));
  const current = await read();
  if (current.length && current.every(value => canonicalDate(value) === date)) return;
  if (current.length) throw new Error('已有其他内容，原值已保留');

  const picker = await requireOne(visible(scope.locator('.picker-icon')), '请在 OA 选择日期');
  const calendar = visible(page.locator('.ant-calendar'));
  await picker.click({ timeout: CONTROL_TIMEOUT });
  try {
    await requireOne(calendar, '未找到唯一的日期选择窗口');
    const dayTitle = date.split('-').map(Number).join('-');
    const day = visible(calendar.locator(`td:is([title="${date}"], [title="${dayTitle}"]) .ant-calendar-date`));
    for (let steps = 0; await day.count() === 0 && steps < 12; steps++) {
      const dates = await calendar.locator('td[title]:has(.ant-calendar-date)').evaluateAll(cells => cells.map(cell => cell.title));
      const visibleDates = dates.map(canonicalDate).filter(Boolean).sort();
      const direction = date < visibleDates[0] ? 'prev' : date > visibleDates.at(-1) ? 'next' : '';
      if (!direction) break;
      const month = await requireOne(visible(calendar.locator(`.ant-calendar-${direction}-month-btn`)), '无法切换日期月份');
      await month.click({ timeout: CONTROL_TIMEOUT });
    }
    await (await requireOne(day, '未找到唯一的指定日期')).click({ timeout: CONTROL_TIMEOUT });
  } finally {
    if (await calendar.count() === 1) await page.keyboard.press('Escape');
  }
  const chosen = await read();
  if (!chosen.length || !chosen.every(value => canonicalDate(value) === date)) throw new Error('请核对 OA 显示的日期');
}

async function fillFields(page, origin, fields, hasInvoices) {
  const filled = [];
  const manual = [];
  async function tryFill(label, action) {
    await assertNewForm(page, origin);
    try {
      await action();
      filled.push(label);
    } catch (error) {
      const reason = error.message.split('\n')[0];
      manual.push(`${label}：${reason.length < 35 ? reason : '请在 OA 核对'}`);
    }
  }

  const selectors = {
    title: 'input#requestname:not([type="hidden"])',
    order: 'input#field6722:not([type="hidden"])',
    contractAmount: 'input#field6735:not([type="hidden"])',
    payee: 'input#field6744:not([type="hidden"])',
    notes: 'textarea#field6747',
  };
  await tryFill('费用类型', () => choose(page, 'field8323', '货品采购付款'));
  if (hasInvoices) await tryFill('是否收到发票', () => choose(page, 'field6741', '是'));
  for (const [label, key, action] of [
    ['业务所属公司', 'company', value => chooseLookup(page, 'field6720', /公司\s*$/, value)],
    ['币种', 'currency', value => chooseLookup(page, 'field6736', /币种\s*$/, value)],
    ['是否为预付款', 'prepayment', value => {
      if (!['是', '否'].includes(value)) throw new Error('请核对“是”或“否”');
      return choose(page, 'field6734', value);
    }],
    ['要求付款日期', 'date', value => chooseDate(page, value)],
  ]) {
    const value = fields[key]?.trim();
    if (value) await tryFill(label, () => action(value));
    else manual.push(`${label}：请在 OA 填写`);
  }
  for (const [key, selector] of Object.entries(selectors)) {
    const value = fields[key]?.trim();
    if (value) await tryFill(FIELD_LABELS[key], () => fillText(page, selector, value, key));
  }
  return { filled, manual };
}

function validateFiles(invoices, attachments) {
  const validateGroup = files => {
    const names = new Map();
    for (const file of files) {
      const name = file?.name;
      if (typeof name !== 'string' || !name.trim() || /[<>:"/\\|?*\u0000-\u001f]/.test(name) ||
        typeof file.mimeType !== 'string' || !Buffer.isBuffer(file.buffer) || !file.buffer.length) {
        throw new Error('附件文件名或内容无效，请检查本次资料。');
      }
      const normalized = name.normalize('NFC').toLowerCase();
      if (names.has(normalized)) throw new Error(`本次资料有同名文件「${name}」，请先核对。`);
      names.set(normalized, file);
    }
    return names;
  };
  const invoiceNames = validateGroup(invoices);
  const ordinaryNames = validateGroup(attachments);
  for (const [key, invoice] of invoiceNames) {
    const ordinary = ordinaryNames.get(key);
    if (ordinary && (ordinary.name !== invoice.name || !ordinary.buffer.equals(invoice.buffer))) {
      throw new Error(`本次资料有同名文件「${invoice.name}」，请先核对。`);
    }
  }
  if (invoices.some(file => !INVOICE_EXTENSIONS.has(extname(file.name).toLowerCase()))) {
    throw new Error('发票扫描支持 PDF、OFD、XML、PNG、JPG 和 JPEG。请核对发票格式。');
  }
}

async function uploadAttachments(page, origin, attachments, beforeSend) {
  if (!attachments.length) return [];
  await assertNewForm(page, origin);
  const widget = await requireOne(visible(page.locator('[data-fieldmark="field6748"]')), '没有找到唯一的 OA 普通附件控件。');
  const input = widget.locator('input[type="file"]');
  const list = widget.locator('.wea-upload-list');
  if (await input.count() !== 1) throw new Error('没有找到唯一的 OA 普通附件上传入口。');
  const attachmentLink = name => {
    const anchors = list.locator('a');
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return visible(anchors.filter({ hasText: new RegExp(`^\\s*${escaped}\\s*$`) })
      .or(anchors.and(list.getByTitle(name, { exact: true }))));
  };
  for (const file of attachments) {
    const existing = visible(list.getByText(file.name, { exact: true }).or(attachmentLink(file.name)));
    if (await existing.count()) throw new Error(`OA 已有同名附件「${file.name}」。请核对该文件和其余附件。`);
  }
  const names = [];
  for (const file of attachments) {
    await assertNewForm(page, origin);
    const message = `未确认附件「${file.name}」上传结果，请在当前 OA 表单核对。`;
    if (!names.length) beforeSend();
    await input.setInputFiles(file, { timeout: CONTROL_TIMEOUT }).catch(() => { throw new Error(message); });
    await requireOne(attachmentLink(file.name), message, 30000);
    names.push(file.name);
  }
  return names;
}

async function startInvoiceScan(page, origin, invoices, beforeSend) {
  await assertNewForm(page, origin);
  const scan = await requireOne(visible(page.locator('#oTable0_locked').getByText('发票扫描', { exact: true })), '没有找到采购明细的「发票扫描」入口。');
  await scan.click({ timeout: CONTROL_TIMEOUT });
  const frameElement = await requireOne(visible(page.locator('iframe#myIframe')), '发票扫描窗口未打开。', 15000);
  const isTrusted = url => url.origin === SCANNER_ORIGIN && url.pathname.startsWith('/corpInvoice/');
  const addressError = '无法核验发票扫描窗口的地址，请在当前 OA 页面检查。';
  const frameSource = await frameElement.evaluate(element => element.src);
  if (!frameSource || !isTrusted(new URL(frameSource))) throw new Error(addressError);
  const handle = await frameElement.elementHandle({ timeout: CONTROL_TIMEOUT });
  const frame = await handle.contentFrame();
  await handle.dispose();
  if (!frame) throw new Error('发票扫描窗口未打开。');
  await frame.waitForURL(isTrusted, { timeout: 10000, waitUntil: 'domcontentloaded' }).catch(() => { throw new Error(addressError); });
  const assertScanner = () => {
    if (!isTrusted(new URL(frame.url()))) throw new Error(addressError);
  };
  const entry = await requireOne(visible(frame.getByText('发票录入', { exact: true })), '发票扫描窗口未显示「发票录入」。', 15000);
  assertScanner();
  await entry.click({ timeout: CONTROL_TIMEOUT });
  const input = frame.locator('input[type="file"][multiple]');
  await input.first().waitFor({ state: 'attached', timeout: CONTROL_TIMEOUT }).catch(() => { throw new Error('发票录入窗口未显示文件入口。'); });
  if (await input.count() !== 1) throw new Error('没有找到唯一的发票录入入口。');
  await assertNewForm(page, origin);
  assertScanner();
  beforeSend();
  await input.setInputFiles(invoices, { timeout: CONTROL_TIMEOUT }).catch(() => {
    throw new Error('未确认发票文件录入结果，请在当前 OA 窗口检查。');
  });
  const begin = await requireOne(visible(frame.getByText('开始识别', { exact: true })), '没有找到唯一的「开始识别」操作。');
  await assertNewForm(page, origin);
  assertScanner();
  await begin.click({ timeout: CONTROL_TIMEOUT }).catch(() => {
    throw new Error('未确认发票是否开始识别，请在当前 OA 窗口检查。');
  });
  const error = visible(frame.locator('.ant-message-error, .ant-notification-notice-error, [role="alert"]')
    .filter({ hasText: /失败|错误|异常|不支持/ }));
  if (await error.first().waitFor({ timeout: 1500 }).then(() => true, () => false)) {
    throw new Error('发票扫描窗口报告错误，请在当前 OA 窗口检查识别状态。');
  }
}

export async function preparePayment(context, { oaUrl, fields, invoices, attachments }, onProgress = () => {}) {
  const url = new URL(oaUrl);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('请填写有效的公司 OA 地址。');
  validateFiles(invoices, attachments);
  let filesMayHaveBeenSent = false;
  const progress = message => onProgress(message, { filesMayHaveBeenSent });
  const beforeSend = message => {
    filesMayHaveBeenSent = true;
    progress(message);
  };
  progress('正在打开对公付款申请流程。若出现登录页，请先登录 OA。');
  const page = await openPaymentForm(context, url.origin);
  progress('正在填写已核验的 OA 字段。');
  const { filled, manual } = await fillFields(page, url.origin, fields, invoices.length > 0);
  if (!filled.includes('费用类型')) throw new Error('费用类型未确认为「货品采购付款」，请在当前 OA 表单核对。');
  const attachmentNames = await uploadAttachments(page, url.origin, attachments,
    () => beforeSend('正在上传普通附件。'));
  if (invoices.length) {
    progress('正在打开 OA 发票扫描窗口。');
    await startInvoiceScan(page, url.origin, invoices, () => beforeSend('正在将发票交给 OA 发票扫描识别。'));
    manual.push('查看识别结果，选择本单发票，并逐条填写本次分摊金额和应付单单号');
  }
  manual.push(...MANUAL_FIELDS);
  await page.bringToFront();
  return {
    filled, manual, attachmentNames, scanStarted: invoices.length > 0,
    message: invoices.length ? '已启动 OA 发票识别。请在 OA 核对识别结果和付款表单。' : '已准备 OA 表单。请在 OA 核对付款资料。',
  };
}
