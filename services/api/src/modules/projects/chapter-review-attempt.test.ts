import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FileReviewSessionRepository } from './chapter-review-session.repository';
import { cancelReviewAttempt, runReviewAttempt } from './chapter-review-attempt';

test('同一版本只认领一次调用，取消后迟到结果不能覆盖', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aq-review-attempt-'));
  try {
    const repo = new FileReviewSessionRepository<
      Record<string, never>,
      { text: string; attemptId?: string; activeRevision?: number }
    >(join(dir, 'sessions.json'));
    const now = new Date().toISOString();
    const key = { id: 's', projectId: 'p', chapterNo: 1, userId: 'u' };
    await repo.create({
      ...key,
      revision: 0,
      status: 'waiting',
      baseUpdatedAt: now,
      baseContentHash: 'hash',
      operationId: 'op',
      snapshot: {},
      checkpoint: { text: '旧稿' },
      createdAt: now,
      updatedAt: now,
    });
    let release!: () => void;
    let markStarted!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let calls = 0;
    const first = runReviewAttempt(repo, key, 0, 'attempt', async () => {
      calls++;
      markStarted();
      await wait;
      return { text: '迟到稿', attemptId: undefined };
    });
    await started;
    await assert.rejects(
      runReviewAttempt(repo, key, 0, 'other', async () => {
        calls++;
        return { text: '重复', attemptId: undefined };
      })
    );
    const running = await repo.get(key);
    assert.equal(running?.status, 'generating');
    await cancelReviewAttempt(repo, key, 0);
    release();
    await assert.rejects(first);
    const final = await repo.get(key);
    assert.equal(final?.status, 'cancelled');
    assert.equal(final?.checkpoint.text, '旧稿');
    assert.equal(calls, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('成功后的同一操作重放不再调用模型', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aq-review-replay-'));
  try {
    const repo = new FileReviewSessionRepository<
      Record<string, never>,
      { text: string; attemptId?: string; activeRevision?: number }
    >(join(dir, 'sessions.json'));
    const now = new Date().toISOString();
    const key = { id: 's', projectId: 'p', chapterNo: 1, userId: 'u' };
    await repo.create({
      ...key,
      revision: 0,
      status: 'waiting',
      baseUpdatedAt: now,
      baseContentHash: 'h',
      operationId: 'op',
      snapshot: {},
      checkpoint: { text: '旧稿' },
      createdAt: now,
      updatedAt: now,
    });
    let calls = 0;
    const generate = async () => {
      calls++;
      return { text: '新稿', attemptId: undefined };
    };
    const first = await runReviewAttempt(repo, key, 0, 'same', generate, 'payload');
    const replay = await runReviewAttempt(repo, key, 0, 'same', generate, 'payload');
    assert.equal(calls, 1);
    assert.equal(replay.revision, first.revision);
    assert.equal(replay.checkpoint.text, '新稿');
    await assert.rejects(runReviewAttempt(repo, key, 0, 'same', generate, 'different'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('保存生成结果失败时保留已编辑检查点并标记可恢复', async () => {
  type Checkpoint = { text: string; attemptId?: string };
  const dir = await mkdtemp(join(tmpdir(), 'aq-review-write-failure-'));
  try {
    const repo = new FileReviewSessionRepository<null, Checkpoint>(join(dir, 'sessions.json'));
    const key = { id: 's', projectId: 'p', chapterNo: 1, userId: 'u' };
    const now = new Date().toISOString();
    await repo.create({
      ...key,
      revision: 0,
      status: 'waiting',
      baseUpdatedAt: now,
      baseContentHash: 'h',
      operationId: 'op',
      snapshot: null,
      checkpoint: { text: '旧稿' },
      createdAt: now,
      updatedAt: now,
    });
    const writeError = new Error('生成结果写入失败');
    const save = repo.save.bind(repo);
    repo.save = (key, revision, patch) => {
      if (patch.status === 'waiting') return Promise.reject(writeError);
      return save(key, revision, patch);
    };
    await assert.rejects(
      runReviewAttempt<null, Checkpoint>(
        repo,
        key,
        0,
        'attempt',
        async () => ({ text: '未保存的新生成稿' }),
        'payload',
        () => ({ text: '作者编辑的待确认稿' })
      ),
      (error) => error === writeError
    );
    const stored = await repo.get(key);
    assert.equal(stored?.status, 'failed');
    assert.equal(stored?.checkpoint.text, '作者编辑的待确认稿');
    assert.equal(stored?.revision, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
