import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { approveBrowser, startPaymentServer } from './payment-assistant.mjs';

test('folder preview, contract edits, account choices and confirmation stay with the right payee', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'oa-ui-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const primary = { bankName: '样本甲支行', bankAccount: '000012345678901234567', bankCode: '123456789012' };
  const other = { bankName: '样本乙支行', bankAccount: '000712345678901234567', bankCode: '987654321012' };
  const calls = [];
  const output = [];
  const server = await startPaymentServer({
    log: line => output.push(line),
    settingsPath: join(dir, 'settings.json'), getContext: () => ({}),
    parsePayables: async () => [{ number: 'AP00042/AP00050', supplier: '乙', grossCents: 2100 }],
    prepare: async (_, input) => {
      calls.push(input);
      return { scanVerified: true, invoiceCount: 1, attachmentNames: input.attachments.map(f => f.name), manual: [], message: '已核对' };
    },
    findBank: async payee => ({
      options: payee === '甲' ? [primary] : payee === '乙' ? [primary, other] : [],
      warnings: [],
    }),
    parseContract: async () => ({
      supplier: '甲',
      isContract: true, number: 'SAMPLE20261201', month: '2026-12', totalCents: 2100, warnings: [], prepayment: '否',
      term: { days: 30, workdays: true, source: '收到发票后30个工作日内付款' },
      rows: [{ code: '001', name: '样例配件', unit: '个', quantity: '7', amountCents: 2100, price: '3.00', taxIncluded: true }],
    }),
  });
  t.after(() => server.close());
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(server.url);
  await page.locator('#folder:enabled').waitFor();
  const second = await browser.newPage();
  second.setDefaultTimeout(6000);
  await second.goto(new URL(server.url).origin);
  await second.getByRole('button', { name: '连接本机助手' }).click();
  await second.getByText(/尚未配对/).waitFor();
  assert.ok(await second.locator('#folder').isHidden());
  await approveBrowser(await second.locator('#pair-code').innerText(), join(dir, 'settings.json'));
  await second.getByRole('button', { name: '连接本机助手' }).click();
  await second.locator('#folder:enabled').waitFor();
  assert.equal(new URL(second.url()).hash, '');
  await second.reload();
  await second.locator('#folder:enabled').waitFor();
  assert.equal(calls.length, 0);
  const at = id => page.locator('#' + id);
  const wait = (id, value) => page.waitForFunction(([id, expected]) => document.getElementById(id).value === expected, [id, value]);
  const previews = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (/^\/api\/(invoice|payable|contract|bank)$/.test(path)) previews.push(path);
  });
  const load = async name => {
    const folder = join(dir, name);
    await mkdir(folder);
    await writeFile(join(folder, '合同.pdf'), 'sample');
    await writeFile(join(folder, '套打_应付单_示例.XLS'), 'sample AP');
    await writeFile(join(folder, '发票.xml'), '<Invoice><InvoiceDate>2026-12-09</InvoiceDate></Invoice>');
    await at('folder').setInputFiles(folder);
  };
  await load('已提交OA');
  await page.getByText(/已跳过「已提交OA」/).waitFor();
  assert.equal(await at('order').inputValue(), '');
  assert.equal(await at('groups').locator('option').count(), 0);
  assert.deepEqual(previews, []);
  assert.ok(await at('confirmed').isDisabled());
  await load('待处理');
  await wait('order', 'SAMPLE20261201');
  await wait('bankAccount', primary.bankAccount);
  assert.equal(await at('payee').inputValue(), '甲');
  assert.equal(await at('bankName').inputValue(), primary.bankName);
  assert.equal(await at('bankCode').inputValue(), primary.bankCode);
  assert.ok(await at('bankCode').evaluate(e => e.readOnly));
  await wait('payable-number', 'AP00042/AP00050');
  await wait('prepayment', '否');
  assert.ok(await at('payable-number').evaluate(e => e.readOnly));
  await at('prepayment').selectOption('是');
  await wait('date', '2027-01-21');
  assert.match(await at('date-hint').innerText(), /2026-12-09 \+ 30 个工作日 = 2027-01-21/);
  assert.equal(await at('exchangeRate').inputValue(), '1');
  const detail = '\n001（样例配件） 7个，含税单价3.00元/个，金额21.00元。';
  assert.equal(await at('notes').inputValue(), '12月合同，共1个物料编码，总数量7个，总金额21.00元。' + detail);
  await page.locator('details summary').click();
  assert.match(await page.locator('details li').innerText(), /001\s+样例配件\s+7个\s+含税单价 3.00 元\s+21.00 元/);
  await page.getByLabel('合同.pdf 合同编号').fill('SAMPLE-NEW');
  await page.getByLabel('合同.pdf 签署月份').fill('2026-10');
  await page.getByRole('button', { name: '更新编号和月份' }).click();
  await wait('order', 'SAMPLE-NEW');
  assert.equal(await at('notes').inputValue(), '10月合同，共1个物料编码，总数量7个，总金额21.00元。' + detail);
  await at('notes').fill('人工复核的说明');
  const include = page.getByRole('checkbox', { name: '纳入 合同.pdf' });
  await include.uncheck();
  await wait('contractAmount', '');
  assert.equal(await at('bankName').inputValue(), '');
  assert.equal(await at('bankAccount').inputValue(), '');
  assert.equal(await at('bankCode').inputValue(), '');
  assert.equal(await at('date').inputValue(), '');
  await include.check();
  await wait('contractAmount', '21.00');
  await wait('date', '2027-01-21');
  await at('date').fill('2027-01-19');
  await include.uncheck();
  await wait('contractAmount', '');
  await include.check();
  await wait('contractAmount', '21.00');
  assert.equal(await at('date').inputValue(), '2027-01-19');
  assert.match(await at('date-hint').innerText(), /保留手填日期/);
  assert.equal(await at('notes').inputValue(), '人工复核的说明');
  await at('oaUrl').fill('https://oa.example.invalid/');
  await at('payee').fill('甲');
  await wait('bankAccount', primary.bankAccount);
  await at('oa-bank-name').fill('示例清算中心');
  assert.ok(await at('confirmed').isDisabled());
  await at('oa-bank-checked').check();
  await at('confirmed').check();
  await at('payee').fill('不存在');
  assert.equal(await at('oa-bank-name').inputValue(), '');
  assert.equal(await at('oa-bank-checked').isChecked(), false);
  assert.equal(await at('bankAccount').inputValue(), '');
  assert.equal(await at('confirmed').isChecked(), false);
  await at('bankName').fill('补填支行');
  await at('bankAccount').fill('00123456789');
  assert.ok(await at('confirmed').isDisabled());
  await at('bank-checked').check();
  assert.ok(await at('confirmed').isEnabled());
  await at('payee').fill('乙');
  await at('bank-choice').waitFor();
  assert.ok(await at('confirmed').isDisabled());
  assert.equal(await at('bankName').inputValue(), '');
  await at('bank-choice').selectOption('1');
  assert.equal(await at('bankAccount').inputValue(), other.bankAccount);
  assert.equal(await at('bankCode').inputValue(), other.bankCode);
  await at('oa-bank-name').fill('示例乙地清算中心');
  await at('oa-bank-checked').check();
  await at('oa-bank-name').fill('示例总行清算中心');
  assert.ok(await at('confirmed').isDisabled());
  await at('oa-bank-checked').check();
  await at('confirmed').check();
  assert.equal(await page.getByRole('checkbox', { name: /仅勾选票夹已有发票/ }).count(), 0);
  await at('run').click();
  await page.getByText(/已勾选并核对 1 张发票/).waitFor();
  await second.reload();
  await second.getByText(/已勾选并核对 1 张发票/).waitFor();
  assert.equal(calls.length, 1);
  assert.match(output.at(-2), /已核对 1 张发票和 2 份附件/);
  assert.match(output.at(-1), /等待你在 OA 核对并手动提交/);
  calls[0].onSubmission('提交成功，已收到本单 OA 提交成功回执。');
  assert.match(output.at(-1), /^\[第 1 单\] 提交成功/);
  assert.equal(calls[0].fields.bankAccount, other.bankAccount);
  assert.equal(calls[0].fields.bankCode, other.bankCode);
  assert.equal(calls[0].fields.bankName, other.bankName);
  assert.equal(calls[0].fields.oaBankName, '示例总行清算中心');
  assert.equal(await at('oa-bank-name').inputValue(), '');
  assert.equal(calls[0].fields.payee, '乙');
  assert.equal(calls[0].fields.notes, '人工复核的说明');
  assert.equal(calls[0].fields.order, 'SAMPLE-NEW');
  assert.equal(calls[0].fields.date, '2027-01-19');
  assert.equal(calls[0].fields.prepayment, '是');
  assert.equal(calls[0].payable.display, 'AP00042/AP00050');
  assert.equal(calls[0].payable.number, '');
  assert.deepEqual(calls[0].attachments.map(file => file.name), ['合同.pdf', '发票.xml']);
  const next = await startPaymentServer({ settingsPath: join(dir, 'settings.json'), getContext: () => ({}) });
  t.after(() => next.close());
  const previousReads = previews.length;
  await page.goto(next.url);
  await at('folder').waitFor();
  assert.equal(await at('folder').inputValue(), '');
  for (const id of ['order', 'contractAmount', 'notes', 'payee', 'bankAccount']) assert.equal(await at(id).inputValue(), '');
  assert.equal(await at('confirmed').isChecked(), false);
  assert.equal(await at('result').isHidden(), true);
  assert.equal(previews.length, previousReads);
  assert.deepEqual(errors, []);
});
