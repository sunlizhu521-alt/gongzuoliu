'use strict';

const form = document.querySelector('#workflow');
const source = document.querySelector('#source');
const fieldset = document.querySelector('#review-fields');
const oaUrl = document.querySelector('#oa-url');
const fileInput = document.querySelector('#contract-file');
const company = document.querySelector('#company');
const stamp = document.querySelector('#stamp');
const stockOaStatus = document.querySelector('#stock-oa-status');
const stockOaNumber = document.querySelector('#stock-oa-number');
const stockOaNumberField = document.querySelector('#stock-oa-number-field');
const payment = document.querySelector('#payment');
const terms = document.querySelector('#terms');
const termsField = document.querySelector('#terms-field');
const importStatus = document.querySelector('#import-status');
const importNotices = document.querySelector('#import-notices');
const actions = document.querySelector('#actions');
const status = document.querySelector('#workflow-status');
const requestId = document.querySelector('#request-id');
const run = document.querySelector('#run');
const resume = document.querySelector('#resume');
const nextContract = document.querySelector('#next-contract');
const token = location.hash.slice(1);
const fields = [...fieldset.elements].filter(field => field.name);
const ongoingStates = new Set(['running', 'needs-input']);
const states = new Set(['idle', ...ongoingStates, 'saved', 'error']);
const defaultMessage = {
  idle: '选择合同并核对资料后，点击「填表并保存」。',
  running: '正在处理，请查看 OA 窗口。',
  'needs-input': '请在 OA 窗口补齐资料，再点击「复查并保存」。',
  saved: '草稿已保存，请在 OA 复核后提交。',
  error: '操作未完成，请查看 OA 窗口。',
};
let state = 'idle';
let connected = false;
let busy = false;
let hasFile = false;
let suggestedStamp = '';
let pollTimer;

async function api(path, options = {}) {
  const headers = new Headers(options.headers);
  headers.set('x-workflow-token', token);
  const response = await fetch(path, { ...options, headers, cache: 'no-store' });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    throw new Error(data.error || '工作流连接失败，请检查窗口是否仍然打开。');
  }
  return data;
}

function syncControls() {
  const inProgress = ongoingStates.has(state);
  source.disabled = !connected || busy || inProgress;
  fieldset.disabled = !connected || !hasFile || busy || inProgress || state !== 'idle';
  run.disabled = fieldset.disabled;
  run.hidden = state === 'needs-input' || state === 'saved';
  resume.hidden = state !== 'needs-input';
  resume.disabled = busy;
  nextContract.hidden = state !== 'saved';
  nextContract.disabled = !connected || busy;
}

function showMessage(message, mode = state) {
  actions.dataset.state = mode;
  status.textContent = message;
}

function showState(data) {
  if (!states.has(data.state)) throw new Error('工作流返回了无法识别的状态。');
  connected = true;
  state = data.state;
  if (!oaUrl.value && data.oaUrl) oaUrl.value = data.oaUrl;
  if (state === 'saved' || state === 'error') hasFile = false;
  const message = data.message || defaultMessage[state];
  showMessage(state === 'saved' ? `${message}回到此页可继续处理下一份。` : message);
  requestId.textContent = data.requestId ? `草稿记录 ID ${data.requestId}` : '';
  requestId.hidden = !data.requestId;
  syncControls();
  schedulePoll();
}

function schedulePoll() {
  clearTimeout(pollTimer);
  if (ongoingStates.has(state)) pollTimer = setTimeout(readState, 1200);
}

async function readState() {
  try {
    showState(await api('/api/state'));
  } catch (error) {
    showMessage(error.message, 'error');
    schedulePoll();
  }
}

function syncTerms() {
  const show = payment.value === '有账期';
  termsField.hidden = !show;
  terms.disabled = !show;
  terms.required = show;
  if (!show) terms.value = '';
}

function syncStockOa() {
  const hasStockOa = stockOaStatus.value === 'yes';
  stockOaNumberField.hidden = !hasStockOa;
  stockOaNumber.disabled = !hasStockOa;
  stockOaNumber.required = hasStockOa;
}

function updateStamp() {
  if (stamp.value && stamp.value !== suggestedStamp) return;
  const value = company.value.trim();
  suggestedStamp = value ? `${value}-合同章` : '';
  stamp.value = suggestedStamp;
}

function showImport(message, notices = []) {
  importStatus.textContent = message;
  importStatus.hidden = !message;
  importNotices.replaceChildren(...notices.map(text => {
    const item = document.createElement('li');
    item.textContent = text;
    return item;
  }));
  importNotices.hidden = notices.length === 0;
}

function fillImported(data) {
  const notices = Array.isArray(data.notices) ? [...data.notices] : [];
  for (const field of fields) {
    const initial = field instanceof HTMLSelectElement
      ? [...field.options].find(option => option.defaultSelected)?.value ?? ''
      : field.defaultValue;
    field.value = data.fields?.[field.name] ?? initial;
    if (data.fields?.[field.name] && !field.value) notices.push(`请在界面核对「${field.name}」的 OA 选项。`);
  }
  suggestedStamp = '';
  updateStamp();
  syncTerms();
  stockOaStatus.value = stockOaNumber.value.trim() ? 'yes' : '';
  syncStockOa();
  showImport('文件已读取，请核对识别结果和带星号的字段。', notices);
}

fileInput.addEventListener('change', async () => {
  const file = fileInput.files[0];
  hasFile = false;
  if (!file) { syncControls(); return; }
  busy = true;
  syncControls();
  showImport('正在读取合同…');
  try {
    const data = await api('/api/import', {
      method: 'POST',
      headers: { 'x-file-name': encodeURIComponent(file.name) },
      body: file,
    });
    fillImported(data);
    hasFile = true;
    state = 'idle';
    requestId.textContent = '';
    requestId.hidden = true;
    showMessage(defaultMessage.idle);
  } catch (error) {
    fileInput.value = '';
    showImport('', [error.message]);
  } finally {
    busy = false;
    syncControls();
  }
});

async function sendAction(path, options) {
  busy = true;
  syncControls();
  try {
    showState(await api(path, { method: 'POST', ...options }));
  } catch (error) {
    showMessage(error.message, 'error');
  } finally {
    busy = false;
    syncControls();
  }
}

form.addEventListener('submit', event => {
  event.preventDefault();
  if (!hasFile || busy || state !== 'idle' || !form.reportValidity()) return;
  const entries = fields.filter(field => !field.disabled && field.value.trim()).map(field => [field.name, field.value.trim()]);
  void sendAction('/api/run', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ oaUrl: oaUrl.value.trim(), stockOa: stockOaStatus.value, fields: Object.fromEntries(entries) }),
  });
});

resume.addEventListener('click', () => {
  if (!busy && state === 'needs-input') void sendAction('/api/resume');
});
nextContract.addEventListener('click', () => {
  if (nextContract.disabled || state !== 'saved') return;
  fileInput.value = '';
  fileInput.click();
});
company.addEventListener('input', updateStamp);
stockOaStatus.addEventListener('change', syncStockOa);
payment.addEventListener('change', syncTerms);
syncTerms();
syncStockOa();
if (token) void readState();
else showMessage('请从工作流启动入口打开这个页面。', 'error');
