import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { SaxesParser } from 'saxes';

// The OA export repeats several labels. Bind the first invoice detail block
// to its checked headers, never to the first occurrence of a label.
const headings = {
  A: '流程编号', B: '申请人', D: '业务所属公司', O: '收款单位', T: '工作流', W: '流程状态', AP: '费用类型',
  BX: '站点', BY: '品牌名称', BZ: '店铺名称', CA: '产品线', CB: '业务费用部门', CC: '费用科目', CN: '费用承担部门',
};
const manual = (reason, count = 0) => ({ values: null, reason: reason + '，请在 OA 手填费用归属。', count });

async function latest(root) {
  const entries = await readdir(root, { withFileTypes: true });
  const files = [];
  const collect = (folder, entries) => {
    for (const entry of entries) {
      const stamp = /^MDST-对公付款-(\d{14})\.xlsx$/u.exec(entry.name)?.[1];
      if (!entry.isFile() || !stamp) continue;
      const iso = stamp.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/, '$1-$2-$3T$4:$5:$6.000Z');
      const date = new Date(iso);
      if (Number.isFinite(+date) && date.toISOString() === iso) files.push({ stamp, path: join(folder, entry.name) });
    }
  };
  collect(root, entries);
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.includes('整理')) continue;
    const folder = join(root, entry.name);
    collect(folder, await readdir(folder, { withFileTypes: true }));
  }
  files.sort((a, b) => b.stamp.localeCompare(a.stamp));
  return files;
}

function xml(data, open, close, text) {
  if (!data) throw new Error('缺少组件');
  const parser = new SaxesParser();
  const local = name => name.slice(name.lastIndexOf(':') + 1);
  parser.on('doctype', () => { throw new Error('不支持文档类型声明'); });
  parser.on('opentag', tag => open(local(tag.name), tag.attributes));
  if (close) parser.on('closetag', tag => close(local(tag.name)));
  if (text) {
    parser.on('text', text);
    parser.on('cdata', text);
  }
  parser.write(new TextDecoder('utf-8', { fatal: true }).decode(data)).close();
}

function readRows(bytes, onRow) {
  let size = 0;
  const files = unzipSync(bytes, { filter(entry) {
    if (!/^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/.test(entry.name)) return false;
    size += entry.originalSize;
    if (size > 96 * 1024 * 1024) throw new Error('导出表过大');
    return true;
  } });
  const ids = [], sheets = [];
  xml(files['xl/workbook.xml'], (tag, attrs) => {
    if (tag === 'sheet' && attrs.name === 'Sheet0') ids.push(attrs['r:id']);
  });
  xml(files['xl/_rels/workbook.xml.rels'], (tag, attrs) => {
    if (tag === 'Relationship' && attrs.Id === ids[0] && attrs.TargetMode !== 'External') sheets.push(attrs.Target.replace(/^\/xl\//, ''));
  });
  if (ids.length !== 1 || !ids[0] || sheets.length !== 1 || !/^worksheets\/sheet\d+\.xml$/.test(sheets[0])) throw new Error('无法确认 Sheet0');
  const strings = [];
  let row, column, type, capture, phonetic, value;
  function open(tag, attrs) {
    if (tag === 'row') row = Object.create(null);
    if (tag === 'c') {
      const letter = attrs.r?.match(/^([A-Z]{1,3})\d+$/)?.[1];
      if (!letter) throw new Error('缺少列号');
      column = Object.hasOwn(headings, letter) ? letter : null;
      if (!column) return;
      if (Object.hasOwn(row, column)) throw new Error('重复列号');
      type = attrs.t;
      value = '';
    }
    if (tag === 'si') value = '';
    if (tag === 'f' && column) throw new Error('无法核对公式结果');
    if (tag === 'rPh') phonetic = true;
    if (tag === 'v' || tag === 't') capture = !phonetic && (!row || column);
  }
  function close(tag) {
    if (tag === 'v' || tag === 't') capture = false;
    if (tag === 'rPh') phonetic = false;
    if (tag === 'si') strings.push(value.trim());
    if (tag === 'c' && column) {
      const raw = value.trim();
      if (raw && !['inlineStr', 'str', 's'].includes(type)) throw new Error('无法确认文本单元格');
      if (type === 's' && (!/^\d+$/.test(raw) || strings[raw] === undefined)) throw new Error('无效共享字符串');
      row[column] = type === 's' ? strings[raw] : raw;
      column = null;
    }
    if (tag === 'row') {
      onRow(row);
      row = null;
    }
  }
  const append = chunk => { if (capture) value += chunk; };
  if (files['xl/sharedStrings.xml']) xml(files['xl/sharedStrings.xml'], open, close, append);
  xml(files['xl/' + sheets[0]], open, close, append);
}

export async function lookupExpense({ payee, company, applicant }, root = join(homedir(), 'Desktop', '资金台账')) {
  if (![payee, company, applicant].every(v => typeof v === 'string' && v.trim())) return manual('无法核对申请人、业务所属公司或收款单位');
  const rows = [];
  let headerSeen = false;
  try {
    const [file, second] = await latest(root);
    if (!file) return manual('未找到对公付款导出表');
    if (file.stamp === second?.stamp) return manual('同一时间有多份最新对公付款导出表');
    readRows(await readFile(file.path), row => {
      if (!headerSeen) {
        if (Object.entries(headings).some(([key, name]) => row[key] !== name)) throw new Error('表头变化');
        headerSeen = true;
        return;
      }
      if (row.B !== applicant.trim() || row.D !== company.trim() ||
          row.T !== '对公付款申请流程' || row.W !== '归档' || row.AP !== '货品采购付款') return;
      const profile = {
        department: row.CB, site: row.BX, brand: row.BY, shop: row.BZ,
        productLine: row.CA, costDepartment: row.CN,
      };
      if (!row.CC && !Object.values(profile).some(Boolean)) return;
      rows.push({ flow: row.A, supplier: row.O, profile, subject: row.CC });
    });
  } catch {
    return manual('无法读取或核验最新对公付款导出表');
  }
  const own = rows.filter(row => row.supplier === payee.trim());
  const source = own.length ? own : rows;
  const count = new Set(source.map(row => row.flow)).size;
  const valid = v => v && v.length <= 120 && !/[\r\n]/.test(v);
  if (!source.length || source.some(row => !row.flow || !row.supplier || !Object.values(row.profile).every(valid))) {
    return manual('缺少可核验的同类归档单或费用明细不完整', count);
  }
  if (!own.length && (count < 2 || new Set(source.map(row => row.supplier)).size < 2)) {
    return manual('没有本供应商历史，其他供应商的归档样本不足', count);
  }
  if (new Set(source.map(row => JSON.stringify(row.profile))).size !== 1) {
    return manual('同类归档单的部门、站点、品牌、店铺或产品线不一致', count);
  }
  const values = { ...source[0].profile };
  // Never transfer another supplier's exceptional subject to a new payee.
  const subjects = new Set(own.map(row => row.subject).filter(Boolean));
  const [subject] = subjects;
  if (subjects.size > 1 || (subject && !valid(subject))) {
    return { values, count, reason: '该收款单位的历史费用科目有冲突或格式异常，请在 OA 核对并填写费用科目。' };
  }
  values.subject = subject || '材料采购';
  return { values, count, reason: subject ? '沿用收款单位的归档费用科目' : '使用货品采购付款默认科目' };
}
