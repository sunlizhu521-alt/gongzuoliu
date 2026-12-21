import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseInvoiceRows } from './invoice.mjs';
import { approveBrowser, startPaymentServer } from './payment-assistant.mjs';
import { formatCents, groupFiles, inspectGroup, matchPayables, reconcileBank, summarizeContracts } from './payment-data.mjs';

function localFile(path, content = path) {
  const file = new File([content], path.split('/').at(-1));
  return Object.assign(file, { webkitRelativePath: path });
}

test('本机配对仅限获准的浏览器，一次有效，有效期两分钟，不开放跨站或预览访问', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'oa-pair-'));
  const settingsPath = join(dir, 'settings.json');
  const server = await startPaymentServer({ settingsPath, getContext: () => ({}) });
  const preview = await startPaymentServer({ settingsPath });
  t.after(async () => {
    await Promise.all([server.close(), preview.close()]);
    await rm(dir, { recursive: true, force: true });
  });
  const { origin, hash } = new URL(server.url);
  const other = new URL(preview.url).origin;
  const key = randomBytes(32).toString('hex');
  const code = createHash('sha256').update(origin + '/' + key).digest('hex').slice(0, 24);
  const pair = (from, token = key, target = origin) => fetch(target + '/api/pair', {
    method: 'POST', headers: { origin: from, 'x-payment-token': token },
  });
  const status = token => fetch(origin + '/api/status', { headers: { 'x-payment-token': token } });
  for (const bad of ['', '../settings.json', key, 'A'.repeat(24)]) await assert.rejects(approveBrowser(bad, settingsPath));
  assert.equal((await pair(origin)).status, 403);
  await approveBrowser(code, settingsPath);
  const past = new Date(Date.now() - 121000);
  await utimes(join(dir, 'pair-' + code), past, past);
  assert.equal((await pair(origin)).status, 403);
  assert.equal((await status(key)).status, 403);
  await approveBrowser(code, settingsPath);
  assert.equal((await pair(other, key, other)).status, 403);
  assert.equal((await pair(other)).status, 403);
  assert.equal((await pair(origin, code)).status, 403);
  assert.equal((await pair(origin, randomBytes(32).toString('hex'))).status, 403);
  assert.equal((await pair(origin)).status, 200);
  assert.equal((await pair(origin)).status, 403);
  assert.equal((await status(key)).status, 200);
  assert.equal((await status(code)).status, 403);
  assert.equal((await status(hash.slice(1))).status, 200);
});

test('应付单按文件自然顺序、工作表和表头顺序连接，单据编号不取自文件名', async () => {
  const [group] = groupFiles(['套打_应付单_10.XLS', '套打_应付单_2.xlsx', '套打_采购入库单_1.XLS', '发票.pdf']
    .map(name => localFile('示例/' + name)));
  const seller = '样例零件厂';
  const invoice = { number: '12345678901234567890', seller, grossCents: 650 };
  const report = await inspectGroup(group, async () => invoice, null, async file => file.name.endsWith('XLS')
    ? [{ number: 'AP00011', supplier: seller, grossCents: 350 }]
    : [{ number: 'AP00002/AP00004', supplier: seller, grossCents: 100 }, { number: 'AP00010', supplier: seller, grossCents: 200 }]);
  const docs = report.files.filter(item => item.kind === 'payable').map(item => item.payables);
  assert.equal(docs.length, 2);
  assert.equal(matchPayables(docs, [invoice], seller).number, 'AP00002/AP00004/AP00010/AP00011');
  for (const bad of [[], [null], [...docs, null], [docs[0], docs[0]], [[{ ...docs[1][0], grossCents: 0 }]],
      [[{ ...docs[1][0], grossCents: 650, supplier: '另一家公司' }]]]) {
    assert.equal(matchPayables(bad, [invoice], seller).number, '');
  }
  const multiple = matchPayables(docs, [invoice, invoice], seller);
  assert.equal(multiple.number, '');
  assert.equal(multiple.display, 'AP00002/AP00004/AP00010/AP00011');
  assert.equal(matchPayables(docs, [{ ...invoice, grossCents: 651 }], seller).number, '');
  assert.equal(matchPayables(docs, [invoice], '其它单位').number, '');
});

