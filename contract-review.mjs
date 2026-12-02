import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { checkDraftReady, fillContractReview, isContractReviewUrl, saveContractReview, uploadContractAttachments } from './contract-form.mjs';
import { readContractInput } from './contract-input.mjs';

async function run() {
  const args = process.argv.slice(2);
  const validateOnly = args[0] === '--validate';
  const [path, extra] = validateOnly ? args.slice(1) : args;
  if (!path || extra || path === '--help') {
    console.log('用法  node contract-review.mjs [--validate] <申请资料.json>');
    if (path !== '--help') process.exitCode = 1;
    return;
  }

  const input = await readContractInput(path);
  console.log(`已校验 ${Object.keys(input.fields).length} 项字段和 ${input.attachments.length} 个附件。`);
  if (validateOnly) return;

  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: false });
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    const context = await browser.newContext({ viewport: null });
    const home = await context.newPage();
    await home.goto(input.oaUrl, { waitUntil: 'domcontentloaded' });
    console.log('请在浏览器中使用本人账号登录，打开「新建流程 → 合同评审流程」。');
    await terminal.question('只打开一张空白合同评审表单后按回车。程序将填写、上传配置的附件，并在必填项齐全后保存草稿。');

    const forms = [];
    for (const page of context.pages()) {
      if (isContractReviewUrl(page.url(), input.oaUrl) && (await page.title()).trim() === '创建 - 合同评审流程') {
        forms.push(page);
      }
    }
    if (forms.length !== 1) throw new Error('请只保留一张来自配置 OA 站点的新建合同评审表单，然后重新运行。');

    const [form] = forms;
    await form.bringToFront();
    const { filled, manual } = await fillContractReview(form, input);
    console.log(`已匹配或填写 ${filled.length} 项。`);
    for (const { name, reason } of manual) console.log(`请核对 ${name} · ${reason}`);
    const attachmentIssues = await uploadContractAttachments(form, input);
    for (const issue of attachmentIssues) console.log(issue);

    let missing = await checkDraftReady(form, input);
    if (attachmentIssues.length || missing.length) {
      if (missing.length) console.log(`尚待补齐 ${missing.join('、')}`);
      await terminal.question('如有待处理项目，请在 OA 补齐后按回车，程序将复查必填项。');
      missing = await checkDraftReady(form, input);
    }

    if (missing.length) {
      console.log(`草稿尚待处理 ${missing.join('、')}。请在 OA 补齐后保存。`);
    } else {
      try {
        const requestId = await saveContractReview(form, input.oaUrl);
        console.log(`已保存 OA 草稿，流程记录 ID ${requestId}。请复核草稿后在 OA 手动提交。`);
      } catch (error) {
        console.error(error.message.split('\n')[0]);
      }
    }
    await terminal.question('处理完成后按回车关闭本次浏览器。');
  } finally {
    terminal.close();
    await browser.close();
  }
}

run().catch(error => {
  console.error(error.message.split('\n')[0]);
  process.exitCode = 1;
});
