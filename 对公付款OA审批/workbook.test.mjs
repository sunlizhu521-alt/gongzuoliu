import assert from 'node:assert/strict';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { normalizeAmount, readPaymentWorkbook } from './workbook.mjs';

const requiredHeaders = '<c r="A2" t="s"><v>0</v></c><c r="D2" t="s"><v>1</v></c>';
const oaHeader = '<c r="Q2" t="inlineStr"><is><t>付款OA号</t></is></c>';
const sampleSupplier = '<c r="A7" t="s"><v>2</v></c>';
const sampleAmount = '<c r="D7"><v>1025.5</v></c>';
const sampleNumber = '<c r="Q7" t="inlineStr"><is><t>DG-001</t></is></c>';

function fixture(firstRow, { header = requiredHeaders + oaHeader, additionalRows = '', secondSheet } = {}) {
  const parts = {
    'xl/workbook.xml': '<workbook xmlns:r="test"><sheets><sheet name="明细" r:id="rId1"/>' +
      (secondSheet ? `<sheet name="旧记录" state="${secondSheet}" r:id="rId2"/>` : '') + '</sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships>' +
      '<Relationship Id="rId1" Type="test/worksheet" Target="/xl/worksheets/data.xml"/>' +
      '<Relationship Id="rId2" Type="test/worksheet" Target="worksheets/older.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>供应商全称</t></si><si><t>本次申请付款金额</t></si>' +
      '<si><r><t>示例</t></r><r><t>供应商</t></r></si></sst>',
    'xl/worksheets/data.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>付款申请</t></is></c></row>' +
      `<row r="2">${header}</row><row r="7">${firstRow}</row>${additionalRows}</sheetData></worksheet>`,
    'xl/worksheets/older.xml': `<worksheet><sheetData><row r="2">${header}</row></sheetData></worksheet>`,
  };
  return zipSync(Object.fromEntries(Object.entries(parts).map(([path, xml]) => [path, strToU8(xml)])));
}

test('付款表保留原行号和文本编号，读取共享字符串、稀疏列和金额', () => {
  const workbook = fixture(sampleSupplier + sampleAmount + sampleNumber, { secondSheet: 'hidden' });
  assert.deepEqual(readPaymentWorkbook(workbook), [{ row: 7, number: 'DG-001', supplier: '示例供应商', amount: '1025.50' }]);
});

test('付款表必须有唯一明细和明确的流程编号列', () => {
  assert.throws(() => readPaymentWorkbook(fixture(sampleSupplier + sampleAmount, { header: requiredHeaders })), /缺少「OA号」列/u);
  assert.throws(() => readPaymentWorkbook(fixture(sampleSupplier + sampleAmount + sampleNumber, { secondSheet: 'visible' })), /多个明细表头/u);
  assert.throws(() => readPaymentWorkbook(fixture(sampleSupplier + sampleAmount + sampleNumber,
    { header: requiredHeaders + oaHeader + '<c r="R2" t="inlineStr"><is><t>流程编号</t></is></c>' })), /重复表头/u);
});

test('缺失、失去精度、公式和重复编号在导入时拦截', () => {
  assert.throws(() => readPaymentWorkbook(fixture(sampleSupplier + sampleAmount)), /第 7 行 OA 号/u);
  assert.throws(() => readPaymentWorkbook(fixture(sampleSupplier + sampleAmount + '<c r="Q7"><v>1234567890123456</v></c>')), /长编号使用文本/u);
  assert.throws(() => readPaymentWorkbook(fixture(sampleAmount + sampleNumber)), /第 7 行供应商全称/u);
  assert.throws(() => readPaymentWorkbook(fixture(sampleSupplier + sampleNumber)), /第 7 行本次申请付款金额/u);
  const formulaAmount = '<c r="D7"><f>G7</f><v>1025.5</v></c>';
  assert.throws(() => readPaymentWorkbook(fixture(sampleSupplier + formulaAmount + sampleNumber)), /第 7 行审批字段含公式/u);
  const duplicateRow = (sampleSupplier + sampleAmount + sampleNumber).replace(/([ADQ])7"/gu, (_, column) => `${column}9"`);
  assert.throws(() => readPaymentWorkbook(fixture(sampleSupplier + sampleAmount + sampleNumber,
    { additionalRows: `<row r="9">${duplicateRow}</row>` })), /第 7 行与第 9 行的 OA 号重复/u);
  assert.throws(() => readPaymentWorkbook(Buffer.from('invalid')), /无法读取/u);
});

test('审批金额按字符串精确对照到分', () => {
  assert.equal(normalizeAmount('￥ １，０２５．５０ 元'), '1025.50');
  assert.equal(normalizeAmount('000.0100'), '0.01');
  assert.equal(normalizeAmount(42), '42.00');
  assert.equal(normalizeAmount('9,007,199,254,740,993.01'), '9007199254740993.01');
  for (const value of ['', '0', '0.001', '1.001', '-1.00', '12,34.56', 'USD 13.00', null]) {
    assert.equal(normalizeAmount(value), '');
  }
});
