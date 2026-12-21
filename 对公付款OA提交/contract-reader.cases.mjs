import assert from 'node:assert/strict';
import test from 'node:test';
import { parseContractPages } from './contract-reader.mjs';
import { contractLineNotes } from './contract-notes.mjs';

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
    isContract: true, bankAccount: '', bankAccountIssue: '', number, month: '2024-03', totalCents: 120438,
    rows: [
      { code: '00002', unit: '件', quantity: '3.5', amountCents: 438, name: '示例商品', price: '1.25', taxIncluded: true },
      { code: '/', unit: '套', quantity: '2', amountCents: 120000, name: '', price: '600', taxIncluded: true },
    ],
    term: null, prepayment: '', warnings: [],
  });
});

test('仅取乙方收款区账号，兼容分栏、全角和空格，保留前导零', () => {
  const result = parseContractPages([[
    box('采购合同', 0.5, 0.1), box('甲方银行信息', 0.1, 0.2), box('账号：987654321000', 0.4, 0.22),
    box('开户名：示例公司', 0.4, 0.5), box('乙方收款信息', 0.1, 0.52),
    box('开户行：', 0.25, 0.52), box('示例支行', 0.45, 0.52),
    box('账号：', 0.25, 0.54), box('００１２ 3456', 0.37, 0.542), box('7890 1234 567', 0.54, 0.54),
    box('银行行号：123456789012', 0.5, 0.56), box('甲方开户信息', 0.4, 0.58), box('账号：012345678', 0.4, 0.6),
  ], [box('乙方收款帐号：0012345678901234567', 0.4, 0.2)]]);
  assert.equal(result.bankAccount, '0012345678901234567');
  assert.equal(result.bankAccountIssue, '');
  assert.equal(result.supplier, undefined);
  for (const label of ['户号', '开户账号', '银行帐号', '收款账号']) {
    const contract = parseContractPages([[box('采购合同', 0.5, 0.1),
      box('乙方收款信息', 0.1, 0.3), box(label + '：0012345678', 0.4, 0.3)]]);
    assert.equal(contract.bankAccount, '0012345678');
  }
});

test('乙方账号不跨页、不猜测其他数字，不对错字或冲突账号取舍', () => {
  const title = box('采购合同', 0.5, 0.1);
  const section = box('乙方收款信息', 0.1, 0.4);
  const account = box('账号：123456789012', 0.4, 0.43);
  for (const pages of [
    [[title, account]], [[section, account]], [[title, section], [account]],
    [[title, section, box('合同条款', 0.3, 0.42), account]],
    [[title, section, box('联系电话：13900000000', 0.4, 0.42), box('收款银行行号：123456789012', 0.4, 0.45)]],
  ]) {
    const result = parseContractPages(pages);
    assert.equal(result.bankAccount, '');
    assert.equal(result.bankAccountIssue, '');
  }
  const conflict = parseContractPages([[title, section, account], [box('乙方银行账号：123456789013', 0.4, 0.2)]]);
  assert.equal(conflict.bankAccount, '');
  assert.match(conflict.bankAccountIssue, /冲突/);
  for (const raw of ['', '0000000000', '1234', '0012O12345', '001②012345', '12***3456', '1234567890/1234567891']) {
    const result = parseContractPages([[title, section, box('账号：' + raw, 0.4, 0.42,
      { confidence: 0.5, alternatives: ['账号：0012012345'] })]]);
    assert.equal(result.bankAccount, '');
    assert.match(result.bankAccountIssue, /核对/);
  }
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
  assert.deepEqual(result.rows, [{ code: '', unit: '米', quantity: '1.25', amountCents: 1250,
    price: '10', taxIncluded: false, name: '' }]);
  assert.equal(contractLineNotes([result]), '');
});

