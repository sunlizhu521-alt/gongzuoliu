import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchOaBrowser } from './oa-browser.mjs';

test('restores the OA browser session after closing and reopening the app', async () => {
  const profileRoot = await mkdtemp(join(tmpdir(), 'oa-browser-test-'));
  const server = createServer((request, response) => {
    if (request.url === '/signin') {
      response.setHeader('Set-Cookie', 'mock_oa_session=signed-in; Path=/; HttpOnly; SameSite=Lax');
      return response.end('Signed in');
    }
    const authenticated = request.headers.cookie?.split(/;\s*/).includes('mock_oa_session=signed-in');
    response.end(authenticated ? 'OA is available' : 'Sign in required');
  });
  let context;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;

    context = await launchOaBrowser({ profileRoot, headless: true });
    const page = await context.newPage();
    await page.goto(`${origin}/signin`);
    await page.goto(origin);
    assert.equal(await page.locator('body').innerText(), 'OA is available');
    await page.goto('about:blank');
    await context.close();

    context = await launchOaBrowser({ profileRoot, headless: true });
    const restarted = await context.newPage();
    await restarted.goto(origin);
    assert.equal(await restarted.locator('body').innerText(), 'OA is available');
  } finally {
    await context?.close();
    await new Promise(resolve => server.close(resolve));
    await rm(profileRoot, { recursive: true, force: true });
  }
});
