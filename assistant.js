'use strict';

const form = document.querySelector('#workflow');
const source = document.querySelector('#source');
const fieldset = document.querySelector('#review-fields');
const oaUrl = document.querySelector('#oa-url');
const fileInput = document.querySelector('#contract-file');
const fileField = document.querySelector('#contract-file-field');
const queueStatus = document.querySelector('#queue-status');
const queueResults = document.querySelector('#queue-results');
const company = document.querySelector('#company');
const stamp = document.querySelector('#stamp');
const stockOaStatus = document.querySelector('#stock-oa-status');
const stockOaNumber = document.querySelector('#stock-oa-number');
const stockOaNumberField = document.querySelector('#stock-oa-number-field');
const stockRevision = document.querySelector('#stock-revision');
const revisionFields = stockRevision.querySelector('fieldset');
const reviseStock = stockRevision.querySelector('button');
const revisionStatus = document.querySelector('#revision-stock-status');
const revisionNumber = document.querySelector('#revision-stock-number');
const revisionNumberField = document.querySelector('#revision-stock-number-field');
const payment = document.querySelector('#payment');
const paymentRequired = document.querySelector('#payment-required');
const terms = document.querySelector('#terms');
const termsField = document.querySelector('#terms-field');
const importStatus = document.querySelector('#import-status');
const importNotices = document.querySelector('#import-notices');
const actions = document.querySelector('#actions');
const status = document.querySelector('#workflow-status');
const requestId = document.querySelector('#request-id');
const classificationFields = [document.querySelector('#contract-type'), document.querySelector('#contract-nature')];
const run = document.querySelector('#run');
const resume = document.querySelector('#resume');
const nextContract = document.querySelector('#next-contract');
const token = location.hash.slice(1);
const fields = [...fieldset.elements].filter(field => field.name);
const ongoingStates = new Set(['running', 'needs-input']);
const states = new Set(['idle', ...ongoingStates, 'saved', 'save-uncertain', 'error']);
const defaultMessage = {
  idle: '选择合同并核对资料后，点击「填表并保存」。',
  running: '正在处理，请查看 OA 窗口。',
  'needs-input': '请在 OA 窗口补齐资料，再点击「复查并保存」。',
  saved: '草稿已保存，请在 OA 复核后提交。',
  'save-uncertain': '保存结果待确认，请到 OA 草稿列表核对。可继续处理其他合同。',
  error: '操作未完成，请查看 OA 窗口。',
};
let state = 'idle';
let connected = false;
let busy = false;
let hasFile = false;
let suggestedStamp = '';
let pollTimer;
let actionVersion = 0;
let activeStock;
let selectedFiles = [];
let selectionId;
let fileIndex = -1;
let batchActive = false;
let batchClassification;
let currentDraftId = '';
const fileResults = new Map();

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
  const uncertain = state === 'save-uncertain';
  const needsInput = state === 'needs-input';
  const isBatch = selectedFiles.length > 1;
  source.disabled = !connected || busy || inProgress;
  fileField.hidden = uncertain;
  oaUrl.disabled = uncertain;
  fieldset.disabled = !connected || !hasFile || busy || inProgress || state !== 'idle';
  // In a batch the server checks for an existing receipt before requiring new draft fields.
  form.noValidate = isBatch;
  run.disabled = fieldset.disabled;
  run.textContent = isBatch ? '批量保存草稿' : '填表并保存';
  run.hidden = needsInput || uncertain || state === 'saved';
  resume.hidden = !needsInput;
  resume.disabled = busy;
  const hasNext = fileIndex + 1 < selectedFiles.length;
  const canSkip = hasNext && (state === 'error' || fileResults.get(fileIndex) === '读取失败');
  nextContract.hidden = !uncertain && state !== 'saved' && !canSkip;
  nextContract.disabled = !connected || busy;
  if (canSkip) nextContract.textContent = '跳过此文件，继续下一份';
  else if (uncertain) nextContract.textContent = hasNext ? '处理队列中的下一份' : '处理其他合同';
  else nextContract.textContent = '继续处理下一份';
  stockRevision.hidden = !needsInput;
  revisionFields.disabled = busy || !needsInput;
  reviseStock.disabled = revisionFields.disabled;
}

function showMessage(message, mode = state) {
  actions.dataset.state = mode;
  status.textContent = message;
}

function showQueue() {
  const isBatch = selectedFiles.length > 1;
  queueStatus.hidden = !isBatch;
  queueResults.hidden = !isBatch || !fileResults.size;
  if (!isBatch) return;
  const remaining = selectedFiles.length - fileIndex - 1;
  queueStatus.textContent = `第 ${fileIndex + 1} / ${selectedFiles.length} 份 · 后续 ${remaining} 份 · ${selectedFiles[fileIndex].name}`;
  queueResults.replaceChildren(...[...fileResults].map(([index, result]) => {
    const item = document.createElement('li');
    item.textContent = `${index + 1}. ${selectedFiles[index].name} · ${result}`;
    return item;
  }));
}

