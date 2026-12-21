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

const compact = text => String(text ?? '').normalize('NFKC').replace(/\s+/gu, '');

function consensus(invoices, field) {
  const values = invoices.map(invoice => invoice?.[field]).filter(Boolean);
  return new Set(values.map(compact)).size === 1 ? values[0] : '';
}

// The invoice identifies the payee. Only accept accounts from that payee's
// dimension rows, using the contract as independent evidence, never as a bank source.
export function reconcileBank(payee, invoices, contracts, options) {
  const stop = error => ({ options: [], error });
  const seller = consensus(invoices, 'seller');
  if (invoices.some(i => i?.sellerConflict || (i?.seller && !seller))) {
    return stop('发票销售方不一致，请按销售方分单。');
  }
  if (seller && compact(seller) !== compact(payee)) return stop('收款单位必须与发票销售方一致。');
  const conflict = seller && contracts.some(c => c?.supplierConflict || (c?.supplier && compact(c.supplier) !== compact(seller)));
  const issue = contracts.find(c => c?.bankAccountIssue)?.bankAccountIssue;
  if (issue) return stop(issue);
  const accounts = new Set(contracts.map(c => c?.bankAccount).filter(Boolean));
  if (accounts.size > 1) return stop('多份合同收款账号不一致，请分单核对。');
  if (!accounts.size) {
    if (conflict) return stop('合同供应方与发票销售方不同，未识别到合同收款账号，无法交叉核对。');
    return { options, note: contracts.length ? '未读到合同收款账号，请按原件核对。' : '' };
  }
  if (contracts.some(c => !c?.bankAccount)) return stop('部分合同缺少可核验的收款账号，请核对原件。');
  const [account] = accounts;
  const sameAccount = options.filter(row => row.bankAccount === account);
  if (!sameAccount.length) return stop('合同收款账号与该收款单位的银行维度表未匹配，请核对合同和维度表。');
  const matched = sameAccount.filter(row => row.bankName || /^\d{12}$/.test(row.bankCode) && /[1-9]/.test(row.bankCode));
  if (!matched.length) return stop('账号一致，请先在银行维度表补全银行名称或有效行号，再点击「重新匹配」。');
  return { options: matched, account, note: '合同收款账号与银行维度表逐位一致。' };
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

function distinctContracts(contracts) {
  const warnings = [];
  const unique = new Map();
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
  return { items: [...unique.values()], keys: [...unique.keys()], conflict, warnings };
}

export function summarizeContracts(contracts) {
  const { items, keys, conflict, warnings } = distinctContracts(contracts);
  const result = { order: '', contractAmount: '', notes: '', prepayment: '', warnings };
  if (!contracts.length) return result;
  const numbered = keys.every(key => typeof key === 'string');
  if (numbered) result.order = keys.join('/');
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

// Internal purchasing labels alone cannot bind an AP document to a supplier.
// Compare every line including repetitions, independently of print order.
function materialKeys(rows, total) {
  if (!rows?.length || rows.reduce((sum, row) => sum + row.amountCents, 0) !== total) return null;
  const keys = [];
  for (const row of rows) {
    const code = compact(row.code);
    const quantity = String(row.quantity ?? '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
    if (!code || code === '/' || !/^\d+(\.\d+)?$/.test(quantity) || !/[1-9]/.test(quantity) ||
        !Number.isSafeInteger(row.amountCents) || row.amountCents < 0) return null;
    keys.push(JSON.stringify([code, quantity, row.amountCents]));
  }
  return keys.sort();
}

// Only source verified header numbers from this batch. Never infer an invoice
// allocation from the amount or order of several different invoices.
export function matchPayables(batches, invoices, payee, contracts = [], verifiedAccount = '') {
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
  const internal = docs.every(doc => compact(doc.supplier) === '试制中心网购');
  if (!compact(payee) || (!internal && docs.some(doc => compact(doc.supplier) !== compact(payee)))) {
    return manual('应付单供应商和收款单位未能匹配。');
  }
  // A header can have several IDs sharing one total. Count identical groups once,
  // but never guess an allocation when different groups overlap.
  const unique = new Map();
  let groupedCount = 0;
  for (const doc of docs) {
    const key = doc.ids.sort().join('/');
    const prior = unique.get(key);
    if (prior) {
      if (prior.grossCents !== doc.grossCents) return manual('同一应付单号的价税合计不一致，请核对原件。');
      if (internal && JSON.stringify(materialKeys(prior.rows, prior.grossCents)) !== JSON.stringify(materialKeys(doc.rows, doc.grossCents))) {
        return manual('同一应付单号的明细不一致，请核对原件。');
      }
      continue;
    }
    groupedCount += doc.ids.length;
    unique.set(key, doc);
  }
  if (groupedCount !== numbers.length) return manual('应付单合并金额涉及部分重叠编号，无法拆分，请核对原件。');
  if (invoices.length !== 1) return manual('多张发票需逐行确认应付单归属，请按所列编号在 OA 分配。');
  const invoice = invoices[0];
  const originals = [...unique.values()];
  const total = originals.reduce((sum, doc) => sum + doc.grossCents, 0);
  if (!invoice?.number || compact(invoice.seller) !== compact(payee) || !Number.isSafeInteger(total) ||
      docs.some(doc => !Number.isSafeInteger(doc.grossCents) || doc.grossCents <= 0) || total !== invoice.grossCents) {
    return manual('请核对应付单价税合计、发票金额和销方，暂不回填。');
  }
  if (internal) {
    if (!verifiedAccount || !contracts.length || contracts.some(c => c?.bankAccount !== verifiedAccount)) {
      return manual('应付单供应商为试制中心网购，需先核对合同收款账号和银行维度表。');
    }
    const { items, conflict } = distinctContracts(contracts);
    const actual = originals.map(doc => materialKeys(doc.rows, doc.grossCents));
    const expected = items.map(c => materialKeys(c.rows, c.totalCents));
    if (conflict || items.reduce((sum, c) => sum + c.totalCents, 0) !== total ||
        actual.includes(null) || expected.includes(null) ||
        JSON.stringify(actual.flat().sort()) !== JSON.stringify(expected.flat().sort())) {
      return manual('试制中心网购应付单与合同的物料编码、数量或金额未能逐行核对，请人工确认单号。');
    }
    return { number: display, display, reason: '应付单为试制中心网购，合同账号、物料明细及发票金额已核对，将填入单据编号。' };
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
  const seller = invoices.some(i => i?.sellerConflict) ? '' : consensus(invoices, 'seller');
  const buyer = consensus(invoices, 'buyer');
  const hasSeller = invoices.some(i => i?.seller || i?.sellerConflict);
  if (hasSeller && !seller) warnings.push('发票销方不一致，请按收款单位分别准备。');
  if (invoices.some(invoice => invoice?.buyer) && !buyer) warnings.push('发票购方不一致，请核对业务所属公司。');
  const contracts = files.filter(entry => entry.kind === 'contract' && !entry.duplicateOf);
  const suppliers = contracts.map(entry => entry.contract?.supplier).filter(Boolean);
  const partyNames = new Set([...suppliers, seller].filter(Boolean).map(compact));
  let payee = seller || '';
  if (partyNames.size > 1 || contracts.some(entry => entry.contract?.supplierConflict)) {
    warnings.push(seller ? '合同识别的供应方与发票不同，收款单位取发票销售方，请核对合同收款账号。'
      : '合同供应方全称存在冲突，请核对原件。');
  } else if (!hasSeller && suppliers.length && suppliers.length === contracts.length) {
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
