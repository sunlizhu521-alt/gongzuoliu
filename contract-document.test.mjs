import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { readPurchaseContract } from './contract-document.mjs';

const stockOa = 'MDST-WCBH20261231001';
const anotherStockOa = 'MDST-WCBH20261231002';
const partsStockOa = 'MDST-DZZPPJ20991231007';
const field = '关联采购备货流程';

function wordContract(paragraphs, rows = []) {
  const paragraph = value => '<w:p><w:r><w:t>' + value + '</w:t></w:r></w:p>';
  const table = rows.map(row =>
    '<w:tr>' + row.map(value => '<w:tc>' + paragraph(value) + '</w:tc>').join('') + '</w:tr>').join('');
  const xml = '<w:document xmlns:w="urn:word"><w:body>' + paragraphs.map(paragraph).join('') +
    '<w:tbl>' + table + '</w:tbl></w:body></w:document>';
  return zipSync({ 'word/document.xml': strToU8(xml) });
}

function excelContract(rows, merges = []) {
  const body = rows.map((row, rowIndex) => {
    const index = rowIndex + 1;
    return '<row r="' + index + '">' + row.map((value, column) => {
      const address = String.fromCharCode(65 + column) + index;
      if (typeof value === 'number') return '<c r="' + address + '"><v>' + value + '</v></c>';
      return '<c r="' + address + '" t="inlineStr"><is><t>' + value + '</t></is></c>';
    }).join('') + '</row>';
  }).join('');
  const mergeCells = merges.length
    ? '<mergeCells>' + merges.map(ref => '<mergeCell ref="' + ref + '"/>').join('') + '</mergeCells>'
    : '';
  return zipSync({ 'xl/worksheets/sheet1.xml': strToU8('<worksheet><sheetData>' + body + '</sheetData>' + mergeCells + '</worksheet>') });
}

test('读取小写金额标签后的 Excel 数值并预填采购合同类型和性质', () => {
  for (const [amount, expected] of [[270000.25, '270000.25'], [0, '0.00']]) {
    const xlsx = excelContract([
      ['采购合同'],
      ['序号', '物料名称', '数量', '含税单价（元）', '含税总金额（元）'],
      ['1', '例品甲', 1, amount, amount],
      ['含税合计', '', '人民币小写\n（元）', amount, '人民币大写', '示例大写金额'],
    ]);
    const { fields, notices, inferredClassification } = readPurchaseContract('示例合同.xlsx', xlsx);
    assert.equal(fields.合计金额, expected);
    assert.equal(fields.合同类型, '普通合同');
    assert.equal(fields.合同性质, '原材料/成品采购合同');
    assert.deepEqual(inferredClassification, ['合同类型', '合同性质']);
    assert.ok(!notices.includes('请核对合同合计金额。'));
  }
});

test('小写金额未填或合计冲突时不从后续普通单元格猜金额', () => {
  for (const rows of [
    [['含税合计', '人民币小写（元）', '', '人民币大写', 12]],
    [['含税合计', '人民币小写（元）', 12], ['合同总金额', 24]],
  ]) {
    const { fields, notices } = readPurchaseContract('示例合同.xlsx', excelContract(rows));
    assert.equal(fields.合计金额, undefined);
    assert.ok(notices.includes('请核对合同合计金额。'));
  }
});

test('同口径明细金额按分核对，合计不一致时留空', () => {
  const build = (basis, total) => excelContract([
    ['采购合同'],
    ['序号', '物料名称', '数量', basis + '总金额（元）'],
    ['1', '例品甲', 1, 0.10],
    ['2', '例品乙', 1, 0.20],
    ['3', '例品丙', 1, 0],
    [basis + '合计', '', '人民币小写（元）', total],
  ]);
  for (const basis of ['含税', '含税运']) {
    const verified = readPurchaseContract('示例合同.xlsx', build(basis, 0.30));
    assert.equal(verified.fields.合计金额, '0.30');
    const conflict = readPurchaseContract('示例合同.xlsx', build(basis, 0.31));
    assert.equal(conflict.fields.合计金额, undefined);
    assert.ok(conflict.notices.some(notice => notice.includes('明细合计不一致')));
  }
});