function showState(data) {
  if (!states.has(data.state)) throw new Error('工作流返回了无法识别的状态。');
  connected = true;
  state = data.state;
  currentDraftId = state === 'saved' && /^[1-9]\d*$/u.test(data.requestId ?? '') ? data.requestId : '';
  if (!oaUrl.value && data.oaUrl) oaUrl.value = data.oaUrl;
  if (state === 'saved' || state === 'save-uncertain' || state === 'error') {
    hasFile = false;
    if (!currentDraftId) batchActive = false;
  }
  if (fileIndex >= 0) {
    if (currentDraftId) fileResults.set(fileIndex, `草稿记录 ID ${currentDraftId}`);
    if (state === 'save-uncertain') fileResults.set(fileIndex, '保存结果待核对');
    if (state === 'error') fileResults.set(fileIndex, '处理失败');
    showQueue();
  }
  if (ongoingStates.has(state)) {
    const stock = JSON.stringify([data.stockOa, data.stockNumber]);
    if (stock !== activeStock) {
      activeStock = stock;
      revisionStatus.value = data.stockOa === 'yes' || data.stockOa === 'no' ? data.stockOa : '';
      revisionNumber.value = data.stockNumber || '';
      syncStockNumber(revisionStatus, revisionNumber, revisionNumberField);
    }
  } else {
    activeStock = undefined;
  }
  let message = data.message || defaultMessage[state];
  if (state === 'saved') {
    if (!currentDraftId) message = '未取得有效的草稿编号，已停止。请到 OA 核对当前合同。';
    else if (data.batchMessage) message += data.batchMessage;
    else if (selectedFiles.length <= 1) message += '回到此页可继续处理下一份。';
    else if (fileIndex + 1 === selectedFiles.length) message += '本批处理结束，请核对草稿记录。';
    else if (!batchActive) message += '本批已暂停，确认后可继续处理下一份。';
  } else if (selectedFiles.length > 1 && ['needs-input', 'save-uncertain', 'error'].includes(state)) {
    message = `批次停在当前合同。${message}`;
  }
  showMessage(message);
  requestId.textContent = currentDraftId ? `草稿记录 ID ${currentDraftId}` : '';
  requestId.hidden = !currentDraftId;
  syncControls();
  schedulePoll();
}

function schedulePoll() {
  clearTimeout(pollTimer);
  if (!busy && ongoingStates.has(state)) pollTimer = setTimeout(readState, 1200);
}

async function readState() {
  const version = actionVersion;
  try {
    const data = await api('/api/state');
    if (version === actionVersion) {
      showState(data);
      advanceBatch();
    }
  } catch (error) {
    if (version !== actionVersion) return;
    batchActive = false;
    showMessage(selectedFiles.length > 1 ? `批次停在当前合同。${error.message}` : error.message, 'error');
    schedulePoll();
  }
}

function setBusy(isBusy) {
  busy = isBusy;
  if (busy) actionVersion += 1;
  syncControls();
  schedulePoll();
}

function syncTerms() {
  const show = payment.value === '有账期';
  termsField.hidden = !show;
  terms.disabled = !show;
  terms.required = show;
  if (!show) terms.value = '';
}

function syncStockNumber(selection, number, field) {
  const hasStockOa = selection.value === 'yes';
  field.hidden = !hasStockOa;
  number.disabled = !hasStockOa;
  number.required = hasStockOa;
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
  const conflicts = [];
  if (batchClassification && fileIndex > batchClassification.index) {
    for (const field of classificationFields) {
      const original = data.fields?.[field.name];
      const suggested = batchClassification.values[field.name];
      if (original == null || data.inferredClassification?.includes(field.name)) field.value = suggested;
      else if (original !== suggested) conflicts.push(field.name);
    }
  }
  suggestedStamp = '';
  updateStamp();
  payment.required = data.fields?.[payment.name] === '';
  paymentRequired.hidden = !payment.required;
  syncTerms();
  stockOaStatus.value = stockOaNumber.value.trim() ? 'yes' : '';
  syncStockNumber(stockOaStatus, stockOaNumber, stockOaNumberField);
  showImport('文件已读取，请核对识别结果和带星号的字段。', notices);
  return conflicts;
}