test('重复应付单只计一次，共用总额的编号组按首次出现顺序去重，冲突和部分重叠不回填', () => {
  const seller = '示例供应商';
  const invoice = { number: '12345678901234567890', seller, grossCents: 92000 };
  const doc = { number: 'AP00003', supplier: seller, grossCents: 92000 };
  const match = (docs, inv = invoice) => matchPayables(docs, [inv], seller);
  assert.equal(match([[doc, doc], [doc]]).number, 'AP00003');
  assert.equal(match([[doc], [doc]], { ...invoice, grossCents: 184000 }).number, '');
  const grouped = { ...doc, number: 'AP03/AP01/AP03', grossCents: 200 };
  const copies = [[grouped, doc], [doc, { ...grouped, number: 'AP01/AP03' }]];
  const combined = { ...invoice, grossCents: 92200 };
  assert.equal(match(copies, combined).number, 'AP03/AP01/AP00003');
  assert.equal(matchPayables(copies, [invoice, invoice], seller).display, 'AP03/AP01/AP00003');
  for (const [change, reason] of [[{ grossCents: 0 }, /不一致/], [{ grossCents: 91000 }, /不一致/],
      [{ supplier: '其他厂' }, /供应商/], [{ number: 'AP00003/AP123' }, /重叠/]]) {
    const result = match([[doc], [{ ...doc, ...change }]]);
    assert.equal(result.number, '');
    assert.match(result.reason, reason);
  }
});

test('过滤已提交资料后再分组，同个供应商目录里的新合同保留', () => {
  const old = ['已提交OA/甲/合同.pdf', '11月/已提交 ＯＡ/乙/发票.pdf',
    '11月/甲/已提交/合同.pdf', 'OA已提交/甲/对账单.xls', '11月/已提交oa-归档/应付单.xls'];
  assert.deepEqual(groupFiles(old.map(path => localFile(path))), []);
  const current = localFile('11月/甲/合同.pdf');
  const groups = groupFiles([...old.map(path => localFile(path)), current]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].files.map(item => item.file), [current]);
});

test('groups new supplier folders, keeps one exact copy, and sums only identified invoices', async () => {
  const files = [
    localFile('待处理/甲/发票-1.pdf'),
    localFile('待处理/甲/发票-2.pdf'),
    localFile('待处理/甲/合同 (1).pdf', 'same contract'),
    localFile('待处理/甲/合同.pdf', 'same contract'),
    localFile('待处理/甲/套打_采购入库单.XLS'),
    localFile('待处理/乙/对账单.xlsx'),
    localFile('待处理/乙/~$对账单.xlsx'),
  ];
  const groups = groupFiles(files);
  const group = groups.find(value => value.name === '甲');
  assert.equal(groups.length, 2);
  assert.equal(groups.find(value => value.name === '乙').files.length, 1);
  const read = async file => ({ number: file.name, grossCents: file.name.includes('1') ? 10 : 20, seller: '示例公司' });
  const report = await inspectGroup(group, read);
  assert.equal(formatCents(report.grossCents), '0.30');
  assert.equal(report.seller, '示例公司');
  assert.equal(report.files.find(item => item.file.name === '合同 (1).pdf').duplicateOf, '待处理/甲/合同.pdf');
  assert.ok(report.files.some(item => item.kind === 'receipt'));

  const repeated = await inspectGroup(group, async () => ({ number: 'same', grossCents: 10 }));
  assert.equal(repeated.grossCents, null);
  assert.match(repeated.warnings.join(' '), /同一发票号码/);
  const failed = await inspectGroup(group, async () => { throw new Error('unreadable'); });
  assert.equal(failed.grossCents, null);
  assert.match(failed.warnings.join(' '), /待核对/);
});

