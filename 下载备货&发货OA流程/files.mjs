import { link, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const FILE_DOWNLOAD = '/weaver/weaver.file.filedownload';
const BROWSER_TIMEOUT = 15_000;

export async function downloadAttachment(page, attachment) {
  const context = page.context();
  const origin = new URL(page.url()).origin;
  const initialPages = new Set(context.pages());
  const { promise, resolve, reject } = Promise.withResolvers();
  let preview;
  const downloadUrl = url => url.origin === origin && url.pathname.toLowerCase() === FILE_DOWNLOAD
    && url.searchParams.get('download') === '1';

  // OA 的预览页会另开下载标签，用同一会话接收这次请求，避免浏览器自行保存一份。
  const receive = async route => {
    let response;
    let bytes;
    let failure;
    try {
      if (route.request().method() !== 'GET') throw new Error('预期 GET 附件请求。');
      response = await route.fetch({ maxRedirects: 0, timeout: BROWSER_TIMEOUT });
      const headers = response.headers();
      const disposition = headers['content-disposition'] ?? '';
      const contentType = headers['content-type'] ?? '';
      const identifiesFile = /\battachment\b|\bfilename\*?\s*=/i.test(disposition)
        || /^application\/octet-stream\b/i.test(contentType);
      if (response.ok() && identifiesFile) {
        bytes = await response.body();
      }
      if (!bytes?.length) failure = new Error(`OA 没有返回可保存的附件（HTTP ${response.status()}）。`);
    } catch {
      failure = new Error('OA 附件传输失败。');
    } finally {
      await route.abort().catch(() => {});
      await response?.dispose().catch(() => {});
    }
    if (failure) reject(failure);
    else resolve(bytes);
  };

  await context.route(downloadUrl, receive, { times: 1 });
  const timer = setTimeout(() => reject(new Error('未收到 OA 附件下载请求。')), BROWSER_TIMEOUT * 2);
  const previewAction = page.waitForEvent('popup', { timeout: BROWSER_TIMEOUT }).then(async popup => {
    preview = popup;
    await preview.waitForURL(url => url.origin === origin, { timeout: BROWSER_TIMEOUT });
    await preview.getByRole('button', { name: /^下\s*载$/ }).click({ timeout: BROWSER_TIMEOUT });
  });
  const open = attachment.locator.click({ timeout: BROWSER_TIMEOUT });
  try {
    return await Promise.race([promise, Promise.all([open, previewAction]).then(() => promise)]);
  } finally {
    clearTimeout(timer);
    await context.unroute(downloadUrl, receive);
    for (const popup of context.pages().filter(candidate => !initialPages.has(candidate)).reverse()) {
      if (popup === preview || (preview && await popup.opener() === preview)) await popup.close().catch(() => {});
    }
  }
}

export async function saveFile(directory, name, bytes) {
  await mkdir(directory, { recursive: true });
  const destination = join(directory, name);
  const staging = await mkdtemp(join(directory, '.oa-download-'));
  const temporaryFile = join(staging, 'download');
  try {
    await writeFile(temporaryFile, bytes);
    try {
      await link(temporaryFile, destination);
      return 'saved';
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!(await lstat(destination)).isFile()) return 'conflict';
      const existing = await readFile(destination);
      return existing.equals(bytes) ? 'existing' : 'conflict';
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
