import { suggestPaymentDate } from './payment-date.mjs';
import { contractLineNotes } from './contract-notes.mjs';

export const INVOICE_EXTENSION = /\.(?:pdf|ofd|xml|png|jpe?g)$/i;
export const MAX_INVOICE_BYTES = 20 * 1024 * 1024;
export const MAX_PAYMENT_BYTES = 64 * 1024 * 1024;
const copySuffix = /\s*\(\d+\)(?=\.[^.]+$)/u;

function classify(name) {
  if (/^(?:(?:电子|数电)?发票|增值税.*发票|全电发票)/u.test(name)) return 'invoice';
  if (/^(?:采购)?合同/u.test(name)) return 'contract';
  if (/^(?:套打[_\s-]*)?(?:标准)?应付单.*\.xlsx?$/iu.test(name)) return 'payable';
  if (/^(?:套打[_ -]*)?(?:采购)?入库单/u.test(name)) return 'receipt';
  if (/对账单/u.test(name)) return 'statement';
  return 'other';
}

export function groupFiles(files) {
  const groups = new Map();
  for (const file of files) {
    const path = file.webkitRelativePath || file.name;
    const parts = path.split(/[\\/]/u);
    if (parts.some(part => !part || /^[.~]/u.test(part))) continue;
    // Only inspect path metadata here. Never hash, OCR or upload archived files.
    if (parts.some(part => /^(?:已提交(?:oa)?|oa已提交)(?:$|[-_（(.])/iu.test(
      part.normalize('NFKC').replace(/\s+/gu, '')))) continue;
    const name = parts.length > 2 ? parts[1] : parts.length === 2 ? parts[0] : '付款资料';
    if (!groups.has(name)) groups.set(name, { name, files: [] });
    const group = groups.get(name);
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

// Sum decimal quantities as scaled integers, keeping the precision of each unit.
function quantities(rows) {
  const units = new Map();
  for (const row of rows) {
    const unit = row.unit?.trim();
    const quantity = String(row.quantity ?? '').trim();
    if (!unit || unit === '/' || !/^\d+(?:\.\d+)?$/.test(quantity)) return '';
    const [whole, decimal = ''] = quantity.split('.');
    const { value, scale } = units.get(unit) || { value: 0n, scale: 0 };
    const digits = Math.max(scale, decimal.length);
    units.set(unit, {
      value: value * 10n ** BigInt(digits - scale) + BigInt(whole + decimal.padEnd(digits, '0')),
      scale: digits,
    });
  }
  return [...units].map(([unit, { value, scale }]) => {
    const digits = String(value).padStart(scale + 1, '0');
    const number = scale ? (digits.slice(0, -scale) + '.' + digits.slice(-scale)).replace(/\.?0+$/, '') : digits;
    return number + unit;
  }).join('、');
}

export function summarizeContracts(contracts) {
  const warnings = [];
  const unique = new Map();
  const result = { order: '', contractAmount: '', notes: '', prepayment: '', warnings };
  if (!contracts.length) return result;
  let conflict = false;
  for (const [index, contract] of contracts.entries()) {
    const number = contract.number?.normalize('NFKC').replace(/\s+/gu, '');
    const key = number || index;
    if (!unique.has(key)) {
      unique.set(key, contract);
      continue;
    }
    const original = unique.get(key);
    if (original.totalCents !== contract.totalCents || original.month !== contract.month ||
        JSON.stringify(original.rows) !== JSON.stringify(contract.rows)) {
      warnings.push(`合同号 ${number} 对应的资料有差异，请核对并排除错误版本。`);
      conflict = true;
    } else {
      warnings.push(`合同号 ${number} 重复，金额和数量只统计一次。`);
    }
  }
  const items = [...unique.values()];
  const numbered = [...unique.keys()].every(key => typeof key === 'string');
  if (numbered) result.order = [...unique.keys()].join('/');
  else warnings.push('合同编号不完整，请根据附件核对并补全合同/订单号。');
  if (conflict) return result;
  // A deposit clause alone does not mean this application pays the deposit.
  if (contracts.every(item => item.prepayment === '否')) result.prepayment = '否';
  const total = items.reduce((sum, item) => sum + item.totalCents, 0);
  if (items.some(item => !Number.isSafeInteger(item.totalCents) || item.totalCents < 0) || !Number.isSafeInteger(total)) {
    warnings.push('部分合同总金额无法确认，请核对全部合同后填写。');
    return result;
  }
  result.contractAmount = formatCents(total);
  if (items.length > 1 && !numbered) warnings.push('合计包含缺少编号的合同，请核对是否重复。');
  const months = [...new Set(items.map(item => item.month))].sort();
  const rows = items.flatMap(item => item.rows ?? []);
  const quantity = quantities(rows);
  const validRows = items.every(item => item.rows?.length && item.rows.every(row => Number.isSafeInteger(row.amountCents))
    && item.rows.reduce((sum, row) => sum + row.amountCents, 0) === item.totalCents);
  if (!validRows || !quantity || !months.every(month => /^\d{4}-(0[1-9]|1[012])$/.test(month))) {
    warnings.push('请展开合同核对签署月份和明细，补录月份后会重新汇总。明细仍不完整时请手工填写说明。');
    return result;
  }
  const codes = new Set(rows.map(row => String(row.code ?? '').normalize('NFKC').trim()).filter(code => code && code !== '/'));
  const crossYear = months[0].slice(0, 4) !== months.at(-1).slice(0, 4);
  const period = months.map(month => (crossYear ? month.slice(0, 4) + '年' : '') + Number(month.slice(5)) + '月').join('、');
  result.notes = `${period}合同，共${codes.size}个物料编码，总数量${quantity}，总金额${result.contractAmount}元。`;
  const lines = contractLineNotes(items);
  if (lines && result.notes.length + lines.length < 4000) result.notes += '\n' + lines;
  else warnings.push(lines ? '合同明细超过说明栏长度，已保留汇总，请在附件核对明细。'
    : '部分行的编码或单价未能核实，付款说明仅列汇总，请对照合同检查。');
  return result;
}

// Only source verified header numbers from this batch. Never infer an invoice
// allocation from the amount or order of several different invoices.
export function matchPayables(batches, invoices, payee) {
  const docs = batches.flatMap(batch => batch || []).map(doc => ({
    ...doc, ids: [...new Set((doc.number || '').split('/'))],
  }));
  const numbers = [...new Set(docs.flatMap(doc => doc.ids))];
  const display = numbers.join('/');
  const manual = reason => ({ display, reason, number: '' });
  if (!batches.length) return manual('本组未提供应付单，请在 OA 手填。');
  if (batches.some(batch => !batch?.length) || numbers.some(n => !/^AP\d+$/.test(n))) {
    return manual('应付单未全部识别，暂不回填，请核对原件。');
  }
  const same = str => str?.normalize('NFKC').replace(/\s+/gu, '');
  if (!same(payee) || docs.some(doc => same(doc.supplier) !== same(payee))) return manual('应付单供应商和收款单位未能匹配。');
  // A header can have several IDs sharing one total. Count identical groups once,
  // but never guess an allocation when different groups overlap.
  const totals = new Map();
  let groupedCount = 0;
  for (const { ids, grossCents } of docs) {
    const key = ids.sort().join('/');
    if (totals.has(key)) {
      if (totals.get(key) !== grossCents) return manual('同一应付单号的价税合计不一致，请核对原件。');
      continue;
    }
    groupedCount += ids.length;
    totals.set(key, grossCents);
  }
  if (groupedCount !== numbers.length) return manual('应付单合并金额涉及部分重叠编号，无法拆分，请核对原件。');
  if (invoices.length !== 1) return manual('多张发票需逐行确认应付单归属，请按所列编号在 OA 分配。');
  const invoice = invoices[0];
  const total = [...totals.values()].reduce((sum, amount) => sum + amount, 0);
  if (!invoice?.number || same(invoice.seller) !== same(payee) || !Number.isSafeInteger(total) ||
      docs.some(doc => !Number.isSafeInteger(doc.grossCents) || doc.grossCents <= 0) || total !== invoice.grossCents) {
    return manual('请核对应付单价税合计、发票金额和销方，暂不回填。');
  }
  return { number: display, display, reason: '供应商和价税合计已核对，将填入对应的发票明细。' };
}

export async function inspectGroup(group, readInvoice, readContract, readPayables) {
  const files = group.files.map(({ file, path, kind, manualKind }) => ({ file, path, kind, manualKind })).sort((a, b) =>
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
    if (entry.duplicateOf) continue;
    if (kind === 'payable' && !entry.issue && readPayables) {
      try {
        entry.payables = await readPayables(file);
      } catch (error) {
        entry.issue = error.message || '应付单无法读取';
        warnings.push(`${file.name}　${entry.issue}`);
      }
    }
    if (readContract && !entry.issue && (kind === 'contract' || (kind === 'other' && !entry.manualKind))
        && /\.(?:pdf|png|jpe?g)$/iu.test(file.name)) {
      try {
        const contract = await readContract(file);
        if (contract.isContract || kind === 'contract') {
          entry.kind = 'contract';
          entry.contract = contract;
          warnings.push(...contract.warnings.map(warning => `${file.name}　${warning}`));
        }
      } catch {
        entry.issue = '本地无法读取，请核对合同和文件类型';
        warnings.push(`${file.name}　${entry.issue}`);
      }
    }
    if (kind !== 'invoice') continue;
    if (!INVOICE_EXTENSION.test(file.name)) entry.issue = '此格式无法在票夹识别';
    if (file.size > MAX_INVOICE_BYTES) entry.issue = '发票超过 20 MiB';
    if (!entry.issue) {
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
  const contracts = files.filter(entry => entry.kind === 'contract' && !entry.duplicateOf);
  const suppliers = contracts.map(entry => entry.contract?.supplier).filter(Boolean);
  const partyNames = new Set([...suppliers, seller].filter(Boolean).map(s => s.normalize('NFKC').replace(/\s+/gu, '')));
  let payee = seller || '';
  if (partyNames.size > 1 || contracts.some(entry => entry.contract?.supplierConflict)) {
    payee = '';
    warnings.push('供应方全称存在冲突，未自动匹配收款银行，请核对合同与发票。');
  } else if (!invoices.some(i => i?.seller) && suppliers.length && suppliers.length === contracts.length) {
    payee = suppliers[0];
    warnings.push('收款单位取自合同乙方，请按发票核对全称和维度表银行信息。');
  }
  const paymentDate = suggestPaymentDate(invoices, contracts.map(entry => entry.contract));
  const contract = summarizeContracts(contracts.map(entry => entry.contract || { rows: [] }));
  warnings.push(...contract.warnings);
  if (contract.contractAmount && Number.isSafeInteger(total) && contract.contractAmount !== formatCents(total)) {
    warnings.push(`合同金额 ${contract.contractAmount} 元与发票价税合计 ${formatCents(total)} 元不一致，请核对附件和本次付款金额。`);
  }
  return {
    ...group, files, grossCents: Number.isSafeInteger(total) ? total : null, seller, buyer, payee, warnings, contract, paymentDate,
  };
}
