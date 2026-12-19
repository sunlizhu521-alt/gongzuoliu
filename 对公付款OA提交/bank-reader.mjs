import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { SaxesParser } from 'saxes';

const defaultPath = join(homedir(), 'Desktop', '勿删文件', 'BI文件', '维度表', '2026年维度表', 'Dim-对公付款银行账号及账期.xlsx');
const sheetName = 'Dim-对公付款银行账号';
const compact = value => value.replace(/[\uff01-\uffef]+/gu, s => s.normalize('NFKC')).replace(/[\s\u200b\ufeff]+/gu, '');
const missing = message => ({ options: [], warnings: [message] });

function parseXml(bytes, open, close, text) {
  if (!bytes) throw new Error('缺少工作簿组件');
  const parser = new SaxesParser();
  const local = name => name.slice(name.lastIndexOf(':') + 1);
  parser.on('doctype', () => { throw new Error('不支持此 XML 格式'); });
  parser.on('opentag', tag => open(local(tag.name), tag.attributes));
  if (close) parser.on('closetag', tag => close(local(tag.name)));
  if (text) {
    parser.on('text', text);
    parser.on('cdata', text);
  }
  parser.write(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).close();
}

function bankSheet(bytes) {
  const maxBytes = 16 * 1024 * 1024;
  let size = 0;
  const files = unzipSync(bytes, { filter(entry) {
    if (!/^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/.test(entry.name)) return false;
    size += entry.originalSize;
    if (size > maxBytes) throw new Error('维度表过大');
    return true;
  } });
  const ids = [], targets = [];
  parseXml(files['xl/workbook.xml'], (tag, attrs) => {
    if (tag === 'sheet' && attrs.name === sheetName) ids.push(attrs['r:id']);
  });
  if (ids.length !== 1 || !ids[0]) return null;
  parseXml(files['xl/_rels/workbook.xml.rels'], (tag, attrs) => {
    if (tag === 'Relationship' && attrs.Id === ids[0] && attrs.TargetMode !== 'External') {
      targets.push(attrs.Target.replace(/^\/xl\//, ''));
    }
  });
  if (targets.length !== 1 || !/^worksheets\/sheet\d+\.xml$/.test(targets[0])) return null;

  // Both shared text and inline text may contain rich runs and phonetic annotations.
  const strings = [], rows = [];
  let row, column, type, formula, phonetic, capture, value;
  function open(tag, attrs) {
    if (tag === 'row') row = new Map();
    if (tag === 'si' || tag === 'c') value = '';
    if (tag === 'c') {
      column = attrs.r?.match(/^([A-Z]{1,3})\d+$/)?.[1];
      if (!row || !column || row.has(column)) throw new Error('单元格列位置无效');
      type = attrs.t;
      formula = false;
    }
    if (tag === 'f') formula = true;
    if (tag === 'rPh') phonetic = true;
    if (tag === 'v' || tag === 't') capture = !phonetic;
  }
  function close(tag) {
    if (tag === 'v' || tag === 't') capture = false;
    if (tag === 'rPh') phonetic = false;
    if (tag === 'si') strings.push(value.trim());
    if (tag === 'c') {
      const raw = value.trim();
      // Never trust a cached formula result or reconstruct an account from an Excel number.
      let text = '';
      if (!formula && type === 's' && /^\d+$/.test(raw)) text = strings[raw] ?? '';
      if (!formula && (type === 'inlineStr' || type === 'str')) text = raw;
      // Only the routing number may be numeric. Never pad, round or recover long accounts.
      if (!formula && (!type || type === 'n') && /^\d{12}$/.test(raw) &&
          compact(rows[0]?.get(column) || '') === '收款银行行号') text = raw;
      row.set(column, text);
    }
    if (tag === 'row') {
      if ([...row.values()].some(Boolean)) rows.push(row);
      row = null;
    }
  }
  const append = chunk => { if (capture) value += chunk; };
  if (files['xl/sharedStrings.xml']) parseXml(files['xl/sharedStrings.xml'], open, close, append);
  parseXml(files['xl/' + targets[0]], open, close, append);
  return rows;
}

export async function lookupBank(payee, path = defaultPath) {
  const name = typeof payee === 'string' ? compact(payee) : '';
  if (!name) return missing('请先填写收款单位全称。');
  let rows;
  try {
    rows = bankSheet(await readFile(path));
  } catch (error) {
    return missing(error.code === 'ENOENT' ? '未找到「Dim-对公付款银行账号及账期.xlsx」，请手工核对银行和账号。'
      : '无法读取银行维度表，请检查文件是否完整、可读且未加密，或手工核对银行和账号。');
  }
  if (!rows) return missing('银行维度表缺少指定工作表「' + sheetName + '」。');
  const header = rows.shift();
  if (!header) return missing('银行维度表为空，请手工核对银行和账号。');
  const fields = ['供应商全称', '收款银行名称', '收款账号', '收款银行行号'];
  const columns = new Map();
  for (const [column, value] of header) {
    const field = compact(value);
    if (!fields.includes(field)) continue;
    if (columns.has(field)) return missing('银行维度表表头重复，请检查「' + field + '」。');
    columns.set(field, column);
  }
  for (const field of fields.slice(0, 3)) {
    if (!columns.has(field)) return missing('银行维度表缺少「' + field + '」列，请手工核对。');
  }

  const matches = new Map();
  for (const row of rows) {
    const read = field => row.get(columns.get(field)) || '';
    if (compact(read('供应商全称')) !== name) continue;
    const bank = read('收款银行名称');
    const account = compact(read('收款账号'));
    const code = compact(read('收款银行行号'));
    const bankName = /[\p{L}]/u.test(bank) && !/^(?:无|待定|暂无|待补充|N\/A|null)$/i.test(bank) ? bank : '';
    const bankAccount = /^\d+$/.test(account) && /[1-9]/.test(account) ? account : '';
    const bankCode = /^\d{12}$/.test(code) && /[1-9]/.test(code) ? code : '';
    // With a verified code and account, different labels describe the same payment choice.
    const key = JSON.stringify([bankCode && bankAccount ? '' : compact(bankName), bankAccount, bankCode]);
    if (!matches.has(key)) matches.set(key, { bankName, bankAccount, bankCode });
  }
  if (!matches.size) return missing('维度表未精确匹配收款单位全称，请核对名称或手工填写银行和账号。');
  const options = [...matches.values()];
  const warnings = [];
  if (options.length > 1) warnings.push('收款单位对应多组银行信息，请选择并核对本次收款账号。');
  if (options.some(option => !option.bankName && !option.bankCode)) warnings.push('收款银行名称和有效行号均缺失，请核对补全。');
  if (options.some(option => !option.bankAccount)) warnings.push('收款账号缺失或无法确认完整数字，请按原始账号核对补全。');
  if (options.some(option => !option.bankCode)) warnings.push('收款银行行号为空或不是有效的 12 位数字，请核对维度表。');
  return { options, warnings };
}
