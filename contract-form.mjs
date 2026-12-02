import { basename } from 'node:path';
import { REQUIRED_FIELDS } from './contract-input.mjs';

const TEXT_FIELDS = ['标题', '客户/供应商', '合计金额', '合同详情'];
const LOOKUP_FIELDS = ['我司合同签订主体', '办公地点', '币种', '印章名称', '关联采购备货流程', '相关流程'];
const FIELD_ORDER = [
  '我司合同签订主体', '办公地点', '客户/供应商', '合同类型', '合同性质', '账期',
  '采购合同账期', '无账期', '有账期', '预付款比例', '币种', '是否是内部交易合同',
  '合计金额', '合同详情', '印章名称', '关联采购备货流程', '相关流程', '标题',
];
const TIMEOUT = 4000;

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

async function setText(page, cell, name, value) {
  const input = visible(cell.locator('input:not([type]), input[type="text"], textarea'));
  const current = (await input.inputValue({ timeout: TIMEOUT })).trim();
  const equal = name === '合计金额'
    ? (left, right) => moneyKey(left) === moneyKey(right)
    : (left, right) => left === right;
  if (equal(current, value)) return;

  const applicants = name === '标题' ? await fieldCell(page, '申请人').locator('a:visible').allTextContents() : [];
  const isDefaultTitle = applicants.length === 1 && current === `合同评审流程-${applicants[0].trim()}`;
  if (current && !isDefaultTitle) throw new Error('已有其他内容，原值已保留');

  await input.fill(value, { timeout: TIMEOUT });
  await input.blur({ timeout: TIMEOUT });
  if (!equal((await input.inputValue({ timeout: TIMEOUT })).trim(), value)) {
    throw new Error('OA 显示值与申请资料不一致，请核对');
  }
}

async function setDropdown(page, cell, value) {
  const select = cell.getByRole('combobox');
  const selected = select.locator('.ant-select-selection-selected-value');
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
  const current = (await chosen.allTextContents()).map(text => text.trim()).filter(Boolean);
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

export async function fillContractReview(page, { oaUrl, fields }) {
  const filled = [];
  const manual = [];
  await assertContractPage(page, oaUrl);
  for (const name of FIELD_ORDER.filter(field => fields[field])) {
    await assertContractPage(page, oaUrl);
    try {
      const cell = fieldCell(page, name);
      if (await cell.count() !== 1) throw new Error('当前表单没有唯一的可见字段，请核对表单和前置选项');
      if (TEXT_FIELDS.includes(name)) await setText(page, cell, name, fields[name]);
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

export async function checkDraftReady(page, { oaUrl, fields, attachments }) {
  await assertContractPage(page, oaUrl);
  const missing = [];
  for (const name of REQUIRED_FIELDS) {
    if (await visible(fieldCell(page, name).locator('a').filter({ hasText: exactText(fields[name]) })).count() !== 1) {
      missing.push(name);
    }
  }
  for (const name of ['采购合同账期', '有账期', '预付款比例', '是否是内部交易合同']) {
    const cell = fieldCell(page, name);
    if (fields[name] && await cell.count() === 1 &&
        await visible(cell.locator('.ant-select-selection-selected-value')
          .filter({ hasText: exactText(fields[name]) })).count() !== 1) {
      missing.push(name);
    }
  }
  const marked = await page.locator('td.etype_2:visible').evaluateAll(labels => labels.flatMap(label => {
    const cell = label.nextElementSibling;
    if (!cell?.getClientRects().length) return [];
    const controls = [...cell.querySelectorAll('input:not([type="button"]), textarea, select')];
    const markedRequired = /(^|\s)\*(\s|$)/.test(cell.innerText) ||
      cell.querySelector('[required], [aria-required="true"]');
    const hasValue = controls.some(control => control.type !== 'file' && control.value.trim()) ||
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
  try {
    const origin = new URL(oaUrl).origin;
    const newFormUrl = page.url();
    await assertContractPage(page, oaUrl);
    const saveButton = visible(page.getByRole('button', { name: /^保\s*存$/ }));
    if (await saveButton.count() !== 1 || page.url() !== newFormUrl) throw new Error('草稿表单页面已变更');

    await saveButton.click({ timeout: TIMEOUT });
    await page.waitForURL(url => Boolean(draftRequestId(url, origin)), { timeout: 10000, waitUntil: 'commit' });
    const id = draftRequestId(page.url(), origin);
    const submitButton = visible(page.getByRole('button', { name: /^提\s*交$/ }));
    await submitButton.waitFor({ state: 'visible', timeout: TIMEOUT });
    if (!id || draftRequestId(page.url(), origin) !== id) throw new Error('草稿页面已变更');
    return id;
  } catch (error) {
    throw new Error('保存未获确认。请先到 OA 检查草稿是否已生成，再决定是否重试。', { cause: error });
  }
}
