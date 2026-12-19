import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { lookupBank } from './bank-reader.mjs';

const headers = ['收款银行', '收款银行名称', '供应商全称', '收款银行行号', '收款账号'];
const branch = '示例银行一支行';
const account = '0012345678901234567890';
const good = ['不可用的别名', branch, '测试(甲)', '001234567890', account];

// Minimal XML fragments for the reader. A second worksheet protects against reading by index.
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bank-reader-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'fixture.zip');
  async function set(rows, name = 'Dim-对公付款银行账号') {
    const xml = rows.map((row, r) => '<row>' + row.map((cell, c) => {
      if (cell == null) return '';
      const ref = String.fromCharCode(65 + c) + (r + 1);
      const body = typeof cell === 'string' ? 't="inlineStr"><is><t>' + cell + '</t></is>' : cell.xml;
      return '<c r="' + ref + '" ' + body + '</c>';
    }).join('') + '</row>').join('');
    await writeFile(path, zipSync({
      'xl/workbook.xml': strToU8('<workbook><sheet name="旧表" r:id="r1"/><sheet name="' + name + '" r:id="r8"/></workbook>'),
      'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/><Relationship Id="r8" Target="/xl/worksheets/sheet4.xml"/></Relationships>'),
      'xl/worksheets/sheet1.xml': strToU8('<worksheet/>'),
      'xl/worksheets/sheet4.xml': strToU8('<worksheet><sheetData>' + xml + '</sheetData></worksheet>'),
      'xl/sharedStrings.xml': strToU8('<sst><si><r><t>测试</t></r><r><t>（甲）</t></r><rPh><t>注音</t></rPh></si></sst>'),
    }));
  }
  return { path, set, read: (name = '测试(甲)') => lookupBank(name, path) };
}

test('looks up by normalized full name, keeps account text, deduplicates equivalent rows and reloads changes', async t => {
  const { read, set } = await fixture(t);
  await set([headers, [null, branch, { xml: 't="s"><v>0</v>' }, good[3], '００123 45678901234567890'], good]);
  assert.deepEqual(await read(' 测试（ 甲） '), {
    options: [{ bankName: branch, bankCode: good[3], bankAccount: account }], warnings: [],
  });
  for (const key of ['', '测试', '测试(乙)']) assert.equal((await read(key)).options.length, 0);
  await set([headers, good, [null, '示例银行二支行', good[2], null, '223456789012']]);
  const result = await read();
  assert.deepEqual(result.options.map(option => option.bankAccount), [account, '223456789012']);
  assert.match(result.warnings.join(''), /多组/);
});

test('同行号同账号的名称差异不要求重选，账号或行号不同仍分开', async t => {
  const { read, set } = await fixture(t);
  const row = [null, null, good[2], good[3], account];
  await set([headers, row]);
  assert.deepEqual(await read(), {
    options: [{ bankName: '', bankCode: good[3], bankAccount: account }], warnings: [],
  });
  const otherName = [null, '示例清算中心', good[2], good[3], account];
  await set([headers, good, otherName, row]);
  assert.deepEqual(await read(), {
    options: [{ bankName: branch, bankCode: good[3], bankAccount: account }], warnings: [],
  });
  await set([headers, good, [...otherName.slice(0, 4), '0001234'], [...row.slice(0, 3), '001234567891', account]]);
  const result = await read();
  assert.equal(result.options.length, 3);
  assert.match(result.warnings.join(''), /多组/);
});

test('只接受行号列的完整 12 位数字，不补零、不取公式缓存、不恢复数字账号', async t => {
  const { read, set } = await fixture(t);
  for (const [xml, expected] of [
    ['t="n"><v>123456789012</v>', '123456789012'], ['><v>123456789012</v>', '123456789012'],
    ['t="n"><v>12345678901</v>', ''], ['t="n"><v>1.23456789012E11</v>', ''],
    ['t="n"><v>000000000000</v>', ''], ['t="n"><f>A1</f><v>123456789012</v>', ''],
  ]) {
    await set([headers, [null, branch, good[2], { xml }, { xml }]]);
    const result = await read();
    assert.equal(result.options[0].bankCode, expected);
    assert.equal(result.options[0].bankAccount, '');
    assert.equal(result.warnings.some(w => w.includes('行号')), !expected);
  }
});

test('leaves missing fields blank and does not guess malformed or rounded identifiers', async t => {
  const { read, set } = await fixture(t);
  await set([headers, [good[0], null, good[2], '123', account]]);
  assert.deepEqual((await read()).options, [{ bankName: '', bankCode: '', bankAccount: account }]);
  const bad = [null, '0', '1.23E+18', '123-45', { xml: 't="n"><v>1234567890123450000</v>' },
    { xml: 't="str"><f>A1</f><v>0012345678</v>' }, { xml: 't="e"><v>#REF!</v>' }];
  for (const value of bad) {
    await set([headers, [null, branch, good[2], null, value]]);
    const result = await read();
    assert.deepEqual(result.options, [{ bankName: branch, bankCode: '', bankAccount: '' }]);
    assert.match(result.warnings.join(''), /收款账号/);
  }
});

test('handles missing files, broken archives, wrong worksheets and ambiguous columns without leaking data', async t => {
  const { path, read, set } = await fixture(t);
  async function check() {
    const result = await read();
    assert.deepEqual(result.options, []);
    assert.ok(result.warnings.length);
    assert.ok(!JSON.stringify(result).includes(path) && !JSON.stringify(result).includes(account));
  }
  await check();
  await writeFile(path, 'invalid');
  await check();
  await set([headers, good], '仅有旧表');
  await check();
  for (const rows of [[], [headers], [[...headers, '收款账号'], good], [[headers[0], null, ...headers.slice(2)], good]]) {
    await set(rows);
    await check();
  }
});
