import { extname } from 'node:path';
import { completeInvoiceScan, resolveInvoiceLabel, validateExistingInvoices } from './invoice-picker.mjs';
import { lookupExpense } from './expense-history.mjs';
import { formatCents } from './payment-data.mjs';

const WORKFLOW = '对公付款申请流程';
const CATALOG_PATH = '/spa/workflow/static/index.html';
const CATALOG_HASH = '#/main/workflow/add?jumpTab=3';
const FORM_PATH = '/spa/workflow/static4form/index.html';
const CONTROL_TIMEOUT = 5000;
const SCANNER_ORIGIN = 'https://inc.mypiaojia.com';
const FIELD_LABELS = {
  title: '请求标题', order: '合同/订单号', contractAmount: '合同金额',
  payee: '收款单位', notes: '付款说明或合同条款',
  exchangeRate: '汇率',
};
const EXPENSE_FIELDS = [
  ['8294', 'department', '业务费用部门', /费用归属部门|业务费用部门/],
  ['8290', 'site', '站点', /站点/],
  ['8291', 'brand', '品牌名称', /品牌/],
  ['8292', 'shop', '店铺名称', /店铺/],
  ['8293', 'productLine', '产品线', /产品线/],
  ['9811', 'costDepartment', '费用承担部门', /费用归属部门|费用承担部门/],
  ['8295', 'subject', '费用科目', /费用类型|费用科目/],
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
  const openCatalog = () => catalog.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {
    throw new Error('无法打开公司 OA，请检查地址和网络连接。');
  });
  await openCatalog();
  const links = visible(catalog.locator(`a[title="${WORKFLOW}"]`));
  const signedIn = catalog.locator('body').filter({
    has: visible(catalog.getByPlaceholder('请输入关键词搜索', { exact: true })),
    hasNot: visible(catalog.locator('input[type="password"]')),
  });
  const missing = '未找到唯一的「对公付款申请流程」。请确认已在公司 OA 登录且有发起权限。';
  await links.or(signedIn).first().waitFor({ timeout: 300_000 }).catch(() => { throw new Error(missing); });
  // OA can drop the requested route after login and land on its portal instead.
  const landing = new URL(catalog.url());
  if (landing.origin !== origin) throw new Error('公司 OA 地址发生变化，请在 OA 检查。');
  if (['/', '/wui/index.html'].includes(landing.pathname) && !landing.hash.startsWith('#/main/workflow/') &&
      !await links.count() && await signedIn.isVisible()) await openCatalog();
  const link = await requireOne(links, missing, 30_000);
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
  for (let pass = 0; pass < 2 && !await content.first().isVisible(); pass++) {
    for (const name of ['流程图', '流程表单']) {
      await assertNewForm(page, origin);
      const tab = await requireOne(visible(page.getByRole('tab', { name, exact: true })), '没有找到 OA 流程表单标签。');
      await tab.click({ timeout: CONTROL_TIMEOUT });
    }
    await content.first().waitFor({ state: 'visible', timeout: 1800 }).catch(() => {});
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

async function applicantName(page) {
  const applicants = await visible(page.locator('td').filter({ hasText: /^\s*申请人\s*$/ })
    .locator('xpath=following-sibling::td[1]').locator('a')).allTextContents();
  return applicants.length === 1 ? applicants[0].trim() : '';
}

async function fillText(page, selector, value, key) {
  function equal(left, right) {
    if (key === 'contractAmount') return centsText(left) === centsText(right);
    if (key === 'exchangeRate') {
      const rate = text => text.replace(/^0+(?=\d)/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
      return rate(left) === rate(right);
    }
    if (key === 'bankAccount') return left.replace(/\s/g, '') === right;
    return left === right;
  }
  const input = await requireOne(visible(page.locator(selector)), '请在 OA 填写');
  const current = (await input.inputValue({ timeout: CONTROL_TIMEOUT })).trim();
  if (equal(current, value)) return false;
  if (current && !(key === 'title' && current === `${WORKFLOW}-${await applicantName(page)}`)) throw new Error('已有其他内容，原值已保留');
  if (!await input.isEditable({ timeout: CONTROL_TIMEOUT })) throw new Error('请在 OA 填写');
  await input.fill(value, { timeout: CONTROL_TIMEOUT });
  await input.blur({ timeout: CONTROL_TIMEOUT });
  if (!equal((await input.inputValue({ timeout: CONTROL_TIMEOUT })).trim(), value)) throw new Error('请核对 OA 显示值');
  return true;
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

// Limit searches and all confirmation actions to the opened lookup dialog.
async function queryLookup(dialog, value, detail = false) {
  const buttons = visible(dialog.getByRole('button', { name: /^\s*(?:搜\s*索|查\s*询)\s*$/ }));
  const boxes = visible(dialog.getByRole('textbox').or(dialog.getByRole('searchbox')));
  let input = boxes;
  if (detail && await boxes.count() > 1 && await dialog.getByRole('columnheader', { name: '费用归属部门', exact: true }).count() === 1) {
    input = boxes.first();
  } else if (await boxes.count() !== 1) return;
  await requireOne(input, '查询条件不唯一');
  await input.fill(value, { timeout: CONTROL_TIMEOUT });
  if (await buttons.count() === 1) await buttons.click({ timeout: CONTROL_TIMEOUT });
  else await input.press('Enter', { timeout: CONTROL_TIMEOUT });
}

// OA may wrap long names, show an ellipsis with a full title, or group digits.
const compactBank = value => value.normalize('NFKC').replace(/[\s\u200b\ufeff]+/gu, '');
function bankCell(scope, value) {
  const escaped = [...compactBank(value)].map(ch => {
    if (/\d/.test(ch)) return '[' + ch + String.fromCharCode(ch.charCodeAt(0) + 0xfee0) + ']';
    if (ch === '(' || ch === ')') return ch === '(' ? '[(（]' : '[)）]';
    return ch.replace(/[.*+?^${}|[\]\\]/g, '\\$&');
  });
  const gap = '[\\s\\u200b\\ufeff]*';
  const full = new RegExp('^' + gap + escaped.join(gap) + gap + '$');
  return visible(scope.getByText(full).or(scope.getByTitle(full)));
}

async function bankOption(dialog, name, code) {
  const controls = { timeout: CONTROL_TIMEOUT };
  const boxes = visible(dialog.getByRole('textbox').or(dialog.getByRole('searchbox')));
  const advanced = visible(dialog.getByText(/^\s*高\s*级\s*搜\s*索\s*$/));
  const submit = visible(dialog.getByRole('button', { name: /^\s*(?:搜\s*索|查\s*询)\s*$/ }));
  const key = code || name;
  if (code && (!/^\d{12}$/.test(code) || /^0+$/.test(code))) throw new Error('维度表收款银行行号无效');
  // A branch and its clearing centre may have different names for the same code.
  const rows = visible(dialog.getByRole('row').or(dialog.locator('tbody > tr, tr.ant-table-row')))
    .filter({ hasNot: dialog.page().locator('table') });
  const matches = rows.filter({ has: bankCell(dialog.page(), key) });
  const waitForMatch = async timeout => {
    const found = await matches.first().waitFor({ state: 'visible', timeout }).then(() => true, () => false);
    if (!found) return false;
    await visible(dialog.locator('.ant-spin-spinning, [aria-busy="true"]')).first()
      .waitFor({ state: 'hidden', ...controls });
    if (await matches.count() !== 1) throw new Error(code ? '银行行号未唯一命中，请核对查询结果' : '银行全名未唯一命中');
    return true;
  };
  // OA renders the dialog frame before mounting its search controls.
  await boxes.or(advanced).or(matches).first().waitFor({ state: 'visible', timeout: 10000 })
    .catch(() => { throw new Error('银行查询窗口未加载出查询条件'); });
  const target = bankCell(matches, key).first();
  const quick = await boxes.count() === 1 ? boxes.first() :
    visible(dialog.getByPlaceholder(/关键字|关键词|快速搜索|搜索内容/));
  if (code) {
    const label = visible(dialog.getByText(/^(?:收款)?(?:银行|开户行)?(?:联行号|行号)\s*[:：]?$/)
      .and(dialog.locator(':not(thead, thead *)')));
    const line = visible(label.locator('xpath=ancestor::*[count(.//input[not(@type="hidden")])=1][1]')
      .locator('input:not([type=hidden])').or(dialog.getByPlaceholder(/行号/)));
    if (!await line.count() && await advanced.count() === 1) {
      await advanced.click(controls);
      await line.first().waitFor({ state: 'visible', timeout: 2500 }).catch(() => {});
    }
    if (await line.count() === 1) {
      await line.fill(code, controls);
      if (await submit.count() === 1) await submit.click(controls);
      else await line.press('Enter', controls);
      if (await waitForMatch(5000)) return target;
      if (await line.isVisible()) await line.fill('', controls);
    }
  }
  if (await quick.count() === 1) {
    await quick.fill(key, controls);
    await quick.press('Enter', controls);
    if (await submit.count() === 1 && !await matches.count()) await submit.click(controls);
  }
  if (await waitForMatch(6500)) return target;
  throw new Error(code ? '未查到完整收款银行行号，请核对 OA 查询结果' : '未查到收款银行全名，请核对 OA 银行查询结果');
}

async function detailOption(dialog, value) {
  // A different shop may have “其他” as its Kingdee code. Only match the name column.
  const names = visible(dialog.locator('tbody tr > td:first-child').getByText(value, { exact: true })
    .or(dialog.locator('tbody tr > td:first-child').and(dialog.getByText(value, { exact: true }))));
  const option = await requireOne(names, '未找到唯一同名费用选项');
  const columns = await dialog.getByRole('columnheader').allInnerTexts();
  const enabled = columns.findIndex(label => label.trim() === '是否启用');
  if (enabled >= 0) {
    const cells = await option.locator('xpath=ancestor-or-self::tr[1]').locator('td').allInnerTexts();
    if (cells[enabled]?.trim() !== '是') throw new Error('费用选项未启用或状态不明');
  }
  return option;
}

const lookupSelection = '.ant-select-selection__choice__content, .ant-select-selection-item, .ant-select-selection-selected-value';

async function selectedNames(scope) {
  return visible(scope.locator(lookupSelection)).evaluateAll(nodes => nodes
    .filter(node => !nodes.some(child => child !== node && node.contains(child))).map(node => {
      const text = node.innerText.trim();
      const title = node.closest('[title]')?.title?.trim();
      const prefix = text.replace(/(?:…+|\.{3})$/, '');
      return prefix !== text && prefix && title?.startsWith(prefix) ? title : text;
    }).filter(Boolean));
}

// Only show the diagnostic on the local assistant, never in terminal logs.
function bankMismatch(names, codes) {
  const displayed = names.map(n => compactBank(n).replace(/\d{5,}/g, '***').slice(0, 48)).join('、');
  const tails = [...new Set(codes.filter(c => /^\d{12}$/.test(c)).map(c => c.slice(-4)))];
  const suffix = tails.length ? '行号尾号 ' + tails.join('、') : '未读到完整行号';
  return new Error('OA 收款银行不一致。实际显示「' + (displayed || '空白') + '」，' + suffix + '。请与维度表核对。');
}

async function chooseLookup(page, field, dialogName, value, bankCode = '') {
  const scope = page.locator(`[data-fieldmark="${field}"]`);
  const bank = field === 'field10980';
  const current = await selectedNames(scope);
  if (current.length) {
    const same = bank ? compactBank(current[0]) === compactBank(value) : current[0] === value;
    if (bank && bankCode && current.length === 1) {
      const { codes } = await bankLine(page);
      if (codes.length && codes.every(code => code === bankCode)) return;
    }
    if (current.length !== 1 || !same) throw new Error('已有其他内容，原值已保留');
    if (!bank || !bankCode) return;
    // Requery a preselected name with no routing number before filling anything.
  }

  const button = await requireOne(visible(scope.getByRole('button')), '未找到查询入口，请在 OA 选择');
  await button.click({ timeout: CONTROL_TIMEOUT });
  const dialog = await requireOne(visible(page.getByRole('dialog', { name: dialogName })), '未看到对应查询窗口');
  try {
    const exactName = dialog.getByText(value, { exact: true });
    let options = visible(dialog.locator('.wea-url').and(exactName));
    if (field.includes('_')) {
      await queryLookup(dialog, value, true);
      options = await detailOption(dialog, value);
    } else if (bank) {
      options = await bankOption(dialog, value, bankCode);
    } else if (!await options.count() && await visible(dialog.getByRole('textbox')).count() === 1) {
      await queryLookup(dialog, value);
    }
    const option = await requireOne(options, '未找到唯一的对应选项，请在 OA 核对');
    if (bank && bankCode) {
      await option.dblclick({ timeout: CONTROL_TIMEOUT })
        .catch(() => { throw new Error('未能双击选中对应行号的银行'); });
      await dialog.waitFor({ state: 'hidden', timeout: CONTROL_TIMEOUT })
        .catch(() => { throw new Error('双击行号后银行查询窗口仍未关闭'); });
    } else {
      await option.click({ timeout: CONTROL_TIMEOUT });
      await dialog.waitFor({ state: 'hidden', timeout: CONTROL_TIMEOUT });
    }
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
  if (bank) return; // Bank selection and its linked code can arrive after the dialog closes.
  const chosen = await selectedNames(scope);
  if (chosen.length !== 1 || chosen[0] !== value) throw new Error('请核对 OA 已选项目');
}

const accountSelector = 'input#field6746:not([type=hidden])';

async function bankLine(page) {
  let line = page.locator('[data-fieldmark="field10971"]');
  if (!await line.count()) line = page.locator('#field10971:not([type=hidden])');
  if (!await line.count()) {
    line = page.locator('td').filter({ hasText: /^\s*(?:收款银行行号|开户行行号|收款银行联行号)\s*[:：]?\s*$/ })
      .locator('xpath=following-sibling::td[1]');
  }
  const input = visible(line.locator('input:not([type=hidden]), textarea').or(line.and(page.locator('input, textarea'))));
  const values = await visible(line).evaluateAll(nodes => nodes.map(node => node.innerText || ''));
  values.push(...await input.evaluateAll(nodes => nodes.map(node => node.value)));
  const codes = values.map(compactBank).filter(value => /[0-9]/.test(value));
  return { input, codes };
}

async function checkBank(page, origin, fields, { fill = false } = {}) {
  const { bankCode, bankAccount, payee, bankName = '' } = fields;
  const bank = page.locator('[data-fieldmark="field10980"]');
  const account = visible(page.locator(accountSelector));
  const started = Date.now();
  let wroteCode = false;
  let wroteAccount = false;
  let readySince = 0;
  let missing = '';
  do {
    await assertNewForm(page, origin);
    if ((await page.locator('input#field6744').inputValue({ timeout: CONTROL_TIMEOUT })).trim() !== payee) {
      throw new Error('OA 收款单位已变更，请核对。');
    }
    const names = await selectedNames(bank);
    const { input, codes } = await bankLine(page);
    const name = compactBank(names[0] || '');
    const sameName = name && name === compactBank(bankName);
    const named = names.length === 1 && /\p{L}/u.test(name) && !/^(请选择|加载中|未选择|暂无|待定|无|null|N\/A)[.…]*$/i.test(name);
    if ((names.length && (!named || (!bankCode && !sameName))) ||
        (bankCode && codes.some(code => code !== bankCode))) {
      // During linkage the control can momentarily show the routing number instead of the name.
      if (Date.now() - started >= 1500) throw bankMismatch(names, codes);
      readySince = 0;
      await page.waitForTimeout(100);
      continue;
    }
    const current = compactBank(await account.inputValue({ timeout: CONTROL_TIMEOUT }));
    if (current && current !== bankAccount) throw new Error('收款账号已有其他内容，原值已保留。');
    missing = !named ? '收款银行名称' : bankCode && !codes.length ? '收款银行行号' : !current ? '收款账号' : '';
    if (!missing) {
      // A blur can trigger another OA render that clears an apparently completed field.
      if (!fill || (readySince && Date.now() - readySince >= 300)) return names[0];
      readySince ||= Date.now();
    } else {
      readySince = 0;
      if (fill && missing === '收款账号' && !wroteAccount) {
        await fillText(page, accountSelector, bankAccount, 'bankAccount');
        wroteAccount = true;
      } else if (fill && missing === '收款银行行号' && sameName && !wroteCode && Date.now() - started >= 500 &&
          await input.count() === 1 && await input.isEditable({ timeout: CONTROL_TIMEOUT })) {
        // Different names require OA's own linked code. Never overwrite an existing value.
        if (!(await input.inputValue({ timeout: CONTROL_TIMEOUT })).trim()) {
          await input.fill(bankCode, { timeout: CONTROL_TIMEOUT });
          await input.blur({ timeout: CONTROL_TIMEOUT });
          wroteCode = true;
        }
      }
    }
    await page.waitForTimeout(100);
  } while (Date.now() - started < CONTROL_TIMEOUT);
  throw new Error('OA ' + (missing || '银行信息') + '未稳定回填，请核对。');
}

async function fillBank(page, origin, fields) {
  const input = await requireOne(visible(page.locator(accountSelector)), '请在 OA 核对收款账号控件。');
  const existing = compactBank(await input.inputValue({ timeout: CONTROL_TIMEOUT }));
  if (existing && existing !== fields.bankAccount) throw new Error('收款账号已有其他内容，原值已保留。');
  if (fields.bankCode && (await bankLine(page)).codes.some(code => code !== fields.bankCode)) {
    throw new Error('OA 收款银行行号已有其他内容，原值已保留。');
  }
  await chooseLookup(page, 'field10980', /银行|开户行|联行|支行/, fields.bankName || '', fields.bankCode);
  await checkBank(page, origin, fields, { fill: true });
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

async function fillFields(page, origin, fields, hasInvoices, progress) {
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
  if (fields.exchangeRate) {
    if (filled.includes('币种')) {
      await tryFill('汇率', () => fillText(page, 'input#field6738:not([type=hidden])', fields.exchangeRate, 'exchangeRate'));
    } else manual.push('汇率：先核对币种再填写');
  }
  if (fields.bankName || fields.bankCode || fields.bankAccount) {
    progress(fields.bankCode ? '正在按行号查询并双击选行，填写并回读收款银行名称、收款账号和收款银行行号。'
      : '正在按全名查询并回读收款银行名称和收款账号。');
    if (!filled.includes('收款单位') || !(fields.bankCode || fields.bankName) || !fields.bankAccount) {
      throw new Error('未确认收款单位或银行信息，已暂停上传。请在 OA 核对。');
    }
    try {
      await assertNewForm(page, origin);
      await fillBank(page, origin, fields);
      filled.push('收款银行名称', '收款账号');
      if (fields.bankCode) {
        filled.push('收款银行行号');
        progress('已采用 OA 返回的收款银行名称，收款账号和收款银行行号已回读核对。');
      } else {
        manual.push('维度表未提供有效行号，请核对收款银行行号');
        progress('收款银行名称和账号已核对，维度表缺少有效行号，请在 OA 核对。');
      }
    } catch (error) {
      const reason = error.message.split('\n')[0];
      const mismatch = reason.startsWith('OA 收款银行不一致。');
      progress(mismatch ? '银行信息与维度表未匹配，已暂停上传，请查看助手中的银行名称和行号尾号。'
        : reason.includes('行号') ? '收款银行行号未核验，已暂停上传，请核对 OA 和维度表。' : '收款银行或账号未核验，已暂停上传。');
      throw new Error(`银行信息未核验，已暂停上传。${mismatch || reason.length < 35 ? reason : '请在 OA 核对收款银行和账号。'}`);
    }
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
    beforeSend(names.length + 1);
    await input.setInputFiles(file, { timeout: CONTROL_TIMEOUT }).catch(() => { throw new Error(message); });
    await requireOne(attachmentLink(file.name), message, 30000);
    names.push(file.name);
  }
  return names;
}

async function startInvoiceScan(page, origin, invoices, invoiceDetails, payee, beforeSend, progress, existingInvoicesOnly) {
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
  const checkPicker = async () => {
    await assertNewForm(page, origin);
    assertScanner();
    if (frame.isDetached() || !await frameElement.isVisible()) throw new Error('无法确认票夹窗口，请在 OA 核对。');
  };
  async function upload(missing) {
    if (existingInvoicesOnly) {
      throw new Error('本次只引用票夹已有发票，未查到可核验的对应发票。未重新录入，请保留当前表单核对。');
    }
    await checkPicker();
    await entry.click({ timeout: CONTROL_TIMEOUT });
    const input = frame.locator('input[type="file"][multiple]');
    await input.first().waitFor({ state: 'attached', timeout: CONTROL_TIMEOUT }).catch(() => { throw new Error('发票录入窗口未显示文件入口。'); });
    if (await input.count() !== 1) throw new Error('没有找到唯一的发票录入入口。');
    await checkPicker();
    beforeSend(missing.length);
    await input.setInputFiles(missing, { timeout: CONTROL_TIMEOUT }).catch(() => {
      throw new Error('未确认发票文件录入结果，请在当前 OA 窗口检查。');
    });
    const begin = await requireOne(visible(frame.getByText('开始识别', { exact: true })), '没有找到唯一的「开始识别」操作。');
    await checkPicker();
    await begin.click({ timeout: CONTROL_TIMEOUT }).catch(() => {
      throw new Error('未确认发票是否开始识别，请在当前 OA 窗口检查。');
    });
  }
  return completeInvoiceScan({ page, frame, invoices, invoiceDetails, existingInvoicesOnly, payee, progress, upload, checkPicker,
    checkForm: () => assertNewForm(page, origin) });
}

async function invoiceRows(page, expected) {
  const cells = await visible(page.locator('[data-fieldmark^="field10270_"]')).evaluateAll(nodes =>
    nodes.map(node => {
      const label = node.querySelector('.ant-select-selection__choice__content') || node;
      return { id: node.dataset.fieldmark.split('_')[1], text: label.innerText, title: label.title };
    }));
  const rows = cells.map(({ id, text, title }) => ({ id, number: resolveInvoiceLabel(text, title) })).filter(row => row.number);
  if (rows.length !== expected.size || new Set(rows.map(row => row.number)).size !== rows.length ||
      new Set(rows.map(row => row.id)).size !== rows.length ||
      rows.some(row => !/^\d+$/.test(row.id) || !expected.has(row.number))) {
    throw new Error('OA 发票行已变化，已停止填写，请核对当前表单。');
  }
  return rows;
}

async function expenseDifference(page, id, values, allowBlank = false) {
  for (const [code, key, label] of EXPENSE_FIELDS) {
    if (!values[key]) continue;
    const names = await selectedNames(page.locator(`[data-fieldmark="field${code}_${id}"]`));
    if (!names.length && allowBlank) continue;
    if (names.length !== 1 || names[0] !== values[key]) return label;
  }
}

async function fillExpenseRow(page, origin, expected, { id, number }, values) {
  const verifyRow = async () => {
    await assertNewForm(page, origin);
    if (!(await invoiceRows(page, expected)).some(row => row.number === number && row.id === id)) {
      throw new Error('发票对应行变化，已暂停填写费用。');
    }
  };
  // Selecting the business department can also replace the cost department.
  // Check the whole row before the first selection, then verify after OA linkage.
  const conflict = await expenseDifference(page, id, values, true);
  if (conflict) return conflict + '已有其他内容，已保留原值，请复核该行费用归属';
  for (const [code, key, label, dialog] of EXPENSE_FIELDS) {
    if (!values[key]) continue;
    await verifyRow();
    try {
      await chooseLookup(page, 'field' + code + '_' + id, dialog, values[key]);
    } catch {
      return label + '未核实，请复核该行费用归属';
    }
  }
}

async function fillDetails(page, origin, fields, expected, payable, filled, manual, findExpense, progress) {
  await assertNewForm(page, origin);
  const rows = await invoiceRows(page, expected);
  const payeeIsCurrent = async () => fields.payee && filled.includes('收款单位') &&
    (await page.locator('input#field6744').inputValue({ timeout: CONTROL_TIMEOUT })).trim() === fields.payee;
  let ap;
  if (payable?.number && rows.length === 1 && await payeeIsCurrent()) {
    const selector = '[data-fieldmark="field8727_' + rows[0].id + '"] input:not([type=hidden])';
    try {
      const written = await fillText(page, selector, payable.number, 'payable');
      ap = { selector, written };
    } catch {
      manual.push('应付单号未能回填，已保留原值，请核对助手中的编号');
    }
  } else manual.push(payable?.number ? '应付单号无法确认对应行，请在 OA 核对' : payable?.reason || '在发票明细填写应付单号');

  const expenses = [];
  const companies = await selectedNames(page.locator('[data-fieldmark="field6720"]'));
  if (fields.company && filled.includes('业务所属公司') && companies.length === 1 && companies[0] === fields.company && await payeeIsCurrent() &&
      await visible(page.locator('[data-fieldmark^="field8294_"]')).count()) {
    const history = await findExpense({ applicant: await applicantName(page), company: fields.company, payee: fields.payee });
    if (!history.values?.subject) manual.push(history.reason);
    if (history.values) {
      const count = history.values.subject ? 7 : 6;
      progress('正在逐行填写并核对费用归属，每行 ' + count + ' 项。');
      for (const row of rows) {
        const issue = await fillExpenseRow(page, origin, expected, row, history.values);
        expenses.push({ row, values: history.values, issue, count });
      }
    }
  } else manual.push('请在 OA 核对费用归属');

  // OA can change AP when the subject is selected, or reset a cost field on AP blur.
  // Only restore a value we actually wrote, once, on the same invoice and payee.
  const verifyRows = async () => {
    await assertNewForm(page, origin);
    const current = await invoiceRows(page, expected);
    if (rows.some(row => !current.some(cell => cell.id === row.id && cell.number === row.number))) {
      throw new Error('OA 发票对应行变化，请在当前表单核对。');
    }
  };
  if (ap || expenses.length) await page.waitForTimeout(300);
  await verifyRows();
  if (ap) {
    const input = visible(page.locator(ap.selector));
    const read = async () => await input.count() === 1 ? (await input.inputValue({ timeout: CONTROL_TIMEOUT })).trim() : null;
    if (ap.written && await read() === '' && await payeeIsCurrent()) {
      await fillText(page, ap.selector, payable.number, 'payable').catch(() => {});
      await page.waitForTimeout(300);
      await verifyRows();
    }
    if (await payeeIsCurrent() && await read() === payable.number) filled.push('应付单号');
    else manual.push('应付单号联动后回读不符，请核对助手中的编号及收款单位');
  }
  for (const { row, values, issue, count } of expenses) {
    const prefix = '发票尾号' + row.number.slice(-5) + '的';
    const missing = !issue && await expenseDifference(page, row.id, values);
    if (issue || missing) manual.push(prefix + (issue || missing + '联动后回读不符，请复核该行费用归属'));
    else filled.push(prefix + (values.subject
      ? '费用归属（' + values.subject + '）' : '部门、站点、品牌、店铺和产品线（6 项）'));
    progress(issue || missing ? '该行费用归属未全部核验，请查看助手提示。' : '该行费用归属已回读核对 ' + count + ' 项。');
  }
  const total = [...expected.values()].reduce((sum, amount) => sum + amount, 0);
  const target = fields.paymentAmount || formatCents(total);
  const paid = visible(page.locator('[data-fieldmark="field6739"]'));
  if (await paid.count() === 1 && centsText(await paid.innerText()) === centsText(target)) filled.push('付款金额已核对');
  else manual.push('OA 付款金额与核对金额不一致或未显示，请核实');
  for (const { id, number } of rows) {
    const amount = visible(page.locator('[data-fieldmark="field8296_' + id + '"] input:not([type=hidden])'));
    if (await amount.count() !== 1 || centsText(await amount.inputValue()) !== formatCents(expected.get(number))) {
      manual.push('请核对发票尾号' + number.slice(-5) + '的本次分摊金额');
    }
  }
}

// Observe only this form after filling. Saving a draft also assigns a request
// ID, so neither a URL change nor a closed tab is a successful submission.
async function watchSubmission(page, report) {
  const form = page.url();
  let state = 'review';
  const messages = {
    pending: '检测到手动点击提交，正在等待 OA 回执。',
    success: '提交成功，已收到本单 OA 提交成功回执。',
    failure: '提交失败，请查看 OA 提示。助手不会自动重试。',
    unknown: '本单提交结果未能确认，请在 OA「我的请求」核对，勿重复提交。',
  };
  function finish() {
    page.off('framenavigated', navigated);
    page.off('close', finish);
    if (state === 'review') report('表单已关闭或切换，未检测到手动提交。');
    if (state === 'pending') report(messages.unknown);
    state = 'closed';
  }
  function navigated(frame) {
    if (frame === page.mainFrame()) finish();
  }
  await page.exposeBinding('__paymentSubmission', ({ frame }, event) => {
    if (state === 'closed' || frame !== page.mainFrame() || page.url() !== form || typeof event !== 'string' ||
        !Object.hasOwn(messages, event) || (event !== 'pending' && state !== 'pending')) return;
    state = event;
    report(messages[event]);
    if (state === 'success') finish();
  });
  await page.evaluate(url => {
    const notices = () => [...document.querySelectorAll(
      '.ant-message-notice-content,.ant-message-custom-content,.ant-message-success,.ant-message-error,.ant-notification-notice-message,' +
      '.ant-notification-notice-description,.ant-modal-confirm-title,.ant-modal-confirm-content,[role="alert"],[role="status"]'
    )].filter(el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
    const text = el => (el.innerText || '').replace(/\s+/gu, '');
    let timer;
    let observer;
    function stop() {
      clearTimeout(timer);
      observer?.disconnect();
    }
    function emit(state) {
      if (location.href === url) void window.__paymentSubmission(state).catch(() => {});
    }
    function clicked(event) {
      if (!event.isTrusted || location.href !== url) return;
      const button = event.target.closest('button,[role="button"],input[type="submit"],a');
      if (!button || (button.matches('input') ? button.value : text(button)) !== '提交') return;
      stop();
      const before = new Map(notices().map(el => [el, text(el)]));
      emit('pending');
      observer = new MutationObserver(() => {
        const fresh = notices().map(el => before.get(el) === text(el) ? '' : text(el));
        const ok = fresh.some(s => /^(?:流程|请求|申请|对公付款申请流程)?提交成功[!！。]?$/.test(s));
        const failed = fresh.some(s => /^(?:流程|请求|申请|对公付款申请流程)?提交失败(?:$|[!！。，,：:])/.test(s));
        if (!ok && !failed) return;
        stop();
        if (ok && !failed) document.removeEventListener('click', clicked, true);
        emit(ok && failed ? 'unknown' : ok ? 'success' : 'failure');
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      timer = setTimeout(() => { stop(); emit('unknown'); }, 60000);
    }
    document.addEventListener('click', clicked, true);
  }, form);
  page.on('framenavigated', navigated);
  page.once('close', finish);
}

export async function preparePayment(context, { oaUrl, fields, invoices, invoiceDetails = [], attachments, payable, onSubmission, existingInvoicesOnly = false },
    onProgress = () => {}, findExpense = lookupExpense) {
  const url = new URL(oaUrl);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('请填写有效的公司 OA 地址。');
  validateFiles(invoices, attachments);
  if (existingInvoicesOnly) validateExistingInvoices(invoices, invoiceDetails);
  const compact = value => value?.normalize('NFKC').replace(/\s+/gu, '');
  if (invoiceDetails.some(i => i?.seller && compact(i.seller) !== compact(fields.payee) ||
      i?.buyer && fields.company && compact(i.buyer) !== compact(fields.company))) {
    throw new Error('发票购销方与申请公司或收款单位不一致，已暂停上传。');
  }
  let filesMayHaveBeenSent = false;
  const progress = message => onProgress(message, { filesMayHaveBeenSent });
  const beforeSend = message => {
    filesMayHaveBeenSent = true;
    progress(message);
  };
  progress('正在打开对公付款申请流程。若出现登录页，请在 5 分钟内登录 OA，登录后自动继续。');
  const page = await openPaymentForm(context, url.origin);
  progress('正在填写已核验的 OA 字段。');
  const { filled, manual } = await fillFields(page, url.origin, fields, invoices.length > 0, progress);
  if (!filled.includes('费用类型')) throw new Error('费用类型未确认为「货品采购付款」，请在当前 OA 表单核对。');
  const attachmentNames = await uploadAttachments(page, url.origin, attachments,
    index => beforeSend(`正在上传普通附件 ${index}/${attachments.length}。`));
  if (attachmentNames.length) progress(`已在 OA 核对 ${attachmentNames.length} 份普通附件。`);
  let imported = 0;
  const invoiceReceipts = [];
  if (invoices.length) {
    progress(existingInvoicesOnly ? '正在查找票夹已有发票，本次只引用，查不到即暂停。' : '正在打开 OA 发票扫描窗口。');
    const expected = await startInvoiceScan(page, url.origin, invoices, invoiceDetails, fields.payee,
      count => {
        imported = count;
        beforeSend(`正在将缺少的 ${count} 张发票交给 OA 发票扫描识别。`);
      }, progress, existingInvoicesOnly);
    invoiceReceipts.push(`新录入 ${imported} 张，引用已有 ${expected.size - imported} 张`);
    for (const [number, amount] of expected) invoiceReceipts.push(`尾号 ${number.slice(-5)}，${formatCents(amount)} 元`);
    filled.push('发票扫描与勾选');
    progress('正在核对应付单号、费用归属和分摊金额。');
    await fillDetails(page, url.origin, fields, expected, payable, filled, manual, findExpense, progress);
  }
  await assertNewForm(page, url.origin);
  const selectedBankName = filled.includes('收款银行名称') ? await checkBank(page, url.origin, fields) : '';
  manual.push('核对收款信息、分摊金额和附件');
  // Return to the first visible column without touching any OA action button.
  await page.locator('.wf-req-form-scroll, .excelDetailContent').evaluateAll(nodes =>
    nodes.forEach(node => node.scrollTo(0, 0)));
  await page.bringToFront();
  if (onSubmission) {
    await watchSubmission(page, onSubmission).catch(() => onSubmission('无法监听提交回执，请在 OA 核对最终结果。'));
  }
  return {
    filled, manual, selectedBankName, attachmentNames, scanStarted: invoices.length > 0,
    scanVerified: invoices.length > 0, invoiceCount: invoices.length, invoiceReceipts,
    message: `已停在 OA 页面，未保存、未提交。已核对 ${invoices.length} 张发票，请复核下列内容。`,
  };
}