test('明细和合计口径不同或明细不完整时保留明确的原件合计', () => {
  for (const [detailAmount, footerLabel] of [[0.30, '含税运合计'], ['', '含税合计']]) {
    const xlsx = excelContract([
      ['序号', '物料名称', '数量', '含税总金额（元）'],
      ['1', '例品甲', 1, detailAmount],
      [footerLabel, '', '人民币小写（元）', 0.50],
    ]);
    assert.equal(readPurchaseContract('示例合同.xlsx', xlsx).fields.合计金额, '0.50');
  }
  const noTotal = excelContract([
    ['序号', '物料名称', '数量', '含税总金额（元）'],
    ['1', '例品甲', 1, 0.50],
  ]);
  assert.equal(readPurchaseContract('示例合同-0.50.xlsx', noTotal).fields.合计金额, undefined);
});

test('原件的明确分类单独识别，只有从采购明细得出的分类标记为推断', () => {
  const xlsx = excelContract([
    ['采购合同'],
    ['合同类型', '框架合同'],
    ['序号', '物料名称', '数量', '含税总金额（元）'],
    ['1', '例品甲', 1, 10],
    ['含税合计', 10],
  ]);
  const { fields, inferredClassification } = readPurchaseContract('示例合同.xlsx', xlsx);
  assert.deepEqual([fields.合同类型, fields.合同性质], ['框架合同', '原材料/成品采购合同']);
  assert.deepEqual(inferredClassification, ['合同性质']);

  const word = wordContract(['合同类型：普通合同', '合同类型：框架合同', '合同性质：原材料／成品采购合同']);
  const conflicting = readPurchaseContract('示例合同.docx', word);
  assert.equal(conflicting.fields.合同类型, '');
  assert.equal(conflicting.fields.合同性质, '原材料/成品采购合同');
  assert.deepEqual(conflicting.inferredClassification, []);
  assert.ok(conflicting.notices.some(notice => notice.includes('合同类型')));
  const unknown = readPurchaseContract('示例合同.docx', wordContract(['合同类型：', '合同性质：后续另定']));
  assert.equal(unknown.fields.合同类型, '');
  assert.equal(unknown.fields.合同性质, '');
});

test('识别 Word 中明确关联的备货 OA，保留前导零并合并重复引用', () => {
  const doc = wordContract(
    ['采购合同', '本合同依据备货需求流程（流程编号：' + stockOa + '）。'],
    [[field, stockOa.toLowerCase()]],
  );
  const { fields, notices } = readPurchaseContract('示例合同.docx', doc);
  assert.equal(fields[field], stockOa);
  assert.ok(notices.every(notice => !notice.includes('多个备货 OA')));
});

test('从 Excel 备货列读取单号，忽略其他列的编号和物料编码', () => {
  const doc = excelContract([
    ['物料编码', '备货 OA 流程号', '合同编号'],
    ['1003010038', stockOa, anotherStockOa],
    ['1003010040', stockOa, 'MDST-KJFHWC20261231001'],
  ]);
  assert.equal(readPurchaseContract('示例合同.xlsx', doc).fields[field], stockOa);
});

test('从 Excel 物料明细的备注列识别备货 OA 并合并重复编号', () => {
  const doc = excelContract([
    ['采购合同'],
    ['序号', '物料编码', '物料名称', '单位', '数量', '合同编号', '备注'],
    ['1', '1003010038', '例品甲', '件', '2', anotherStockOa, partsStockOa],
    ['2', '1003010039', '例品乙', '件', '3', anotherStockOa, ''],
    ['3', '1003010040', '例品丙', '件', '5', anotherStockOa, '按（' + partsStockOa.toLowerCase() + '）执行'],
    ['4', '1003010041', '例品丁', '件', '1', '', '料号 X' + anotherStockOa + '；长编号 ' + stockOa + '0'],
    ['合计', '', '', '', '11', '', stockOa],
  ]);
  const { fields, notices } = readPurchaseContract('示例合同.xlsx', doc);
  assert.equal(fields[field], partsStockOa);
  assert.ok(notices.every(notice => !notice.includes('多个备货 OA')));
});

