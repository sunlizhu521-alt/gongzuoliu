import { fileURLToPath } from 'node:url';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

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
  const match = /开票日期:([1-9]\d{3})年(\d{1,2})月(\d{1,2})日/u.exec(row);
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
  return {
    number: unique(numbers, ''),
    date: unique(compact.map(invoiceDate).filter(Boolean), ''),
    grossCents: unique(compact.map(invoiceGross).filter(cents => cents !== null), null),
    seller: unique(parties.map(item => item.seller), ''),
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
