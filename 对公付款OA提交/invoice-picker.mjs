// All scanner controls are scoped to the verified ticket iframe. Never click
// a generic confirmation on the OA page, or select an invoice by position.
const timeout = 5000;
const confirm = scope => scope.getByRole('button', { name: /^\s*确\s*定\s*$/ }).filter({ visible: true });
const numbers = text => [...new Set(text.normalize('NFKC').match(/(?<!\d)\d{20}(?!\d)/g) || [])];

function money(value) {
  const text = value.normalize('NFKC').replace(/\s/g, '');
  const match = /^¥?(-?)(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?元?$/.exec(text);
  if (!match) return null;
  const amount = Number(match[1] + match[2].replaceAll(',', '') + (match[3] || '').padEnd(2, '0'));
  return Number.isSafeInteger(amount) ? amount : null;
}

async function waitUntil(read, message, duration = timeout) {
  const end = Date.now() + duration;
  do {
    const result = await read();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < end);
  throw new Error(message);
}

const tableRows = scope => scope.locator('tbody tr, [role="row"]').filter({ visible: true });
async function tickets(scope, picker = false) {
  const rows = await tableRows(scope).evaluateAll(elements => elements.map(row => {
    const checkbox = row.querySelector('input[type=checkbox], [role=checkbox]');
    const columns = row.closest('table')?.querySelectorAll('thead th') || [];
    const key = ['data-row-key', 'data-invoice-id', 'data-key', 'id'].find(attr => /^[a-zA-Z0-9_.:-]+$/.test(row.getAttribute(attr) || ''));
    const attrs = ['data-invoice-number', 'data-invoice-no', 'data-fph', 'title', 'aria-label'];
    return {
      key: key ? '[' + key + '="' + row.getAttribute(key) + '"]' : '',
      content: row.textContent.trim(),
      extra: [row, ...row.querySelectorAll(attrs.map(attr => '[' + attr + ']').join(','))]
        .flatMap(node => attrs.map(attr => node.getAttribute(attr))).filter(Boolean).join(' '),
      selectable: !!checkbox, checked: !!checkbox?.checked || checkbox?.getAttribute('aria-checked') === 'true',
      cells: [...row.querySelectorAll('td, [role=cell]')].map((cell, i) => ({
        label: columns[i]?.innerText?.trim() || '', text: cell.innerText.trim(),
      })),
    };
  }));
  return rows.filter(row => !picker || row.selectable).map(row => {
    const text = row.cells.map(c => c.text).join(' ') + ' ' + row.extra;
    const ids = numbers(text);
    const gross = row.cells.filter(c => /价税合计|发票金额|含税金额|票面金额|总金额/.test(c.label) && !/不含税/.test(c.label));
    // Some tables render headers separately. In that case only a single,
    // unambiguous currency/decimal cell is acceptable.
    const amounts = (gross.length ? gross : row.cells.filter(c => /[¥￥元]|\.\d{1,2}$/.test(c.text)))
      .map(c => money(c.text)).filter(value => value !== null);
    return { ...row, ambiguous: ids.length > 1, number: ids.length === 1 ? ids[0] : '', grossCents: amounts.length === 1 ? amounts[0] : null };
  });
}

function recognitionFailed(text) {
  const normalized = text.replace(/\s/g, '')
    .replace(/(?:识别)?(?:失败|重复|异常|错误|未通过|已存在)[:：]?0(?!\d)[张条份个]?/g, '')
    .replace(/(?<!\d)0[张条份个](?:识别)?(?:失败|重复|异常|错误|未通过|已存在)/g, '');
  return /失败|错误|异常|不支持|重复|已存在|已报销|已使用|不通过|未通过|作废|无法识别|未识别|已录入过/.test(normalized);
}

async function recognition({ frame, invoices, invoiceDetails, checkPicker }) {
  const result = await waitUntil(async () => {
    await checkPicker();
    const dialogs = frame.locator('[role=dialog], .ant-modal-content, .el-dialog').filter({ visible: true });
    const scope = await dialogs.count() ? dialogs.last() : frame.locator('body');
    const text = await scope.innerText({ timeout });
    const errors = frame.locator('.ant-message-error, .ant-notification-notice-error, [role=alert]').filter({ visible: true });
    if (recognitionFailed(text) || (await errors.allInnerTexts()).some(recognitionFailed)) {
      throw new Error('票夹报告识别失败、重复或异常，请核对本次发票。');
    }
    const message = text.replace(/\s/g, '');
    if (!/(?:识别|录入|查验|导入)(?:全部|已)?(?:完成|成功|结束)|成功(?:识别|录入|导入)|识别结果.*成功/.test(message) ||
        /识别中|正在识别|待识别|已选\d+条/.test(message)) return;
    const count = /成功(?:识别|录入|导入)?[:：]?(\d+)(?:张|条|份|个|[，,。])/.exec(message);
    if (count && Number(count[1]) !== invoices.length) throw new Error('票夹识别成功数量与上传数量不一致，请人工核对。');
    const button = confirm(scope);
    if (await button.count() !== 1 || !await button.isEnabled({ timeout })) return;
    return { scope, button, text };
  }, '未能核验票夹识别成功提示，请在当前窗口检查。', 90000);

  const local = invoices.map((_, i) => invoiceDetails[i]).filter(item => item?.number);
  const ids = numbers(result.text);
  if (ids.length && (ids.length !== invoices.length || local.some(item => !ids.includes(item.number)))) {
    throw new Error('识别结果中的发票号码与本次上传不一致。');
  }
  const records = (await tickets(result.scope)).filter(row => row.number);
  const expected = new Map();
  for (const { number, grossCents } of local) {
    if (!/^\d{20}$/.test(number) || expected.has(number)) throw new Error('发票号码重复或格式无法核验。');
    expected.set(number, grossCents);
  }
  if (records.length) {
    if (records.length !== invoices.length || new Set(records.map(r => r.number)).size !== invoices.length) {
      throw new Error('识别结果包含重复或缺失的票号，请人工核对。');
    }
    for (const { number, grossCents } of records) {
      const known = expected.get(number);
      if (Number.isSafeInteger(known) && grossCents !== null && grossCents !== known) {
        throw new Error('识别结果中的金额与本地发票不一致。');
      }
      expected.set(number, known ?? grossCents);
    }
  }
  if (expected.size !== invoices.length || [...expected.values()].some(value => !Number.isSafeInteger(value))) {
    throw new Error('未取得本次全部发票的完整票号和金额，请在票夹人工核对。');
  }
  await checkPicker();
  await result.button.click({ timeout });
  return expected;
}

// Bind to both the rendered data and the stable row key when available.
// A repeated, indistinguishable row is never selected by its ordinal.
function sameRow(frame, row) {
  const escaped = row.content.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*');
  const matches = tableRows(frame).filter({ hasText: new RegExp('^\\s*' + escaped + '\\s*$') });
  return row.key ? matches.and(frame.locator(row.key)) : matches;
}

async function revealNumber(frame, row, checkPicker) {
  const target = sameRow(frame, row);
  if (await target.count() !== 1) return '';
  const detail = target.getByText(/^(?:发票详情|查看详情|查看发票|发票明细)$/).filter({ visible: true });
  if (await detail.count() === 1) {
    const dialogs = frame.locator('[role=dialog], .ant-modal-content, .el-dialog').filter({ visible: true });
    if (await dialogs.count() || await detail.evaluate(el => {
      const link = el.closest('a');
      return !!link && (link.target === '_blank' || !/^(?:#.*)?$/.test(link.getAttribute('href') || ''));
    })) return '';
    await checkPicker();
    await detail.click({ timeout });
    const dialog = dialogs.last();
    await dialog.waitFor({ state: 'visible', timeout }).catch(() => { throw new Error('未能核验发票详情窗口，请手工核对。'); });
    const text = (await dialog.innerText({ timeout })).normalize('NFKC');
    if (!/发票详情|发票明细|发票号/.test(text)) throw new Error('无法核验票夹详情页，请人工核对。');
    const close = dialog.getByRole('button', { name: /^(?:关\s*闭|取\s*消|返\s*回)$/ });
    const button = await close.count() === 1 ? close : dialog.locator('button.ant-modal-close, button.el-dialog__headerbtn');
    if (await button.count() !== 1) throw new Error('请手工关闭发票详情页并核对。');
    await checkPicker();
    await button.click({ timeout });
    await dialog.waitFor({ state: 'hidden', timeout });
    const ids = numbers(text);
    return ids.length === 1 ? ids[0] : '';
  }

  // A truncated number may be expanded by the ticket app only on hover.
  const masked = target.locator('td, [role=cell]').filter({ hasText: /(?:\d+[*＊…]|[*＊…]\d+|\d{3}\.\.\.|^\s*\d{8,}\s*$)/ });
  const tooltip = frame.locator('[role=tooltip], .ant-tooltip-inner').filter({ visible: true });
  if (await masked.count() !== 1 || await tooltip.count()) return '';
  await checkPicker();
  await masked.hover({ timeout });
  const ids = await waitUntil(async () => {
    const titles = await masked.evaluate(cell => [cell.title, cell.querySelector('[title]')?.title]);
    const candidates = numbers([...titles, ...await tooltip.allInnerTexts()].join(' '));
    return candidates.length && candidates;
  }, '未发现完整票号', 900).catch(() => []);
  await frame.page().mouse.move(0, 0);
  return ids.length === 1 ? ids[0] : '';
}

async function selectTickets({ frame, checkPicker }, expected) {
  const selected = new Set();
  const resolved = new Map();
  const amounts = new Set(expected.values());
  const read = async () => {
    const rows = await tickets(frame, true);
    for (const row of rows) {
      if (row.number || row.ambiguous || !amounts.has(row.grossCents)) continue;
      const key = JSON.stringify([row.key, row.content]);
      if (!resolved.has(key)) {
        if (await sameRow(frame, row).count() !== 1) continue;
        resolved.set(key, await revealNumber(frame, row, checkPicker));
      }
      row.number = resolved.get(key);
      row.revealed = true;
    }
    const text = (await frame.locator('body').innerText({ timeout })).replace(/\s/g, '');
    const count = /已选(?:择)?[:：]?(\d+)[条张]/.exec(text);
    const total = /总金额[:：]?([¥￥\d,.-]+)/.exec(text);
    return { rows, count: count ? Number(count[1]) : null, total: total ? money(total[1]) : null };
  };
  const find = (rows, number) => {
    const matches = rows.filter(row => row.number === number);
    if (matches.length > 1) throw new Error('票夹中存在重复票号，已停止自动勾选。');
    if (matches.length && matches[0].grossCents !== expected.get(number)) throw new Error('票夹发票金额不符或无法核验。');
    return matches[0];
  };
  function checkSelected({ rows, count }) {
    if (rows.some(row => selected.has(row.number) && !row.checked)) throw new Error('票夹已选发票发生变化，请人工核对。');
    for (const row of rows.filter(r => r.checked)) {
      if (!expected.has(row.number) || !find(rows, row.number)) throw new Error('票夹已有其他发票被选中，请人工核对。');
      selected.add(row.number);
    }
    if (count !== selected.size) throw new Error('票夹已选数量与本次发票不一致，请人工核对。');
  }
  const initial = await waitUntil(async () => {
    const state = await read();
    return state.count !== null && state.rows.length && state;
  }, '未看到可核验的票夹发票列表。', 15000);
  checkSelected(initial);
  for (const number of expected.keys()) find(initial.rows, number);
  for (const number of expected.keys()) {
    if (selected.has(number)) continue;
    await checkPicker();
    if (!find((await read()).rows, number)) {
      const search = frame.getByPlaceholder('请输入搜索内容', { exact: true }).filter({ visible: true });
      if (await search.count() !== 1) throw new Error('票夹列表没有显示全部目标票号，请人工核对。');
      await search.fill(number, { timeout });
      await search.press('Enter', { timeout });
      await waitUntil(async () => find((await read()).rows, number), '无法唯一核验目标票号，请人工勾选。');
    }
    await checkPicker();
    const target = find((await read()).rows, number);
    if (!target || (target.revealed && await revealNumber(frame, target, checkPicker) !== number)) {
      throw new Error('票夹列表已变化，无法再次核验目标票号。');
    }
    await checkPicker();
    const checkbox = sameRow(frame, target).getByRole('checkbox');
    if (await checkbox.count() !== 1 || !await checkbox.isEnabled({ timeout })) throw new Error('目标发票不可勾选。');
    await checkbox.check({ timeout });
    const state = await waitUntil(async () => {
      const current = await read();
      return find(current.rows, number)?.checked && current.count >= selected.size + 1 && current;
    }, '未能核验目标发票的勾选状态。');
    checkSelected(state);
  }
  const final = await read();
  checkSelected(final);
  const sum = [...expected.values()].reduce((a, b) => a + b, 0);
  if (final.count !== expected.size || !Number.isSafeInteger(sum) || final.total !== sum) {
    throw new Error('票夹勾选张数或总金额无法核对，请在当前窗口检查。');
  }
  await checkPicker();
  const button = confirm(frame);
  if (await button.count() !== 1 || await frame.getByRole('dialog').count()) throw new Error('无法确认唯一的票夹确定按钮。');
  await button.click({ timeout });
}

async function verifyDetails({ page, checkForm }, expected) {
  await waitUntil(async () => {
    await checkForm();
    if (await page.locator('iframe#myIframe').isVisible()) return;
    const details = await page.locator('[data-fieldmark^="field10270_"]').filter({ visible: true }).evaluateAll(cells =>
      cells.map(cell => {
        const suffix = cell.dataset.fieldmark.split('_')[1];
        const amount = document.querySelector('[data-fieldmark="field10109_' + suffix + '"]');
        const number = cell.querySelector('.ant-select-selection__choice__content') || cell;
        return {
          label: number.innerText + ' ' + (number.title || ''),
          gross: amount?.innerText.trim() || amount?.querySelector('input')?.value || '',
        };
      }));
    const confirmed = new Set();
    for (const detail of details) {
      const ids = numbers(detail.label);
      if (!ids.length && !detail.gross) continue;
      if (ids.length !== 1 || !expected.has(ids[0]) || confirmed.has(ids[0]) || money(detail.gross) !== expected.get(ids[0])) return;
      confirmed.add(ids[0]);
    }
    return confirmed.size === expected.size;
  }, '票夹已确认，但 OA 明细的发票号码或金额未通过核验，请人工核对，勿重复上传。', 12000);
}

export async function completeInvoiceScan(context) {
  const expected = await recognition(context);
  context.progress('识别已完成，正在核对并勾选本次发票。');
  await selectTickets(context, expected);
  context.progress('正在核对 OA 明细中的发票号码和金额。');
  await verifyDetails(context, expected);
}