test('extracts exact signed cents and validates dates without guessing ambiguous data', () => {
  const lines = [
    '发票号码：12345678901234567890', '开票日期：2024年2月29日',
    '购买方 名称：示例采购方 销售方 名称：示例供方', '价税合计 （小写）￥-1,234.05',
  ];
  assert.deepEqual(parseInvoiceRows(lines), {
    number: '12345678901234567890', date: '2024-02-29', grossCents: -123405, buyer: '示例采购方', seller: '示例供方',
  });
  assert.equal(parseInvoiceRows(['价税合计（小写）￥0.00']).grossCents, 0);
  assert.equal(parseInvoiceRows(['价税合计（小写）￥13.123']).grossCents, null);
  assert.equal(parseInvoiceRows(['开票日期：2025年2月29日']).date, '');
  assert.equal(parseInvoiceRows([...lines, '发票号码：12345678901234567891']).number, '');
});

const sample = {
  isContract: true, number: 'SAMPLE01', month: '2026-11', totalCents: 180000, warnings: [],
  rows: [
    { code: '010', quantity: '500', unit: '根', amountCents: 100000 },
    { code: '020', quantity: '400', unit: '根', amountCents: 80000 },
  ],
};

test('无销方时仅用全部合同共同的乙方匹配银行，冲突和缺失不猜测', async () => {
  const payee = async (suppliers, sellers = []) => {
    const [group] = groupFiles([...suppliers.map((_, i) => localFile('本单/合同' + i + '.pdf')),
      ...sellers.map((_, i) => localFile('本单/发票' + i + '.pdf'))]);
    const report = await inspectGroup(group, file => ({ seller: sellers[file.name[2]] }),
      file => ({ ...sample, supplier: suppliers[file.name[2]] }));
    return report.payee;
  };
  const a = '样品（杭州）有限公司', b = '另一家有限公司';
  assert.equal(await payee([a]), a);
  assert.equal(await payee([a, a], ['']), a);
  assert.equal(await payee([a, b]), '');
  assert.equal(await payee([a, undefined]), '');
  assert.equal(await payee([a], [b]), b);
  assert.equal(await payee([a], [a, b]), '');
  assert.equal(await payee(['样品(杭州)有限公司'], [a]), a);
  assert.equal(await payee([undefined], [a]), a);
});

test('以发票销方为准，合同只按乙方账号筛选维度表，账号不能靠手填或补零纠正', () => {
  const seller = '示例五金有限公司';
  const bankAccount = '0001234567890001';
  const contract = { supplier: '示例伍金有限公司', bankAccount };
  const bank = { bankName: '示例银行', bankAccount, bankCode: '123456789012' };
  const banks = [{ ...bank, bankAccount: bankAccount.slice(1) }, bank];
  const check = (contracts, options = banks, payee = seller, invoices = [{ seller }]) =>
    reconcileBank(payee, invoices, contracts, options);
  assert.deepEqual(check([contract]).options, [bank]);
  assert.equal(check([contract, contract]).account, bankAccount);
  assert.equal(check([contract], [bank, { ...bank, bankCode: '234567890123' }]).options.length, 2);
  assert.equal(check([{ supplier: seller }]).account, undefined);
  assert.deepEqual(check([]).options, banks);
  const invoice = parseInvoiceRows(['购买方 名称：甲 销售方 名称：乙', '购买方 名称：甲 销售方 名称：丙']);
  assert.ok(invoice.sellerConflict);
  assert.equal(parseInvoiceRows(['购买方 名称：甲 销售方 名称：乙（杭州）公司',
    '购买方 名称：甲 销售方 名称：乙(杭州)公司']).seller, '乙（杭州）公司');
  for (const invalid of [
    check([contract], [{ bankAccount, bankCode: '', bankName: '' }]),
    check([contract], []), check([contract], banks.slice(0, 1)), check([{ ...contract, bankAccount: '' }]),
    check([contract, {}]), check([contract, { bankAccount: '123456789' }]),
    check([{ bankAccountIssue: '账号异常' }]), check([contract], banks, contract.supplier),
    check([contract], banks, seller, [{ seller }, { seller: '其他' }]), check([], banks, seller, [invoice]),
  ]) {
    assert.deepEqual(invalid.options, []);
    assert.ok(invalid.error);
  }
});

