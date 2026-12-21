import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';
import { SaxesParser } from 'saxes';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { scan } from './contract-reader.mjs';

const pdfPackage = import.meta.resolve('pdfjs-dist/package.json');
const cMapUrl = fileURLToPath(new URL('./cmaps/', pdfPackage));
const standardFontDataUrl = fileURLToPath(new URL('./standard_fonts/', pdfPackage));

function textRows(items) {
  const spans = items.filter(item => item.str?.trim())
    .map(item => ({ text: item.str.trim(), x: item.transform[4], y: item.transform[5] }))
    .sort((a, b) => b.y - a.y);
  const rows = [];
  for (const span of spans) {
    const row = rows.at(-1);
    // Separate labels and glyphs on the same printed line can have slightly different baselines.
    if (row && row.y - span.y <= 2.1) row.spans.push(span);
    else rows.push({ y: span.y, spans: [span] });
  }
  return rows.map(row => row.spans.sort((a, b) => a.x - b.x).map(span => span.text).join(' '));
}

function unique(values, unknown) {
  const distinct = new Set(values);
  return distinct.size === 1 ? distinct.values().next().value : unknown;
}

function invoiceDate(row) {
  const match = /(?<!原|原发票|原蓝字发票)开票日期:([1-9]\d{3})年(\d{1,2})月(\d{1,2})日/u.exec(row);
  if (!match) return '';
  const [, year, month, day] = match;
  const date = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().startsWith(date) ? date : '';
}

function invoiceGross(row) {
  const match = /价税合计.*?\(小写\)(-?)¥(-?)([\d,]+)(?:\.(\d{1,2}))?(?![\d.,-])/u.exec(row);
  if (!match) return null;
  const [, before, after, whole, fraction = ''] = match;
  if ((before && after) || !/^(?:\d{1,3}(?:,\d{3})+|\d+)$/u.test(whole)) return null;
  const cents = Number(whole.replaceAll(',', '') + fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) return null;
  return cents && (before || after) ? -cents : cents;
}

function invoiceParties(row) {
  const names = [...row.matchAll(/(?:(购买方|销售方)\s*)?名称\s*[:：]\s*/gu)];
  if (names.length !== 2) return null;
  const [left, right] = names;
  const first = row.slice(left.index + left[0].length, right.index).trim().replace(/\s+(?:销|购)$/u, '');
  const second = row.slice(right.index + right[0].length).trim();
  if (!first || !second || /[:：]/u.test(first) || /[:：]/u.test(second)) return null;
  if (left[1] === '销售方' && right[1] === '购买方') return { buyer: second, seller: first };
  if (left[1] === '销售方' || right[1] === '购买方') return null;
  return { buyer: first, seller: second };
}

export function parseInvoiceRows(rows) {
  const compact = rows.map(row => row.normalize('NFKC').replace(/\s+/gu, ''));
  const numbers = compact.flatMap(row => [...row.matchAll(/发票号码:(\d{20})(?!\d)/gu)].map(match => match[1]));
  const parties = rows.map(invoiceParties).filter(Boolean);
  const sellers = new Set(parties.map(item => item.seller.normalize('NFKC').replace(/\s+/gu, '')));
  return {
    number: unique(numbers, ''),
    date: unique(compact.map(invoiceDate).filter(Boolean), ''),
    grossCents: unique(compact.map(invoiceGross).filter(cents => cents !== null), null),
    ...(sellers.size > 1 && { sellerConflict: true }),
    seller: sellers.size === 1 ? parties[0].seller : '',
    buyer: unique(parties.map(item => item.buyer), ''),
  };
}

export async function readInvoice(bytes) {
  const task = getDocument({
    data: Uint8Array.from(bytes), cMapUrl, standardFontDataUrl,
    verbosity: 0, isEvalSupported: false, useWasm: false, stopAtErrors: true,
  });
  try {
    const pdf = await task.promise;
    const rows = [];
    for (let index = 1; index <= pdf.numPages; index += 1) {
      const page = await pdf.getPage(index);
      const content = await page.getTextContent();
      rows.push(...textRows(content.items));
    }
    return parseInvoiceRows(rows);
  } finally {
    await task.destroy();
  }
}

