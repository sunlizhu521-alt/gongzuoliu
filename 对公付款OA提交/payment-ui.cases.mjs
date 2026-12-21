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
  const byCode = { bankName: '', bankAccount: '000912345678901234567', bankCode: '123456789013' };
  const banks = { 甲: [primary], 乙: [primary, other, { ...byCode, bankCode: '' }], 丙: [byCode] };
  const calls = [];
  const output = [];
  const server = await startPaymentServer({
    log: line => output.push(line),
    settingsPath: join(dir, 'settings.json'), getContext: () => ({}),
    parsePayables: async () => [{ number: 'AP00042/AP00050', supplier: '乙', grossCents: 2100 }],
    prepare: async (_, input) => {
      calls.push(input);
      return { scanVerified: true, invoiceCount: 1, attachmentNames: input.attachments.map(f => f.name),
        selectedBankName: '示例总行清算中心', manual: [], message: '已核对' };
    },
    findBank: async payee => ({ options: banks[payee] ?? [], warnings: [] }),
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
  const load = async (name, invoiceDate = '2026-12-09') => {
    const folder = join(dir, name);
    await mkdir(folder);
    await writeFile(join(folder, '合同.pdf'), 'sample');
    await writeFile(join(folder, '套打_应付单_示例.XLS'), 'sample AP');
    await writeFile(join(folder, '发票.xml'), `<Invoice><InvoiceDate>${invoiceDate}</InvoiceDate></Invoice>`);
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
  await page.locator('details summary').filter({ hasText: 'SAMPLE20261201' }).click();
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
  assert.equal(await page.locator('#oa-bank-name, #oa-bank-checked').count(), 0);
  assert.ok(await at('bank-review').isHidden());
  await at('confirmed').check();
  await at('bankName').fill('');
  assert.equal(await at('bankCode').inputValue(), '');
  assert.ok(await at('bank-review').isVisible());
  await at('bank-checked').check();
  assert.ok(await at('confirmed').isDisabled());
  await at('bankName').fill(primary.bankName);
  await at('bankAccount').fill('123456789');
  assert.equal(await at('bankCode').inputValue(), '');
  assert.ok(await at('confirmed').isDisabled());
  await at('bank-checked').check();
  await at('confirmed').check();
  await at('payee').fill('不存在');
  assert.equal(await at('bank-checked').isChecked(), false);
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
  await at('bank-choice').selectOption('2');
  assert.ok(await at('bank-review').isVisible());
  await at('bank-checked').check();
  assert.ok(await at('confirmed').isDisabled());
  await at('bank-choice').selectOption('1');
  assert.equal(await at('bankAccount').inputValue(), other.bankAccount);
  assert.equal(await at('bankCode').inputValue(), other.bankCode);
  assert.ok(await at('bank-review').isHidden());
  assert.ok(await at('run').isDisabled());
  await at('confirmed').check();
  assert.equal(await page.getByRole('checkbox', { name: /仅勾选票夹已有发票/ }).count(), 0);
  assert.equal(await at('existing-invoices-only').isChecked(), false);
  await page.getByText('已录入发票的重测选项').click();
  await at('existing-invoices-only').check();
  assert.ok(await at('run').isDisabled());
  assert.ok(await at('confirmed').isDisabled());
  assert.ok(await page.getByText(/完整 20 位票号和价税合计/).isVisible());
  assert.equal(calls.length, 0);
  await at('existing-invoices-only').uncheck();
  assert.ok(await page.getByText(/完整 20 位票号和价税合计/).isHidden());
  await at('confirmed').check();
  await at('run').click();
  await page.getByText(/已勾选并核对 1 张发票/).waitFor();
  assert.match(await at('result').innerText(), /示例总行清算中心/);
  assert.doesNotMatch(output.join('\n'), /示例总行清算中心/);
  await second.reload();
  await second.getByText(/已勾选并核对 1 张发票/).waitFor();
  assert.equal(calls.length, 1);
  assert.match(output.at(-2), /已核对 1 张发票和 2 份附件/);
  assert.match(output.at(-1), /等待你在 OA 核对并手动提交/);
  calls[0].onSubmission('提交成功，已收到本单 OA 提交成功回执。');
  assert.match(output.at(-1), /^\[第 1 单\] 提交成功/);
  assert.equal(calls[0].fields.bankAccount, other.bankAccount);
  assert.equal(calls[0].existingInvoicesOnly, false);
  assert.equal(calls[0].fields.bankCode, other.bankCode);
  assert.equal(calls[0].fields.bankName, other.bankName);
  assert.ok(!Object.hasOwn(calls[0].fields, 'oaBankName'));
  assert.equal(calls[0].fields.payee, '乙');
  assert.equal(calls[0].fields.notes, '人工复核的说明');
  assert.equal(calls[0].fields.order, 'SAMPLE-NEW');
  assert.equal(calls[0].fields.date, '2027-01-19');
  assert.equal(calls[0].fields.prepayment, '是');
  assert.equal(calls[0].payable.display, 'AP00042/AP00050');
  assert.equal(calls[0].payable.number, '');
  assert.deepEqual(calls[0].attachments.map(file => file.name), ['合同.pdf', '发票.xml']);
  await load('第二组', '2026-12-10');
  await wait('bankAccount', primary.bankAccount);
  await at('payee').fill('丙');
  await wait('bankCode', byCode.bankCode);
  assert.equal(await at('bankName').inputValue(), '');
  assert.ok(await at('bank-review').isHidden());
  await at('confirmed').check();
  await at('run').click();
  await page.getByText(/已勾选并核对 1 张发票/).waitFor();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].fields.bankName, '');
  assert.equal(calls[1].existingInvoicesOnly, false);
  assert.equal(calls[1].fields.bankCode, byCode.bankCode);
  assert.equal(calls[1].fields.bankAccount, byCode.bankAccount);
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

// Generate a small text PDF so preview and server validation both read the same synthetic invoice.
function invoicePdf(number, amount, seller = '') {
  const lines = ['发票号码：' + number, '价税合计（小写）￥' + amount, '开票日期：2026年12月09日'];
  if (seller) lines.push('购买方名称：示例采购公司 销售方名称：' + seller);
  const chars = [...new Set(lines.join(''))];
  const stream = 'BT /F 10 Tf 10 700 Td ' + lines.map(line =>
    '<' + Buffer.from([...line].map(c => chars.indexOf(c) + 65)).toString('hex') + '> Tj 0 -20 Td').join(' ') + ' ET';
  const cmap = 'begincmap 1 begincodespacerange <00> <FF> endcodespacerange ' + chars.length + ' beginbfchar\n' +
    chars.map((c, i) => '<' + (65 + i).toString(16) + '> <' + c.charCodeAt(0).toString(16).padStart(4, '0') + '>').join('\n') + '\nendbfchar endcmap';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 6 0 R >>',
    '<< /Length ' + cmap.length + ' >>\nstream\n' + cmap + '\nendstream',
  ];
  let pdf = '%PDF-1.4\n';
  let xref = 'xref\n0 7\n0000000000 65535 f \n';
  for (const [i, obj] of objects.entries()) {
    xref += String(pdf.length).padStart(10, '0') + ' 00000 n \n';
    pdf += (i + 1) + ' 0 obj\n' + obj + '\nendobj\n';
  }
  return Buffer.from(pdf + xref + 'trailer\n<< /Root 1 0 R /Size 7 >>\nstartxref\n' + pdf.length + '\n%%EOF');
}