test('试制中心网购按完整账号、单票金额和不重不漏的明细回填，保留不同供应商的原限制', () => {
  const seller = '示例有限公司', account = '001234567890';
  const invoice = { seller, number: '12345678901234567890', grossCents: 300 };
  const a = { code: '01', quantity: '5.00', amountCents: 100 };
  const b = { code: '02', quantity: '0.5', amountCents: 200 };
  const contract = { bankAccount: account, totalCents: 300, rows: [a, b] };
  const ap = { number: 'AP001', grossCents: 300, supplier: '试制中心网购', rows: [b, { ...a, quantity: '5' }] };
  const match = (docs, verified = account, bills = [invoice], contracts = [contract]) =>
    matchPayables([docs], bills, seller, contracts, verified);
  assert.equal(match([ap, { ...ap, rows: [a, b] }]).number, 'AP001');
  const first = { ...ap, grossCents: 100, rows: [a] };
  const second = { ...ap, number: 'AP002', grossCents: 200, rows: [b] };
  assert.equal(match([first, first, second]).number, 'AP001/AP002');
  const numbered = { ...contract, number: 'CT01' };
  assert.equal(match([ap], account, [invoice], [numbered, numbered]).number, 'AP001');
  assert.equal(match([ap, { ...ap, number: 'AP002' }], account,
    [{ ...invoice, grossCents: 600 }], [numbered, numbered]).number, '');
  for (const result of [
    match([ap], account, [invoice], [numbered, { ...numbered, rows: [a] }]),
    match([ap], ''), match([ap], account.slice(1)), match([ap], account, [invoice, invoice]),
    match([ap], account, [{ ...invoice, grossCents: 301 }]), match([ap], account, [invoice], []),
    match([{ ...ap, supplier: '其他企业' }]), match([{ ...ap, rows: undefined }]),
    match([ap, { ...ap, rows: [a, { ...b, quantity: '1' }] }]),
    match([{ ...ap, rows: [a, a, a] }]), match([{ ...ap, rows: [a, { ...b, quantity: '0' }] }]),
    match([{ ...ap, rows: [{ ...a, code: '1' }, b] }]),
    match([{ ...ap, rows: [{ ...a, amountCents: 200 }, { ...b, amountCents: 100 }] }]),
  ]) {
    assert.equal(result.number, '');
    assert.equal(result.display, 'AP001');
  }
});

test('contract notes use unique codes, all line quantities, precise units and signed months', () => {
  const one = summarizeContracts([sample]);
  assert.equal(one.notes, '11月合同，共2个物料编码，总数量900根，总金额1800.00元。');
  const second = { ...sample, number: 'SAMPLE02', month: '2026-08', totalCents: 101, rows: [
    { code: '010', quantity: '1.10', unit: '根', amountCents: 30 },
    { code: '/', quantity: '2', unit: '套', amountCents: 41 },
    { code: '', quantity: '0.2', unit: '根', amountCents: 30 },
  ] };
  const result = summarizeContracts([sample, second, sample]);
  assert.equal(result.order, 'SAMPLE01/SAMPLE02');
  assert.equal(result.contractAmount, '1801.01');
  assert.equal(result.notes, '8月、11月合同，共2个物料编码，总数量901.3根、2套，总金额1801.01元。');
  assert.match(result.warnings.join(''), /重复/);
  const equalAmount = summarizeContracts([sample, { ...sample, number: 'SAMPLE03', month: '2025-11' }]);
  assert.equal(equalAmount.notes, '2025年11月、2026年11月合同，共2个物料编码，总数量1800根，总金额3600.00元。');
});

test('核对过的合同逐行追加，重复合同只计一次，预付比例不明确时不代选', () => {
  const priced = { ...sample, prepayment: '否', rows: sample.rows.map(r => ({ ...r, price: '2', taxIncluded: true })) };
  const result = summarizeContracts([priced, priced]);
  assert.equal(result.prepayment, '否');
  assert.equal(result.notes.split('\n').length, 3);
  assert.match(result.notes, /010 500根，含税单价2.00元\/根，金额1000.00元/);
  assert.equal(summarizeContracts([priced, sample]).prepayment, '');
  assert.equal(summarizeContracts([{ ...priced, prepayment: '是' }]).prepayment, '');
});

