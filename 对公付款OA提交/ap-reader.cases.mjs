import assert from 'node:assert/strict';
import test from 'node:test';
import XLSX from 'xlsx';
import { readPayables } from './ap-reader.mjs';

function workbook(sheets, bookType = 'xlsx') {
  const book = XLSX.utils.book_new();
  for (const rows of sheets) {
    const sheet = XLSX.utils.aoa_to_sheet(rows);
    for (const cell of Object.values(sheet)) {
      if (cell.t === 'n') cell.z = '0.00';
    }
    XLSX.utils.book_append_sheet(book, sheet);
  }
  return XLSX.write(book, { type: 'buffer', bookType });
}

const page = (number = 'AP00003', supplier = '示例零件公司') => [
  ['标准应付单'],
  [, , '单据编号：', , number],
  ['供应商：', , supplier, , '业务日期：', '2026/02/10'],
  ['物料编码', '物料名称', , '不含税金额', '税额', , '价税合计', '源单编号'],
  ['001', '配件', , , , , '1,200.10', 'AP00009'],
  ['002', '附件', , , , , 0.2, 'AP00009'],
  [],
  [, , , '1000.00', '200.30', , '1200.30'],
  ['审核人：', '示例', , '采购部门：', '部门', , , '制单人：'],
];
const expected = { number: 'AP00003', supplier: '示例零件公司', grossCents: 120030 };
const parse = rows => readPayables(workbook([rows]));

function detailed(number) {
  const rows = page(number);
  rows[3][2] = '计价数量';
  rows[4][2] = '1,000.0100';
  rows[5][2] = 1.234567;
  return rows;
}

const lines = [
  { code: '001', quantity: '1000.0100', amountCents: 120010 },
  { code: '002', quantity: '1.234567', amountCents: 20 },
];

test('读取全部明细的编码、数量与逐行金额，保持前导零和数量精度', () => {
  for (const type of ['xls', 'xlsx']) {
    const rows = detailed();
    if (type === 'xls') rows[3][2] = '数量';
    assert.deepEqual(readPayables(workbook([rows], type)), [{ ...expected, rows: lines }]);
  }
});

test('明细列不唯一或某行缺失有效编码或数量时仍能取号，不返回局部明细', () => {
  for (const [r, c, value] of [
    [3, 5, '物料编码'], [3, 5, '数量'], [3, 0, '规格'], [5, 0, ''], [5, 0, '/'],
    [5, 0, 1234567890123456], [5, 2, ''], [5, 2, '0.00'], [5, 2, '-5'], [5, 2, '1,01'], [5, 2, '1E3'],
  ]) {
    const rows = detailed();
    rows[r][c] = value;
    assert.deepEqual(parse(rows), [expected]);
  }
});

test('分页与并排明细按单据区分，同额但明细不同的重复单据保留供核对', () => {
  const first = detailed().slice(0, 5);
  const next = detailed();
  next.splice(4, 1);
  const changed = detailed();
  changed[5][0] = '003';
  const paired = detailed().map((row, i) => {
    row.length = 10;
    return row.concat(changed[i]);
  });
  assert.deepEqual(readPayables(workbook([first, next, paired, page()])), [
    { ...expected, rows: lines }, { ...expected, rows: [lines[0], { ...lines[1], code: '003' }] }, expected,
  ]);
  next[3][2] = '规格';
  assert.deepEqual(readPayables(workbook([first, next])), [expected]);
});

test('金蝶套打 XLS 和 XLSX 从单据编号保留前导零，忽略明细中的 AP 源单号', () => {
  for (const type of ['xls', 'xlsx']) {
    assert.deepEqual(readPayables(workbook([[[], ...page()]], type)), [expected]);
  }
});

test('同一张表多份应付单和多张工作表均按原顺序独立核算', () => {
  const other = page('AP301', '示例供应商');
  other[0][0] = '应付单';
  other[1][2] = '单 据 编 码 :';
  other[4][6] = 0;
  other[7][6] = '0.20';
  assert.deepEqual(readPayables(workbook([[...page(), [], ...other], [], page('AP040')])), [
    expected, { number: 'AP301', supplier: '示例供应商', grossCents: 20 }, { ...expected, number: 'AP040' },
  ]);
});

