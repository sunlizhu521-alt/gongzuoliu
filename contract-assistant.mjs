import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, parse } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkDraftReady, fillContractReview, isContractReviewUrl, saveContractReview, uploadContractAttachments } from './contract-form.mjs';
import { MAX_CONTRACT_BYTES, readPurchaseContract } from './contract-document.mjs';
import { parseOaUrl, stockOaNumber, validateContractInput } from './contract-input.mjs';
import { draftReceipts, DraftSaveUncertainError } from './draft-receipts.mjs';
import { launchOaBrowser } from './oa-browser.mjs';

const source = dirname(fileURLToPath(import.meta.url));
const STOCK_FIELD = '关联采购备货流程';
const PAYMENT_FIELDS = ['采购合同账期', '预付款比例'];
const BATCH_REQUIRED = ['客户/供应商', '合同类型', '合同性质', '合计金额', '预付款比例'];

function setStockChoice(input, status, value) {
  if (value != null && typeof value !== 'string') throw new Error('请填写完整的备货 OA 号。');
  if (status === 'yes') {
    const number = stockOaNumber(value);
    if (!number) throw new Error('请填写完整的备货 OA 号。');
    input.fields[STOCK_FIELD] = number;
  } else if (status === 'no' && !value?.trim()) {
    delete input.fields[STOCK_FIELD];
  } else {
    throw new Error('请确认这份合同是否有备货 OA 号。');
  }
  input.stockOa = status;
}

