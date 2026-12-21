import { formatCents, groupFiles, INVOICE_EXTENSION, inspectGroup, matchPayables, reconcileBank, MAX_INVOICE_BYTES, MAX_PAYMENT_BYTES } from './payment-data.mjs';
import { termLabel } from './payment-date.mjs';

const $ = id => document.getElementById(id);
const form = $('payment-form');
const source = $('source');
const folder = $('folder');
const groups = $('groups');
const details = $('details');
const confirmed = $('confirmed');
const existingInvoicesOnly = $('existing-invoices-only');
const invoiceWarning = element('p', '本次只引用已有发票，每张发票都须能读到完整 20 位票号和价税合计。请先核对发票，尚未上传附件。');
invoiceWarning.className = 'hint issue';
invoiceWarning.setAttribute('role', 'alert');
invoiceWarning.hidden = true;
$('invoice-options').after(invoiceWarning);
const run = $('run');
const status = $('status');
const result = $('result');
const summary = $('summary');
const warnings = $('warnings');
const fileTable = $('file-table');
const fileRows = $('file-rows');
const oaUrl = $('oaUrl');
const gross = $('gross');
let token = location.hash.slice(1);
const fields = ['payee', 'company', 'currency', 'date', 'order', 'contractAmount', 'notes', 'paymentAmount', 'prepayment', 'title', 'exchangeRate', 'bankName', 'bankAccount'];
const bankChoice = $('bank-choice');
const bankHint = $('bank-hint');
const bankChecked = $('bank-checked');
let lookupVersion = 0;
let lookupTimer;
let lookingUp = false;
let bankOptions = [];
let bankCheck = {};
const kinds = { invoice: '发票', contract: '合同', payable: '应付单（取号）', receipt: '入库单', statement: '对账单', other: '其他资料' };
const states = {
  idle: '选择资料并核对后运行。',
  running: '正在处理，请查看 OA 窗口。',
  review: '请在 OA 核对表单、附件和发票。',
  error: '处理未完成，请查看 OA 窗口。',
};
const invoiceReads = new WeakMap();
const contractReads = new WeakMap();
let connected = false;
let busy = false;
let workflowState = 'idle';
let drafts = [];
let active = null;
let pollTimer;

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function setStatus(message, state = workflowState) {
  status.textContent = message;
  status.dataset.state = state;
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers);
  headers.set('x-payment-token', token);
  const response = await fetch(path, { ...options, headers, cache: 'no-store' });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.error) throw new Error(data?.error || '连接本机助手失败。');
  return data;
}

function readInvoice(file) {
  if (!invoiceReads.has(file)) {
    const job = api('/api/invoice', { method: 'POST', body: file, headers: { 'x-file-name': encodeURIComponent(file.name) } })
      .catch(error => {
        invoiceReads.delete(file);
        throw error;
      });
    invoiceReads.set(file, job);
  }
  return invoiceReads.get(file);
}

function readContract(file) {
  if (!contractReads.has(file)) {
    setSummary(`正在本机识别 ${file.name}，扫描件可能需要一些时间…`);
    const job = api('/api/contract', { method: 'POST', body: file, headers: { 'x-file-name': encodeURIComponent(file.name) } })
      .catch(error => {
        contractReads.delete(file);
        throw error;
      });
    contractReads.set(file, job);
  }
  return contractReads.get(file);
}

function validBankCode(code) {
  return /^\d{12}$/.test(code) && /[1-9]/.test(code);
}

function setBank(option) {
  $('bankName').value = option?.bankName ?? '';
  $('bankAccount').value = option?.bankAccount ?? '';
  confirmed.checked = bankChecked.checked = false;
}

function selectedBank() {
  const bank = bankChoice.value === '' ? null : bankOptions[Number(bankChoice.value)];
  return bank && bank.bankAccount && (bank.bankName || validBankCode(bank.bankCode))
    && bank.bankName === $('bankName').value.trim()
    && bank.bankAccount === $('bankAccount').value.replace(/\s+/gu, '') ? bank : null;
}