test('missing or conflicting data never silently produces a partial contract summary', () => {
  assert.equal(summarizeContracts([sample, { ...sample, totalCents: 9 }]).contractAmount, '');
  assert.equal(summarizeContracts([sample, { ...sample, number: '', totalCents: null }]).contractAmount, '');
  assert.equal(summarizeContracts([sample, { ...sample, number: '' }]).order, '');
  for (const contract of [
    { ...sample, rows: [] }, { ...sample, totalCents: 101 }, { ...sample, month: '' },
    { ...sample, rows: [{ unit: '套', quantity: '', amountCents: 180000 }] },
  ]) assert.equal(summarizeContracts([contract]).notes, '');
  const zero = summarizeContracts([{ ...sample, totalCents: 0, rows: [{ code: '/', unit: '件', quantity: '0.00', amountCents: 0 }] }]);
  assert.equal(zero.contractAmount, '0.00');
  assert.match(zero.notes, /总数量0件/);
});

test('unlabelled contracts are identified by content, explicit choices and duplicate bytes respected', async () => {
  const [group] = groupFiles([localFile('甲/供货.PDF', 'contract'), localFile('甲/供货 (1).PDF', 'contract'),
    localFile('甲/发票.pdf'), localFile('甲/其他.pdf')]);
  group.files.at(-1).manualKind = true;
  let count = 0;
  const report = await inspectGroup(group, async () => ({ number: '1', grossCents: 199999 }), async () => {
    count++;
    return sample;
  });
  assert.equal(count, 1);
  assert.equal(report.contract.contractAmount, '1800.00');
  assert.match(report.warnings.join(''), /不一致/);
  assert.equal(report.files.find(entry => entry.file.name === '供货.PDF').kind, 'contract');
});

