import { formatCents, groupFiles, INVOICE_EXTENSION, inspectGroup, MAX_INVOICE_BYTES, MAX_PAYMENT_BYTES } from './payment-data.mjs';

const $ = id => document.getElementById(id);
const form = $('payment-form');
const source = $('source');
const folder = $('folder');
const groups = $('groups');
const details = $('details');
const confirmed = $('confirmed');
const run = $('run');
const status = $('status');
const result = $('result');
const summary = $('summary');
const warnings = $('warnings');
const fileTable = $('file-table');
const fileRows = $('file-rows');
const oaUrl = $('oaUrl');
const gross = $('gross');
const token = location.hash.slice(1);
const fields = ['payee', 'company', 'currency', 'date', 'order', 'contractAmount', 'notes', 'paymentAmount', 'apNumber', 'prepayment', 'title'];
const kinds = { invoice: '发票', contract: '合同', receipt: '入库单', statement: '对账单', other: '其他资料' };
const states = {
  idle: '选择资料并核对后运行。',
  running: '正在处理，请查看 OA 窗口。',
  review: '请在 OA 核对表单、附件和发票。',
  error: '处理未完成，请查看 OA 窗口。',
};
const invoiceReads = new WeakMap();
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
    const job = api('/api/invoice', { method: 'POST', body: file, headers: { 'Content-Type': 'application/pdf' } })
      .catch(error => {
        invoiceReads.delete(file);
        throw error;
      });
    invoiceReads.set(file, job);
  }
  return invoiceReads.get(file);
}

function eligibleEntries() {
  return (active?.report?.files ?? []).filter(item => !item.duplicateOf);
}

function isHistorical(group) {
  return group.historic || group.files.some(({ file, path }) => [path, file.webkitRelativePath].some(value =>
    (value || '').split('/').slice(0, -1).some(part => /^已提交oa$/iu.test(part.normalize('NFKC').replace(/\s+/gu, '')))));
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
  confirmed.disabled = details.disabled || active.historical || uploadProblems(eligibleEntries()).length > 0;
  run.disabled = confirmed.disabled || !confirmed.checked;
  for (const control of fileRows.querySelectorAll('input,select')) {
    control.disabled = frozen || control.dataset.excluded === 'true';
  }
}

function showResult(value) {
  const lines = [
    ['已填字段', value?.filled],
    ['OA 待人工核对', value?.manual],
    ['附件', value?.attachmentNames],
  ].filter(([, items]) => Array.isArray(items) && items.length);
  if (value?.scanStarted) lines.unshift(['发票云', ['已打开扫描录入，请在 OA 核对发票结果']]);
  result.replaceChildren(...lines.flatMap(([label, items]) => [element('dt', label), element('dd', items.join('、'))]));
  result.hidden = lines.length === 0;
}

function schedulePoll() {
  clearTimeout(pollTimer);
  if (workflowState === 'running') pollTimer = setTimeout(readStatus, 1100);
}

function showWorkflow(data) {
  if (!Object.hasOwn(states, data.state)) throw new Error('本机助手返回了未知的运行状态。');
  connected = true;
  workflowState = data.state;
  if (!oaUrl.value && typeof data.oaUrl === 'string') oaUrl.value = data.oaUrl;
  setStatus(data.message || data.result?.message || states[workflowState]);
  if (active?.attempted) active.result = data.result;
  if (active && workflowState === 'error' && data.retryable) active.attempted = false;
  showResult(data.result);
  syncControls();
  schedulePoll();
}

async function readStatus() {
  try {
    showWorkflow(await api('/api/status'));
  } catch (error) {
    setStatus(error.message, 'error');
    schedulePoll();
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
  if (!item?.invoice) return item?.issue || '';
  const { number, date, grossCents } = item.invoice;
  const info = [number, date, Number.isSafeInteger(grossCents) ? `${formatCents(grossCents)} 元` : '金额待核对'];
  if (item.issue) info.push(item.issue);
  return info.filter(Boolean).join(' / ');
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
    category.value = draft.overrides.get(path) || item.kind;
    category.addEventListener('change', () => {
      draft.overrides.set(path, category.value);
      void analyse(draft);
    });

    const row = element('tr');
    const checkbox = element('td');
    const kind = element('td');
    checkbox.append(included);
    kind.append(category);
    row.append(checkbox, element('td', path), kind, element('td', checked ? invoiceInfo(byPath.get(path)) : '已排除'));
    return row;
  });
  fileRows.replaceChildren(...rows);
  fileTable.hidden = rows.length === 0;
}

function fillSuggestions(draft, report) {
  const suggestions = { payee: report.seller || '', company: report.buyer || '' };
  for (const [name, value] of Object.entries(suggestions)) {
    const input = $(name);
    if (input.value === (draft.suggestions[name] ?? '')) input.value = value;
  }
  draft.suggestions = suggestions;
  gross.value = Number.isSafeInteger(report.grossCents) ? formatCents(report.grossCents) : '';
}

async function analyse(draft) {
  confirmed.checked = false;
  busy = true;
  syncControls();
  setSummary('正在读取本组资料…');
  try {
    const files = draft.group.files.filter(item => !draft.excluded.has(item.path))
      .map(item => ({ ...item, kind: draft.overrides.get(item.path) || item.kind }));
    const report = await inspectGroup({ ...draft.group, files }, readInvoice);
    draft.report = report;
    fillSuggestions(draft, report);
    const eligible = eligibleEntries();
    const invoices = eligible.filter(item => item.kind === 'invoice');
    const notices = [...report.warnings, ...uploadProblems(eligible)];
    if (draft.historical) notices.unshift('所选路径包含「已提交OA」，本组仅可核对。');
    const duplicates = report.files.length - eligible.length;
    const count = `纳入 ${eligible.length} 件资料，其中 ${invoices.length} 张发票`;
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
  if (active) active.values = captureFields();
  active = drafts[index] ?? null;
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
    setSummary('没有找到可用的资料文件。');
    syncControls();
  }
}

folder.addEventListener('change', () => {
  const selected = groupFiles([...folder.files]);
  drafts = selected.map(group => ({
    group, historical: isHistorical(group), excluded: new Set(), overrides: new Map(), values: { currency: '人民币' }, suggestions: {},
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
details.addEventListener('input', () => {
  confirmed.checked = false;
  syncControls();
});
confirmed.addEventListener('change', syncControls);

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (run.disabled || !form.reportValidity()) return;
  const draft = active;
  const data = new FormData();
  data.append('fields', JSON.stringify({ ...captureFields(), oaUrl: oaUrl.value.trim(), confirmed: confirmed.checked }));
  for (const item of eligibleEntries()) {
    data.append(item.kind === 'invoice' ? 'invoice' : 'attachment', item.file, item.file.name);
  }

  confirmed.checked = false;
  busy = true;
  syncControls();
  setStatus('正在把本组资料交给本机助手…', 'running');
  try {
    const response = await api('/api/prepare', { method: 'POST', body: data });
    draft.attempted = true;
    showWorkflow(response);
  } catch (error) {
    setStatus(error.message, 'error');
  } finally {
    busy = false;
    syncControls();
  }
});

if (token) void readStatus();
else setStatus('请通过启动器打开本机助手。', 'error');