function issueDate(raw) {
  const value = raw.normalize('NFKC').trim()
    .replace(/[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?$/u, '')
    .replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')
    .replace(/^(\d{4})([-./])(\d{1,2})\2(\d{1,2})$/, '$1年$3月$4日');
  return /^\d{4}年\d{1,2}月\d{1,2}日$/u.test(value) ? invoiceDate('开票日期:' + value) : '';
}

export function scannedInvoiceDate(pages) {
  const dates = [];
  for (const page of pages) {
    const lines = [];
    for (const box of [...page].sort((a, b) => a.y - b.y)) {
      const row = lines.at(-1);
      if (row && box.y - row[0].y <= Math.max(box.h, row[0].h) * 0.6) row.push(box);
      else lines.push([box]);
    }
    for (const row of lines) {
      const text = row.sort((a, b) => a.x - b.x).map(b => b.text).join('').normalize('NFKC').replace(/\s+/gu, '');
      for (const match of text.matchAll(/(?<!原|原发票|原蓝字发票)开票日期:?(\d{4}(?:[年./-]\d{1,2}[月./-]\d{1,2}日?|\d{4}))(?!\d)/gu)) {
        dates.push(issueDate(match[1]));
      }
    }
  }
  return unique(dates, '');
}

function xmlIssueDates(bytes) {
  const dates = [], path = [];
  const parser = new SaxesParser();
  let value = '';
  const append = chunk => { value += chunk; };
  parser.on('doctype', () => { throw new Error('不支持的发票格式'); });
  parser.on('opentag', tag => {
    const local = tag.name.split(':').at(-1);
    path.push((local === 'CustomData' && tag.attributes.Name || local).toLowerCase());
    value = '';
  });
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    const field = path.pop();
    // Only use explicit invoice fields or the invoice's own issue timestamp.
    const invoiceField = /^(?:invoicedate|invoiceissuedate|invoiceissuetime|kprq|开票日期)$/u.test(field);
    const issueField = /^issue(?:date|time|datetime)$/.test(field) &&
      /^(?:einvoice|invoice|vatinvoice|发票)$/u.test(path[0]) &&
      path.slice(1).every(tag => /^(?:taxsupervisioninfo|header|basicinformation|invoiceinfo)$/u.test(tag));
    if ((invoiceField || issueField) && !path.some(tag => /original|reference|原发票/.test(tag))) {
      dates.push(issueDate(value));
    }
    value = '';
  });
  parser.write(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).close();
  return dates;
}

export async function previewInvoice(bytes, filename) {
  const pdf = /\.pdf$/i.test(filename);
  const result = pdf ? await readInvoice(bytes).catch(() => parseInvoiceRows([])) : parseInvoiceRows([]);
  if (result.date) return result;
  try {
    if (/\.xml$/i.test(filename)) result.date = unique(xmlIssueDates(bytes), '');
    else if (/\.ofd$/i.test(filename)) {
      let size = 0;
      const xml = unzipSync(bytes, { filter(entry) {
        if (!/\.xml$/i.test(entry.name)) return false;
        size += entry.originalSize;
        if (size > 20 * 1024 * 1024) throw new Error('发票结构化数据过大');
        return true;
      } });
      result.date = unique(Object.values(xml).flatMap(xmlIssueDates), '');
    } else if (/\.(?:png|jpe?g)$/i.test(filename) || (pdf && new TextDecoder().decode(bytes.subarray(0, 5)) === '%PDF-')) {
      result.date = scannedInvoiceDate(await scan(bytes));
    }
  } catch {
    // Keep any verified PDF fields. An unknown date requires manual review.
    result.date = '';
  }
  return result;
}