test('同一表头共用金额时保留多编号，兼容分隔符、并列列值和重复标签', () => {
  const rows = page('AP00003 / AP001 ／ AP02');
  rows[1].push('AP003', '单据编号:', 'AP004', 'AP004', '源单编号:', 'AP999');
  assert.deepEqual(parse(rows), [{ ...expected, number: 'AP00003/AP001/AP02/AP003/AP004' }]);
});

test('同文件重复套打逐份校验，只去掉相同编号、供应商、金额的副本', () => {
  const changed = page();
  changed[4][6] = 1;
  changed[7][6] = 1.2;
  assert.deepEqual(readPayables(workbook([[...page(), ...page()], page(), changed, page('AP00003', '其他公司')])), [
    expected, { ...expected, grossCents: 120 }, { ...expected, supplier: '其他公司' },
  ]);
  changed[7][6] = '1200.30';
  assert.throws(() => readPayables(workbook([page(), changed])), /之和不一致/);
});

test('横向并排的应付单各自匹配编号、供应商和价税合计', () => {
  const right = page('AP300', '示例五金公司');
  const paired = page().map((row, i) => {
    const cells = row.slice();
    cells.length = 10;
    return cells.concat(right[i]);
  });
  assert.deepEqual(parse(paired), [expected, { ...expected, number: 'AP300', supplier: '示例五金公司' }]);
  paired[7][16] = 0;
  assert.throws(() => parse(paired), /金额/);
});

test('同一应付单分页累计明细，必须用最后的合计核验全部行', () => {
  const first = page().slice(0, 5);
  const next = page();
  next.splice(4, 1);
  assert.deepEqual(parse([...first, ...next]), [expected]);
  assert.deepEqual(readPayables(workbook([first, next])), [expected]);
  assert.deepEqual(parse([...first, ...next.slice(3)]), [expected]);
  next[1][4] = 'AP00004';
  assert.throws(() => parse([...first, ...next]), /跨页/);
});

test('其它单据、空值、重复表头或非 AP 编号不能用明细的源单号补位', () => {
  for (const [r, c, value] of [
    [0, 0, '采购入库单'], [1, 2, '源单编号：'], [1, 4, ''], [1, 4, 'AP'], [1, 4, 'AP12A'],
    [1, 4, 'AP01/AP'], [1, 4, 'ap20'], [1, 4, 'AP12 3'], [1, 4, 'CGRK0001'], [2, 2, ''],
    [2, 2, 'AP23'], [2, 2, '待定'], [3, 6, ''], [3, 7, '价税合计'],
  ]) {
    const rows = page();
    rows[r][c] = value;
    assert.throws(() => parse(rows), /应付单/);
  }
  const duplicate = page();
  duplicate.splice(2, 0, ['供应商：', '其他示例公司']);
  assert.throws(() => parse(duplicate), /供应商/);
  assert.throws(() => readPayables(Buffer.from('AP345')), /读取/);
});

test('拒绝明细金额缺失、合计不平、公式缓存、异常格式及末行是明细的文件，零值保留', () => {
  const rows = page();
  rows[4][6] = 0;
  rows[5][6] = '0';
  rows[7][6] = 0;
  assert.deepEqual(parse(rows), [{ ...expected, grossCents: 0 }]);
  assert.throws(() => parse(rows.slice(0, 6)), /合计/);
  for (const value of [null, '0.1', '1,20.00', '-1', '0.009', '1E2', '90071992547409.92', { t: 'n', f: '0+0', v: 0 }]) {
    const changed = rows.map(row => row.slice());
    changed[5][6] = value;
    assert.throws(() => parse(changed), /应付单/);
    changed[5][6] = '0.00';
    changed[7][6] = value;
    assert.throws(() => parse(changed), /应付单/);
  }
});