test('扫描合同按编号局部复读和表头定位，保留条款实际天数、税别及上下件名称', () => {
  const scan = (text, x, y, alternatives = []) => box(text, x, y, { confidence: 0.5, alternatives });
  const result = parseContractPages([[
    scan('釆购合同', 0.5, 0.08),
    scan('合编号：' + number.replace('ZJ', 'ZI'), 0.8, 0.1, ['合同编号：' + number]),
    scan('竹料坡码', 0.15, 0.2, ['物料编码']), ...header.slice(1, 4),
    scan('合积单价', 0.65, 0.2, ['含税单价']), header[5],
    ...row(0.3, '001', '个', '2', '1.40', '2.80'),
    scan('B47样品手控黑外売下', 0.3, 0.3,
      ['E47样品手控器外充下', 'E47样品手控外売下', 'B47样品手控外売下', 'E47样品手控外光下']),
    ...row(0.4, '002', '个', '3', '1.10', '3.30'),
    scan('B47样品手控界外売上', 0.3, 0.4,
      ['E47样品手控器外売上', 'E47样品手控外充上', 'E47样品手拉外光上']),
    ...total('6.10'), scan('付數方式', 0.14, 0.6, ['付款方式']),
    scan('交货、收到发票后 90个工作日内，甲方一次任向乙方付畝。', 0.6, 0.6),
  ]]);
  assert.equal(result.isContract, true);
  assert.equal(result.number, number);
  assert.equal(result.month, '2024-02');
  assert.equal(result.term.days, 90);
  assert.equal(result.term.workdays, true);
  assert.match(result.term.source, /交货、收到发票后90个工作日内.*甲方一次性向乙方付款/);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.rows.map(r => r.name), ['E47样品手控器外壳下', 'E47样品手控器外壳上']);
  assert.match(contractLineNotes([result]), /002（E47样品手控器外壳上） 3个，含税单价1.10元\/个，金额3.30元/);
});

test('复读不凭文件名补号，不忽略编号冲突，不修订型号数字、可靠品名和不含税单价', () => {
  const numberFrom = alternatives => parseContractPages([[
    box('合编号：' + number, 0.7, 0.1, { confidence: 0.5, alternatives }),
  ]]).number;
  assert.equal(numberFrom([]), '');
  assert.equal(numberFrom(['合同编号：' + number]), number);
  assert.equal(numberFrom(['合同编号：ZJMDST09202403011234']), '');
  const nameFrom = (confidence, alternatives) => {
    const result = parseContractPages([[
      ...header.slice(0, 4), box('不含税单价', 0.65, 0.2, { confidence: 0.5, alternatives: ['含税单价'] }), header[5],
      ...row(0.3, '002', '个', '1', '1', '1'), ...total('1'),
      box('B47样品外壳', 0.3, 0.3, { confidence, alternatives }),
    ]]);
    assert.equal(result.rows[0].taxIncluded, false);
    return result.rows[0].name;
  };
  const repeat = text => Array(4).fill(text);
  assert.equal(nameFrom(0.5, repeat('E48样品外壳')), 'B47样品外壳');
  assert.equal(nameFrom(0.5, repeat('E47其他物料')), 'B47样品外壳');
  assert.equal(nameFrom(0.5, ['E47样品外壳', 'E47样品外壳', 'B47样品外壳']), 'B47样品外壳');
  assert.equal(nameFrom(1, repeat('E47样品外壳')), 'B47样品外壳');
  assert.equal(nameFrom(0.3, []), '');
  assert.equal(nameFrom(0.3, repeat('B47样品外壳')), 'B47样品外壳');
});

test('扫描表头需两次核实数量，保留原图复读一致的短品名和独立乙方全称', () => {
  const parse = alternatives => parseContractPages([[
    box('采购合同', 0.5, 0.05), box('采购方（甲方）', 0.1, 0.1), box('采购示例有限公司', 0.3, 0.1),
    box('供成方（乙方）', 0.55, 0.1), box('配件示例有限公司', 0.75, 0.1),
    box('钓料編码', 0.15, 0.2, { confidence: 0.3, alternatives: ['物料编码', '物料编码'] }),
    header[1], header[2], box('数品', 0.55, 0.2, { confidence: 0.3, alternatives }), header[4], header[5],
    ...row(0.3, '010', '个', '2', '15', '30'), box('示例组件', 0.3, 0.29),
    box('电机拨片', 0.3, 0.31, { confidence: 0.3, alternatives: ['电机拨片', '电机拨片'] }),
    ...total('30'),
  ]]);
  const result = parse(['数量', '数量']);
  assert.equal(result.supplier, '配件示例有限公司');
  assert.equal(result.rows[0].name, '示例组件电机拨片');
  assert.equal(result.rows[0].amountCents, 3000);
  assert.deepEqual(parse(['数量', '数品']).rows, []);
  const parties = [box('采购合同', 0.5, 0.05), box('供应方：示例甲有限公司', 0.5, 0.1),
    box('乙方：示例乙有限公司', 0.5, 0.3)];
  assert.equal(parseContractPages([parties]).supplierConflict, true);
  assert.equal(parseContractPages([parties]).supplier, undefined);
  assert.equal(parseContractPages([[parties[0], box('开户银行：某银行股份有限公司', 0.4, 0.3)]]).supplier, undefined);
});

