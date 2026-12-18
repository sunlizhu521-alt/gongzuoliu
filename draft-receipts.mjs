import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const localReceipts = fileURLToPath(new URL('./local/draft-receipts/', import.meta.url));
const uncertain = { requestId: null, uncertain: true };

export class DraftNotAttemptedError extends Error {
  constructor(cause) {
    super('保存未获确认。程序未点击保存，请核对 OA 表单后重试。', { cause });
  }
}

export class DraftSaveUncertainError extends Error {
  constructor(cause) {
    super('保存回执未确认。请在 OA 草稿列表核对。程序已暂停自动重复保存这份合同。', { cause });
  }
}

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export function draftReceipts(directory = localReceipts) {
  async function receiptPath({ oaUrl, attachments, fields, selectionId }) {
    const hashes = (await Promise.all(attachments.map(hashFile))).sort();
    const identity = hashes.length ? ['attachments', hashes] : ['fields', Object.entries(fields).sort()];
    const scope = [new URL(oaUrl).origin, identity];
    if (selectionId !== undefined) scope.push(selectionId);
    const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
    return join(directory, `${key}.json`);
  }

  async function readReceipt(path) {
    const data = await readFile(path, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (data === null) return null;
    try {
      const { requestId } = JSON.parse(data);
      if (typeof requestId === 'string' && /^[1-9]\d*$/u.test(requestId)) return { requestId, uncertain: false };
    } catch {
      // A crash or a concurrent write can leave a partial receipt. Treat it as an attempted save.
    }
    return uncertain;
  }

  return {
    async find(input) {
      return readReceipt(await receiptPath(input));
    },
    async save(input, saveDraft) {
      const path = await receiptPath(input);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      try {
        await writeFile(path, JSON.stringify(uncertain), { flag: 'wx', mode: 0o600, flush: true });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        return { ...((await readReceipt(path)) ?? uncertain), existing: true };
      }

      let requestId;
      try {
        requestId = await saveDraft();
        if (typeof requestId !== 'string' || !/^[1-9]\d*$/u.test(requestId)) {
          throw new Error('OA 没有返回有效的草稿记录 ID');
        }
      } catch (error) {
        if (error instanceof DraftNotAttemptedError) {
          await rm(path, { force: true });
          throw error;
        }
        throw new DraftSaveUncertainError(error);
      }

      const saved = { requestId, uncertain: false };
      const staged = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(staged, JSON.stringify(saved), { flag: 'wx', mode: 0o600, flush: true });
        await rename(staged, path);
      } catch {
        // The OA receipt is valid. If writing it fails, the marker still blocks a second save.
        await rm(staged, { force: true }).catch(() => {});
      }
      return { ...saved, existing: false };
    },
  };
}