function matchBank({ preserve = false, debounce = false } = {}) {
  clearTimeout(lookupTimer);
  const version = ++lookupVersion;
  const payee = $('payee').value.trim();
  const previous = preserve && active.bankPayee === payee && $('bankName').value + $('bankAccount').value;
  if (!previous) active.chosenBank = null;
  active.bankPayee = payee;
  bankOptions = [];
  bankCheck = {};
  bankChoice.replaceChildren(new Option('请选择收款银行和账号', ''));
  $('bank-choices').hidden = true;
  if (!previous) setBank(null);
  confirmed.checked = bankChecked.checked = false;
  lookingUp = Boolean(payee);
  bankHint.classList.remove('issue');
  bankHint.textContent = payee ? '正在读取本机银行维度表…' : '填写收款单位后自动匹配银行维度表。';
  syncControls();
  if (!payee) return;
  lookupTimer = setTimeout(async () => {
    const data = await api('/api/bank', { method: 'POST', body: payee })
      .catch(() => ({ options: [], warnings: ['无法读取银行维度表，请重新匹配或手工核对。'] }));
    if (version !== lookupVersion) return;
    lookingUp = false;
    const { invoices, contracts } = documents();
    bankCheck = reconcileBank(payee, invoices, contracts, data.options);
    bankOptions = bankCheck.options;
    if (bankCheck.error) {
      bankHint.textContent = bankCheck.error;
      bankHint.classList.add('issue');
      syncControls();
      return;
    }
    if (bankCheck.account && bankOptions.length === 1 && data.options.length > 1) {
      data.warnings = [];
      if (!validBankCode(bankOptions[0].bankCode)) data.warnings.push('已匹配的账号缺少有效行号，请核对银行全名。');
    }
    for (const [index, row] of bankOptions.entries()) {
      const name = row.bankName || (validBankCode(row.bankCode) ? '按行号查询' : '待补银行');
      bankChoice.add(new Option(`${name}　${row.bankAccount || '待补账号'}${row.bankCode ? '　行号 ' + row.bankCode : ''}`, String(index)));
    }
    $('bank-choices').hidden = bankOptions.length < 2;
    if (bankOptions.length === 1) {
      bankChoice.value = '0';
      if (!previous) setBank(bankOptions[0]);
    } else if (previous && active.chosenBank) {
      const selected = bankOptions.findIndex(row => row.bankName === active.chosenBank.bankName
        && row.bankAccount === active.chosenBank.bankAccount && row.bankCode === active.chosenBank.bankCode);
      if (selected >= 0) bankChoice.value = String(selected);
    }
    if (previous && !selectedBank()) data.warnings.push('已保留当前填写的信息，请重新核对。');
    bankHint.textContent = [bankCheck.note, ...data.warnings].filter(Boolean).join(' ') || '已按供应商全称匹配维度表。';
    bankHint.classList.toggle('issue', data.warnings.length > 0);
    syncControls();
  }, debounce ? 320 : 0);
}

function eligibleEntries() {
  return (active?.report?.files ?? []).filter(item => !item.duplicateOf);
}

function documents() {
  const entries = eligibleEntries();
  return {
    batches: entries.filter(e => e.kind === 'payable').map(e => e.payables),
    invoices: entries.filter(e => e.kind === 'invoice').map(e => e.invoice),
    contracts: entries.filter(e => e.kind === 'contract').map(e => e.contract),
  };
}

function updatePayable(bank) {
  const { batches, invoices, contracts } = documents();
  const result = matchPayables(batches, invoices, $('payee').value, contracts, bank && bankCheck.account);
  $('payable-number').value = result.display;
  $('payable-hint').textContent = result.reason;
  $('payable-hint').classList.toggle('issue', !result.number);
}

function uploadProblems(entries) {
  const invoices = entries.filter(item => item.kind === 'invoice');
  const numbers = invoices.map(item => item.invoice?.number).filter(Boolean);
  const problems = [];
  if (!invoices.length) problems.push('请至少纳入一份发票。');
  if (invoices.some(item => !INVOICE_EXTENSION.test(item.file.name))) problems.push('发票需为 PDF、OFD、XML、PNG 或 JPG。');
  if (invoices.some(item => item.file.size > MAX_INVOICE_BYTES)) problems.push('请排除超过 20 MiB 的发票后再运行。');
  if (entries.some(item => !item.file.size || item.file.size > MAX_PAYMENT_BYTES)) problems.push('请排除空文件或超过 64 MiB 的资料。');
  if (entries.reduce((size, item) => size + item.file.size, 0) >= MAX_PAYMENT_BYTES) problems.push('本单资料总量须小于 64 MiB。');
  if (entries.length > 100) problems.push('每单最多处理 100 份资料。');
  if (new Set(numbers).size !== numbers.length) problems.push('请处理重复的发票号码后再运行。');
  return problems;
}

