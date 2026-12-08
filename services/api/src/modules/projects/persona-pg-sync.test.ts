import assert from 'node:assert/strict';
import test from 'node:test';
import type { PrismaClient } from '@prisma/client';
import {
  WORKSPACE_PG_FULL_TX_OPTIONS,
  loadWorkspaceFromPostgres,
  syncPersonasToPostgres,
} from '../../persistence/workspace-pg-sync';
import type { PersistedProjectState } from './persisted-workspace.types';

type PersistedPersona = PersistedProjectState['personas'][string][number];

const CHAPTER_STATES: NonNullable<PersistedPersona['chapterStates']> = [
  {
    chapterNo: 2,
    appeared: true,
    snapshot: { clothing: '斗篷', status: '负伤' },
    summaryLine: '着装：斗篷；状态：负伤',
    updatedAt: '2026-12-01T00:00:00.000Z',
  },
];

function makePersona(overrides: Partial<PersistedPersona> = {}): PersistedPersona {
  return {
    id: 'per-1',
    name: '沈砚',
    profile: '主角',
    state: '着装：斗篷；状态：负伤',
    status: 'published',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

test('syncPersonasToPostgres 逐行 upsert 并写入快照', async () => {
  const upserts: Array<{
    where: { id: string };
    create: Record<string, unknown>;
    update: Record<string, unknown>;
  }> = [];
  let txOptions: unknown;
  const prisma = {
    $transaction: async (fn: (tx: unknown) => Promise<void>, options?: unknown) => {
      txOptions = options;
      return fn({
        persona: {
          upsert: async (args: (typeof upserts)[number]) => {
            upserts.push(args);
            return {};
          },
        },
      });
    },
  } as unknown as PrismaClient;

  await syncPersonasToPostgres(prisma, 'p1', [
    makePersona({ chapterStates: CHAPTER_STATES }),
    makePersona({ id: 'per-2', name: '苏晚', state: '   ' }),
  ]);

  assert.equal(upserts.length, 2);
  assert.equal(upserts[0]!.where.id, 'per-1');
  assert.equal(upserts[0]!.create.projectId, 'p1');
  assert.deepEqual(upserts[0]!.update.chapterStates, CHAPTER_STATES);
  assert.equal(upserts[1]!.update.state, '待更新');
  assert.deepEqual(txOptions, WORKSPACE_PG_FULL_TX_OPTIONS);
});

test('PG 加载人物时恢复 chapterStates，重启后状态仍可读', async () => {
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
    personas: [
      {
        id: 'per-1',
        projectId: 'p1',
        name: '沈砚',
        profile: '主角',
        state: '着装：斗篷；状态：负伤',
        tone: null,
        constraints: null,
        status: 'published',
        relationEventIds: [],
        appearedChapterNos: [2],
        lastAppearedChapterNo: 2,
        chapterStates: CHAPTER_STATES,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-12-01T00:00:00.000Z'),
      },
    ],
    chapters: [],
    indexJobs: [],
    summaryJobs: [],
    relationEvents: [],
    eventCards: [],
  };
  const prisma = {
    project: {
      count: async () => 1,
      findMany: async () => [projectRow],
    },
  } as unknown as PrismaClient;

  const loaded = await loadWorkspaceFromPostgres(prisma);
  assert.ok(loaded);
  const persona = loaded!.personas.p1[0];
  assert.equal(persona?.chapterStates?.length, 1);
  assert.equal(persona?.chapterStates?.[0]?.summaryLine, '着装：斗篷；状态：负伤');
  assert.equal(persona?.lastAppearedChapterNo, 2);
});
