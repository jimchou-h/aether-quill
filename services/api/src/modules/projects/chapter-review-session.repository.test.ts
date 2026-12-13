import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  FileReviewSessionRepository,
  PgReviewSessionRepository,
  type ReviewSessionRepository,
  type ReviewSessionRecord,
} from './chapter-review-session.repository';

type Json = { text: string };
const record: ReviewSessionRecord<Json, Json> = {
  id: 'one',
  projectId: 'p',
  chapterNo: 1,
  userId: 'u',
  revision: 1,
  status: 'paused',
  baseUpdatedAt: '2026-01-01T00:00:00.000Z',
  baseContentHash: 'hash',
  operationId: 'operation',
  snapshot: { text: '原章' },
  checkpoint: { text: '待确认' },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const key = { id: 'one', projectId: 'p', chapterNo: 1, userId: 'u' };
async function contract(
  repo: ReviewSessionRepository<Json, Json>,
  second: ReviewSessionRepository<Json, Json>
) {
  await repo.create(record);
  assert.deepEqual(await second.get(key), record);
  assert.equal(await repo.get({ ...key, userId: 'other' }), null);
  assert.equal(await repo.get({ ...key, projectId: 'other' }), null);
  assert.equal(await repo.get({ ...key, chapterNo: 2 }), null);
  assert.equal(await repo.findLatest({ projectId: 'p', chapterNo: 1, userId: 'other' }), null);
  const patch = { status: 'confirmed', checkpoint: { text: '确认' } };
  const results = await Promise.all([repo.save(key, 1, patch), second.save(key, 1, patch)]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal((await repo.get(key))?.revision, 2);
  assert.equal(await repo.save({ ...key, userId: 'other' }, 2, patch), null);
  await second.create({ ...record, id: 'two', userId: 'other' });
  assert.equal(
    (await repo.findLatest({ projectId: 'p', chapterNo: 1, userId: 'other' }))?.id,
    'two'
  );
}

test('JSON 仓储跨实例串行 CAS 并支持重启恢复', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aq-review-'));
  const file = path.join(dir, 'sessions.json');
  try {
    await contract(new FileReviewSessionRepository(file), new FileReviewSessionRepository(file));
    assert.equal(
      (await new FileReviewSessionRepository<Json, Json>(file).get(key))?.checkpoint.text,
      '确认'
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('真实 PG 隔离 schema 的迁移和 CAS', { skip: !process.env.REVIEW_PG_TEST_URL }, async () => {
  const { PrismaClient } = await import('@prisma/client');
  const admin = new PrismaClient({ datasources: { db: { url: process.env.REVIEW_PG_TEST_URL } } });
  const schema = `review_test_${Date.now().toString(36)}`;
  await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
  const url = new URL(process.env.REVIEW_PG_TEST_URL!);
  url.searchParams.set('schema', schema);
  const client = new PrismaClient({ datasources: { db: { url: url.toString() } } });
  try {
    const initial = await readFile(
      path.resolve(
        __dirname,
        '../../../prisma/migrations/20261212000000_chapter_review_sessions/migration.sql'
      ),
      'utf8'
    );
    const identity = await readFile(
      path.resolve(
        __dirname,
        '../../../prisma/migrations/20261213130000_segment_review_chapter_identity/migration.sql'
      ),
      'utf8'
    );
    for (const statement of (initial + '\n' + identity)
      .split(';')
      .map((x) => x.trim())
      .filter(Boolean))
      await client.$executeRawUnsafe(statement);
    const repo = new PgReviewSessionRepository<Json, Json>(client);
    await contract(repo, new PgReviewSessionRepository<Json, Json>(client));
  } finally {
    await client.$disconnect();
    await admin.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.$disconnect();
  }
});
