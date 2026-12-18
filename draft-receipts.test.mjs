import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { draftReceipts, DraftNotAttemptedError, DraftSaveUncertainError } from './draft-receipts.mjs';

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'oa-draft-receipt-test-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const original = join(directory, '模拟合同.xlsx');
  const renamed = join(directory, '重命名的合同.xlsx');
  const another = join(directory, '另一份合同.xlsx');
  await Promise.all([writeFile(original, 'mock source'), writeFile(renamed, 'mock source'), writeFile(another, 'another source')]);
  const input = { oaUrl: 'http://oa.test/', attachments: [original], fields: {} };
  return { directory, input, renamed, another };
}

test('guards concurrent and restarted saves by contract content and OA site', async t => {
  const { directory, input, renamed, another } = await setup(t);
  const receipts = draftReceipts(directory);
  const restarted = draftReceipts(directory);
  const renamedInput = { ...input, attachments: [renamed], oaUrl: 'http://oa.test/wui' };
  const { promise: started, resolve: markStarted } = Promise.withResolvers();
  const { promise: acknowledgment, resolve: acknowledge } = Promise.withResolvers();
  const first = receipts.save(input, () => {
    markStarted();
    return acknowledgment;
  });
  await started;
  assert.deepEqual(await restarted.save(renamedInput, () => assert.fail('should not click Save twice')),
    { requestId: null, uncertain: true, existing: true });
  acknowledge('12345');
  assert.deepEqual(await first, { requestId: '12345', uncertain: false, existing: false });
  assert.deepEqual(await restarted.find(renamedInput), { requestId: '12345', uncertain: false });
  assert.equal(await restarted.find({ ...input, attachments: [another] }), null);
  assert.equal(await restarted.find({ ...input, oaUrl: 'http://other-oa.test/' }), null);
});

test('keeps a lost acknowledgment across restarts and releases only a verified pre-click failure', async t => {
  const { directory, input } = await setup(t);
  const launch = () => draftReceipts(directory);
  const notAttempted = new DraftNotAttemptedError(new Error('form changed'));
  await assert.rejects(launch().save(input, () => { throw notAttempted; }), error => error === notAttempted);
  assert.equal(await launch().find(input), null);

  await assert.rejects(launch().save(input, () => { throw new Error('tab closed during Save'); }), DraftSaveUncertainError);
  assert.deepEqual(await launch().find(input), { requestId: null, uncertain: true });
  assert.deepEqual(await launch().save(input, () => assert.fail('unknown result should block retry')),
    { requestId: null, uncertain: true, existing: true });
});

test('an explicit new selection ignores historical receipts but protects retries in that selection', async t => {
  const { directory, input, renamed } = await setup(t);
  const receipts = draftReceipts(directory);
  const firstSelection = { ...input, selectionId: '0e9a8fef-a3ac-43c4-991d-385b3c1893ea' };
  const secondSelection = { ...input, selectionId: '5e13f847-ce32-4e0e-9c6a-ec50b7d43d75' };
  await receipts.save(input, () => '12345');
  assert.equal(await receipts.find(firstSelection), null);
  assert.deepEqual(await receipts.save(firstSelection, () => '12346'),
    { requestId: '12346', uncertain: false, existing: false });

  const restarted = draftReceipts(directory);
  const retriedFile = { ...firstSelection, attachments: [renamed] };
  assert.deepEqual(await restarted.save(retriedFile, () => assert.fail('same selection should not save twice')),
    { requestId: '12346', uncertain: false, existing: true });
  assert.equal(await restarted.find(secondSelection), null);
  await assert.rejects(restarted.save(secondSelection, () => { throw new Error('save confirmation lost'); }),
    DraftSaveUncertainError);
  assert.deepEqual(await draftReceipts(directory).save(secondSelection, () => assert.fail('uncertain save should block retry')),
    { requestId: null, uncertain: true, existing: true });
  assert.deepEqual(await restarted.find(input), { requestId: '12345', uncertain: false });
  assert.deepEqual(await restarted.find(firstSelection), { requestId: '12346', uncertain: false });
});