function syncControls() {
  const locked = !connected || busy || workflowState === 'running';
  const frozen = locked || active?.attempted;
  source.disabled = locked;
  groups.disabled = locked || drafts.length === 0;
  details.disabled = frozen || !active?.report;
  const awaitingChoice = bankOptions.length > 1 && !bankChoice.value;
  const bank = selectedBank();
  if (active?.report) updatePayable(bank);
  $('bankCode').value = bank?.bankCode ?? '';
  $('bankName').required = !validBankCode(bank?.bankCode);
  $('bankName').placeholder = $('bankName').required ? '请填写开户银行及支行全称' : '由 OA 按行号查询';
  $('bankName').disabled = $('bankAccount').disabled = lookingUp || awaitingChoice;
  const manualBank = !lookingUp && !awaitingChoice && !bankCheck.error && !bankCheck.account && $('payee').value.trim() && !bank;
  $('bank-review').hidden = !manualBank;
  const account = $('bankAccount').value.replace(/\s+/gu, '');
  $('bankAccount').setCustomValidity(account && (!/^\d+$/.test(account) || !/[1-9]/.test(account)) ? '请核对账号，填写完整数字。' : '');
  const bankReady = !bankCheck.error && (!bankCheck.account || bank) && !lookingUp && !awaitingChoice && (!$('bankName').required || $('bankName').value.trim())
    && /^\d+$/.test(account) && /[1-9]/.test(account) && (!manualBank || bankChecked.checked);
  const entries = eligibleEntries();
  invoiceWarning.hidden = !existingInvoicesOnly.checked || !entries.some(({ kind, invoice }) =>
    kind === 'invoice' && (!/^\d{20}$/.test(invoice?.number) || !Number.isSafeInteger(invoice.grossCents)));
  confirmed.disabled = details.disabled || !bankReady || !invoiceWarning.hidden || uploadProblems(entries).length > 0
    || Boolean(fileRows.querySelector('[data-edited]'));
  run.disabled = confirmed.disabled || !confirmed.checked;
  existingInvoicesOnly.disabled = details.disabled;
  for (const control of fileRows.querySelectorAll('input,select,button')) {
    control.disabled = frozen || control.dataset.excluded === 'true';
  }
}

function showResult(value) {
  const lines = [
    ['OA 收款银行名称', value?.selectedBankName ? [value.selectedBankName] : []],
    ['OA 已引用发票', value?.invoiceReceipts],
    ['已填字段', value?.filled],
    ['OA 待人工核对', value?.manual],
    ['附件', value?.attachmentNames],
  ].filter(([, items]) => Array.isArray(items) && items.length);
  if (value?.scanVerified) lines.unshift(['发票云', [`已勾选并核对 ${value.invoiceCount} 张发票，请复核分摊金额和应付单号`]]);
  else if (value?.scanStarted) lines.unshift(['发票云', ['已打开扫描录入，请在 OA 核对发票结果']]);
  result.replaceChildren(...lines.flatMap(([label, items]) => [element('dt', label), element('dd', items.join('、'))]));
  result.hidden = lines.length === 0;
}

function schedulePoll(task) {
  clearTimeout(pollTimer);
  if (workflowState === 'running') pollTimer = setTimeout(readStatus, 1100, task);
}

function showWorkflow(data) {
  if (!Object.hasOwn(states, data.state)) throw new Error('本机助手返回了未知的运行状态。');
  if (active && data.task !== active.task) throw new Error('本单和回执不匹配，请到 OA 核对。');
  connected = true;
  workflowState = data.state;
  if (!oaUrl.value && typeof data.oaUrl === 'string') oaUrl.value = data.oaUrl;
  setStatus(data.message || data.result?.message || states[workflowState]);
  if (active?.attempted) active.result = data.result;
  if (active && workflowState === 'error' && data.retryable) active.attempted = false;
  showResult(data.result);
  syncControls();
  schedulePoll(data.task);
}

function statusUrl(task) {
  return Number.isSafeInteger(task) ? '/api/status?task=' + task : '/api/status';
}