test('换行品名仅复原多次确认的相近中文片段，不跨行、不替换上下件或型号', () => {
  const faint = (text, y, read) => box(text, 0.3, y, { confidence: 0.3, alternatives: [read, read, read, '模糊'] });
  const result = parseContractPages([[
    ...header, ...row(0.25, 'A', '件', '1', '1', '1'), box('前一行', 0.3, 0.26),
    ...row(0.29, 'B', '件', '1', '1', '1'), faint('手控番自色', 0.276, '手控器白色'),
    box('Series One', 0.3, 0.29), faint('挂繩', 0.305, '挂绳'),
    ...row(0.33, 'C', '件', '1', '1', '1'), faint('外壳上', 0.33, '外壳下'),
    faint('A32', 0.34, 'A33'), faint('控制器', 0.35, '连接线'),
  ]]);
  assert.deepEqual(result.rows.map(r => r.name), ['前一行', '手控器白色Series One挂绳', '']);
});

test('预付款比例只取明确的百分比，空值、冲突和其他条款不推断', () => {
  const read = (...cells) => parseContractPages([cells]).prepayment;
  const label = box('预付款比例', 0.45, 0.3);
  assert.equal(read(label, box('0％', 0.64, 0.302)), '否');
  assert.equal(read(box('预付款比例：0.00%', 0.5, 0.3)), '否');
  assert.equal(read(box('预付比例为15.5%', 0.5, 0.3)), '是');
  assert.equal(read(label, box('100%', 0.64, 0.3)), '是');
  for (const text of ['', '0', 'O%', '101%', '-3%', '0%或10%', '账期', '支付违约金20%']) {
    assert.equal(read(label, box(text, 0.64, 0.3)), '');
  }
  assert.equal(read(label, box('30%', 0.64, 0.33)), '');
  assert.equal(read(label, box('0%', 0.64, 0.3), box('20%', 0.74, 0.3)), '');
  assert.equal(read(label, box('0%', 0.64, 0.3), box('预付款比例：25%', 0.6, 0.4)), '');
});

test('说明逐行引用物料，保留英文间隔、含税单价精度和零值，忽略低可信名称与规格', () => {
  const result = parseContractPages([[
    box('合同编号：A01', 0.7, 0.1), ...header, box('规格型号', 0.4, 0.2),
    ...row(0.31, 'A001', '个', '2', '1.005', '2.01'),
    box('示例配件', 0.3, 0.30), box('Unit One', 0.3, 0.32), box('S', 0.4, 0.31),
    ...row(0.36, '0004', '袋', '3', '0', '0'), box('误识别', 0.3, 0.35, { confidence: 0.3 }),
    ...total('2.01'),
  ]]);
  const lines = 'A001（示例配件Unit One） 2个，含税单价1.005元/个，金额2.01元。\n0004 3袋，含税单价0.00元/袋，金额0.00元。';
  assert.equal(contractLineNotes([result]), lines);
  assert.equal(contractLineNotes([result, { ...result, number: 'A02' }]), '合同 A01\n' + lines + '\n合同 A02\n' + lines);
});

test('缺失、金额不符或字段被改写时不输出部分明细', () => {
  const result = parseContractPages([[box('合同编号：B01', 0.7, 0.1), ...header,
    ...row(0.3, 'A1', '件', '2', '3.5', '7'), ...total('7')]]);
  assert.match(contractLineNotes([result]), /单价3.50元/);
  const net = parseContractPages([[...header.map(b => b.text === '含税运单价' ? { ...b, text: '不含税单价' } : b),
    ...row(0.3, 'A1', '件', '2', '3.5', '7'), ...total('7')]]);
  assert.doesNotMatch(contractLineNotes([net]), /含税单价/);
  assert.equal(contractLineNotes([]), '');
  for (const change of [{ unit: '/' }, { unit: '' }, { quantity: '' }, { amountCents: null },
    { price: '1.1' }, { price: '3.B' }, { code: '' }, { quantity: '-2' }]) {
    assert.equal(contractLineNotes([{ ...result, rows: [{ ...result.rows[0], ...change }] }]), '');
  }
  for (const change of [{ rows: [] }, { totalCents: 699 }, { totalCents: null }, { number: '' }]) {
    assert.equal(contractLineNotes([result, { ...result, number: 'B02', ...change }]), '');
  }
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