test('Excel 备注列包含不同备货 OA 编号时提示手动填写', () => {
  const doc = excelContract([
    ['序号', '物料名称', '数量', '备注'],
    ['1', '例品甲', '1', partsStockOa],
    ['2', '例品乙', '1', '另参照' + anotherStockOa],
  ]);
  const { fields, notices } = readPurchaseContract('示例合同.xlsx', doc);
  assert.equal(fields[field], undefined);
  assert.ok(notices.some(notice => notice.includes('手动填写「关联采购备货流程」')));
});

test('识别带明确备货标签的 DZZPPJ 流程编号', () => {
  const labeled = wordContract(['备货 OA 编号：' + partsStockOa]);
  const contractNumber = wordContract(['合同编号：' + partsStockOa]);
  assert.equal(readPurchaseContract('示例合同.docx', labeled).fields[field], partsStockOa);
  assert.equal(readPurchaseContract('示例合同.docx', contractNumber).fields[field], undefined);
});

test('出现不同备货 OA 时提示选填，覆盖同一单元格及 Excel 连续明细行', () => {
  const word = wordContract(['备货流程编号：' + stockOa + '、' + anotherStockOa + '。']);
  const excel = excelContract([
    ['OA备货流程号', '物料名称'],
    [stockOa, '例品甲'],
    [anotherStockOa, '例品乙'],
  ]);
  for (const [name, bytes] of [['示例合同.docx', word], ['示例合同.xlsx', excel]]) {
    const { fields, notices } = readPurchaseContract(name, bytes);
    assert.equal(fields[field], undefined);
    assert.ok(notices.some(notice => notice.includes('手动填写「关联采购备货流程」')));
  }
});

test('使用「和」「与」「以及」列出的备货号均参与冲突核对', () => {
  for (const separator of [' 和 ', '与', '以及']) {
    const value = stockOa + separator + anotherStockOa;
    const doc = wordContract(['备货 OA 编号：' + value]);
    const excel = excelContract([['备货 OA 编号', value]]);
    for (const [name, file] of [['示例合同.docx', doc], ['示例合同.xlsx', excel]]) {
      const { fields, notices } = readPurchaseContract(name, file);
      assert.equal(fields[field], undefined);
      assert.ok(notices.some(notice => notice.includes('多个备货 OA')));
    }
  }
});

test('备货备注明确提到历史或作废编号时不自动关联', () => {
  const doc = excelContract([
    ['序号', '物料名称', '数量', '备注'],
    ['1', '例品甲', '1', '历史编号 ' + stockOa + ' 已作废，勿关联'],
    ['2', '例品乙', '1', anotherStockOa],
  ]);
  const { fields, notices } = readPurchaseContract('示例合同.xlsx', doc);
  assert.equal(fields[field], undefined);
  assert.ok(notices.some(notice => notice.includes('历史或作废')));
});

test('合并物料行仍读取后续行的备注，合计行不参与关联', () => {
  const build = continuation => excelContract([
    ['序号', '物料名称', '数量', '备注'],
    ['1', '例品甲', '2', stockOa],
    ['', '', '', continuation],
    ['2', '例品乙', '1', stockOa],
    ['合计', '', '3', partsStockOa],
  ], ['A2:A3', 'B2:B3']);
  const { fields, notices } = readPurchaseContract('示例合同.xlsx', build(anotherStockOa));
  assert.equal(fields[field], undefined);
  assert.ok(notices.some(notice => notice.includes('多个备货 OA')));
  assert.match(fields.合同详情, /例品甲 2\n例品乙 1/);
  assert.equal(readPurchaseContract('示例合同.xlsx', build(stockOa)).fields[field], stockOa);
});

test('忽略缺少备货语境的 ID、其他 OA、金额及不完整编号', () => {
  const doc = wordContract([
    '合同编号：' + stockOa,
    anotherStockOa,
    '上期备货OA号：' + anotherStockOa,
    '备货OA编号：MDST-KJFHWC20261231001',
    '备货OA编号：MDST-WCBH202612310012',
    '备货OA编号：MDST-WCBH20261231001.2',
    '备货OA编号：00061231001',
  ]);
  const { fields, notices } = readPurchaseContract('示例合同.docx', doc);
  assert.equal(fields[field], undefined);
  assert.ok(notices.every(notice => !notice.includes('多个备货 OA')));
});

