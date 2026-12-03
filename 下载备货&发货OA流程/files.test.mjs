import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { downloadAttachment, saveFile } from './files.mjs';

test('writes a complete file once and preserves a same-name file with different bytes', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'oa-save-test-'));
  t.after(() => rm(folder, { recursive: true }));
  const files = ['甲', '乙'].map(value => Buffer.from(value));
  const results = await Promise.all(files.map(bytes => saveFile(folder, '模拟附件.xlsx', bytes)));
  assert.deepEqual(results.slice().sort(), ['conflict', 'saved']);
  const saved = files[results.indexOf('saved')];
  assert.equal(await saveFile(folder, '模拟附件.xlsx', saved), 'existing');
  assert.deepEqual(await readFile(join(folder, '模拟附件.xlsx')), saved);
  assert.deepEqual(await readdir(folder), ['模拟附件.xlsx']);
});

test('downloads an OA attachment from a preview popup in the same signed-in session', async t => {
  const original = Buffer.from([17, 0, 128, 255]);
  let received = 0;
  const server = createServer((request, response) => {
    if (request.url === '/weaver/weaver.file.FileDownload?download=1') {
      received++;
      if (!request.headers.cookie?.includes('fixture-login=yes')) {
        response.writeHead(200, { 'content-type': 'text/html' }).end('登录');
        return;
      }
      response.writeHead(200, {
        'content-disposition': 'attachment; filename="fixture.xlsx"',
        'content-type': 'application/octet-stream',
      }).end(original);
      return;
    }
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (request.url === '/preview') {
      response.end(`<button onclick="window.open('/weaver/weaver.file.FileDownload?download=1')">下 载</button>`);
      return;
    }
    response.setHeader('set-cookie', 'fixture-login=yes; Path=/');
    response.end(`<a href="/preview" target="_blank">模拟附件</a>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const attachment = { locator: page.getByRole('link', { name: '模拟附件' }) };
  assert.deepEqual(await downloadAttachment(page, attachment), original);
  assert.equal(received, 1);
  assert.deepEqual(context.pages(), [page]);
  await context.clearCookies();
  await assert.rejects(downloadAttachment(page, attachment), /没有返回可保存的附件/);
  assert.equal(received, 2);
});