test('local server requires confirmation, prepares both invoice destinations and blocks repeated runs', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'payment-assistant-test-'));
  const settingsPath = join(directory, 'settings.json');
  const calls = [];
  let finish;
  const processing = new Promise(resolve => { finish = resolve; });
  const bank = { bankName: '示例银行甲支行', bankAccount: '00012345678901234567', bankCode: '000000000001' };
  let options = [bank];
  const logs = [];
  const server = await startPaymentServer({
    getContext: () => ({}), settingsPath, log: line => logs.push(line),
    findBank: async payee => ({ options: payee === '示例供方' ? options : [], warnings: [] }),
    parseContract: async (bytes, name) => {
      if (name === '合同.pdf') {
        assert.equal(bytes.toString(), '合同.pdf');
        return sample;
      }
      assert.equal(bytes.toString(), 'data');
      assert.equal(name, '样本.pdf');
      return sample;
    },
    async prepare(_context, input, progress) {
      calls.push(input);
      progress('模拟扫描');
      await processing;
      return { scanStarted: true, message: '待复核' };
    },
  });
  t.after(async () => { finish(); await server.close(); await rm(directory, { recursive: true, force: true }); });
  const url = new URL(server.url);
  const headers = { 'x-payment-token': url.hash.slice(1) };
  assert.equal((await fetch(`${url.origin}/api/status`)).status, 403);
  assert.equal((await fetch(url.origin)).status, 200);
  const post = (path, body, extra = {}) => fetch(url.origin + '/api/' + path, { method: 'POST', headers: { ...headers, ...extra }, body });
  assert.equal((await fetch(url.origin + '/api/bank', { method: 'POST', body: '示例供方' })).status, 403);
  assert.deepEqual(logs, []);
  assert.deepEqual((await (await post('bank', '示例供方')).json()).options, [bank]);
  assert.equal((await post('contract', 'data', { 'x-file-name': 'test.txt' })).status, 400);
  assert.deepEqual(await (await post('contract', 'data', { 'x-file-name': encodeURIComponent('样本.pdf') })).json(), sample);
  assert.match(logs.join('\n'), /匹配收款银行.*\n.*匹配收款银行.*\n.*读取合同.*\n.*读取合同未完成.*\n.*读取合同.*\n.*读取合同完成/);

  function send(overrides = {}) {
    const body = new FormData();
    body.append('fields', JSON.stringify({
      oaUrl: 'https://oa.example.invalid/path', payee: '示例供方', date: '2026-12-15', currency: '人民币',
      contractAmount: '0', paymentAmount: '', confirmed: true, ...bank, ...overrides,
    }));
    body.append('invoice', localFile('发票.xml'));
    body.append('attachment', localFile('合同.pdf'));
    return fetch(`${url.origin}/api/prepare`, { method: 'POST', headers, body });
  }
  assert.equal((await send({ confirmed: false })).status, 400);
  assert.equal((await send({ oaUrl: 'https://user:password@oa.example.invalid/' })).status, 400);
  assert.equal((await send({ paymentAmount: '0.00' })).status, 400);
  assert.equal((await send({ date: '2026-02-30' })).status, 400);
  for (const exchangeRate of ['0', '', '0.0', '-1', '1e6', '1.2.3']) assert.equal((await send({ exchangeRate })).status, 400);
  for (const bankAccount of ['0', '', '0.123', '1e19', 42]) assert.equal((await send({ bankManual: true, bankAccount })).status, 400);
  assert.equal((await send({ bankName: '' })).status, 400);
  assert.equal((await send({ bankCode: '123' })).status, 400);
  assert.equal((await send({ bankManual: true, bankName: '' })).status, 400);
  assert.equal((await send({ bankAccount: '1111111' })).status, 400);
  assert.equal((await send({ bankCode: '123456789012' })).status, 400);
  for (const bankCode of ['', '123', '000000000000']) {
    options = [{ ...bank, bankName: '', bankCode }];
    assert.equal((await send({ bankName: '', bankCode })).status, 400);
  }
  options = [];
  assert.equal((await send()).status, 400);
  options = [bank, { ...bank, bankAccount: '123456789' }];
  assert.equal((await send()).status, 400);
  options = [bank];
  const missing = await send({ existingInvoicesOnly: true });
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).error, /完整 20 位票号和价税合计/);
  assert.equal(calls.length, 0);
  const accepted = await send();
  assert.equal(accepted.status, 202);
  const { task } = await accepted.json();
  assert.ok(Number.isSafeInteger(task));
  const taskStatus = id => fetch(url.origin + '/api/status?task=' + id, { headers });
  assert.equal((await taskStatus(task + 1)).status, 404);
  assert.equal((await (await taskStatus(task)).json()).state, 'running');
  assert.match(logs.at(-1), /模拟扫描/);
  const count = logs.length;
  await fetch(url.origin + '/api/status', { headers });
  assert.equal(logs.length, count);
  assert.equal((await send()).status, 409);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fields.currency, '人民币');
  assert.equal(calls[0].fields.paymentAmount, '');
  assert.equal(calls[0].fields.exchangeRate, '1');
  assert.equal(calls[0].fields.bankAccount, bank.bankAccount);
  assert.deepEqual(calls[0].invoiceDetails, [null]);
  assert.deepEqual(calls[0].invoices.map(file => file.name), ['发票.xml']);
  assert.deepEqual(calls[0].attachments.map(file => file.name), ['合同.pdf', '发票.xml']);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), { oaUrl: 'https://oa.example.invalid' });
  finish();
  for (let index = 0; index < 20; index += 1) {
    const status = await fetch(`${url.origin}/api/status`, { headers }).then(response => response.json());
    if (status.state === 'review') break;
    await delay(10);
  }
  assert.match(logs.at(-1), /未保存、未提交/);
  const receipt = await (await taskStatus(task)).json();
  assert.equal(receipt.task, task);
  assert.equal(receipt.state, 'review');
  const repeat = await send();
  assert.equal(repeat.status, 409);
  assert.match((await repeat.json()).error, /已处理过/);
  assert.match(logs.at(-1), /已处理过/);
  assert.doesNotMatch(logs.join('\n'), /示例供方|00012345|样本\.pdf|合同\.pdf|发票\.xml|password|SAMPLE01/);
});
