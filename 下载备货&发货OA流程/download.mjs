import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { downloadAttachment, saveFile } from './files.mjs';
import { isWorkflowPage, readWorkflow } from './oa-reader.mjs';
import { planExports } from './plan.mjs';
import { createStockWorkbook } from './stock-workbook.mjs';

const defaultDirectory = join(homedir(), 'Desktop', '备货&发货整理');
const settingsDirectory = new URL('./local/', import.meta.url);
const settingsFile = new URL('settings.json', settingsDirectory);

function validateSettings(settings) {
  let url;
  try {
    url = new URL(settings.oaUrl);
  } catch {
    throw new Error('请填写完整的 OA 地址，包含 http:// 或 https://。');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('OA 地址应为普通登录地址，去掉用户名、密码、查询参数和页面片段。');
  }
  if (typeof settings.operator !== 'string' || !settings.operator.trim()) {
    throw new Error('请填写 OA 流转意见里显示的经办人姓名。');
  }
  const output = settings.output || defaultDirectory;
  if (typeof output !== 'string' || !isAbsolute(output)) throw new Error('保存目录须为绝对路径。');
  return { oaUrl: url.href, operator: settings.operator.trim(), output };
}

async function readSettings(terminal) {
  try {
    return validateSettings(JSON.parse(await readFile(settingsFile, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const settings = validateSettings({
    oaUrl: (await terminal.question('公司 OA 登录地址：')).trim(),
    operator: (await terminal.question('OA 流转意见中的经办人姓名：')).trim(),
    output: (await terminal.question(`保存目录，回车使用 ${defaultDirectory}：`)).trim(),
  });
  await mkdir(settingsDirectory, { recursive: true });
  await writeFile(settingsFile, `${JSON.stringify(settings, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  return settings;
}

function errorText(error) {
  return error.message.split('\n')[0].replace(/https?:\/\/\S+/g, 'OA 页面');
}

async function openBrowser() {
  const { chromium } = await import('playwright');
  for (const channel of ['chrome', 'msedge', undefined]) {
    try {
      return await chromium.launch({ channel, headless: false });
    } catch {
      // Continue with the next browser available on this computer.
    }
  }
  throw new Error('未能启动浏览器。可安装 Chrome、Edge，或执行 npx playwright install chromium。');
}

async function openedForms(context, origin) {
  // OA 的弹出表单会在首个响应后才成为可用标签页。
  for (let index = 0; index < 5; index++) {
    try {
      await context.waitForEvent('page', { timeout: 750 });
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      break;
    }
  }
  const loading = context.pages().filter(page => !page.url() || page.url() === 'about:blank');
  await Promise.all(loading.map(page => page.waitForURL(url => url.href !== 'about:blank', { timeout: 3000 }).catch(() => {})));
  return context.pages().filter(page => isWorkflowPage(page.url(), origin));
}

async function processForm(page, form, jobs, output, totals) {
  const payloads = new Map();
  for (const job of jobs) {
    const directory = join(output, ...job.directory);
    for (const file of job.files) {
      try {
        const index = file.attachmentIndex;
        if (!payloads.has(index)) {
          const bytes = index === undefined
            ? createStockWorkbook(form)
            : await downloadAttachment(page, form.attachments[index]);
          payloads.set(index, bytes);
        }
        const result = await saveFile(directory, file.name, payloads.get(index));
        totals[result]++;
        const message = { saved: '已保存', existing: '已存在相同文件', conflict: '同名文件内容不同，请核对' }[result];
        console.log(`${message} · ${join(...job.directory, file.name)}`);
      } catch (error) {
        totals.failed++;
        console.error(`处理失败 · ${file.name} · ${errorText(error)}`);
      }
    }
  }
}

async function run(args) {
  const [month, ...extra] = args;
  if (month === '--help' || extra.length || (month && !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month))) {
    console.log('用法  npm run oa-download -- [YYYY-MM]');
    if (month !== '--help' || extra.length) process.exitCode = 1;
    return;
  }
  const terminal = createInterface({ input: stdin, output: stdout });
  let browser;
  try {
    const settings = await readSettings(terminal);
    browser = await openBrowser();
    const context = await browser.newContext({ viewport: null });
    const home = await context.newPage();
    await home.goto(settings.oaUrl, { waitUntil: 'domcontentloaded' });
    console.log(`保存到 ${settings.output}${month ? `，本次归月 ${month}` : ''}`);
    await terminal.question('登录 OA，在「已办事宜」打开要处理的流程表单，看到流程编号后再回到终端按回车。');

    const origin = new URL(settings.oaUrl).origin;
    const forms = await openedForms(context, origin);
    if (!forms.length) throw new Error('未找到已打开的 OA 流程表单。');
    const seen = new Set();
    const totals = { saved: 0, existing: 0, conflict: 0, skipped: 0, failed: 0 };
    for (const page of forms) {
      try {
        const form = await readWorkflow(page);
        if (!form || seen.has(form.number)) continue;
        for (const warning of form.warnings ?? []) {
          totals.failed++;
          console.error(`请核对 · ${form.number} · ${warning}`);
        }
        const jobs = planExports(form, { operator: settings.operator, month });
        if (jobs.length && jobs.every(job => !job.files.length)) throw new Error(`${form.number} 的表单内没有可下载的业务附件。`);
        await processForm(page, form, jobs, settings.output, totals);
        seen.add(form.number);
        if (!jobs.length) {
          totals.skipped++;
          console.log(`无符合条件的记录 · ${form.number}`);
        }
      } catch (error) {
        totals.failed++;
        console.error(`表单处理失败 · ${errorText(error)}`);
      }
    }
    if (!seen.size && !totals.failed) throw new Error('已打开的表单中没有备货需求、跨境发货或 2B 订单流程。');
    console.log(`本次新增 ${totals.saved}，相同文件 ${totals.existing}，同名冲突 ${totals.conflict}，未纳入流程 ${totals.skipped}，失败或待核对 ${totals.failed}。`);
    if (totals.conflict || totals.failed) process.exitCode = 1;
  } finally {
    terminal.close();
    await browser?.close();
  }
}

run(process.argv.slice(2)).catch(error => {
  console.error(errorText(error));
  process.exitCode = 1;
});
