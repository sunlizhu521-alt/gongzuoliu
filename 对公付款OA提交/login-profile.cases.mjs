import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openPaymentContext } from './payment-assistant.mjs';

async function temporaryRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'oa-payment-profile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('独立付款窗口复用专用目录，允许浏览器原生密码管理，不主动恢复旧表单', async t => {
  const profileRoot = await temporaryRoot(t);
  const launch = async (path, options) => ({ path, options });
  const first = await openPaymentContext({ profileRoot, launch });
  assert.deepEqual(await openPaymentContext({ profileRoot, launch }), first);
  assert.equal(first.path, join(profileRoot, 'chrome'));
  if (process.platform !== 'win32') assert.equal((await stat(first.path)).mode & 0o077, 0);
  assert.equal(first.options.channel, 'chrome');
  assert.ok(!first.options.args?.includes('--restore-last-session'));
  for (const arg of ['--use-mock-keychain', '--password-store=basic', '--enable-automation']) {
    assert.ok(first.options.ignoreDefaultArgs.includes(arg));
  }
});

test('付款配置被占用时不新开其他浏览器，只有缺失浏览器时切换到独立的备用目录', async t => {
  const profileRoot = await temporaryRoot(t);
  let attempts = 0;
  await assert.rejects(openPaymentContext({ profileRoot, launch: async () => {
    attempts++;
    throw new Error('Failed to create a ProcessSingleton');
  } }), /原窗口继续/);
  assert.equal(attempts, 1);
  const backup = await openPaymentContext({ profileRoot, launch: async (path, { channel }) => {
    if (channel === 'chrome') throw new Error('Chromium distribution chrome is not found');
    return path;
  } });
  assert.equal(backup, join(profileRoot, 'msedge'));
});

test('配置路径为链接时不打开浏览器', { skip: process.platform === 'win32' }, async t => {
  const profileRoot = await temporaryRoot(t);
  await symlink(profileRoot, join(profileRoot, 'chrome'));
  await assert.rejects(openPaymentContext({ profileRoot, launch: () => assert.fail() }), /不能使用共享目录或链接/);
});
