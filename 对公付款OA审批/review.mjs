import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { launchOaBrowser } from '../oa-browser.mjs';
import { approvePayment, fillPaymentOpinion, inspectPayment } from './approval.mjs';
import { openPending, searchPending } from './pending.mjs';
import { readPaymentWorkbook } from './workbook.mjs';

const usage = '用法  npm run oa-payment-approve -- [--validate | --check | --approve] "付款申请.xlsx" [OA 地址]';
const existingSettings = [
  '../对公付款OA提交/local/settings.json',
  '../下载备货&发货OA流程/local/settings.json',
  '../local/assistant-settings.json',
];

function oaOrigin(value) {
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.origin;
  } catch {
    // The operator can enter the company OA address if no local setting is available.
  }
  return '';
}

async function savedOrigin() {
  for (const name of existingSettings) {
    const path = new URL(name, import.meta.url);
    const settings = await readFile(path, 'utf8').then(JSON.parse).catch(() => null);
    const origin = oaOrigin(settings?.oaUrl);
    if (origin) return origin;
  }
  return '';
}

function errorText(error) {
  return error.message.split('\n')[0].replace(/https?:\/\/\S+/gu, 'OA 页面');
}

async function manualDecision(terminal, list, origin, payment, form) {
  if (form && !form.isClosed()) await form.bringToFront().catch(() => {});
  for (;;) {
    let answer;
    try {
      answer = (await terminal.question('请在 OA 人工判断。处理后输入「已处理」，也可输入「跳过」或「结束」：')).trim();
    } catch {
      return 'stopped';
    }
    if (answer === '结束') return 'stopped';
    if (answer === '跳过') return 'skipped';
    if (answer === '已处理') {
      try {
        if (!await searchPending(list, origin, payment.number)) return 'manual';
        console.log('此单仍在待办列表，请先在 OA 完成处理。');
      } catch (error) {
        console.error(`未能验证手动处理结果 · ${errorText(error)}`);
      }
      if (form && !form.isClosed()) await form.bringToFront().catch(() => {});
    }
  }
}

export async function reviewBatch(list, origin, payments, mode, terminal) {
  const totals = { approved: 0, manual: 0, skipped: 0, ready: 0, issues: 0 };
  for (const [index, payment] of payments.entries()) {
    const label = `${index + 1}/${payments.length} · 第 ${payment.row} 行 · ${payment.number}`;
    console.log(`核对中 · ${label}`);
    let form;
    try {
      const match = await searchPending(list, origin, payment.number);
      if (!match) throw new Error('待办事宜中没有此流程编号。');
      form = await openPending(list, origin, match);
      const { matches, issues } = await inspectPayment(form, origin, match.requestId, payment);
      if (mode === '--check') {
        if (issues.length) throw new Error(issues.join('；'));
        totals.ready++;
        console.log(`核对通过 · ${label}`);
        continue;
      }
      const opinion = matches ? await fillPaymentOpinion(form, origin, match.requestId, payment) : '';
      if (issues.length) throw new Error(issues.join('；'));
      await approvePayment(form, origin, match.requestId, payment, opinion);
      if (await searchPending(list, origin, payment.number)) throw new Error('点击批准后，该单仍在待办列表。');
      totals.approved++;
      console.log(`批准后已从待办移出 · ${label}`);
    } catch (error) {
      console.error(`待人工核对 · ${label} · ${errorText(error)}`);
      if (mode === '--check') {
        totals.issues++;
        continue;
      }
      const disposition = await manualDecision(terminal, list, origin, payment, form);
      if (disposition === 'stopped') break;
      totals[disposition]++;
    } finally {
      if (form && !form.isClosed()) await form.close().catch(() => {});
    }
  }
  return totals;
}

async function run(args) {
  if (args[0] === '--help') {
    console.log(usage);
    return;
  }
  const mode = args[0]?.startsWith('--') ? args.shift() : '--check';
  const [file, address, ...extra] = args;
  if (!['--validate', '--check', '--approve'].includes(mode) || !file || extname(file).toLowerCase() !== '.xlsx' || extra.length) {
    throw new Error(usage);
  }
  const payments = readPaymentWorkbook(await readFile(file));
  console.log(`付款表已通过导入校验，共 ${payments.length} 笔。`);
  if (mode === '--validate') return;

  const terminal = createInterface({ input: stdin, output: stdout });
  let context;
  let list;
  try {
    const origin = address === undefined ? await savedOrigin() || oaOrigin((await terminal.question('公司 OA 地址：')).trim()) : oaOrigin(address);
    if (!origin) throw new Error('请填写包含 http:// 或 https:// 的公司 OA 地址。');
    context = await launchOaBrowser();
    list = await context.newPage();
    await list.goto(new URL('/', origin).href, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await list.bringToFront();
    await terminal.question(mode === '--approve'
      ? '请确认本人已登录 OA，回车开始逐笔检查并批准符合条件的待办。'
      : '请确认本人已登录 OA，回车开始只读核对。');
    const { approved, manual, skipped, ready, issues } = await reviewBatch(list, origin, payments, mode, terminal);
    if (mode === '--check') {
      console.log(`核对完成，通过 ${ready} 笔，待核对 ${issues} 笔。`);
      if (issues) process.exitCode = 1;
    } else {
      const remaining = payments.length - approved - manual - skipped;
      console.log(`自动批准 ${approved} 笔，人工处理 ${manual} 笔，跳过 ${skipped} 笔，未完成 ${remaining} 笔。`);
      if (remaining || skipped) process.exitCode = 1;
    }
  } finally {
    terminal.close();
    await list?.close().catch(() => {});
    await context?.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  run(process.argv.slice(2)).catch(error => {
    console.error(errorText(error));
    process.exitCode = 1;
  });
}