async function readStatus(task) {
  try {
    const data = await api(statusUrl(task));
    if (task && data.task !== task) throw new Error('本单和回执不匹配，请到 OA 核对。');
    showWorkflow(data);
  } catch (error) {
    setStatus(error.message, 'error');
    schedulePoll(task);
  }
}

function setSummary(message, notices = []) {
  summary.textContent = message;
  summary.hidden = !message;
  warnings.replaceChildren(...notices.map(text => element('li', text)));
  warnings.hidden = notices.length === 0;
}

function invoiceInfo(item) {
  if (item?.duplicateOf) return '同内容文件已纳入，本件跳过';
  if (item?.payables) return item.payables.map(doc => doc.number + ' · ' + formatCents(doc.grossCents) + ' 元').join('，');
  if (!item?.invoice) return item?.issue || '';
  const { number, date, grossCents } = item.invoice;
  const info = [number, date, Number.isSafeInteger(grossCents) ? `${formatCents(grossCents)} 元` : '金额待核对'];
  if (item.issue) info.push(item.issue);
  return info.filter(Boolean).join(' / ');
}

function contractInfo(draft, { contract: { number, month, totalCents, rows, term }, file }) {
  const details = element('details');
  const amount = Number.isSafeInteger(totalCents) ? formatCents(totalCents) + ' 元' : '金额待核对';
  details.append(element('summary', [number || '编号待核对', month || '月份待核对', amount, termLabel(term)].join(' · ')));
  if (term?.source) details.append(element('p', term.source));
  const code = element('input');
  code.value = number;
  code.placeholder = '合同编号';
  code.setAttribute('aria-label', file.name + ' 合同编号');
  const signed = element('input');
  signed.type = 'month';
  signed.value = month;
  signed.setAttribute('aria-label', file.name + ' 签署月份');
  const apply = element('button', '更新编号和月份');
  apply.type = 'button';
  details.addEventListener('input', () => {
    confirmed.checked = false;
    details.dataset.edited = 'true';
    syncControls();
  });
  apply.addEventListener('click', () => {
    draft.edits.set(file, { number: code.value.trim(), month: signed.value });
    void analyse(draft);
  });
  details.append(code, signed, apply);
  const list = element('ul');
  for (const row of rows) {
    const value = Number.isSafeInteger(row.amountCents) ? formatCents(row.amountCents) + ' 元' : '金额待核对';
    const price = row.price ? `${row.taxIncluded ? '含税' : ''}单价 ${row.price} 元` : '单价待核对';
    list.append(element('li', [row.code || '无编码', row.name || '品名待核对',
      `${row.quantity || '?'}${row.unit || ''}`, price, value].join('　')));
  }
  details.append(list);
  return details;
}

function renderFiles(draft) {
  const byPath = new Map((draft.report?.files ?? []).map(item => [item.path, item]));
  const rows = draft.group.files.map(item => {
    const { path, file } = item;
    const checked = !draft.excluded.has(path);
    const included = element('input');
    included.type = 'checkbox';
    included.checked = checked;
    included.setAttribute('aria-label', `纳入 ${file.name}`);
    included.addEventListener('change', () => {
      if (included.checked) draft.excluded.delete(path);
      else draft.excluded.add(path);
      void analyse(draft);
    });

    const category = element('select');
    category.setAttribute('aria-label', `${file.name} 的类型`);
    category.dataset.excluded = String(!checked);
    for (const [key, label] of Object.entries(kinds)) {
      const option = element('option', label);
      option.value = key;
      category.append(option);
    }
    const entry = byPath.get(path);
    category.value = draft.overrides.get(path) || entry?.kind || item.kind;
    category.addEventListener('change', () => {
      draft.overrides.set(path, category.value);
      void analyse(draft);
    });

    const row = element('tr');
    const checkbox = element('td');
    const kind = element('td');
    checkbox.append(included);
    kind.append(category);
    const description = element('td', checked ? invoiceInfo(entry) : '已排除');
    if (entry?.contract) description.replaceChildren(contractInfo(draft, entry));
    row.append(checkbox, element('td', path), kind, description);
    return row;
  });
  fileRows.replaceChildren(...rows);
  fileTable.hidden = rows.length === 0;
}

