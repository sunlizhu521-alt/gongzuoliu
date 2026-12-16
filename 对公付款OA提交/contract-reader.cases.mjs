import assert from 'node:assert/strict';
import test from 'node:test';
import { parseContractPages } from './contract-reader.mjs';

const box = (text, x, y, extra) => ({ text, x, y, h: 0.012, ...extra });
const header = [
  box('物料编码', 0.15, 0.2), box('物料名称', 0.3, 0.2), box('单位', 0.5, 0.2),
  box('数量', 0.55, 0.2), box('含税运单价', 0.65, 0.2), box('含税运总金额', 0.75, 0.2),
];
const row = (y, code, unit, quantity, price, amount) =>
  [box(code, 0.15, y), box(unit, 0.5, y), box(quantity, 0.55, y), box(price, 0.65, y), box(amount, 0.75, y)];
const total = value => [box('含税运合计（小写）', 0.1, 0.5), box(value, 0.3, 0.5)];
const number = 'ZJMDST09202402291234';

test('同一合同跨页，签署日期优先，不把换行名称、SKU 或交货日期算作明细', () => {
  const result = parseContractPages([
    [box('合同编码：', 0.6, 0.1), box(number, 0.8, 0.1), ...header,
      ...row(0.3, '00002', '件', '3.5', '1.25', '4.38'),
      box('示例', 0.3, 0.28), box('商品', 0.3, 0.31), box('5', 0.41, 0.31)],
    [...header, ...row(0.25, '/', '套', '2', '600', '1,200.00'),
      ...total('￥1,204.38元'), box('交货时间：2024.04.01', 0.6, 0.6)],
    [box('签署日期：2024年3月1日', 0.3, 0.8)],
  ]);
  assert.deepEqual(result, {
    isContract: true, number, month: '2024-03', totalCents: 120438,
    rows: [
      { code: '00002', unit: '件', quantity: '3.5', amountCents: 438 },
      { code: '/', unit: '套', quantity: '2', amountCents: 120000 },
    ],
    term: null, warnings: [],
  });
});

test('扫描件复读编号，兼容上下分开的表头、空编码与人民币小写', () => {
  const result = parseContractPages([[
    box('合同编号：字迹不明', 0.7, 0.1, { confidence: 0.3, alternatives: ['#: ' + number] }),
    box('物料', 0.15, 0.19), box('编码', 0.15, 0.21), box('单', 0.5, 0.19), box('位', 0.5, 0.21),
    box('数量', 0.55, 0.2), box('单价（元）', 0.65, 0.21), box('总金额（元）', 0.75, 0.21),
    ...row(0.3, '', '米', '1.25', '10', '12.50'),
    box('含税合计', 0.1, 0.5), box('人民币小写：12.50元', 0.3, 0.5),
  ]]);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.number, number);
  assert.equal(result.month, '2024-02');
  assert.deepEqual(result.rows, [{ code: '', unit: '米', quantity: '1.25', amountCents: 1250 }]);
});

test('不编造手写编号或无效日期，零金额与空值分开', () => {
  const result = parseContractPages([[
    box('合同编号：ZJMDST09202302291234', 0.7, 0.1, { confidence: 0.3 }),
    ...header, ...row(0.3, 'X', '米', '0', '5', '0'), ...total('0'),
    box('签订日期：2024-04-31', 0.4, 0.8),
  ]]);
  assert.equal(result.number, '');
  assert.equal(result.month, '');
  assert.equal(result.totalCents, 0);
  assert.equal(result.rows[0].amountCents, 0);
  assert.ok(result.warnings.some(w => w.includes('编号')));
  for (const amount of ['', '1,2', '1.009', '90071992547409.92', '-1']) {
    assert.equal(parseContractPages([total(amount)]).totalCents, null);
  }
  assert.equal(parseContractPages([[box('合同编号：ZJMDST09202302291234', 0.5, 0.1)]]).month, '');
});

test('编号和合计冲突时不任选，单价不平则提示复核', () => {
  const result = parseContractPages([
    [box('合同编号：A-001', 0.7, 0.1), ...header, ...row(0.3, 'X', '件', '3', '5', '12'), ...total('12')],
    [box('合同编号：A-002', 0.7, 0.1), ...total('11')],
  ]);
  assert.equal(result.number, '');
  assert.equal(result.totalCents, null);
  assert.equal(result.rows[0].quantity, '');
  assert.ok(result.warnings.some(w => w.includes('单价')));
  const partial = parseContractPages([[...header, ...row(0.3, 'Y', '台', '1', '5', '5'), ...total('9')]]);
  assert.ok(partial.warnings.some(w => w.includes('不一致')));
  assert.equal(parseContractPages([[box('采购入库单', 0.3, 0.1)]]).isContract, false);
});

test('合并表头分列，下一页未重复表头时沿用列位置', () => {
  const result = parseContractPages([
    [box('合同编号：' + number, 0.7, 0.1), box('物料编码', 0.15, 0.2),
      box('单位 数量', 0.525, 0.2, { w: 0.1 }), box('含税运单价含税运总金额', 0.7, 0.2, { w: 0.2 }),
      ...row(0.3, 'A1', '件', '2', '4', '8')],
    [...row(0.1, 'A2', '件', '3', '4', '12'), ...total('20.00')],
  ]);
  assert.deepEqual(result.rows.map(r => r.amountCents), [800, 1200]);
  assert.deepEqual(result.warnings, []);
});
