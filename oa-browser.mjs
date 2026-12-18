import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

function userProfileRoot() {
  const home = homedir();
  const application = 'OA Contract Review';
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', application);
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), application);
  return join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), application);
}

export async function launchOaBrowser({ profileRoot = userProfileRoot(), headless = false } = {}) {
  const options = {
    headless,
    viewport: null,
    args: ['--restore-last-session', '--app=about:blank'],
    ignoreDefaultArgs: ['--use-mock-keychain', '--password-store=basic'],
  };
  async function launch(channel) {
    const profile = join(profileRoot, channel ?? 'chromium');
    await mkdir(profile, { recursive: true, mode: 0o700 });
    try {
      const context = await chromium.launchPersistentContext(profile, { ...options, channel });
      // Keep the profile's login cookies while discarding its unopened, restored pages.
      const initialPages = context.pages();
      const blank = initialPages.find(page => page.url() === 'about:blank') ?? await context.newPage();
      await Promise.all(initialPages.filter(page => page !== blank).map(page => page.close()));
      return context;
    } catch (error) {
      if (/ProcessSingleton|SingletonLock|opening in existing browser session|(?:profile|user data directory).*(?:in use|locked)/i.test(error.message)) {
        throw new Error('合同评审窗口已打开，请回到原窗口继续处理。', { cause: error });
      }
      if (!/executable doesn't exist|distribution .* is not found/i.test(error.message)) throw error;
      return null;
    }
  }

  for (const channel of ['chrome', 'msedge', undefined]) {
    const context = await launch(channel);
    if (context) return context;
  }
  console.log('首次启动，正在安装工作流浏览器。');
  const cli = join(dirname(fileURLToPath(import.meta.resolve('playwright'))), 'cli.js');
  const installer = spawn(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit' });
  const [code] = await once(installer, 'exit');
  if (code !== 0) throw new Error('浏览器安装未完成。请检查网络，或安装 Chrome、Edge 后重试。');
  const context = await launch();
  if (!context) throw new Error('未找到工作流浏览器，请重新安装 Chrome、Edge 或 Chromium。');
  return context;
}