async function readBody(request, limit) {
  const limitMessage = limit === MAX_CONTRACT_BYTES ? '合同文件最大支持 24 MiB。' : '申请资料超过大小上限。';
  if (Number(request.headers['content-length']) > limit) throw new Error(limitMessage);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error(limitMessage);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function sendJson(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function uploadName(request) {
  let name;
  try {
    name = decodeURIComponent(request.headers['x-file-name'] ?? '');
  } catch {
    throw new Error('文件名无法识别。');
  }
  if (!['.docx', '.xlsx'].includes(extname(name).toLowerCase()) || /[<>:"/\\|?*\u0000-\u001f]/.test(name)) {
    throw new Error('请选择文件名有效的 Word（.docx）或 Excel（.xlsx）合同。');
  }
  return name;
}

function uploadSelectionId(request) {
  const selectionId = request.headers['x-contract-selection'];
  if (selectionId === undefined) return undefined;
  if (typeof selectionId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(selectionId)) {
    throw new Error('合同选择记录无效，请重新选择文件。');
  }
  return selectionId.toLowerCase();
}

async function openReviewForm(context, oaUrl) {
  const origin = new URL(oaUrl).origin;
  const destination = new URL('/wui/index.html#/main/workflow/add?menuIds=1,12&menuPathIds=1,12', origin);
  const existing = context.pages().find(page => {
    const url = new URL(page.url());
    return url.origin === origin && url.pathname === destination.pathname &&
      url.hash.split('?')[0] === '#/main/workflow/add';
  });
  const catalog = existing ?? await context.newPage();
  await catalog.bringToFront();
  const navigation = { waitUntil: 'domcontentloaded', timeout: 30000 };
  if (existing) await catalog.reload(navigation);
  else await catalog.goto(destination.href, navigation);

  const reviewLink = catalog.getByText('合同评审流程', { exact: true }).filter({ visible: true });
  await reviewLink.first().waitFor({ timeout: 180000 }).catch(() => {
    throw new Error('没有看到「合同评审流程」。请确认已登录公司 OA 并有发起该流程的权限。');
  });
  if (new URL(catalog.url()).origin !== origin || await reviewLink.count() !== 1) {
    throw new Error('当前页面没有唯一的合同评审入口，请核对 OA 地址和账号权限。');
  }

  const [form] = await Promise.all([
    catalog.waitForEvent('popup', { timeout: 12000 }),
    reviewLink.click({ timeout: 8000 }),
  ]);
  await form.waitForURL(url => isContractReviewUrl(url.href, oaUrl), { timeout: 15000 });
  await form.getByRole('button', { name: /^保\s*存$/ }).waitFor({ timeout: 15000 });
  await form.bringToFront();
  return form;
}

export async function serveAssistant(context, settingsPath = join(source, 'local', 'assistant-settings.json')) {
  const files = new Map(await Promise.all([
    ['/', 'assistant.html', 'text/html; charset=utf-8'],
    ['/assistant.js', 'assistant.js', 'text/javascript; charset=utf-8'],
  ].map(async ([route, name, type]) => [route, { body: await readFile(join(source, name)), type }])));
  const token = randomBytes(24).toString('base64url');
  const workDirectory = await mkdtemp(join(tmpdir(), 'oa-contract-assistant-'));
  const receipts = draftReceipts(join(dirname(settingsPath), 'draft-receipts'));
  const preferences = await readFile(settingsPath, 'utf8').then(JSON.parse).catch(() => ({}));
  let status = { oaUrl: typeof preferences?.oaUrl === 'string' ? preferences.oaUrl : '', state: 'idle', message: '' };
  let form;
  let input;
  let attachment;
  let paymentReview = [];
  let importing = false;
  let origin;

  function setStatus(state, message, extra = {}) {
    const stock = input?.stockOa && (state === 'needs-input' || state === 'running')
      ? { stockOa: input.stockOa, stockNumber: input.fields[STOCK_FIELD] ?? '' } : {};
    status = { oaUrl: status.oaUrl, state, message, ...stock, ...extra };
  }

  async function showReceipt({ requestId, uncertain, existing }) {
    if (uncertain) {
      setStatus('save-uncertain', new DraftSaveUncertainError().message);
      return;
    }
    const completedAttachment = attachment;
    attachment = undefined;
    const message = existing ? `这份合同已有草稿记录 ${requestId}。请在 OA 复核。`
      : `草稿 ${requestId} 已保存。请在 OA 复核后提交。`;
    setStatus('saved', message, { requestId });
    if (completedAttachment) await rm(dirname(completedAttachment.file), { recursive: true, force: true }).catch(() => {});
  }

  async function saveWhenReady(warnings = [], options) {
    const missing = await checkDraftReady(form, input, options);
    if (missing.length || warnings.length) {
      const message = [...warnings, ...(missing.length ? [`请在 OA 核对并修正 ${missing.join('、')}`] : [])].join('。');
      setStatus('needs-input', message);
      await form.bringToFront();
      return;
    }

    await showReceipt(await receipts.save(input, () => saveContractReview(form, input.oaUrl)));
  }

  async function run() {
    form = await openReviewForm(context, input.oaUrl);
    setStatus('running', '正在填写合同评审表单和上传附件。');
    const { manual } = await fillContractReview(form, input);
    const uploads = await uploadContractAttachments(form, input);
    const issues = manual.map(({ name, reason }) => `${name}：${reason}`);
    await saveWhenReady([...issues, ...uploads]);
  }

  function fail(error) {
    if (error instanceof DraftSaveUncertainError) {
      setStatus('save-uncertain', error.message);
      return;
    }
    const message = error.message.split('\n')[0];
    setStatus('error', message.includes('Timeout') ? 'OA 页面未响应。请检查已打开的页面和草稿列表后再试。' : message);
  }

  async function handle(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (request.headers.host !== new URL(origin).host) return sendJson(response, 403, { error: '请从本机工作流窗口操作。' });

    const asset = request.method === 'GET' ? files.get(request.url) : undefined;
    if (asset) {
      response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      response.writeHead(200, { 'Content-Type': asset.type });
      return response.end(asset.body);
    }

    if (request.headers['x-workflow-token'] !== token || (request.headers.origin && request.headers.origin !== origin)) {
      return sendJson(response, 403, { error: '请从本机工作流窗口操作。' });
    }
    if (request.method === 'GET' && request.url === '/api/state') return sendJson(response, 200, status);
    if (request.method !== 'POST') return sendJson(response, 404, { error: '操作不存在。' });

    if (request.url === '/api/import') {
      if (importing || status.state === 'running' || status.state === 'needs-input') {
        return sendJson(response, 409, { error: '请先处理当前合同。' });
      }
      importing = true;
      try {
        const name = uploadName(request);
        const selectionId = uploadSelectionId(request);
        const bytes = await readBody(request, MAX_CONTRACT_BYTES);
        const report = await readPurchaseContract(name, bytes);
        const directory = await mkdtemp(join(workDirectory, 'contract-'));
        const file = join(directory, name);
        await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
        const prior = attachment;
        attachment = { file, selectionId };
        input = undefined;
        form = undefined;
        paymentReview = PAYMENT_FIELDS.filter(field => report.fields[field] === '');
        setStatus('idle', '核对资料后即可填写并保存草稿。');
        if (prior) await rm(dirname(prior.file), { recursive: true, force: true }).catch(() => {});
        return sendJson(response, 200, report);
      } finally {
        importing = false;
      }
    }

    if (request.url === '/api/run') {
      if (importing || status.state !== 'idle' || !attachment) return sendJson(response, 409, { error: '请先选择本次要处理的合同。' });
      setStatus('running', '正在检查申请资料。');
      try {
        const data = JSON.parse((await readBody(request, 64 * 1024)).toString('utf8'));
        const oaUrl = parseOaUrl(data?.oaUrl);
        const attachments = [attachment.file];
        const { selectionId } = attachment;
        const existing = await receipts.find({ oaUrl, attachments, fields: {}, selectionId });
        if (existing) {
          status.oaUrl = oaUrl;
          await showReceipt({ ...existing, existing: true });
          return sendJson(response, 200, status);
        }
        if (data.batch === true) {
          const required = data.fields?.合同性质 === '原材料/成品采购合同'
            ? [...BATCH_REQUIRED, '采购合同账期'] : BATCH_REQUIRED;
          const missing = required.filter(field => {
            const value = data.fields?.[field];
            return typeof value !== 'string' || !value.trim();
          });
          if (missing.length) throw new Error(`请补齐当前合同的「${missing.join('、')}」。`);
        }
        for (const field of paymentReview) {
          const value = data.fields?.[field];
          if (typeof value !== 'string' || !value.trim()) throw new Error(`合同付款条款需核对，请选择「${field}」。`);
        }
        input = await validateContractInput({ oaUrl, fields: data.fields, attachments }, workDirectory);
        input.selectionId = selectionId;
        setStockChoice(input, data.stockOa, input.fields[STOCK_FIELD]);
        input.fields.标题 = parse(input.attachments[0]).name;
        status.oaUrl = input.oaUrl;
        await mkdir(dirname(settingsPath), { recursive: true }).then(() =>
          writeFile(settingsPath, JSON.stringify({ oaUrl: input.oaUrl }, null, 2), { mode: 0o600 })).catch(() => {});
      } catch (error) {
        setStatus('idle', '请核对表单资料。');
        throw error;
      }
      setStatus('running', '正在打开 OA。若登录已过期，请在 OA 页面使用本人账号重新登录。');
      void run().catch(fail);
      return sendJson(response, 200, status);
    }

    if (request.url === '/api/revise-stock') {
      if (status.state !== 'needs-input') return sendJson(response, 409, { error: '当前没有需要更正的合同。' });
      const previous = status;
      setStatus('running', '正在核对新的备货关联。');
      try {
        const { stockOa, number } = JSON.parse((await readBody(request, 4096)).toString('utf8'));
        setStockChoice(input, stockOa, number);
      } catch (error) {
        status = previous;
        throw error;
      }
      const revised = input.fields[STOCK_FIELD];
      setStatus('running', '正在核对新的备货关联。');
      const recheck = revised ? fillContractReview(form, { oaUrl: input.oaUrl, fields: { [STOCK_FIELD]: revised } })
        : Promise.resolve({ manual: [] });
      void recheck.then(({ manual }) => saveWhenReady(manual.map(({ reason }) => `${STOCK_FIELD}：${reason}`),
        { verifyManualStock: true })).catch(fail);
      return sendJson(response, 200, status);
    }

    if (request.url === '/api/resume') {
      if (status.state !== 'needs-input') return sendJson(response, 409, { error: '当前没有需要复查的合同。' });
      setStatus('running', '正在重新检查必填项、关联和附件。');
      void saveWhenReady([], { verifyManualStock: true }).catch(fail);
      return sendJson(response, 200, status);
    }
    return sendJson(response, 404, { error: '操作不存在。' });
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(error => {
      if (!response.headersSent) sendJson(response, 400, { error: error.message.split('\n')[0] });
      else response.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  return {
    url: `${origin}/#${token}`,
    async close() {
      await new Promise(resolve => server.close(resolve));
      await rm(workDirectory, { recursive: true, force: true });
    },
  };
}

async function main() {
  const context = await launchOaBrowser();
  const closed = once(context, 'close');
  const closeContext = () => void context.close().catch(() => {});
  const watchPage = page => page.once('close', () => {
    if (context.pages().every(openPage => openPage.isClosed())) closeContext();
  });
  context.on('page', watchPage);
  context.pages().forEach(watchPage);
  process.once('SIGINT', closeContext);
  let assistant;
  try {
    assistant = await serveAssistant(context);
    const pages = context.pages();
    const restoredWizard = pages.find(page => /^http:\/\/127\.0\.0\.1:\d+\/#[-\w]{32}$/.test(page.url()));
    const wizard = restoredWizard ?? pages.find(page => page.url() === 'about:blank') ?? await context.newPage();
    await wizard.goto(assistant.url);
    await wizard.bringToFront();
    await closed;
  } finally {
    process.off('SIGINT', closeContext);
    await context.close();
    await assistant?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message.split('\n')[0]);
    process.exitCode = 1;
  });
}