test('发票销方与合同识别名称不同，按账号筛选，网购应付单明细回填，提交给本机时重新核对', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'oa-crosscheck-'));
  const folder = join(dir, '供应商简称');
  await mkdir(folder);
  const seller = '示例五金有限公司';
  const bank = { bankName: '示例支行', bankAccount: '000123456789', bankCode: '000123456780' };
  const other = { ...bank, bankAccount: '0123456789' };
  const rows = [{ code: '001', quantity: '2', amountCents: 300, unit: '件' }];
  const contract = { isContract: true, supplier: '示例伍金有限公司', bankAccount: bank.bankAccount,
    number: '', month: '2026-12', totalCents: 300, rows, warnings: [] };
  const calls = [];
  let options = [other, bank];
  const server = await startPaymentServer({
    settingsPath: join(dir, 'settings.json'), getContext: () => ({}),
    parseContract: async () => contract,
    parsePayables: () => [{ number: 'AP001', supplier: '试制中心网购', grossCents: 300, rows }],
    findBank: async name => ({ options: name === seller ? options : [], warnings: [] }),
    prepare: async (_, input) => { calls.push(input); return { message: '模拟结束' }; },
  });
  t.after(async () => { await server.close(); await rm(dir, { recursive: true, force: true }); });
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await writeFile(join(folder, '合同.pdf'), 'contract');
  await writeFile(join(folder, '套打_应付单.XLS'), 'bill');
  await writeFile(join(folder, '发票.pdf'), invoicePdf('1'.repeat(20), '3.00', seller));
  await page.goto(server.url);
  const at = id => page.locator('#' + id);
  await at('folder:enabled').setInputFiles(folder);
  await at('oaUrl').fill('https://oa.example.invalid/');
  await page.getByText(/合同收款账号与银行维度表逐位一致/).waitFor();
  assert.equal(await at('payee').inputValue(), seller);
  assert.equal(await at('bankAccount').inputValue(), bank.bankAccount);
  assert.equal(await at('bankCode').inputValue(), bank.bankCode);
  assert.equal(await at('payable-number').inputValue(), 'AP001');
  assert.match(await at('payable-hint').innerText(), /物料明细及发票金额已核对/);
  await at('bankAccount').fill(other.bankAccount);
  assert.ok(await at('confirmed').isDisabled());
  assert.ok(await at('bank-review').isHidden());
  await at('refresh-bank').click();
  await at('confirmed:enabled').check();
  contract.bankAccount = '111111111111';
  await at('run').click();
  await at('status').filter({ hasText: /合同收款账号.*未匹配/ }).waitFor();
  assert.equal(calls.length, 0);
  contract.bankAccount = '';
  contract.supplier = '';
  await at('confirmed:enabled').check();
  await at('run').click();
  await at('status').filter({ hasText: /未能再次核实合同收款账号/ }).waitFor();
  assert.equal(calls.length, 0);
  contract.bankAccount = bank.bankAccount;
  options = [other];
  await at('refresh-bank').click();
  await at('bank-hint').filter({ hasText: /合同收款账号.*未匹配/ }).waitFor();
  assert.equal(await at('bankAccount').inputValue(), '');
  assert.ok(await at('confirmed').isDisabled());
  options = [other, bank];
  await at('refresh-bank').click();
  await at('confirmed:enabled').check();
  await at('run').click();
  await page.getByText('模拟结束').waitFor();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fields.payee, seller);
  assert.equal(calls[0].fields.bankAccount, bank.bankAccount);
  assert.equal(calls[0].payable.number, 'AP001');
  assert.deepEqual(calls[0].attachments.map(f => f.name), ['合同.pdf', '发票.pdf']);
});