function showDateHint(paymentDate) {
  const hint = $('date-hint');
  const manual = $('date').value && $('date').value !== paymentDate.date;
  hint.textContent = (manual ? '已保留手填日期。' : '') + paymentDate.hint;
  hint.classList.toggle('issue', !paymentDate.date || Boolean(manual));
}

function fillSuggestions(draft, report) {
  const { order, contractAmount, notes, prepayment } = report.contract;
  const fullAmount = prepayment === '否' && formatCents(report.grossCents) === contractAmount && report.grossCents > 0;
  const suggestions = { payee: report.payee, company: report.buyer || '', order, contractAmount, notes, prepayment,
    date: report.paymentDate.date, paymentAmount: fullAmount ? contractAmount : '' };
  for (const [name, value] of Object.entries(suggestions)) {
    const input = $(name);
    if (input.value === (draft.suggestions[name] ?? '')) input.value = value;
  }
  draft.suggestions = suggestions;
  showDateHint(report.paymentDate);
  matchBank({ preserve: true });
  gross.value = Number.isSafeInteger(report.grossCents) ? formatCents(report.grossCents) : '';
}

async function analyse(draft) {
  confirmed.checked = false;
  busy = true;
  syncControls();
  setSummary('正在读取本组资料…');
  try {
    const files = draft.group.files.filter(item => !draft.excluded.has(item.path))
      .map(item => ({ ...item, kind: draft.overrides.get(item.path) || item.kind, manualKind: draft.overrides.has(item.path) }));
    const report = await inspectGroup({ ...draft.group, files }, readInvoice, async file => {
      const data = await readContract(file);
      const edits = draft.edits.get(file);
      if (!edits) return data;
      const warnings = data.warnings.filter(message => !(edits.number && message.startsWith('合同编号')) &&
        !(edits.month && message.includes('签署月份')));
      return { ...data, ...edits, warnings };
    }, file => api('/api/payable', { method: 'POST', body: file, headers: { 'x-file-name': encodeURIComponent(file.name) } }));
    draft.report = report;
    fillSuggestions(draft, report);
    const eligible = eligibleEntries();
    const invoices = eligible.filter(item => item.kind === 'invoice');
    const notices = [...report.warnings, ...uploadProblems(eligible)];
    const duplicates = report.files.length - eligible.length;
    const count = `纳入 ${eligible.length} 件资料，其中 ${invoices.length} 张发票、${eligible.filter(item => item.kind === 'contract').length} 份合同`;
    setSummary(duplicates ? `${count}，跳过 ${duplicates} 件重复资料。` : `${count}。`, notices);
  } catch (error) {
    draft.report = null;
    gross.value = '';
    setSummary('', [error.message || '无法读取本组付款资料。']);
  } finally {
    busy = false;
    renderFiles(draft);
    syncControls();
  }
}

function captureFields() {
  return Object.fromEntries(fields.map(name => [name, $(name).value.trim()]));
}

function openGroup(index) {
  ++lookupVersion;
  clearTimeout(lookupTimer);
  lookingUp = false;
  bankOptions = [];
  bankCheck = {};
  $('bank-choices').hidden = true;
  bankChecked.checked = false;
  if (active) active.values = captureFields();
  $('date-hint').textContent = '';
  $('payable-number').value = $('payable-hint').textContent = '';
  active = drafts[index] ?? null;
  history.replaceState({ task: active?.task }, '');
  existingInvoicesOnly.checked = false;
  $('invoice-options').open = false;
  for (const name of fields) $(name).value = active?.values[name] ?? '';
  gross.value = '';
  confirmed.checked = false;
  showResult(active?.result);
  if (active) {
    if (active.attempted) setStatus('本组已运行，请在 OA 核对。');
    else if (workflowState !== 'running') setStatus(states.idle);
    renderFiles(active);
    void analyse(active);
  } else {
    fileRows.replaceChildren();
    fileTable.hidden = true;
    setStatus(states.idle, 'idle');
    setSummary('没有找到可用资料，已跳过「已提交OA」等已提交目录。请选择本次未提交的资料。');
    syncControls();
  }
}

folder.addEventListener('change', () => {
  const selected = groupFiles([...folder.files]);
  drafts = selected.map(group => ({
    group, excluded: new Set(), overrides: new Map(), edits: new Map(),
    values: { currency: '人民币', exchangeRate: '1' }, suggestions: {},
  }));
  active = null;
  groups.replaceChildren(...drafts.map(({ group }, index) => {
    const option = element('option', group.name);
    option.value = String(index);
    return option;
  }));
  openGroup(0);
});

