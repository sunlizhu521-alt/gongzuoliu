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

function excelContract(rows) {
  const body = rows.map((row, rowIndex) => {
    const index = rowIndex + 1;
    return '<row r="' + index + '">' + row.map((value, column) => {
      const address = String.fromCharCode(65 + column) + index;
      return '<c r="' + address + '" t="inlineStr"><is><t>' + value + '</t></is></c>';
    }).join('') + '</row>';
  }).join('');
  return zipSync({ 'xl/worksheets/sheet1.xml': strToU8('<worksheet><sheetData>' + body + '</sheetData></worksheet>') });
}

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
