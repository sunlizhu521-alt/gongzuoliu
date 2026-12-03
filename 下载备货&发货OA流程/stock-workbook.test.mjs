import assert from 'node:assert/strict';
import test from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { SaxesParser } from 'saxes';
import { createStockWorkbook } from './stock-workbook.mjs';

test('备货 Excel 保留空值、零值、明细顺序与原因原文', () => {
  const repeated = ['00123', 'AX01', '扶手 & 配件', '0', '2000-01-01', '=备注'];
  const details = [repeated, repeated, ['00124', 'AX02', '升降椅', '1,234.5678', '', ''], ['00125', '', '', '', '', '']];
  const reason = '第一行 & <需求>\n第二行';
  const bytes = createStockWorkbook({ details, reason });
  assert.deepEqual(createStockWorkbook({ details, reason }), bytes);
  const files = Object.fromEntries(Object.entries(unzipSync(bytes)).map(([name, content]) => [name, strFromU8(content)]));
  for (const source of Object.values(files)) new SaxesParser().write(source).close();

  const workbook = files['xl/workbook.xml'];
  assert.match(workbook, /name="备货明细"/);
  assert.match(workbook, /name="备货原因"/);
  const sheet = files['xl/worksheets/sheet1.xml'];
  assert.match(sheet, /识别码.*sku.*品名.*数量.*要求货好时间.*sku备注/);
  assert.match(sheet, /r="A2" s="1" t="inlineStr"><is><t xml:space="preserve">00123</);
  assert.match(sheet, /r="A3" s="1" t="inlineStr"><is><t xml:space="preserve">00123</);
  assert.match(sheet, /r="D2" s="3"><v>0<\/v>/);
  assert.match(sheet, /r="E2" s="4"><v>36526<\/v>/);
  assert.match(sheet, /r="D4" s="3"><v>1234\.5678<\/v>/);
  assert.match(sheet, /r="D5" s="3"\/>/);
  assert.match(sheet, /<autoFilter ref="A1:F5"\/>/);
  assert.match(sheet, />=备注<\/t>/);
  assert.doesNotMatch(sheet, /<f[\s>]/);
  assert.match(files['xl/styles.xml'], /numFmtId="2"/);
  assert.match(files['xl/styles.xml'], /formatCode="yyyy-mm-dd"/);
  assert.match(files['xl/worksheets/sheet2.xml'], /第一行 &amp; &lt;需求&gt;\n第二行/);
});

test('备货 Excel 拒绝无法识别的数量及不存在的日期', () => {
  const input = (quantity, date) => ({ details: [['001', 'AX01', '', quantity, date, '']], reason: '' });
  assert.throws(() => createStockWorkbook(input('1,23.4', '')), /数量无法识别/);
  assert.throws(() => createStockWorkbook(input('1a', '')), /数量无法识别/);
  assert.throws(() => createStockWorkbook(input('0', '2026-02-29')), /要求货好时间无法识别/);
});
