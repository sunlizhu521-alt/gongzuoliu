import { basename } from 'node:path';
import { REQUIRED_FIELDS, stockOaNumber } from './contract-input.mjs';
import { DraftNotAttemptedError } from './draft-receipts.mjs';

const TEXT_FIELDS = ['标题', '客户/供应商', '合计金额', '合同详情'];
const LOOKUP_FIELDS = ['我司合同签订主体', '办公地点', '币种', '印章名称', '关联采购备货流程', '相关流程'];
const FIELD_ORDER = [
  '我司合同签订主体', '办公地点', '客户/供应商', '合同类型', '合同性质', '账期',
  '采购合同账期', '无账期', '有账期', '预付款比例', '币种', '是否是内部交易合同',
  '合计金额', '合同详情', '印章名称', '关联采购备货流程', '相关流程', '标题',
];
const TIMEOUT = 4000;
const STOCK_TIMEOUT = 10000;
const STOCK_FIELD = '关联采购备货流程';
const verifiedStock = new WeakMap();

function exactText(text) {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*${escaped}\\s*$`);
}

function visible(locator) {
  return locator.filter({ visible: true });
}

export function isContractReviewUrl(candidate, oaUrl) {
  const url = new URL(candidate);
  const [route, query] = url.hash.slice(1).split('?');
  return url.origin === new URL(oaUrl).origin &&
    route === '/main/workflow/req' && new URLSearchParams(query).get('iscreate') === '1';
}

async function assertContractPage(page, oaUrl) {
  if (!isContractReviewUrl(page.url(), oaUrl) ||
      (await page.title()).trim() !== '创建 - 合同评审流程' ||
      await visible(page.getByRole('button', { name: /^提\s*交$/ })).count() !== 1) {
    throw new Error('请在配置的 OA 站点打开一张新的「合同评审流程」表单。');
  }
}

function fieldCell(page, name) {
  return visible(page.locator('td:not(:has(input, textarea, button, [role="combobox"]))')
    .filter({ hasText: exactText(name) })
    .locator('xpath=following-sibling::td[1]'));
}

function moneyKey(value) {
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(value)) return value;
  const [whole, cents = ''] = value.replaceAll(',', '').split('.');
  return `${whole.replace(/^0+(?=\d)/, '')}.${cents.padEnd(2, '0')}`;
}

function textInput(cell) {
  return visible(cell.locator('input:not([type]), input[type="text"], textarea'));
}

function textMatches(name, current, expected) {
  if (name === '合计金额') return moneyKey(current) === moneyKey(expected);
  if (name === '合同详情') return current.replace(/\r\n?/g, '\n') === expected.replace(/\r\n?/g, '\n');
  return current === expected;
}

function dropdownSelection(cell) {
  return cell.getByRole('combobox').locator('.ant-select-selection-selected-value');
}

async function lookupSelection(cell) {
  return (await cell.locator('a:visible').allTextContents()).map(text => text.trim()).filter(Boolean);
}

async function setText(page, cell, name, value) {
  const input = textInput(cell);
  const current = (await input.inputValue({ timeout: TIMEOUT })).trim();
  if (textMatches(name, current, value)) return;

  const applicants = name === '标题' ? await fieldCell(page, '申请人').locator('a:visible').allTextContents() : [];
  const isDefaultTitle = applicants.length === 1 && current === `合同评审流程-${applicants[0].trim()}`;
  if (current && !isDefaultTitle) throw new Error('已有其他内容，原值已保留');

  if (name === '标题') {
    // OA can retain its default title after fill(), so replace it using the native selection.
    await page.bringToFront();
    await input.press('ControlOrMeta+A', { timeout: TIMEOUT });
    await page.keyboard.insertText(value);
    await input.press('Tab', { timeout: TIMEOUT });
  } else {
    await input.fill(value, { timeout: TIMEOUT });
    await input.blur({ timeout: TIMEOUT });
  }
  if (!textMatches(name, (await input.inputValue({ timeout: TIMEOUT })).trim(), value)) {
    throw new Error('OA 显示值与申请资料不一致，请核对');
  }
}

async function setDropdown(page, cell, value) {
  const select = cell.getByRole('combobox');
  const selected = dropdownSelection(cell);
  const current = (await selected.allTextContents()).join('').trim();
  if (current === value) return;
  if (current) throw new Error('已有其他选项，原值已保留');

  await select.click({ timeout: TIMEOUT });
  try {
    const options = visible(page.locator('.ant-select-dropdown-menu-item'));
    await options.first().waitFor({ timeout: TIMEOUT });
    const matches = options.filter({ hasText: exactText(value) });
    if (await matches.count() !== 1) throw new Error('没有唯一的同名选项，请手动选择');
    await matches.click({ timeout: TIMEOUT });
    await selected.filter({ hasText: exactText(value) }).waitFor({ timeout: TIMEOUT });
  } catch (error) {
    await select.press('Escape', { timeout: TIMEOUT }).catch(() => {});
    throw error;
  }
}

async function setLookup(page, cell, value) {
  const chosen = cell.locator('a:visible');
  const current = await lookupSelection(cell);
  if (current.length === 1 && current[0] === value) return;
  if (current.length) throw new Error('已有其他选项，原值已保留');

  const modal = visible(page.locator('.ant-modal'));
  if (await modal.count()) throw new Error('请关闭前一个选择窗口再操作');
  await cell.getByRole('button').click({ timeout: TIMEOUT });
  try {
    await modal.waitFor({ timeout: TIMEOUT });
    const candidates = visible(modal.locator('tbody tr td'));
    await candidates.first().waitFor({ timeout: TIMEOUT });
    const matches = candidates.filter({ hasText: exactText(value) });
    const searchBox = visible(modal.locator('input[type="text"]'));
    const searchButton = visible(modal.locator('button.ant-btn-icon-only'));
    if (await matches.count() === 0 && await searchBox.count() === 1 && await searchButton.count() === 1) {
      await searchBox.fill(value, { timeout: TIMEOUT });
      await searchButton.click({ timeout: TIMEOUT });
      await matches.first().waitFor({ timeout: TIMEOUT }).catch(() => {});
    }
    if (await matches.count() !== 1) throw new Error('没有唯一的同名候选，请手动选择');
    await matches.click({ timeout: TIMEOUT });
    await chosen.filter({ hasText: exactText(value) }).waitFor({ timeout: TIMEOUT });
    await modal.waitFor({ state: 'hidden', timeout: TIMEOUT });
  } catch (error) {
    const cancel = modal.getByRole('button', { name: /^取\s*消$/ });
    if (await cancel.count() === 1) await cancel.click({ timeout: TIMEOUT }).catch(() => {});
    throw error;
  }
}

function stockSelection(cell) {
  return cell.evaluate(element => ({
    links: [...element.querySelectorAll('a')].filter(link => link.getClientRects().length)
      .map(link => [link.innerText.trim(), link.title, link.getAttribute('href'), link.getAttribute('onclick')]),
    values: [...element.querySelectorAll('input[type="hidden"]')].map(input => input.value.trim())
      .filter(value => value && !/^(?:0|null|\[\])$/u.test(value)),
  }));
}

function matchesStock(page, selection, number) {
  const proof = verifiedStock.get(page);
  return proof?.number === number && proof.selection === JSON.stringify(selection);
}

async function verifyStockDetail(page, link, selection, number) {
  const [requestId] = selection.values;
  if (selection.links.length !== 1 || selection.values.length !== 1) {
    throw new Error('OA 未回显唯一的备货关联');
  }

  const origin = new URL(page.url()).origin;
  const options = { timeout: STOCK_TIMEOUT };
  let details;
  try {
    [details] = await Promise.all([page.waitForEvent('popup', options), link.click(options)]);
    const isLinkedRequest = url => {
      const openedId = draftRequestId(url, origin);
      return Boolean(openedId) && (!/^[1-9]\d*$/u.test(requestId) || openedId === requestId);
    };
    await details.waitForURL(isLinkedRequest, { ...options, waitUntil: 'commit' });
    const field = fieldCell(details, '流程编号');
    const shown = (await field.innerText(options)).trim();
    if (!isLinkedRequest(details.url()) || stockOaNumber(shown) !== number) {
      throw new Error(`OA 关联详情的编号与 ${number} 不一致，请核对`);
    }
  } catch (error) {
    if (error.message.startsWith('OA ')) throw error;
    throw new Error('OA 没有打开可核对编号的原流程，请核对查阅权限', { cause: error });
  } finally {
    await details?.close().catch(() => {});
  }
}

async function verifyStockSelection(page, cell, selection, number) {
  const link = visible(cell.locator('.ant-select-selection__choice__content a'));
  await verifyStockDetail(page, link, selection, number);
  const verified = JSON.stringify(selection);
  if (JSON.stringify(await stockSelection(cell)) !== verified) throw new Error('OA 关联已变更，请重新核对');
  verifiedStock.set(page, { number, selection: verified });
}

async function setStockLookup(page, cell, number) {
  const current = await stockSelection(cell);
  if (matchesStock(page, current, number)) return;
  const link = visible(cell.locator('.ant-select-selection__choice__content a'));
  if (current.links.length || current.values.length) {
    await verifyStockSelection(page, cell, current, number);
    return;
  }

  const controls = { timeout: STOCK_TIMEOUT };
  const modal = visible(page.locator('.ant-modal'));
  if (await modal.count()) throw new Error('请关闭前一个选择窗口再操作');
  await cell.getByRole('button').click(controls);
  let selected;
  try {
    await modal.locator('button.wea-workflow-serch-condition').click(controls);
    const searchInput = visible(modal.locator('.wea-form-item:has(.wea-form-item-label[title="编号"]) input#requestmark'));
    await searchInput.fill(number, controls);
    if (await searchInput.inputValue(controls) !== number) throw new Error('OA 编号搜索框未接受完整编号');
    await visible(modal.getByRole('button', { name: /^搜\s*索$/u })).click(controls);
    await searchInput.waitFor({ state: 'hidden', ...controls });

    const resultCount = visible(modal.getByText(/^共\s*1\s*条$/u));
    await resultCount.waitFor(controls).catch(() => {
      throw new Error(`没有查到唯一的备货 OA 流程 ${number}，请核对编号与查阅权限`);
    });
    await visible(modal.locator('.ant-spin-spinning')).first().waitFor({ state: 'hidden', ...controls });
    const results = visible(modal.locator('.wea-crm-list-wrapper > li'));
    const right = visible(modal.locator('.sortable-list .item-wrap'));
    if (await resultCount.count() !== 1 || await results.count() !== 1 || await right.count()) {
      throw new Error('没有唯一的备货流程，或右侧已有其他关联，请在 OA 核对');
    }
    const title = (await results.locator('.item-top span').innerText(controls)).trim();
    await results.dblclick(controls);
    await right.locator('.item-top span').filter({ hasText: exactText(title) }).waitFor(controls);
    if (await right.count() !== 1) throw new Error('OA 右侧已选区域出现多条流程，请核对');

    const footer = modal.locator('.ant-modal-footer');
    await footer.getByRole('button', { name: /^确\s*[认定]\s*[(（]\s*1\s*[)）]$/u }).click(controls);
    await modal.waitFor({ state: 'hidden', ...controls });
    await link.filter({ hasText: exactText(title) }).waitFor(controls);
    selected = await stockSelection(cell);
    await verifyStockSelection(page, cell, selected, number);
  } catch (error) {
    const cancel = visible(modal.locator('.ant-modal-footer').getByRole('button', { name: /^取\s*消$/u }));
    if (await cancel.count() === 1) await cancel.click({ timeout: TIMEOUT }).catch(() => {});
    if (selected && selected.values.length === 1 && JSON.stringify(selected) === JSON.stringify(await stockSelection(cell))) {
      await link.hover({ timeout: TIMEOUT }).catch(() => {});
      const remove = visible(cell.locator('.ant-select-selection__choice__remove'));
      if (await remove.count() === 1) await remove.click({ timeout: TIMEOUT }).catch(() => {});
    }
    throw error;
  }
}

export async function fillContractReview(page, { oaUrl, fields }) {
  const filled = [];
  const manual = [];
  await assertContractPage(page, oaUrl);
  for (const name of FIELD_ORDER.filter(field => fields[field])) {
    await assertContractPage(page, oaUrl);
    try {
      const cell = fieldCell(page, name);
      if (await cell.count() !== 1) throw new Error('当前表单没有唯一的可见字段，请核对表单和前置选项');
      const stock = name === STOCK_FIELD ? stockOaNumber(fields[name]) : '';
      if (stock) await setStockLookup(page, cell, stock);
      else if (TEXT_FIELDS.includes(name)) await setText(page, cell, name, fields[name]);
      else if (LOOKUP_FIELDS.includes(name)) await setLookup(page, cell, fields[name]);
      else await setDropdown(page, cell, fields[name]);
      filled.push(name);
    } catch (error) {
      const reason = /^(?:已有|没有|OA |当前|请关闭)/.test(error.message)
        ? error.message : '控件未按预期响应，请在 OA 核对或手动填写';
      manual.push({ name, reason });
    }
  }
  return { filled, manual };
}

function attachmentLink(page, filePath) {
  return visible(fieldCell(page, '附件').locator('a').filter({ hasText: exactText(basename(filePath)) }));
}

export async function uploadContractAttachments(page, { oaUrl, attachments }) {
  const manual = [];
  for (const filePath of attachments) {
    await assertContractPage(page, oaUrl);
    const link = attachmentLink(page, filePath);
    if (await link.count() === 1) {
      manual.push(`已存在同名附件「${basename(filePath)}」，请核对文件内容。`);
      continue;
    }
    try {
      const upload = visible(fieldCell(page, '附件').getByRole('button', { name: /上传附件/ }));
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: TIMEOUT }),
        upload.click({ timeout: TIMEOUT }),
      ]);
      await chooser.setFiles(filePath);
      await link.waitFor({ timeout: 30000 });
    } catch {
      manual.push(`请在 OA 核对或上传附件「${basename(filePath)}」。`);
    }
  }
  return manual;
}

async function matchesReviewField(cell, name, expected) {
  if (!expected || await cell.count() !== 1) return false;
  if (TEXT_FIELDS.includes(name)) {
    const input = textInput(cell);
    return await input.count() === 1 &&
      textMatches(name, (await input.inputValue({ timeout: TIMEOUT })).trim(), expected);
  }
  const selected = LOOKUP_FIELDS.includes(name)
    ? await lookupSelection(cell)
    : (await visible(dropdownSelection(cell)).allTextContents()).map(text => text.trim());
  return selected.length === 1 && selected[0] === expected;
}

export async function checkDraftReady(page, { oaUrl, fields, attachments, stockOa }, { verifyManualStock = false } = {}) {
  await assertContractPage(page, oaUrl);
  const missing = [];
  const expected = FIELD_ORDER.filter(name => name !== STOCK_FIELD && (fields[name] || REQUIRED_FIELDS.includes(name)));
  for (const name of expected) {
    if (!await matchesReviewField(fieldCell(page, name), name, fields[name])) missing.push(name);
  }
  const stock = fields[STOCK_FIELD];
  if (stock || stockOa === 'no') {
    const cell = fieldCell(page, STOCK_FIELD);
    const count = await cell.count();
    const selected = count === 1 ? await stockSelection(cell) : null;
    if (stock) {
      const number = stockOaNumber(stock);
      if (verifyManualStock && number && selected?.links.length === 1 && !matchesStock(page, selected, number)) {
        await verifyStockSelection(page, cell, selected, number).catch(() => {});
      }
      const ok = selected && (number ? matchesStock(page, selected, number) :
        selected.links.length === 1 && selected.links[0][0] === stock);
      if (!ok) missing.push(STOCK_FIELD);
    } else if (count > 1 || selected?.links.length || selected?.values.length) {
      missing.push('核对已有的采购备货关联');
    }
  }
  const marked = await page.locator('td.etype_2:visible').evaluateAll(labels => labels.flatMap(label => {
    const cell = label.nextElementSibling;
    if (!cell?.getClientRects().length) return [];
    const controls = [...cell.querySelectorAll('input:not([type="button"]), textarea, select')];
    const markedRequired = /(^|\s)\*(\s|$)/.test(cell.innerText) ||
      cell.querySelector('[required], [aria-required="true"]');
    const hasValue = controls.some(control => {
      if (control.type === 'checkbox' || control.type === 'radio') return control.checked;
      if (control.type === 'file') return false;
      const value = control.value.trim();
      return value && (control.type !== 'hidden' || !/^(?:0|null|\[\])$/u.test(value));
    }) ||
      [...cell.querySelectorAll('a, .ant-select-selection-selected-value')].some(option =>
        option.getClientRects().length > 0 && option.innerText.trim());
    return markedRequired && !hasValue ? [label.innerText.trim()] : [];
  }));
  for (const filePath of attachments) {
    if (await attachmentLink(page, filePath).count() !== 1) missing.push(`附件 ${basename(filePath)}`);
  }
  return [...new Set([...missing, ...marked])];
}

function draftRequestId(candidate, origin) {
  const url = new URL(candidate);
  const [route, query] = url.hash.slice(1).split('?');
  const params = new URLSearchParams(query);
  const id = params.get('requestid');
  return url.origin === origin && route === '/main/workflow/req' &&
    params.get('iscreate') !== '1' && /^[1-9]\d*$/.test(id ?? '') ? id : null;
}

export async function saveContractReview(page, oaUrl) {
  let clickAttempted = false;
  try {
    const origin = new URL(oaUrl).origin;
    const newFormUrl = page.url();
    await assertContractPage(page, oaUrl);
    const saveButton = visible(page.getByRole('button', { name: /^保\s*存$/ }));
    if (await saveButton.count() !== 1 || page.url() !== newFormUrl) throw new Error('草稿表单页面已变更');

    clickAttempted = true;
    await saveButton.click({ timeout: TIMEOUT });
    await page.waitForURL(url => Boolean(draftRequestId(url, origin)), { timeout: 10000, waitUntil: 'commit' });
    const id = draftRequestId(page.url(), origin);
    const submitButton = visible(page.getByRole('button', { name: /^提\s*交$/ }));
    await submitButton.waitFor({ state: 'visible', timeout: TIMEOUT });
    if (!id || draftRequestId(page.url(), origin) !== id) throw new Error('草稿页面已变更');
    return id;
  } catch (error) {
    if (!clickAttempted) throw new DraftNotAttemptedError(error);
    throw new Error('保存未获确认。请先到 OA 检查草稿是否已生成，再决定是否重试。', { cause: error });
  }
}
