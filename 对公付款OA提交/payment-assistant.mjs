import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { previewInvoice, readInvoice } from './invoice.mjs';
import { validateExistingInvoices } from './invoice-picker.mjs';
import { readContract } from './contract-reader.mjs';
import { lookupBank } from './bank-reader.mjs';
import { readPayables } from './ap-reader.mjs';
import { INVOICE_EXTENSION, MAX_INVOICE_BYTES, MAX_PAYMENT_BYTES, matchPayables, reconcileBank } from './payment-data.mjs';
import { preparePayment } from './payment-oa.mjs';

const configFile = fileURLToPath(new URL('./local/settings.json', import.meta.url));
const textFields = [
  'payee', 'company', 'currency', 'date', 'order', 'contractAmount', 'notes', 'paymentAmount', 'prepayment', 'title',
  'exchangeRate', 'bankName', 'bankAccount', 'bankCode',
];
const fieldLimits = { notes: 4000, order: 300 };

function oaOrigin(input) {
  try {
    const url = new URL(input);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.origin;
  } catch {
    // Missing or invalid address.
  }
  return '';
}

function validateFields(form) {
  const raw = form.get('fields');
  if (typeof raw !== 'string' || raw.length > 12_000) throw new Error('申请信息格式无效。');
  const data = JSON.parse(raw);
  if (data?.confirmed !== true) throw new Error('请核对本单尚未提交，并确认允许上传。');
  if ('existingInvoicesOnly' in data && typeof data.existingInvoicesOnly !== 'boolean') throw new Error('票夹引用选项无效。');
  const oaUrl = oaOrigin(data.oaUrl);
  if (!oaUrl) throw new Error('请输入公司 OA 地址。');
  const fields = {};
  for (const name of textFields) {
    const value = data[name] ?? (name === 'exchangeRate' ? '1' : '');
    if (typeof value !== 'string' || value.length > (fieldLimits[name] ?? 200)) throw new Error('申请信息格式或长度有误。');
    fields[name] = value.trim();
  }
  if (!fields.payee) throw new Error('请先核对收款单位。');
  if (!/^\d{1,12}(?:\.\d{1,12})?$/.test(fields.exchangeRate) || Number(fields.exchangeRate) <= 0) {
    throw new Error('汇率须为大于零的正数。');
  }
  fields.bankAccount = fields.bankAccount.replace(/\s+/gu, '');
  if (!/^\d+$/.test(fields.bankAccount) || /^0+$/.test(fields.bankAccount)) {
    throw new Error('请核对完整的收款账号。');
  }
  if (fields.date) {
    const parsed = new Date(`${fields.date}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fields.date) || !Number.isFinite(+parsed) || !parsed.toISOString().startsWith(fields.date)) {
      throw new Error('请核对要求付款日期。');
    }
  }
  const amount = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,2})?$/;
  if ([fields.contractAmount, fields.paymentAmount].some(value => value && !amount.test(value))) throw new Error('请核对金额，填写最多两位小数。');
  if (fields.paymentAmount && Number(fields.paymentAmount) === 0) throw new Error('本次付款金额应大于零。');
  if (fields.prepayment && !['是', '否'].includes(fields.prepayment)) throw new Error('请核对是否为预付款。');
  return { data, oaUrl, fields, existingInvoicesOnly: data.existingInvoicesOnly === true };
}

function validateBank(fields, data, check) {
  if (check.error) throw new Error(check.error);
  if (data.contractAccountVerified && !check.account) throw new Error('本次未能再次核实合同收款账号，请重新读取资料。');
  const matches = check.options.filter(row => row.bankName === fields.bankName && row.bankAccount === fields.bankAccount);
  if (data.bankManual === true && !check.account) {
    fields.bankCode = matches.length === 1 ? matches[0].bankCode : '';
  } else if ((check.options.length > 1 && data.bankChosen !== true) ||
      matches.filter(row => row.bankCode === fields.bankCode).length !== 1) {
    throw new Error('维度表中的银行信息已变化，请点击「重新匹配」并核对。');
  }
  if (fields.bankCode && (!/^\d{12}$/.test(fields.bankCode) || /^0+$/.test(fields.bankCode))) {
    throw new Error('请核对维度表中的收款银行行号。');
  }
  if (!fields.bankCode && !fields.bankName) {
    throw new Error('缺少有效行号，请核对收款银行全名。');
  }
}

async function readBytes(request, limit) {
  if (Number(request.headers['content-length']) > limit) throw new Error('选择的文件超过本次处理上限。');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('选择的文件超过本次处理上限。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function parsePayment(request, findBank, parsePayables, parseContract) {
  const contentType = request.headers['content-type'] ?? '';
  if (!contentType.startsWith('multipart/form-data;')) throw new Error('申请资料格式无效。');
  const body = await readBytes(request, MAX_PAYMENT_BYTES);
  const form = await new Response(body, { headers: { 'Content-Type': contentType } }).formData();
  const { data, ...input } = validateFields(form);
  const invoiceFiles = form.getAll('invoice');
  const attachmentFiles = [...form].filter(([key]) => key === 'attachment' || key === 'contract').map(([, file]) => file);
  const contractFiles = new Set(form.getAll('contract').map(file => file.name));
  const payableFiles = form.getAll('payable');
  if (!invoiceFiles.length) throw new Error('请至少选择一份需要扫描的发票。');
  if (invoiceFiles.length + attachmentFiles.length + payableFiles.length > 100) throw new Error('请将资料拆分到对应申请，每单最多 100 份文件。');
  const names = new Set();
  const digests = new Set();
  const invoiceFingerprints = new Set();
  const invoiceNumbers = new Set();
  const invoiceDetails = [];

  async function load(files, isInvoice) {
    const list = [];
    for (const file of files) {
      if (!(file instanceof File) || !file.size || !file.name || /[\/\\\u0000-\u001f]/u.test(file.name)) {
        throw new Error('有空文件或无效文件名。');
      }
      if (names.has(file.name)) throw new Error('文件名重复，请核对附件清单。');
      names.add(file.name);
      if (isInvoice && (file.size > MAX_INVOICE_BYTES || !INVOICE_EXTENSION.test(file.name))) {
        throw new Error('发票须为 PDF、OFD、XML、PNG 或 JPG，单份最大 20 MiB。');
      }
      const buffer = Buffer.from(await file.arrayBuffer());
      const digest = createHash('sha256').update(buffer).digest('hex');
      if (digests.has(digest)) throw new Error('资料中含有内容相同的文件，请移除重复项。');
      digests.add(digest);
      if (isInvoice) {
        invoiceFingerprints.add(digest);
        const invoice = /\.pdf$/i.test(file.name) ? await readInvoice(buffer).catch(() => null) : null;
        invoiceDetails.push(invoice);
        if (invoice?.number) {
          if (invoiceNumbers.has(invoice.number)) throw new Error('选择的文件中有重复发票号码。');
          invoiceNumbers.add(invoice.number);
          invoiceFingerprints.add('invoice:' + invoice.number);
        }
      }
      list.push({ name: file.name, mimeType: file.type || 'application/octet-stream', buffer });
    }
    return list;
  }
  const invoices = await load(invoiceFiles, true);
  if (input.existingInvoicesOnly) validateExistingInvoices(invoices, invoiceDetails);
  const attachments = await load(attachmentFiles, false);
  // Re-read the actual files sent to this local process. Do not trust preview
  // flags or accept a different bank account after the user has selected files.
  const contracts = [];
  for (const file of attachments) {
    if (contractFiles.has(file.name) || /^(?:采购)?合同.*\.(?:pdf|jpe?g|png)$/iu.test(file.name)) {
      contracts.push(await parseContract(file.buffer, file.name));
    }
  }
  const { options } = await findBank(input.fields.payee);
  const check = reconcileBank(input.fields.payee, invoiceDetails, contracts, options);
  validateBank(input.fields, data, check);
  const batches = [];
  for (const file of await load(payableFiles, false)) {
    if (!/\.xlsx?$/iu.test(file.name)) throw new Error('应付单须为 XLS 或 XLSX。');
    try { batches.push(await parsePayables(file.buffer)); }
    catch { batches.push(null); }
  }
  const payable = matchPayables(batches, invoiceDetails, input.fields.payee, contracts, check.account);
  // The original invoice is retained with supporting files as well as scanned into the invoice table.
  return { ...input, invoices, invoiceDetails, payable, attachments: [...attachments, ...invoices], invoiceFingerprints };
}

function send(response, code, value) {
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

// Only a public fingerprint crosses from the second tab to the local CLI.
// The tab keeps its own random key. Neither the launch key nor OA cookies are shared.
function pairingPath(settingsPath, code) {
  if (!/^[a-f0-9]{24}$/.test(code)) throw new Error('本机配对码应为 24 位小写十六进制字符。');
  return join(dirname(settingsPath), 'pair-' + code);
}

export async function approveBrowser(code, settingsPath = configFile) {
  const path = pairingPath(settingsPath, code);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, '', { flag: 'wx', mode: 0o600 });
}

function terminal(message) {
  console.log(`[${new Date().toTimeString().slice(0, 8)}] ${message}`);
}

// Only pass fixed step descriptions and counts, never form values or OA errors.
function trackStep(log, first) {
  let timer;
  function update(message) {
    clearInterval(timer);
    log(message);
    const start = Date.now();
    timer = setInterval(() => log(`本步已等待 ${Math.floor((Date.now() - start) / 1000)} 秒　${message}`), 15000);
    timer.unref();
  }
  update(first);
  return { update, stop: () => clearInterval(timer) };
}

const previewSteps = new Map([
  ['/api/contract', '读取合同'], ['/api/invoice', '读取发票'],
  ['/api/payable', '提取应付单号'], ['/api/bank', '匹配收款银行'],
]);

export async function startPaymentServer({
  getContext, settingsPath = configFile, prepare = preparePayment, log = () => {},
  findBank = lookupBank, parseContract = readContract, parsePayables = readPayables,
} = {}) {
  const filenames = new Map([
    ['/', ['payment.html', 'text/html']],
    ['/payment-ui.mjs', ['payment-ui.mjs', 'text/javascript']],
    ['/payment-data.mjs', ['payment-data.mjs', 'text/javascript']],
    ['/payment-date.mjs', ['payment-date.mjs', 'text/javascript']],
    ['/contract-notes.mjs', ['contract-notes.mjs', 'text/javascript']],
  ]);
  for (const [route, [file, mime]] of filenames) {
    filenames.set(route, [await readFile(new URL(file, import.meta.url)), mime]);
  }
  const token = randomBytes(24).toString('base64url');
  const started = Date.now();
  let pairedToken = null;
  const settings = await readFile(settingsPath, 'utf8').then(JSON.parse).catch(() => ({}));
  let status = { state: 'idle', message: '', oaUrl: oaOrigin(settings?.oaUrl) };
  // An idle observer follows the latest run. Each submitting window polls its own receipt.
  const tasks = new Map();
  let accepting = false;
  let sequence = 0;
  let origin;
  const attempted = new Set();

  async function handle(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (request.headers.host !== new URL(origin).host) return send(response, 403, { error: '请从本机助手操作。' });
    const asset = request.method === 'GET' && filenames.get(request.url);
    if (asset) {
      response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      response.writeHead(200, { 'Content-Type': `${asset[1]}; charset=utf-8` });
      return response.end(asset[0]);
    }
    const key = request.headers['x-payment-token'];
    if (request.method === 'POST' && request.url === '/api/pair') {
      if (!getContext || request.headers.origin !== origin || !/^[a-f0-9]{64}$/.test(key ?? '')) {
        return send(response, 403, { error: '请在本机正式助手中配对。' });
      }
      const code = createHash('sha256').update(origin + '/' + key).digest('hex').slice(0, 24);
      const path = pairingPath(settingsPath, code);
      const proof = await stat(path).catch(() => null);
      const used = proof?.isFile() && await unlink(path).then(() => true, () => false);
      if (!used || proof.mtimeMs < started || Date.now() - proof.mtimeMs > 120000) {
        return send(response, 403, { error: '尚未配对或配对已过期。请在本机确认配对码后重试。' });
      }
      pairedToken = key;
      return send(response, 200, status);
    }
    if ((!key || (key !== token && key !== pairedToken)) || (request.headers.origin && request.headers.origin !== origin)) {
      return send(response, 403, { error: '请从本机助手操作。' });
    }
    if (request.method === 'GET' && request.url === '/api/status') return send(response, 200, status);
    const taskQuery = /^\/api\/status\?task=(\d+)$/.exec(request.url);
    if (request.method === 'GET' && taskQuery) {
      const receipt = tasks.get(Number(taskQuery[1]));
      return receipt ? send(response, 200, receipt) : send(response, 404, { error: '找不到本次填表记录，请核对 OA。' });
    }
    const preview = request.method === 'POST' && previewSteps.get(request.url);
    if (preview) {
      const step = trackStep(log, '正在' + preview + '…');
      response.once('close', () => {
        step.stop();
        log(preview + (response.writableFinished && response.statusCode === 200
          ? '完成，请在助手核对结果。' : '未完成，请查看助手提示。'));
      });
    }
    if (request.method === 'POST' && request.url === '/api/invoice') {
      const name = decodeURIComponent(request.headers['x-file-name'] ?? 'invoice.pdf');
      if (!INVOICE_EXTENSION.test(name) || /[/\\\u0000-\u001f]/u.test(name)) throw new Error('请核对发票格式。');
      const bytes = await readBytes(request, MAX_INVOICE_BYTES);
      return send(response, 200, await previewInvoice(bytes, name));
    }
    if (request.method === 'POST' && request.url === '/api/bank') {
      const payee = (await readBytes(request, 1024)).toString('utf8').trim();
      if (!payee || payee.length > 200) throw new Error('请核对收款单位全称。');
      return send(response, 200, await findBank(payee));
    }
    if (request.method === 'POST' && request.url === '/api/payable') {
      const name = decodeURIComponent(request.headers['x-file-name'] ?? '');
      if (!/^[^/\\\u0000-\u001f]+\.xlsx?$/iu.test(name)) throw new Error('应付单须为 XLS 或 XLSX。');
      return send(response, 200, await parsePayables(await readBytes(request, MAX_PAYMENT_BYTES)));
    }
    if (request.method === 'POST' && request.url === '/api/contract') {
      const name = decodeURIComponent(request.headers['x-file-name'] ?? '');
      if (!/^[^/\\\u0000-\u001f]+\.(?:pdf|jpe?g|png)$/i.test(name)) throw new Error('请选择 PDF、JPG 或 PNG 合同。');
      const bytes = await readBytes(request, MAX_PAYMENT_BYTES);
      if (!bytes.length) throw new Error('空合同文件。');
      return send(response, 200, await parseContract(bytes, name));
    }
    if (request.method !== 'POST' || request.url !== '/api/prepare') return send(response, 404, { error: '操作不存在。' });
    if (!getContext) return send(response, 409, { error: '本窗口用于预览，请双击启动程序后打开 OA。' });
    if (accepting || status.state === 'running') return send(response, 409, { error: '正在处理上一单。' });
    accepting = true;
    const task = ++sequence;
    const report = message => log(`[第 ${task} 单] ${message}`);
    const step = trackStep(report, '正在核对本单资料和上传条件。');
    try {
      const { invoiceFingerprints, ...input } = await parsePayment(request, findBank, parsePayables, parseContract);
      if ([...invoiceFingerprints].some(key => attempted.has(key))) {
        step.stop();
        report('已处理过本单发票，已拦截重复运行。');
        return send(response, 409, { error: '本次启动已处理过其中的发票，请到 OA 核对票夹和付款单。' });
      }
      step.update(`资料核对通过，普通附件 ${input.attachments.length} 份，其中发票 ${input.invoices.length} 张。`);
      const current = { task, state: 'running', message: '正在打开 OA。若出现登录页，请在 OA 登录。', oaUrl: input.oaUrl };
      tasks.set(task, current);
      status = current;
      await mkdir(dirname(settingsPath), { recursive: true }).then(() =>
        writeFile(settingsPath, JSON.stringify({ ...settings, oaUrl: input.oaUrl }), { mode: 0o600 })).catch(() => {});
      void (async () => {
        let filesMayHaveBeenSent = false;
        const markAttempt = () => {
          filesMayHaveBeenSent = true;
          for (const key of invoiceFingerprints) attempted.add(key);
        };
        try {
          const result = await prepare(await getContext(), { ...input, onSubmission: report }, (message, progress) => {
            current.message = message;
            if (progress?.filesMayHaveBeenSent && !filesMayHaveBeenSent) markAttempt();
            step.update(message);
          });
          if (!filesMayHaveBeenSent) markAttempt();
          Object.assign(current, { state: 'review', message: result.message, result });
          if (result.scanVerified && result.attachmentNames && result.manual) {
            report(`已核对 ${result.invoiceCount} 张发票和 ${result.attachmentNames.length} 份附件。助手列出 ${result.manual.length} 项待复核内容。`);
          }
          report('填表结束，助手未保存、未提交。等待你在 OA 核对并手动提交。');
        } catch (error) {
          const detail = error instanceof Error ? error.message.split('\n')[0] : '';
          const message = detail && !/Timeout|closed|Target page|net::/i.test(detail)
            ? detail : 'OA 页面未完成处理。请检查打开的 OA 表单和票夹。';
          Object.assign(current, { state: 'error', message, retryable: !filesMayHaveBeenSent });
          report('填表中断，助手未提交。请查看助手和 OA 提示。' + (filesMayHaveBeenSent ? '资料可能已上传，请勿重复运行。' : ''));
        } finally {
          step.stop();
        }
      })();
      return send(response, 202, current);
    } catch (error) {
      step.stop();
      report('资料未通过核对，未进入 OA。请查看助手提示。');
      throw error;
    } finally {
      accepting = false;
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(error => {
      if (!response.headersSent) {
        const detail = error instanceof Error ? error.message.split('\n')[0] : '';
        send(response, 400, { error: detail || '无法读取所选资料。' });
      } else response.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  return {
    url: `${origin}/#${token}`,
    async close() { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); },
  };
}

