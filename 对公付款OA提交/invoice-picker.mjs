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
  const rows = await tableRows(scope).evaluateAll(elements => elements
    .filter(row => !row.closest('thead, .el-table__fixed-body-wrapper')).map(row => {
    // Element renders the body, header and frozen checkbox in separate tables.
    // Bind mirrors by identity or exact row contents, never by their order.
    const table = row.closest('.el-table');
    const check = 'input[type=checkbox], [role=checkbox]';
    const key = ['data-row-key', 'data-invoice-id', 'data-key', 'id'].find(attr => /^[a-zA-Z0-9_.:-]+$/.test(row.getAttribute(attr) || ''));
    const mirrors = table ? elements.filter(el => el.closest('.el-table__fixed-body-wrapper') &&
      el.closest('.el-table') === table && el.querySelector(check)) : [];
    const matches = mirrors.filter(el => key && el.getAttribute(key) === row.getAttribute(key) ||
      el.textContent.trim() === row.textContent.trim());
    if (!matches.length && mirrors.length === 1 && !mirrors[0].textContent.trim() &&
        table.querySelectorAll('.el-table__body-wrapper tbody tr').length === 1) matches.push(mirrors[0]);
    const fixed = matches.length === 1 ? matches[0] : null;
    const checkbox = (fixed || row).querySelector('input[type=checkbox]') || (fixed || row).querySelector('[role=checkbox]');
    const columns = table?.querySelectorAll('.el-table__header-wrapper thead th') ||
      row.closest('table')?.querySelectorAll('thead th') || [];
    const attrs = ['data-invoice-number', 'data-invoice-no', 'data-fph', 'title', 'aria-label'];
    return {
      fixed: fixed?.textContent.trim(), element: !!table,
      disabled: matches.length > 1 || !!checkbox?.disabled || checkbox?.getAttribute('aria-disabled') === 'true',
      key: key ? '[' + key + '="' + row.getAttribute(key) + '"]' : '',
      content: row.textContent.trim(),
      extra: [row, ...row.querySelectorAll(attrs.map(attr => '[' + attr + ']').join(','))]
        .flatMap(node => attrs.map(attr => node.getAttribute(attr))).filter(Boolean).join(' '),
      selectable: !!checkbox || matches.length > 1, checked: !!checkbox?.checked || checkbox?.getAttribute('aria-checked') === 'true',
      cells: [...row.querySelectorAll('td, [role=cell]')].map((cell, i) => ({
        label: columns[i]?.textContent?.replace(/\s/g, '') || '', text: cell.innerText.trim() || cell.textContent.trim(),
      })),
    };
  }));
  return rows.filter(row => !picker || row.selectable).map(row => {
    const text = row.cells.map(c => c.text).join(' ') + ' ' + row.extra;
    const ids = numbers(text);
    const gross = row.cells.filter(c => /价税合计|发票金额|含税金额|票面金额|总金额|^金额(?:[（(]元[）)])?$/.test(c.label) && !/不含税/.test(c.label));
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

async function recognition({ frame, invoices, invoiceDetails, checkPicker, progress }) {
  let readyText = '';
  const result = await waitUntil(async () => {
    await checkPicker();
    const dialogs = frame.locator('[role=dialog], .ant-modal-content, .el-dialog').filter({ visible: true });
    const scope = await dialogs.count() ? dialogs.last() : frame.locator('body');
    const text = await scope.innerText({ timeout });
    const errors = frame.locator('.ant-message-error, .ant-notification-notice-error, [role=alert]').filter({ visible: true });
    if (recognitionFailed(text) || (await errors.allInnerTexts()).some(recognitionFailed)) {
      throw new Error('票夹报告识别失败、重复或异常，请核对本次发票。');
    }
    const message = compact(text);
    if (!/(?:识别|录入|查验|导入)(?:全部|已)?(?:完成|成功|结束)|成功(?:识别|录入|导入)|识别结果.*成功/.test(message) ||
        /识别中|正在识别|待识别|正在查验|查验中|已选\d+条/.test(message)) return;
    // The counters initially show zero. Verification is a second stage for the same tickets.
    const entered = /(?:成功(?:识别|录入|导入)|(?:识别|录入|导入)成功|(?<!查验)成功):?(\d+)(?:张|条|份|个|[,。])/.exec(message);
    const verified = /查验成功:?(\d+)(?:张|条|份|个|[,。])/.exec(message);
    const counts = [entered, verified].filter(Boolean).map(match => Number(match[1]));
    if (counts.some(n => n > invoices.length)) throw new Error('票夹识别成功数量超过上传数量，请人工核对。');
    if (counts.some(n => n < invoices.length) || (message.includes('查验成功') && !verified)) return;
    const cards = [];
    if (message.includes('发票号码:') || /成功录入\d+张发票/.test(message) && verified) {
      for (const part of message.split('发票号码:').slice(1)) {
        const number = /^(\d{20})(?!\d)/.exec(part)?.[1];
        const amount = /发票金额:([¥\d,.-]+元?)/.exec(part)?.[1];
        const grossCents = amount ? money(amount) : null;
        if (!number || grossCents === null || !part.includes('识别成功')) return;
        cards.push({ number, grossCents });
      }
      if (cards.length < invoices.length) return;
    }
    const button = confirm(scope);
    if (await button.count() !== 1 || !await button.isEnabled({ timeout })) return;
    if (readyText !== text) { readyText = text; return; }
    return { scope, button, text, cards };
  }, '票夹录入或查验数量未就绪，请在当前窗口核对，勿重复上传。', 90000);

  const local = invoices.map((_, i) => invoiceDetails[i]).filter(item => item?.number);
  const ids = numbers(result.text);
  if (ids.length && (ids.length !== invoices.length || local.some(item => !ids.includes(item.number)))) {
    throw new Error('识别结果中的发票号码与本次上传不一致。');
  }
  const records = result.cards.length ? result.cards : (await tickets(result.scope)).filter(row => row.number);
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
  if (await result.scope.innerText({ timeout }) !== result.text) throw new Error('票夹识别结果已变化，请核对。');
  progress('发票识别结果已核对，正在点击识别窗口的「确定」。');
  await result.button.click({ timeout });
  await waitUntil(async () => {
    await checkPicker();
    if (await loading(frame).count() || await frame.getByRole('dialog').filter({ visible: true }).count()) return;
    const state = await summary(frame);
    return state.count !== null && (state.empty || (await tickets(frame, true)).length > 0);
  }, '已确认识别，票夹列表尚未就绪，请核对，勿重复上传。', 15000);
  return { expected, verifiedCard: result.cards.length === 1 };
}

// Bind to both the rendered data and the stable row key when available.
// A repeated, indistinguishable row is never selected by its ordinal.
function sameRow(frame, row, forCheckbox = false) {
  const fixed = forCheckbox && row.fixed != null;
  const content = fixed ? row.fixed : row.content;
  const escaped = content.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*');
  const scope = row.element ? frame.locator(fixed ? '.el-table__fixed-body-wrapper' : '.el-table__body-wrapper') : frame;
  const matches = tableRows(scope).filter({ hasText: new RegExp('^\\s*' + escaped + '\\s*$') });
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

const searchBox = frame => frame.getByPlaceholder('请输入搜索内容', { exact: true }).filter({ visible: true });
const loading = frame => frame.locator('.el-loading-mask, [aria-busy=true]').filter({ visible: true });
const compact = value => (value || '').normalize('NFKC').replace(/\s/g, '');
function checkTicket(row, item, payee, requireIdentity = false) {
  if (row.grossCents !== item.grossCents || !Number.isSafeInteger(item.grossCents)) throw new Error('票夹发票金额不符或无法核验。');
  const seller = compact(item.seller || payee);
  const cells = row.cells.map(c => ({ ...c, text: compact(c.text) }));
  const names = cells.filter(c => /^(?:销售方|销方|销售单位|开票方|卖方)(?:名称|单位|公司|抬头)?$/.test(c.label));
  const dates = cells.filter(c => /开票日期|发票日期|开票时间/.test(c.label));
  const dateMatches = c => c.text.replace(/[年./]/, '-').replace(/[月./]/, '-').replace(/日$/, '')
    .replace(/-(\d)(?=-|$)/g, '-0$1') === item.date;
  if (seller && names.some(c => c.text !== seller)) throw new Error('票夹销方名称与发票或收款单位不一致。');
  if (item.date && dates.some(c => !dateMatches(c))) throw new Error('票夹开票日期不一致。');
  if (row.disabled || cells.some(c => /已报销|已使用|已占用|已冲红|作废|异常|红冲|报销中|不可报销|失效|已抵扣/.test(c.text) ||
    /^(?:发票状态|报销状态|使用状态|票据状态|状态)$/.test(c.label) && !/^(?:正常|未报销|未使用|可报销|未占用|有效)+$/.test(c.text))) {
    throw new Error('票夹发票状态异常、已报销或不可选。');
  }
  if (requireIdentity && (!seller || !item.date || !cells.some(c => c.text === seller) || !cells.some(dateMatches) ||
      !cells.some(c => c.text.includes('正常')) || !cells.some(c => c.text.includes('未报销')))) {
    throw new Error('搜索结果无法完整核对销方、日期和票据状态，请人工核对。');
  }
}

async function summary(frame) {
  const text = compact(await frame.locator('body').innerText({ timeout }));
  const count = /已选(?:择)?[:：]?(\d+)[条张]/.exec(text);
  const total = /总金额[:：]?([¥￥\d,.-]+)/.exec(text);
  return { count: count ? Number(count[1]) : null, total: total ? money(total[1]) : null,
    empty: /暂无数据|没有数据|未查询到(?:相关)?(?:发票|数据)|共0[条张]/.test(text) };
}

// Search before importing. A missing/late result is never proof of absence.
async function lookup({ frame, checkPicker, payee, invoices }, item, afterImport = false, verifiedCard = false) {
  await checkPicker();
  const search = searchBox(frame);
  const busy = loading(frame);
  const { number } = item;
  // Some ticket pickers automatically select the row created by the verified card.
  // Never accept a prior selection, or hide one by applying the number filter.
  const checkSelection = (rows, state) => {
    const checked = rows.filter(row => row.checked);
    if (state.count === 0 && !checked.length) return state.total ? undefined : null;
    if (!afterImport || !verifiedCard || invoices.length !== 1 || state.count > 1 || checked.length > 1) {
      throw new Error('票夹已有发票被选中，请人工核对。');
    }
    if (state.count !== 1 || checked.length !== 1 || state.total !== item.grossCents) return;
    const [row] = checked;
    if (row.ambiguous || row.number && row.number !== number) throw new Error('票夹已有其他发票被选中，请人工核对。');
    checkTicket(row, item, payee, !row.number);
    return row;
  };
  const before = await waitUntil(async () => {
    if (await busy.count()) return;
    const state = await summary(frame);
    const rows = await tickets(frame, true);
    if (state.count == null || !rows.length && !state.empty) return;
    if (checkSelection(rows, state) === undefined) return;
    return rows;
  }, '票夹列表尚未加载或无法核验，请人工核对。', 15000);
  const auto = before.find(r => r.checked);
  // If the only row omits its number, require a real empty -> single result
  // transition. A no-op search must never authorize selection by amount.
  let probed = false;
  const query = async value => {
    await checkPicker();
    await search.fill(value, { timeout });
    await search.press('Enter', { timeout });
  };
  const probe = async () => {
    await query('票夹空结果核验');
    await waitUntil(async () => {
      await checkPicker();
      if (await busy.count() || await tableRows(frame).count()) return;
      const state = await summary(frame);
      return state.empty && (state.count === 0 && !state.total ||
        !!auto && state.count === 1 && state.total === item.grossCents);
    }, '无法核验票夹搜索是否生效，请人工核对。');
    probed = true;
    await query(number);
  };
  await query(number);
  let emptySince = 0;
  return waitUntil(async () => {
    await checkPicker();
    if (await busy.count()) { emptySince = 0; return; }
    if (await search.inputValue({ timeout }) !== number) throw new Error('票夹搜索条件发生变化。');
    const rows = await tickets(frame, true);
    const state = await summary(frame);
    const selected = checkSelection(rows, state);
    if (selected === undefined) return;
    if (auto && selected && selected.content !== auto.content) throw new Error('票夹自动勾选的发票发生变化，请人工核对。');
    if (!rows.length && state.empty && !await tableRows(frame).count()) {
      if (afterImport || probed) return;
      if (before.some(row => row.number === number)) throw new Error('票夹搜索前后结果冲突，请人工核对。');
      emptySince ||= Date.now();
      if (Date.now() - emptySince >= 600) return { absent: true, hadRows: before.length > 0 };
      return;
    }
    emptySince = 0;
    if (rows.filter(r => r.number === number).length > 1) throw new Error('票夹中存在重复票号，已停止自动勾选。');
    if (rows.length !== 1) return;
    const [row] = rows;
    if (row.ambiguous || row.number && row.number !== number) return;
    // Searching can reset the selection. Only re-check a fully matched result,
    // never a different row or a lookalike based on the amount alone.
    if (auto && (row.content !== auto.content || auto.key && auto.key !== row.key ||
        !row.number && before.filter(r => r.content === row.content).length !== 1)) {
      throw new Error('票夹自动勾选的发票无法唯一核对。');
    }
    if (!row.number) {
      const revealed = await revealNumber(frame, row, checkPicker);
      if (revealed && revealed !== number) throw new Error('搜索结果中的发票号码与本次发票不一致。');
      if (!revealed) {
        // Some ticket lists omit numbers altogether. Require a changed, unique result
        // after the full-number query plus all independent identifying fields.
        if (!probed && before.length === 1 && before[0].content === row.content) return probe();
        const label = row.cells.find(c => /发票号/.test(c.label));
        if (label && /\d/.test(label.text)) throw new Error('票夹显示的票号不完整，请人工核对。');
        checkTicket(row, item, payee, true);
        return { searched: row.content };
      }
    }
    checkTicket(row, item, payee);
    return { found: true };
  }, '未能确认票夹完整票号搜索结果，请人工核对，勿重复上传。', afterImport ? 15000 : timeout);
}

async function selectTickets({ frame, checkPicker, invoiceDetails, payee, progress }, expected, searched) {
  const selected = new Set();
  const resolved = new Map();
  const amounts = new Set(expected.values());
  const read = async () => {
    const rows = await tickets(frame, true);
    for (const row of rows) {
      if (row.number || row.ambiguous || !amounts.has(row.grossCents)) continue;
      if (searched.size && rows.length === 1) {
        const query = await searchBox(frame).inputValue({ timeout });
        if (searched.get(query) === row.content) {
          row.number = query;
          row.searched = true;
          continue;
        }
      }
      const key = JSON.stringify([row.key, row.content]);
      if (!resolved.has(key)) {
        if (await sameRow(frame, row).count() !== 1) continue;
        resolved.set(key, await revealNumber(frame, row, checkPicker));
      }
      row.number = resolved.get(key);
      row.revealed = true;
    }
    return { rows, ...await summary(frame) };
  };
  const find = (rows, number) => {
    const matches = rows.filter(row => row.number === number);
    if (matches.length > 1) throw new Error('票夹中存在重复票号，已停止自动勾选。');
    if (matches.length) checkTicket(matches[0], { ...invoiceDetails.find(item => item?.number === number),
      grossCents: expected.get(number) }, payee, matches[0].searched);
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
      const search = searchBox(frame);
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
    const row = sameRow(frame, target, true);
    const input = row.locator('input[type=checkbox]');
    const checkbox = await input.count() ? input : row.getByRole('checkbox');
    if (await checkbox.count() !== 1 || !await checkbox.isEnabled({ timeout })) throw new Error('目标发票不可勾选。');
    const label = checkbox.locator('xpath=ancestor::label[contains(@class,"el-checkbox")][1]');
    if (await label.count() && !await checkbox.isChecked()) await label.click({ timeout });
    else await checkbox.check({ timeout });
    const state = await waitUntil(async () => {
      const current = await read();
      return find(current.rows, number)?.checked && current.count >= selected.size + 1 && current;
    }, '未能核验目标发票的勾选状态。');
    checkSelected(state);
  }
  const sum = [...expected.values()].reduce((a, b) => a + b, 0);
  await waitUntil(async () => {
    await checkPicker();
    if (await loading(frame).count()) return;
    const final = await read();
    checkSelected(final);
    return final.count === expected.size && Number.isSafeInteger(sum) && final.total === sum;
  }, '票夹勾选张数或总金额无法核对，请在当前窗口检查。');
  await checkPicker();
  const button = confirm(frame);
  if (await button.count() !== 1 || await frame.getByRole('dialog').count()) throw new Error('无法确认唯一的票夹确定按钮。');
  progress(`已核对勾选的 ${expected.size} 张发票及总金额，正在确认引用。`);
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
  const { frame, invoices, invoiceDetails, payee } = context;
  const expected = new Map(), searched = new Map();
  const missing = [], details = [];
  await context.checkPicker();
  const searchable = await searchBox(frame).count();
  if (searchable > 1) throw new Error('票夹搜索入口不唯一。');
  if (!searchable && (await tableRows(frame).count() || (await summary(frame)).count != null)) {
    throw new Error('票夹没有可核验的搜索框，请人工核对，勿重复上传。');
  }
  const known = invoiceDetails.map(item => item?.number).filter(Boolean);
  if (new Set(known).size !== known.length || known.some(number => !/^\d{20}$/.test(number))) {
    throw new Error('发票号码重复或格式无法核验。');
  }
  for (const [index, file] of invoices.entries()) {
    const item = invoiceDetails[index];
    if (item?.seller && payee && compact(item.seller) !== compact(payee)) throw new Error('发票销方与收款单位不一致。');
    if (searchable && item?.number) {
      context.progress(`正在票夹查找本单发票 ${index + 1}/${invoices.length}。`);
      const result = await lookup(context, item);
      if (!result.absent) {
        if (result.searched) searched.set(item.number, result.searched);
        expected.set(item.number, item.grossCents);
        continue;
      }
      // Return to the unfiltered picker. An old empty state must not be
      // mistaken for the result of the next search, or hide newly added rows.
      await context.checkPicker();
      await searchBox(frame).fill('', { timeout });
      await searchBox(frame).press('Enter', { timeout });
      if (result.hadRows) await waitUntil(async () => !await loading(frame).count() && (await tickets(frame, true)).length,
        '未能恢复票夹列表，已停止录入。');
    }
    missing.push(file);
    details.push(item);
  }
  if (missing.length) {
    await context.checkPicker();
    await context.upload(missing);
    context.progress('正在等待票夹识别和查验结果。');
    const { expected: added, verifiedCard } = await recognition({ ...context, invoices: missing, invoiceDetails: details });
    for (const [number, amount] of added) {
      if (expected.has(number)) throw new Error('新识别发票与已有发票号码重复。');
      const item = details.find(d => d?.number === number);
      if (searchable && item && !(await tickets(frame, true)).some(r => r.number === number)) {
        const result = await lookup(context, { ...item, grossCents: amount }, true, verifiedCard);
        if (result.searched) searched.set(number, result.searched);
      }
      expected.set(number, amount);
    }
  }
  context.progress(missing.length ? '已确认录入 ' + missing.length + ' 张发票，正在核对并引用。' : '票夹中已有匹配发票，正在核对勾选，无需重复录入。');
  await selectTickets(context, expected, searched);
  context.progress('正在核对 OA 明细中的发票号码和金额。');
  await verifyDetails(context, expected);
  return expected;
}