async function importContract(index, runAfterImport = false) {
  fileIndex = index;
  const file = selectedFiles[index];
  hasFile = false;
  currentDraftId = '';
  setBusy(true);
  showQueue();
  showImport('正在读取合同…');
  try {
    const data = await api('/api/import', {
      method: 'POST',
      headers: {
        'x-file-name': encodeURIComponent(file.name),
        'x-contract-selection': selectionId,
        'x-contract-position': `${index + 1}/${selectedFiles.length}`,
      },
      body: file,
    });
    const conflicts = fillImported(data);
    hasFile = true;
    state = 'idle';
    activeStock = undefined;
    requestId.textContent = '';
    requestId.hidden = true;
    if (conflicts.length) {
      batchActive = false;
      showMessage(`「${conflicts.join('、')}」与本批首次确认的值不一致，请核对当前合同后继续。`, 'error');
    } else {
      showMessage(selectedFiles.length > 1 ? '点击「批量保存草稿」后，将按顺序处理本批合同。' : defaultMessage.idle);
    }
  } catch (error) {
    batchActive = false;
    fileResults.set(index, '读取失败');
    if (index + 1 === selectedFiles.length) fileInput.value = '';
    showQueue();
    showImport('', [error.message]);
    if (selectedFiles.length > 1) showMessage('批次停在当前合同。请核对读取错误。', 'error');
  } finally {
    setBusy(false);
  }
  if (runAfterImport && hasFile && batchActive) runCurrent();
}

fileInput.addEventListener('click', () => {
  if (!hasFile) fileInput.value = '';
});
fileInput.addEventListener('change', () => {
  if (busy || ongoingStates.has(state)) return;
  selectedFiles = [...fileInput.files];
  selectionId = selectedFiles.length ? crypto.randomUUID() : undefined;
  batchActive = false;
  batchClassification = undefined;
  fileResults.clear();
  if (selectedFiles.length) {
    void importContract(0);
  } else {
    fileIndex = -1;
    hasFile = false;
    showQueue();
    showImport('');
    syncControls();
  }
});

async function sendAction(path, options) {
  setBusy(true);
  try {
    showState(await api(path, { method: 'POST', ...options }));
  } catch (error) {
    batchActive = false;
    showMessage(selectedFiles.length > 1 ? `批次停在当前合同。${error.message}` : error.message, 'error');
  } finally {
    setBusy(false);
    advanceBatch();
  }
}

function advanceBatch() {
  if (!batchActive || busy || !currentDraftId) return;
  if (fileIndex + 1 < selectedFiles.length) void importContract(fileIndex + 1, true);
  else batchActive = false;
}

function runCurrent() {
  const fieldsToSave = fields.filter(field => !field.disabled && field.value.trim())
    .map(field => [field.name, field.value.trim()]);
  void sendAction('/api/run', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      oaUrl: oaUrl.value.trim(),
      stockOa: stockOaStatus.value,
      fields: Object.fromEntries(fieldsToSave),
      ...(batchActive ? { batch: true } : {}),
    }),
  });
}

form.addEventListener('submit', event => {
  event.preventDefault();
  if (!hasFile || busy || state !== 'idle') return;
  const isBatch = selectedFiles.length > 1;
  if (!isBatch && !form.reportValidity()) return;
  if (isBatch && (!batchClassification || batchClassification.index === fileIndex)) {
    const values = Object.fromEntries(classificationFields.map(field => [field.name, field.value]));
    batchClassification = classificationFields.every(field => field.value) ? { index: fileIndex, values } : undefined;
  }
  batchActive = isBatch;
  runCurrent();
});

resume.addEventListener('click', () => {
  if (busy || state !== 'needs-input') return;
  batchActive = selectedFiles.length > 1;
  void sendAction('/api/resume');
});
stockRevision.addEventListener('submit', event => {
  event.preventDefault();
  if (busy || state !== 'needs-input' || !stockRevision.reportValidity()) return;
  batchActive = selectedFiles.length > 1;
  void sendAction('/api/revise-stock', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      stockOa: revisionStatus.value,
      number: revisionStatus.value === 'yes' ? revisionNumber.value.trim() : '',
    }),
  });
});
nextContract.addEventListener('click', () => {
  if (nextContract.disabled || nextContract.hidden) return;
  if (fileIndex + 1 < selectedFiles.length) {
    void importContract(fileIndex + 1);
  } else {
    fileInput.value = '';
    fileInput.click();
  }
});
company.addEventListener('input', updateStamp);
stockOaStatus.addEventListener('change', () => syncStockNumber(stockOaStatus, stockOaNumber, stockOaNumberField));
revisionStatus.addEventListener('change', () => syncStockNumber(revisionStatus, revisionNumber, revisionNumberField));
payment.addEventListener('change', syncTerms);
syncTerms();
syncStockNumber(stockOaStatus, stockOaNumber, stockOaNumberField);
if (token) void readState();
else showMessage('请从工作流启动入口打开这个页面。', 'error');