test('只引用预检金额，两个配对窗口连续运行时各自只显示本单回执', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'oa-paired-'));
  const settingsPath = join(dir, 'settings.json');
  const calls = [];
  const server = await startPaymentServer({
    settingsPath, getContext: () => ({}),
    findBank: async () => ({ options: [{ bankName: '样本银行', bankAccount: '0001234567', bankCode: '123456789012' }], warnings: [] }),
    prepare: async (_, input) => {
      calls.push(input);
      return { attachmentNames: input.attachments.map(f => f.name), message: '模拟填表完成' };
    },
  });
  t.after(async () => { await server.close(); await rm(dir, { recursive: true, force: true }); });
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  t.after(() => browser.close());
  const a = await browser.newPage(), b = await browser.newPage();
  a.setDefaultTimeout(6000);
  b.setDefaultTimeout(6000);
  await a.goto(server.url);
  await b.goto(new URL(server.url).origin);
  await b.locator('#pair:enabled').waitFor();
  await approveBrowser(await b.locator('#pair-code').innerText(), settingsPath);
  await b.locator('#pair').click();
  async function select(page, name, number, amount) {
    const folder = join(dir, name);
    await mkdir(folder);
    await writeFile(join(folder, '发票' + name + '.pdf'), invoicePdf(number, amount));
    await page.locator('#folder:enabled').setInputFiles(folder);
    await page.locator('#payee:enabled').fill('测试单位' + name);
    await page.locator('#oaUrl').fill('https://oa.example.invalid/');
    await page.locator('#confirmed:enabled').waitFor();
    assert.equal(await page.locator('#existing-invoices-only').isChecked(), false);
    await page.getByText('已录入发票的重测选项').click();
    await page.locator('#existing-invoices-only').check();
  }
  await select(a, '无金额', '1'.repeat(20), '');
  assert.ok(await a.locator('#confirmed').isDisabled());
  assert.ok(await a.getByText(/完整 20 位票号和价税合计/).isVisible());
  assert.equal(calls.length, 0);
  await select(a, '甲', '2'.repeat(20), '10.00');
  await select(b, '乙', '3'.repeat(20), '30.01');
  // Delay A's first poll until B finishes, independent of browser scheduling.
  const gate = Promise.withResolvers();
  await a.route('**/api/status*', async route => { await gate.promise; await route.continue(); });
  try {
    for (const page of [a, b]) {
      await page.locator('#confirmed').check();
      const accepted = page.waitForResponse(response => response.url().endsWith('/api/prepare'));
      await page.locator('#run').click();
      assert.equal((await accepted).status(), 202);
    }
    await b.locator('#result').waitFor();
  } finally { gate.resolve(); }
  await a.locator('#result').waitFor();
  assert.deepEqual(calls.map(c => [c.existingInvoicesOnly, c.invoiceDetails[0].grossCents]), [[true, 1000], [true, 3001]]);
  assert.equal(await a.locator('#result dd').innerText(), '发票甲.pdf');
  assert.equal(await b.locator('#result dd').innerText(), '发票乙.pdf');
  await a.reload();
  await a.locator('#result').waitFor();
  assert.equal(await a.locator('#groups option').count(), 0);
  assert.equal(await a.locator('#result dd').innerText(), '发票甲.pdf');
  await b.reload();
  await b.locator('#result').waitFor();
  assert.equal(await b.locator('#result dd').innerText(), '发票乙.pdf');
  await select(a, '丙', '4'.repeat(20), '4.00');
  assert.ok(await a.locator('#result').isHidden());
});
