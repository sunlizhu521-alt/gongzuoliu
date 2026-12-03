import { posix } from 'node:path';
import { unzipSync } from 'fflate';
import { SaxesParser } from 'saxes';

const MAX_BYTES = 24 * 1024 * 1024;
const SHEET_PATH = /^xl\/worksheets\/[^/]+\.xml$/u;
const OA_HEADERS = new Set(['OA号', '流程编号', '付款OA号', '对公付款OA号']);
const SUPPLIER_HEADER = '供应商全称';
const AMOUNT_HEADER = '本次申请付款金额';

export function normalizeAmount(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const match = String(value).normalize('NFKC').trim().match(
    /^(?:(?:人民币|RMB|CNY|¥)\s*)?(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2})0*)?\s*(?:元)?$/iu,
  );
  if (!match) return '';
  const whole = match[1].replaceAll(',', '').replace(/^0+(?=\d)/u, '');
  const cents = (match[2] || '').padEnd(2, '0');
  return whole === '0' && cents === '00' ? '' : `${whole}.${cents}`;
}

function readXml(bytes, { open, text, close }) {
  if (!bytes) throw new Error('缺少工作簿内容。');
  const parser = new SaxesParser();
  const local = name => name.slice(name.lastIndexOf(':') + 1);
  parser.on('doctype', () => { throw new Error('不支持的工作簿格式。'); });
  parser.on('opentag', tag => open(local(tag.name), tag.attributes));
  parser.on('closetag', tag => close?.(local(tag.name)));
  if (text) {
    parser.on('text', text);
    parser.on('cdata', text);
  }
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  parser.write(new TextDecoder(encoding, { fatal: true }).decode(bytes)).close();
}

function sharedStrings(bytes) {
  if (!bytes) return [];
  const strings = [];
  let value = '', insideText = false, phonetic = false;
  readXml(bytes, {
    open(tag) {
      if (tag === 'si') value = '';
      if (tag === 'rPh') phonetic = true;
      if (tag === 't' && !phonetic) insideText = true;
    },
    text(chunk) { if (insideText) value += chunk; },
    close(tag) {
      if (tag === 't') insideText = false;
      if (tag === 'rPh') phonetic = false;
      if (tag === 'si') strings.push(value.trim());
    },
  });
  return strings;
}

function readRows(bytes, strings) {
  const rows = [];
  let row, cell, lastRow = 0, column = -1, insideText = false, phonetic = false;
  readXml(bytes, {
    open(tag, attributes) {
      if (tag === 'row') {
        row = { row: attributes.r ? Number(attributes.r) : lastRow + 1, cells: [] };
        lastRow = row.row;
        column = -1;
      }
      if (tag === 'c' && row) {
        const reference = attributes.r?.match(/^([A-Z]{1,3})[1-9]\d*$/u)?.[1];
        column = reference
          ? [...reference].reduce((index, letter) => index * 26 + letter.charCodeAt(0) - 64, 0) - 1
          : column + 1;
        cell = { type: attributes.t || 'n', formula: false, value: '' };
      }
      if (tag === 'rPh') phonetic = true;
      if (cell && tag === 'f') cell.formula = true;
      if (cell && !phonetic && (tag === 'v' || tag === 't')) insideText = true;
    },
    text(chunk) { if (insideText && cell) cell.value += chunk; },
    close(tag) {
      if (tag === 'v' || tag === 't') insideText = false;
      if (tag === 'rPh') phonetic = false;
      if (tag === 'c' && cell) {
        cell.value = cell.value.trim();
        if (cell.type === 's') cell.value = strings[cell.value] ?? '';
        if (cell.value || cell.formula) row.cells[column] = cell;
        cell = undefined;
      }
      if (tag === 'row' && row) {
        if (row.cells.length) rows.push(row);
        row = undefined;
      }
    },
  });
  return rows;
}