groups.addEventListener('change', () => openGroup(Number(groups.value)));
$('date').addEventListener('input', () => showDateHint(active.report.paymentDate));
$('payee').addEventListener('input', () => {
  matchBank({ debounce: true });
});
$('refresh-bank').addEventListener('click', () => matchBank());
bankChoice.addEventListener('change', () => {
  active.chosenBank = bankChoice.value ? bankOptions[Number(bankChoice.value)] : null;
  setBank(active.chosenBank);
  const bank = selectedBank();
  bankHint.classList.toggle('issue', !bank);
  bankHint.textContent = bank ? '已选定本次收款账号。'
    : active.chosenBank ? '请按原件补全银行名称和账号。' : '请选择本次收款账号。';
  syncControls();
});
for (const name of ['bankName', 'bankAccount']) $(name).addEventListener('input', () => {
  bankChecked.checked = false;
  if (bankCheck.error || (bankCheck.account && !selectedBank())) {
    bankHint.classList.add('issue');
    bankHint.textContent = bankCheck.error || '银行信息与合同及维度表不一致，请点击「重新匹配」。';
    return;
  }
  bankHint.classList.toggle('issue', !selectedBank());
  bankHint.textContent = selectedBank() ? '已匹配维度表。' : '已手动修改，请核对银行全称和账号。';
  const account = $('bankAccount').value.replace(/\s+/gu, '');
  if (account && (!/^\d+$/.test(account) || !/[1-9]/.test(account))) bankHint.textContent = '请核对收款账号，填写完整数字。';
});
details.addEventListener('input', () => {
  confirmed.checked = false;
  syncControls();
});
existingInvoicesOnly.addEventListener('change', () => {
  confirmed.checked = false;
  syncControls();
});
confirmed.addEventListener('change', syncControls);

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (run.disabled || !form.reportValidity()) return;
  const draft = active;
  const data = new FormData();
  const bank = selectedBank();
  data.append('fields', JSON.stringify({
    ...captureFields(), oaUrl: oaUrl.value.trim(), confirmed: confirmed.checked,
    contractAccountVerified: Boolean(bankCheck.account),
    existingInvoicesOnly: existingInvoicesOnly.checked,
    bankCode: bank?.bankCode || '', bankManual: !bank && bankChecked.checked, bankChosen: bankOptions.length > 1,
  }));
  for (const item of eligibleEntries()) {
    data.append(['invoice', 'payable', 'contract'].includes(item.kind) ? item.kind : 'attachment', item.file, item.file.name);
  }

  confirmed.checked = false;
  busy = true;
  syncControls();
  setStatus('正在把本组资料交给本机助手…', 'running');
  try {
    const response = await api('/api/prepare', { method: 'POST', body: data });
    draft.task = response.task;
    draft.attempted = true;
    // Keep only the run number on this page, so a refresh cannot swap its receipt.
    history.replaceState({ task: response.task }, '');
    showWorkflow(response);
  } catch (error) {
    setStatus(error.message, 'error');
  } finally {
    busy = false;
    syncControls();
  }
});

async function connectBrowser() {
  const task = history.state?.task;
  if (token) {
    form.hidden = false;
    return readStatus(task);
  }
  const keyName = 'payment-browser';
  // A reload of the same paired tab may resume status, never re-run the application.
  try {
    token = sessionStorage.getItem(keyName);
    if (token) {
      showWorkflow(await api(statusUrl(task)));
      form.hidden = false;
      return;
    }
  } catch { /* A closed or restarted assistant requires a fresh pairing. */ }
  $('pairing').hidden = false;
  const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(location.origin + '/' + token));
  $('pair-code').textContent = hex(new Uint8Array(digest)).slice(0, 24);
  $('pair').disabled = false;
  $('pair').addEventListener('click', async () => {
    $('pair').disabled = true;
    try {
      const data = await api('/api/pair', { method: 'POST' });
      try { sessionStorage.setItem(keyName, token); } catch { /* Private tab without storage. */ }
      showWorkflow(data);
      $('pairing').hidden = true;
      form.hidden = false;
    } catch (error) {
      $('pair-message').textContent = error.message;
      $('pair').disabled = false;
    }
  });
}

form.reset();
void connectBrowser();
