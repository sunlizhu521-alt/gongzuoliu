export const INVOICE_EXTENSION = /\.(?:pdf|ofd|xml|png|jpe?g)$/i;
export const MAX_INVOICE_BYTES = 20 * 1024 * 1024;
export const MAX_PAYMENT_BYTES = 64 * 1024 * 1024;
const copySuffix = /\s*\(\d+\)(?=\.[^.]+$)/u;

function classify(name) {
  if (/^(?:(?:电子|数电)?发票|增值税.*发票|全电发票)/u.test(name)) return 'invoice';
  if (/^(?:采购)?合同/u.test(name)) return 'contract';
  if (/^(?:套打[_ -]*)?(?:采购)?入库单/u.test(name)) return 'receipt';
  if (/^对账单/u.test(name)) return 'statement';
  return 'other';
}

export function groupFiles(files) {
  const groups = new Map();
  for (const file of files) {
    const path = file.webkitRelativePath || file.name;
    const parts = path.split('/');
    if (parts.some(part => !part || /^[.~]/u.test(part))) continue;
    const name = parts.length > 2 ? parts[1] : parts.length === 2 ? parts[0] : '付款资料';
    if (!groups.has(name)) groups.set(name, { name, files: [], historic: false });
    const group = groups.get(name);
    group.historic ||= parts.slice(0, -1).includes('已提交OA');
    group.files.push({ file, path, kind: classify(file.name) });
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
}

export function formatCents(cents) {
  if (!Number.isSafeInteger(cents)) return '';
  const absolute = Math.abs(cents);
  return `${cents < 0 ? '-' : ''}${Math.trunc(absolute / 100)}.${String(absolute % 100).padStart(2, '0')}`;
}

function consensus(invoices, field) {
  const values = new Set(invoices.map(invoice => invoice?.[field]).filter(Boolean));
  return values.size === 1 ? values.values().next().value : '';
}

export async function inspectGroup(group, readInvoice) {
  const files = group.files.map(({ file, path, kind }) => ({ file, path, kind })).sort((a, b) =>
    Number(b.kind === 'invoice') - Number(a.kind === 'invoice')
    || Number(copySuffix.test(a.path)) - Number(copySuffix.test(b.path))
    || a.path.localeCompare(b.path, 'zh-CN', { numeric: true }));
  const fingerprints = new Map();
  const invoices = [];
  const warnings = [];
  let duplicateNumber = false;
  const invoiceNumbers = new Set();

  for (const entry of files) {
    const { file, path, kind } = entry;
    if (!file.size || file.size > MAX_PAYMENT_BYTES) {
      entry.issue = !file.size ? '空文件' : '文件超过 64 MiB';
    } else {
      try {
        const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
        const key = [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('');
        entry.duplicateOf = fingerprints.get(key);
        if (!entry.duplicateOf) fingerprints.set(key, path);
      } catch {
        entry.issue = '文件无法读取';
      }
    }
    if (kind !== 'invoice' || entry.duplicateOf) continue;
    if (!INVOICE_EXTENSION.test(file.name)) entry.issue = '此格式无法在票夹识别';
    if (file.size > MAX_INVOICE_BYTES) entry.issue = '发票超过 20 MiB';
    if (!entry.issue && /\.pdf$/i.test(file.name)) {
      try {
        entry.invoice = await readInvoice(file);
      } catch {
        entry.issue = '本地无法读取票面，请在 OA 票夹核对';
      }
    }
    const invoice = entry.invoice;
    if (invoice?.number) {
      if (invoiceNumbers.has(invoice.number)) duplicateNumber = true;
      invoiceNumbers.add(invoice.number);
    }
    invoices.push(invoice);
  }

  const allRecognized = invoices.length > 0 && invoices.every(invoice => invoice?.number && Number.isSafeInteger(invoice.grossCents));
  const total = allRecognized && !duplicateNumber ? invoices.reduce((sum, invoice) => sum + invoice.grossCents, 0) : null;
  if (!invoices.length) warnings.push('未按文件名找到发票，请在附件清单核对分类。');
  else if (!allRecognized) warnings.push('部分发票需在 OA 票夹识别，价税合计待核对。');
  if (duplicateNumber) warnings.push('同一发票号码出现在多个文件中，请只保留一份用于扫描。');
  const seller = consensus(invoices, 'seller');
  const buyer = consensus(invoices, 'buyer');
  if (invoices.some(invoice => invoice?.seller) && !seller) warnings.push('发票销方不一致，请按收款单位分别准备。');
  if (invoices.some(invoice => invoice?.buyer) && !buyer) warnings.push('发票购方不一致，请核对业务所属公司。');
  return {
    ...group, files, grossCents: Number.isSafeInteger(total) ? total : null, seller, buyer, warnings,
  };
}