function paymentProfileRoot() {
  const app = 'OA Corporate Payment';
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', app);
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), app);
  return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), app);
}

async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || (process.platform !== 'win32' &&
      (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
    throw new Error('对公付款浏览器配置目录须由当前用户独占，不能使用共享目录或链接。');
  }
}

export async function openPaymentContext({
  profileRoot = paymentProfileRoot(),
  launch = (path, options) => chromium.launchPersistentContext(path, options),
} = {}) {
  await privateDirectory(profileRoot);
  async function open(channel) {
    const profile = join(profileRoot, channel ?? 'chromium');
    await privateDirectory(profile);
    try {
      // Allow the browser's own password prompt and OS keychain. Do not restore old forms.
      return await launch(profile, {
        channel, headless: false, viewport: null,
        ignoreDefaultArgs: ['--use-mock-keychain', '--password-store=basic', '--enable-automation'],
      });
    } catch (error) {
      if (/ProcessSingleton|SingletonLock|opening in existing browser session|(?:profile|user data directory).*(?:in use|locked)/iu.test(error.message)) {
        throw new Error('对公付款浏览器已打开，请回到原窗口继续，避免重复填单。', { cause: error });
      }
      if (!/executable doesn't exist|distribution .* is not found/iu.test(error.message)) throw error;
      return null;
    }
  }
  for (const channel of ['chrome', 'msedge', undefined]) {
    const context = await open(channel);
    if (context) return context;
  }
  console.log('首次启动，正在安装工作流浏览器。');
  const cli = fileURLToPath(new URL('./cli.js', import.meta.resolve('playwright/package.json')));
  const installer = spawn(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit' });
  const [code] = await once(installer, 'exit');
  if (code !== 0) throw new Error('浏览器安装未完成，请检查网络后重试。');
  const context = await open();
  if (!context) throw new Error('未找到工作流浏览器，请检查 Chrome、Edge 或 Chromium 的安装。');
  return context;
}

async function main() {
  if (process.argv[2] === '--pair') {
    await approveBrowser(process.argv[3] ?? '');
    console.log('请在 2 分钟内回到显示该配对码的页面，点击「连接本机助手」。');
    return;
  }
  if (process.argv.includes('--preview')) {
    const server = await startPaymentServer({ log: terminal });
    console.log(server.url);
    terminal('本机预览已就绪，请选择本次资料。预览不会打开 OA。');
    process.once('SIGINT', () => void server.close());
    return;
  }
  terminal('正在启动对公付款助手和专用浏览器。');
  const context = await openPaymentContext();
  const closed = once(context, 'close');
  let server;
  try {
    server = await startPaymentServer({ getContext: () => context, log: terminal });
    console.log('本机助手地址', new URL(server.url).origin);
    console.log('若 OA 需要登录，请在专用浏览器中登录。可在浏览器提示时选择保存密码。');
    const page = context.pages().find(p => p.url() === 'about:blank') ?? await context.newPage();
    await page.goto(server.url);
    terminal('已启动新任务，请选择本次未提交的资料文件夹。运行中请保留此终端。');
    page.once('close', () => { if (!context.pages().length) void context.close(); });
    process.once('SIGINT', () => void context.close());
    await closed;
  } finally {
    await context.close();
    await server?.close();
    terminal('本次工作流已结束。');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message.split('\n')[0]); process.exitCode = 1; });
}