function workbookSheets(bytes) {
  let size = 0;
  const entries = unzipSync(bytes, { filter(entry) {
    const needed = SHEET_PATH.test(entry.name) ||
      ['xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/sharedStrings.xml'].includes(entry.name);
    if (!needed) return false;
    size += entry.originalSize;
    if (size > MAX_BYTES) throw new Error('工作簿内容超出读取上限。');
    return true;
  } });

  const paths = new Map();
  readXml(entries['xl/_rels/workbook.xml.rels'], { open(tag, attributes) {
    if (tag === 'Relationship' && attributes.Type?.endsWith('/worksheet') && attributes.TargetMode !== 'External') {
      const target = attributes.Target || '';
      paths.set(attributes.Id, target.startsWith('/') ? target.slice(1) : posix.join('xl', target));
    }
  } });
  const strings = sharedStrings(entries['xl/sharedStrings.xml']);
  const sheets = [];
  readXml(entries['xl/workbook.xml'], { open(tag, attributes) {
    if (tag !== 'sheet' || (attributes.state && attributes.state !== 'visible')) return;
    const relationship = Object.entries(attributes).find(([key]) => key.endsWith(':id'));
    const path = paths.get(relationship?.[1]);
    if (path && SHEET_PATH.test(path)) sheets.push(readRows(entries[path], strings));
  } });
  return sheets;
}

export function readPaymentWorkbook(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_BYTES) {
    throw new Error('请选择不超过 24 MiB 的 .xlsx 付款申请表。');
  }
  let sheets;
  try {
    sheets = workbookSheets(bytes);
  } catch {
    throw new Error('无法读取付款申请表，请检查 .xlsx 文件是否完整、未加密且大小符合要求。');
  }

  const headers = [];
  for (const rows of sheets) {
    for (const [index, { cells }] of rows.entries()) {
      const labels = cells.map(cell => cell.formula ? '' : cell.value.normalize('NFKC').replace(/\s/gu, ''));
      if (labels.includes(SUPPLIER_HEADER) && labels.includes(AMOUNT_HEADER)) headers.push({ rows, index, labels });
    }
  }
  if (headers.length !== 1) {
    throw new Error(headers.length
      ? '付款申请表中有多个明细表头，请仅保留本次审批的一张明细表。'
      : `付款申请表需包含「${SUPPLIER_HEADER}」和「${AMOUNT_HEADER}」两列。`);
  }
  const [{ rows, index, labels }] = headers;
  const oaColumn = labels.findIndex(label => OA_HEADERS.has(label));
  if (oaColumn < 0) {
    throw new Error('付款申请表缺少「OA号」列，请在明细中新增该列，并填入 OA 页面上的流程编号。');
  }
  for (const matches of [labels.filter(label => OA_HEADERS.has(label)),
    labels.filter(label => label === SUPPLIER_HEADER), labels.filter(label => label === AMOUNT_HEADER)]) {
    if (matches.length !== 1) throw new Error('付款申请表的 OA 号、供应商或付款金额列有重复表头。');
  }

  const supplierColumn = labels.indexOf(SUPPLIER_HEADER);
  const amountColumn = labels.indexOf(AMOUNT_HEADER);
  const seen = new Map();
  const payments = [];
  for (const { row, cells } of rows.slice(index + 1)) {
    const numberCell = cells[oaColumn];
    const supplierCell = cells[supplierColumn];
    const amountCell = cells[amountColumn];
    if ([numberCell, supplierCell, amountCell].some(cell => cell?.formula)) {
      throw new Error(`第 ${row} 行审批字段含公式，请确认结果并粘贴为值。`);
    }
    const number = numberCell?.value || '';
    if (!/^[\p{L}\d][\p{L}\d_.\/-]{0,79}$/u.test(number) || !/\d/u.test(number) ||
      (numberCell.type === 'n' && !/^\d{1,15}$/u.test(number)) || ['b', 'e', 'd'].includes(numberCell.type)) {
      throw new Error(`第 ${row} 行 OA 号为空或无效，请填写 OA 流程编号，长编号使用文本格式。`);
    }
    const supplier = supplierCell?.value || '';
    if (!supplier || !/[\p{L}\d]/u.test(supplier) || !['s', 'str', 'inlineStr'].includes(supplierCell.type)) {
      throw new Error(`第 ${row} 行供应商全称为空或无效。`);
    }
    const amount = ['n', 's', 'str', 'inlineStr'].includes(amountCell?.type) ? normalizeAmount(amountCell.value) : '';
    if (!amount) throw new Error(`第 ${row} 行本次申请付款金额无效，请填写大于零且精确到分的金额。`);
    const key = number.toUpperCase();
    if (seen.has(key)) throw new Error(`第 ${seen.get(key)} 行与第 ${row} 行的 OA 号重复，请核对后保留一行。`);
    seen.set(key, row);
    payments.push({ row, number, supplier, amount });
  }
  if (!payments.length) throw new Error('付款申请表里没有待审批的明细。');
  return payments;
}