test('付款方式中未勾选、否定的票到天数不参与预填', () => {
  for (const terms of ['□票到30天 ☑货到付款', '双方确认不采用票到30天，改为货到付款。']) {
    const { fields } = readPurchaseContract('示例合同.docx', wordContract(['付款方式：' + terms]));
    assert.notEqual(fields.采购合同账期, '有账期');
    assert.equal(fields.有账期, undefined);
    assert.ok(fields.合同详情.includes(terms));
  }

  const { fields } = readPurchaseContract('示例合同.docx', wordContract(['付款方式：□票到30天 ☑票到60天']));
  assert.equal(fields.采购合同账期, '有账期');
  assert.equal(fields.有账期, '票到60天');
});

test('付款无可确认选项时留空待核对，不误取未勾选的账期', () => {
  const terms = '□票到30天 □货到付款';
  const { fields, notices } = readPurchaseContract('示例合同.docx', wordContract(['付款方式：' + terms]));
  assert.equal(fields.采购合同账期, '');
  assert.equal(fields.有账期, undefined);
  assert.ok(notices.some(notice => notice.includes('采购合同账期')));
  const fallback = readPurchaseContract('示例合同.docx', wordContract(['付款方式：□预付款30% □先款后货']));
  assert.equal(fallback.fields.预付款比例, '');
  for (const choices of ['☑先款后货 ☑货到付款', '☑票到30天 ☑货到付款']) {
    const conflicting = readPurchaseContract('示例合同.docx', wordContract(['付款方式：' + choices]));
    assert.equal(conflicting.fields.采购合同账期, '');
    assert.equal(conflicting.fields.有账期, undefined);
    assert.equal(conflicting.fields.预付款比例, '');
  }
});

test('保留明确的收票 30 天档位，预付款与收票后全额付款冲突时暂停预填比例', () => {
  const payment = '双方验收完成并收到发票后 30 个工作日内，甲方向乙方支付全款。';
  function parseWithAdvance(advance, clause = payment) {
    return readPurchaseContract('示例采购合同.xlsx', excelContract([
      ['账期', '□无账期 ☑有账期', '预付款比例', advance],
      ['付款方式', clause],
    ]));
  }

  const review = /列有预付款.*收票后支付全款/;
  for (const advance of ['30%', '100%']) {
    const conflicting = parseWithAdvance(advance);
    assert.equal(conflicting.fields.采购合同账期, '有账期');
    assert.equal(conflicting.fields.有账期, '票到30天');
    assert.equal(conflicting.fields.预付款比例, '');
    assert.ok(conflicting.fields.合同详情.includes(payment));
    assert.ok(conflicting.notices.some(notice => review.test(notice)));
  }

  const consistent = parseWithAdvance('0%');
  assert.equal(consistent.fields.有账期, '票到30天');
  assert.equal(consistent.fields.预付款比例, '预付款0%（货到付款）');
  assert.ok(!consistent.notices.some(notice => review.test(notice)));

  for (const remainder of ['余款', '全款的70%']) {
    const partial = parseWithAdvance('30%', payment.replace('全款', remainder));
    assert.equal(partial.fields.有账期, '票到30天');
    assert.equal(partial.fields.预付款比例, '预付款小于等于30%');
    assert.ok(!partial.notices.some(notice => review.test(notice)));
  }
});

test('明确先付款后发货可识别，否定的预付款比例不视为约定', () => {
  const read = terms => readPurchaseContract('示例合同.docx', wordContract(['付款方式：' + terms])).fields;
  const advance = read('甲方全额付款后，乙方发货。');
  assert.equal(advance.采购合同账期, '无账期');
  assert.equal(advance.预付款比例, '预付款100%（款到发货）');
  assert.equal(read('不预付30%，货到付款。').预付款比例, '预付款0%（货到付款）');
  assert.equal(read('不预付30%，预付比例另议。').预付款比例, '');
  assert.equal(read('双方验收并收到发票后 30 个工作日内支付全部货款。').有账期, '票到30天');
});
