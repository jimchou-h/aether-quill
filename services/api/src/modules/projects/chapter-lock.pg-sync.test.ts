import assert from 'node:assert/strict';
import test from 'node:test';
import type { PrismaClient } from '@prisma/client';
import {
  buildChapterRow,
  ChapterEditConflictError,
  loadWorkspaceFromPostgres,
  upsertChapterInPostgres,
} from '../../persistence/workspace-pg-sync';
import type { PersistedProjectState } from './persisted-workspace.types';

type PersistedChapter = PersistedProjectState['knowledge'][string]['chapters'][number];

function makePersistedChapter(overrides: Partial<PersistedChapter> = {}): PersistedChapter {
  return {
    chapterNo: 1,
    title: '第1章',
    content: '正文',
    summary: '摘要',
    updatedAt: '2026-11-15T08:00:00.000Z',
    ...overrides,
  } as PersistedChapter;
}

test('buildChapterRow 映射 isLocked，缺字段按 false 落库', () => {
  assert.equal(buildChapterRow('p1', makePersistedChapter({ isLocked: true })).isLocked, true);
  assert.equal(buildChapterRow('p1', makePersistedChapter({ isLocked: false })).isLocked, false);
  assert.equal(buildChapterRow('p1', makePersistedChapter()).isLocked, false);
});

test('单章 upsert 的 create 与 update 均写入 isLocked', async () => {
  const upserts: Array<{ create: Record<string, unknown>; update: Record<string, unknown> }> = [];
  const prisma = {
    $transaction: async (fn: (tx: unknown) => Promise<void>) =>
      fn({
        project: { update: async () => ({}) },
        chapter: {
          upsert: async (args: {
            create: Record<string, unknown>;
            update: Record<string, unknown>;
          }) => {
            upserts.push(args);
            return {};
          },
        },
      }),
  } as unknown as PrismaClient;

  await upsertChapterInPostgres(prisma, 'p1', makePersistedChapter({ isLocked: true }));
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].create.isLocked, true);
  assert.equal(upserts[0].update.isLocked, true);

  await upsertChapterInPostgres(prisma, 'p1', makePersistedChapter({ isLocked: false }));
  assert.equal(upserts[1].update.isLocked, false);
});

test('PG 手动保存按已保存标题和正文条件更新，旧基准无法再次写入', async () => {
  let saved = { title: '原标题', content: '原正文' };
  const prisma = {
    $transaction: async (run: (tx: unknown) => Promise<void>) =>
      run({
        chapter: {
          updateMany: async (input: {
            where: { projectId: string; chapterNo: number; title: string; content: string };
            data: { title: string; content: string };
          }) => {
            assert.equal(input.where.projectId, 'p1');
            assert.equal(input.where.chapterNo, 1);
            if (input.where.title !== saved.title || input.where.content !== saved.content)
              return { count: 0 };
            saved = { title: input.data.title, content: input.data.content };
            return { count: 1 };
          },
        },
      }),
  } as unknown as PrismaClient;

  const basis = saved;
  await upsertChapterInPostgres(
    prisma,
    'p1',
    makePersistedChapter({ title: '新标题', content: '新正文' }),
    undefined,
    basis
  );
  await assert.rejects(
    upsertChapterInPostgres(prisma, 'p1', makePersistedChapter(), undefined, basis),
    ChapterEditConflictError
  );
  assert.deepEqual(saved, { title: '新标题', content: '新正文' });
});

test('正式新章仅在章号空缺时创建，竞争写入不能覆盖已存在章节', async () => {
  let saved: string | undefined;
  const prisma = {
    $transaction: async (run: (tx: unknown) => Promise<void>) =>
      run({
        $queryRaw: async (query: TemplateStringsArray) =>
          query.join('').includes('FROM projects')
            ? [{ id: 'p1' }]
            : saved === undefined
              ? []
              : [{ id: 'saved' }],
        project: { findUnique: async () => ({ id: 'p1', workbenchStructuredJson: null }) },
        chapter: {
          findUnique: async () => ({ id: 'saved', chapterNo: 1, content: saved }),
          createMany: async ({
            data,
            skipDuplicates,
          }: {
            data: Array<{ content: string }>;
            skipDuplicates: boolean;
          }) => {
            assert.equal(skipDuplicates, true);
            if (saved !== undefined) return { count: 0 };
            saved = data[0].content;
            return { count: 1 };
          },
        },
      }),
  } as unknown as PrismaClient;
  const basis = { type: 'absent' } as const;
  await upsertChapterInPostgres(prisma, 'p1', makePersistedChapter(), undefined, basis);
  await assert.rejects(
    upsertChapterInPostgres(
      prisma,
      'p1',
      makePersistedChapter({ content: '晚到正文' }),
      undefined,
      basis
    ),
    ChapterEditConflictError
  );
  assert.equal(saved, '正文');
});

