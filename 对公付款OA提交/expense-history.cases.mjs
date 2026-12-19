import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { lookupExpense } from './expense-history.mjs';

const keys = { payee: '样本商户', company: '样本公司', applicant: '示例甲' };
const headers = {
  A: '流程编号', B: '申请人', D: '业务所属公司', O: '收款单位', T: '工作流', W: '流程状态',
  AP: '费用类型', BB: '费用类型', AU: '站点', BX: '站点', BY: '品牌名称', BZ: '店铺名称',
  CA: '产品线', CB: '业务费用部门', CC: '费用科目', CL: '应付单单号', CN: '费用承担部门', DD: '费用科目',
};
const main = {
  B: keys.applicant, D: keys.company, O: keys.payee, T: '对公付款申请流程',
  W: '归档', AP: '货品采购付款', AU: '错误站点', CL: '不应使用', DD: '错误科目',
};
const first = { ...main, A: 'S-1', BX: 'A', BY: 'B', BZ: 'C', CA: 'D', CB: 'E', CC: 'F', CN: 'G' };
const second = { ...first, A: 'S-2' };
const expected = { department: 'E', site: 'A', brand: 'B', shop: 'C', productLine: 'D', subject: 'F', costDepartment: 'G' };
const name = 'MDST-对公付款-20260401010101.xlsx';

// A minimal in-memory archive of only the relevant OA XML fragments.
function sample(rows, heading = headers) {
  const body = [heading, ...rows].map((row, i) => '<row>' +
    Object.entries(row).map(([col, value]) => value === keys.applicant
      ? `<c r="${col}${i + 1}" t="s"><v>0</v></c>`
      : `<c r="${col}${i + 1}" t="inlineStr"><is><t>${value}</t></is></c>`
    ).join('') + '</row>').join('');
  return zipSync({
    'xl/workbook.xml': strToU8('<workbook><sheet name="Sheet0" r:id="r3"/></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="r3" Target="worksheets/sheet3.xml"/></Relationships>'),
    'xl/worksheets/sheet3.xml': strToU8('<worksheet><sheetData>' + body + '</sheetData></worksheet>'),
    'xl/sharedStrings.xml': strToU8('<sst><si><t>' + keys.applicant + '</t></si></sst>'),
  });
}

async function folder(t) {
  const root = await mkdtemp(join(tmpdir(), 'expense-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('同供应商归档明细优先，重复行只算一笔，忽略未归档及其他申请人、公司和类型', async t => {
  const root = await folder(t);
  const put = rows => writeFile(join(root, name), sample(rows));
  await put([first, first, { ...main, A: 'S-2' }]);
  const single = await lookupExpense(keys, root);
  assert.deepEqual(single.values, expected);
  assert.equal(single.count, 1);
  const others = [{ W: '审批中' }, { D: '样本公司分公司' }, { B: '示例乙' }, { O: '样本商户甲' },
    { T: '其他流程' }, { AP: '服务付款', BB: '货品采购付款' }];
  await put([first, { ...main, A: 'S-2' }, second, ...others.map(patch => ({ ...first, A: 'S-3', CC: '不同', ...patch }))]);
  const result = await lookupExpense(keys, root);
  assert.equal(result.count, 2);
  assert.deepEqual(result.values, expected);
  assert.equal((await lookupExpense({ ...keys, applicant: '' }, root)).values, null);
});

test('新供应商只参考同人同公司多家供应商的一致归档明细，不跨申请人和公司取值', async t => {
  const root = await folder(t);
  const put = rows => writeFile(join(root, name), sample(rows));
  const a = { ...first, O: '历史甲' }, b = { ...second, O: '历史乙' };
  for (const patch of [{ B: '其他人' }, { D: '其他公司' }, { O: a.O }, { W: '未归档' },
    { AP: '其他费用' }, { T: '其他流程' }, { A: a.A }, { O: '' }, { CA: '' }, { CN: '不同部门' }]) {
    await put([a, { ...b, ...patch }]);
    assert.equal((await lookupExpense(keys, root)).values, null);
  }
  await put([a, a, { ...b, CC: '预付账款_商品采购' }, { ...b, A: 'S-3', CB: '不采用', W: '未归档' }]);
  const result = await lookupExpense(keys, root);
  assert.deepEqual(result.values, { ...expected, subject: '材料采购' });
  assert.equal(result.count, 2);
  assert.equal((await lookupExpense({ ...keys, payee: b.O }, root)).values.subject, '预付账款_商品采购');
  await put([{ ...first, CC: '' }, b]);
  assert.equal((await lookupExpense(keys, root)).values.subject, '材料采购');
});

test('本供应商科目冲突或异常时只取一致的六项，不拿其他供应商的科目补齐', async t => {
  const root = await folder(t);
  const { subject, ...six } = expected;
  for (const CC of ['另一科目', '材料采购', '科目'.repeat(65)]) {
    await writeFile(join(root, name), sample([first, { ...second, CC }, { ...first, A: 'S-3', O: '其他供应商' }]));
    const result = await lookupExpense(keys, root);
    assert.deepEqual(result.values, six);
    assert.match(result.reason, /费用科目/);
  }
});

test('conflicting or partially filled departments, missing identifiers and shifted headers never return defaults', async t => {
  const root = await folder(t);
  for (const patch of [{ CB: '另一部门' }, { CN: '' }, { A: '' }]) {
    await writeFile(join(root, name), sample([first, second, { ...first, A: 'S-3', ...patch }]));
    assert.equal((await lookupExpense(keys, root)).values, null);
  }
  await writeFile(join(root, name), sample([first, second], { ...headers, CN: '其他列' }));
  assert.equal((await lookupExpense(keys, root)).values, null);
});

test('uses the unique most recent export, never falls back to stale data on ambiguity or parse failure', async t => {
  const root = await folder(t);
  assert.equal((await lookupExpense(keys, root)).values, null);
  const nested = join(root, '4月整理');
  await mkdir(nested);
  await writeFile(join(root, name.replace('0401', '0301')), sample([first]));
  await writeFile(join(nested, name), sample([first, second]));
  assert.deepEqual((await lookupExpense(keys, root)).values, expected);
  await writeFile(join(root, name), sample([first, second]));
  assert.match((await lookupExpense(keys, root)).reason, /多份/);
  await writeFile(join(root, name.replace('0401', '0501')), 'bad archive');
  assert.match((await lookupExpense(keys, root)).reason, /核验/);
});
