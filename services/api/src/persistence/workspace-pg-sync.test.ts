import assert from 'node:assert/strict';
import test from 'node:test';
import { buildChapterRow, createManyInBatches } from './workspace-pg-sync';

test('章节摘要依据版本随章节持久化', () => {
  const base = {
    chapterNo: 12,
    title: '旧仓库',
    content: '正文',
    summary: '情节：沈砚。\n人物：沈砚。\n未收线：无',
    summaryUpdatedAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    isLocked: false,
  };
  assert.equal(
    buildChapterRow('p1', { ...base, summaryContentVersion: 'body-v1' }).summaryContentVersion,
    'body-v1'
  );
  assert.equal(buildChapterRow('p1', base).summaryContentVersion, null);
  assert.equal(
    buildChapterRow('p1', { ...base, summaryInputFingerprint: 'input-v1' }).summaryInputFingerprint,
    'input-v1'
  );
  assert.equal(buildChapterRow('p1', base).summaryInputFingerprint, null);
});

test('createManyInBatches 按批次调用 createBatch', async () => {
  const batches: number[][] = [];
  await createManyInBatches([1, 2, 3, 4, 5], 2, async (batch) => {
    batches.push(batch);
  });
  assert.deepEqual(batches, [[1, 2], [3, 4], [5]]);
});