test('首次正式保存仅就地提升同章历史工作台占位并保留其草稿材料', async () => {
  const draft = { matchingText: '历史工作台依据', parseSource: 'workbench' as const };
  const writes: unknown[] = [];
  const prisma = {
    $transaction: async (run: (tx: unknown) => Promise<unknown>) =>
      run({
        $queryRaw: async (query: TemplateStringsArray) => [
          { id: query.join('').includes('FROM projects') ? 'p1' : 'legacy' },
        ],
        project: { findUnique: async () => ({ id: 'p1', workbenchStructuredJson: null }) },
        chapter: {
          findUnique: async () => ({
            id: 'legacy',
            chapterNo: 1,
            title: '第1章',
            content: '',
            summary: '',
            structuredInfo: draft,
          }),
          createMany: async () => assert.fail('promotion should update the existing legacy row'),
          updateMany: async ({
            where,
            data,
          }: {
            where: unknown;
            data: Record<string, unknown>;
          }) => {
            writes.push({
              where,
              content: data.content,
              structuredInfo: data.structuredInfo,
              chapterHistoryId: data.chapterHistoryId,
            });
            return { count: 1 };
          },
        },
      }),
  } as unknown as PrismaClient;

  const saved = await upsertChapterInPostgres(
    prisma,
    'p1',
    makePersistedChapter({ chapterHistoryId: 'formal' }),
    undefined,
    { type: 'absent' }
  );
  assert.deepEqual(saved, { chapterId: 'legacy', chapterNo: 1, structuredInfo: draft });
  assert.deepEqual(writes, [
    {
      where: { id: 'legacy', projectId: 'p1', chapterNo: 1 },
      content: '正文',
      structuredInfo: draft,
      chapterHistoryId: 'formal',
    },
  ]);
});

test('正式改稿核对章节身份与时间，且不写入旧的锁定标记', async () => {
  const updatedAt = new Date('2026-11-15T08:00:00.000Z');
  const prisma = {
    $transaction: async (run: (tx: unknown) => Promise<void>) =>
      run({
        chapter: {
          updateMany: async ({
            where,
            data,
          }: {
            where: Record<string, unknown>;
            data: Record<string, unknown>;
          }) => {
            assert.deepEqual(where, {
              projectId: 'p1',
              chapterNo: 1,
              title: '旧标题',
              content: '旧正文',
              chapterHistoryId: 'old-history',
              updatedAt,
            });
            assert.equal('isLocked' in data, false);
            return { count: 1 };
          },
        },
      }),
  } as unknown as PrismaClient;
  await upsertChapterInPostgres(
    prisma,
    'p1',
    makePersistedChapter({ isLocked: false }),
    undefined,
    {
      type: 'existing',
      title: '旧标题',
      content: '旧正文',
      chapterHistoryId: 'old-history',
      updatedAt,
    }
  );
});

test('PG 加载章节时恢复 isLocked', async () => {
  const chapterRow = {
    chapterNo: 1,
    title: '第1章',
    content: '正文',
    summary: '摘要',
    summarySource: null,
    summaryUpdatedAt: null,
    structuredInfo: null,
    updatedAt: new Date('2026-11-15T08:00:00.000Z'),
    isLocked: true,
  };
  const projectRow = {
    id: 'p1',
    name: '项目',
    description: '',
    createdAt: new Date(),
    updatedAt: new Date(),
    outlineSummary: '',
    indexVersion: 0,
    lastIndexedAt: null,
    workbenchStructuredJson: null,
    identityRelationsJson: null,
    members: [],
    settings: null,
    personas: [],
    chapters: [chapterRow],
    indexJobs: [],
    summaryJobs: [],
    relationEvents: [],
  };
  const prisma = {
    project: {
      count: async () => 1,
      findMany: async () => [projectRow],
    },
  } as unknown as PrismaClient;

  const loaded = await loadWorkspaceFromPostgres(prisma);
  assert.ok(loaded);
  assert.equal(loaded!.knowledge.p1.chapters[0].isLocked, true);

  projectRow.chapters = [{ ...chapterRow, isLocked: false }];
  const unlocked = await loadWorkspaceFromPostgres(prisma);
  assert.equal(unlocked!.knowledge.p1.chapters[0].isLocked, false);
});
