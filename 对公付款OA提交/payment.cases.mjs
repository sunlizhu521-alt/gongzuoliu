import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseInvoiceRows } from './invoice.mjs';
import { startPaymentServer } from './payment-assistant.mjs';
import { formatCents, groupFiles, inspectGroup } from './payment-data.mjs';

function localFile(path, content = path) {
  const file = new File([content], path.split('/').at(-1));
  return Object.assign(file, { webkitRelativePath: path });
}

test('groups archived supplier folders, keeps one exact copy, and sums only identified invoices', async () => {
  const files = [
    localFile('已提交OA/甲/发票-1.pdf'),
    localFile('已提交OA/甲/发票-2.pdf'),
    localFile('已提交OA/甲/合同 (1).pdf', 'same contract'),
    localFile('已提交OA/甲/合同.pdf', 'same contract'),
    localFile('已提交OA/甲/套打_采购入库单.XLS'),
    localFile('已提交OA/乙/对账单.xlsx'),
    localFile('已提交OA/乙/~$对账单.xlsx'),
  ];
  const groups = groupFiles(files);
  const group = groups.find(value => value.name === '甲');
  assert.equal(groups.length, 2);
  assert.ok(groups.every(value => value.historic));
  assert.equal(groups.find(value => value.name === '乙').files.length, 1);
  const read = async file => ({ number: file.name, grossCents: file.name.includes('1') ? 10 : 20, seller: '示例公司' });
  const report = await inspectGroup(group, read);
  assert.equal(formatCents(report.grossCents), '0.30');
  assert.equal(report.seller, '示例公司');
  assert.equal(report.files.find(item => item.file.name === '合同 (1).pdf').duplicateOf, '已提交OA/甲/合同.pdf');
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

test('local server requires confirmation, prepares both invoice destinations and blocks repeated runs', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'payment-assistant-test-'));
  const settingsPath = join(directory, 'settings.json');
  const calls = [];
  let finish;
  const processing = new Promise(resolve => { finish = resolve; });
  const server = await startPaymentServer({
    getContext: () => ({}), settingsPath,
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

  function send(overrides = {}) {
    const body = new FormData();
    body.append('fields', JSON.stringify({
      oaUrl: 'https://oa.example.invalid/path', payee: '示例供方', date: '2026-12-15', currency: '人民币',
      contractAmount: '0', paymentAmount: '', confirmed: true, ...overrides,
    }));
    body.append('invoice', localFile('发票.xml'));
    body.append('attachment', localFile('合同.pdf'));
    return fetch(`${url.origin}/api/prepare`, { method: 'POST', headers, body });
  }
  assert.equal((await send({ confirmed: false })).status, 400);
  assert.equal((await send({ oaUrl: 'https://user:password@oa.example.invalid/' })).status, 400);
  assert.equal((await send({ paymentAmount: '0.00' })).status, 400);
  assert.equal((await send({ date: '2026-02-30' })).status, 400);
  assert.equal((await send()).status, 202);
  assert.equal((await send()).status, 409);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fields.currency, '人民币');
  assert.equal(calls[0].fields.paymentAmount, '');
  assert.deepEqual(calls[0].invoices.map(file => file.name), ['发票.xml']);
  assert.deepEqual(calls[0].attachments.map(file => file.name), ['合同.pdf', '发票.xml']);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), { oaUrl: 'https://oa.example.invalid' });
  finish();
  for (let index = 0; index < 20; index += 1) {
    const status = await fetch(`${url.origin}/api/status`, { headers }).then(response => response.json());
    if (status.state === 'review') break;
    await delay(10);
  }
  const repeat = await send();
  assert.equal(repeat.status, 409);
  assert.match((await repeat.json()).error, /已处理过/);
});
