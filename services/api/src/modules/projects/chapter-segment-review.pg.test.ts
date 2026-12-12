import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { PgReviewSessionRepository } from './chapter-review-session.repository';
import { ProjectsService } from './projects.service';
import { hashChapterContent } from './chapter-content-hash.util';

test('真实 PG 会话跨服务恢复并安全继续', { skip: !process.env.REVIEW_PG_TEST_URL }, async () => {
  const admin = new PrismaClient({ datasources: { db: { url: process.env.REVIEW_PG_TEST_URL } } });
  const schema = `segment_test_${Date.now().toString(36)}`;
  await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
  const url = new URL(process.env.REVIEW_PG_TEST_URL!);
  url.searchParams.set('schema', schema);
  const client = new PrismaClient({ datasources: { db: { url: url.toString() } } });
  let calls = 0;
  let plots = 0;
  const previousDatabaseUrl = process.env.DATABASE_URL;
  try {
    const sql = await readFile(
      resolve(
        __dirname,
        '../../../prisma/migrations/20261212000000_chapter_review_sessions/migration.sql'
      ),
      'utf8'
    );
    for (const statement of sql
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean))
      await client.$executeRawUnsafe(statement);
    const create = () => {
      const service = Object.create(ProjectsService.prototype) as ProjectsService;
      Object.assign(service, {
        reviewRepository: new PgReviewSessionRepository(client),
        checkAccess: () => undefined,
        getProjectOrThrow: () => ({}),
        ensureProjectState: () => undefined,
        knowledgeStore: new Map([
          [
            'p',
            {
              chapters: [
                {
                  chapterNo: 1,
                  title: '章',
                  content: '第一段。\n\n第二段。',
                  updatedAt: new Date('2026-01-01'),
                },
              ],
            },
          ],
        ]),
        settingsStore: new Map([['p', {}]]),
        personasStore: new Map([['p', []]]),
        syncProjectContextToOrchestrator: async () => undefined,
        resolveSelectedRelationEvents: () => [],
        resolveChapterOptimizeConfig: () => ({
          segmentationEnabled: true,
          singleSegmentThreshold: 0,
          segmentCharSize: 4,
        }),
        preparePlotContext: async () => {
          plots++;
          return {
            ok: true,
            value: {
              chapterSynopsis: '故事',
              segments: [
                { segmentIndex: 1, plotChecklist: [] },
                { segmentIndex: 2, plotChecklist: [] },
              ],
            },
          };
        },
        generateOptimizeDraftSegment: async () => ({
          ok: true,
          segmentText: `成稿${++calls}`,
          continuityStateTail: '{"changes":[]}',
        }),
      });
      return service;
    };
    const first = await create().startSegmentReview('p', 1, '改善表达', 'u', [], [], 'start');
    assert.ok('id' in first && 'revision' in first && typeof first.revision === 'number');
    const restarted = create();
    assert.equal((await restarted.getSegmentReview('p', 1, 'u'))?.pending, '成稿1');
    const second = await restarted.confirmSegmentReview(
      'p',
      1,
      first.id,
      first.pending,
      0,
      'u',
      [],
      false,
      first.revision,
      'continue'
    );
    assert.equal(second.pending, '成稿2');
    assert.equal(plots, 1);
    assert.equal(calls, 2);
    assert.equal(await restarted.getSegmentReview('p', 1, 'other'), null);
    await client.$executeRawUnsafe(
      'CREATE TABLE chapters (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, chapter_no INTEGER NOT NULL, content TEXT NOT NULL, updated_at TIMESTAMP(3) NOT NULL, UNIQUE(project_id, chapter_no))'
    );
    await client.$executeRawUnsafe(
      "INSERT INTO chapters (id, project_id, chapter_no, content, updated_at) VALUES ('c', 'p', 1, '安全正文', '2026-01-02T00:00:00Z')"
    );
    const repo = new PgReviewSessionRepository<Record<string, unknown>, Record<string, unknown>>(
      client
    );
    const base = new Date('2026-01-01T00:00:00Z').toISOString();
    const session = {
      id: 'apply-s',
      segments: ['一', '二'],
      confirmed: ['草稿一', '草稿二'],
      pending: '',
      segmentTotal: 2,
      changes: [],
      stateKnown: true,
      inheritedState: '',
      timelineOptions: [],
      busy: false,
      confirmedChanges: [[], []],
      confirmedUnknown: [false, false],
    };
    await repo.create({
      id: 'apply-s',
      projectId: 'p',
      chapterNo: 1,
      userId: 'u',
      revision: 2,
      status: 'generating',
      baseUpdatedAt: base,
      baseContentHash: hashChapterContent('原文'),
      operationId: 'op',
      snapshot: {},
      checkpoint: {
        session,
        attemptId: 'apply',
        activeRevision: 0,
        activeKind: 'apply',
        applyPrepared: {
          contentHash: hashChapterContent('安全正文'),
          updatedAt: new Date('2026-01-02T00:00:00Z').toISOString(),
        },
      },
      createdAt: base,
      updatedAt: base,
    });
    Object.assign(restarted, { prisma: client });
    process.env.DATABASE_URL = url.toString();
    const recovered = await restarted.applySegmentReview('p', 1, 'apply-s', 0, 'apply', 'u');
    assert.equal(recovered.status, 'applied');
    assert.equal(recovered.chapter.content, '安全正文');
  } finally {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    await client.$disconnect();
    await admin.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.$disconnect();
  }
});
