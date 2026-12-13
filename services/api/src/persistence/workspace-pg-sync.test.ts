import assert from 'node:assert/strict';
import test from 'node:test';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { PersistedProjectState } from '../modules/projects/persisted-workspace.types';
import type { PersonaRecord, RelationEventRecord } from '../modules/projects/projects.service';
import {
  buildChapterRow,
  commitSummaryJobInPostgres,
  createManyInBatches,
  graphRecordChanges,
  persistProjectGraphChanges,
  persistProjectSettingsInPostgres,
  readSummaryJobRow,
  syncWorkspaceToPostgres,
  upsertChapterInPostgres,
} from './workspace-pg-sync';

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

test('runtime snapshots only change workspace fields and children of existing projects', async () => {
  const timestamp = '2026-12-01T00:00:00.000Z';
  const payload: PersistedProjectState = {
    projects: ['present', 'removed'].map((id) => ({
      id,
      name: `old ${id}`,
      description: '',
      createdAt: timestamp,
      updatedAt: timestamp,
    })),
    members: [{ userId: 'owner', projectId: 'present', role: 'owner', createdAt: timestamp }],
    settings: {
      present: { systemPromptText: 'old prompt', activePersonaId: null, updatedAt: timestamp },
    },
    personas: {},
    knowledge: {},
    indexJobs: {},
    summarizeJobs: {},
    relationEvents: {},
    identityRelations: {},
  };
  const childScopes: string[][] = [];
  const children = {
    async deleteMany({ where }: { where: { projectId: { in: string[] } } }) {
      childScopes.push(where.projectId.in);
    },
  };
  const writes: Array<Prisma.ProjectUpdateManyArgs> = [];
  const tx = {
    project: {
      async updateMany(args: Prisma.ProjectUpdateManyArgs) {
        writes.push(args);
        return { count: args.where?.id === 'present' ? 1 : 0 };
      },
      async deleteMany() {
        assert.fail('runtime snapshots must not remove project rows');
      },
    },
    projectSettings: {
      async upsert() {
        assert.fail('runtime snapshots must not replace committed project settings');
      },
    },
    persona: {
      async deleteMany() {
        assert.fail('runtime snapshots must not replace committed personas');
      },
    },
    chapter: children,
    indexJob: children,
    summaryJob: {
      async deleteMany() {
        assert.fail('runtime snapshots must not replace summary jobs');
      },
    },
    relationEvent: {
      async deleteMany() {
        assert.fail('runtime snapshots must not replace committed relationship events');
      },
    },
  };
  const db = {
    $transaction: (run: (db: typeof tx) => Promise<void>) => run(tx),
  } as unknown as PrismaClient;

  await syncWorkspaceToPostgres(db, payload, 'runtime');
  assert.deepEqual(
    writes.map(({ where }) => where?.id),
    ['present', 'removed']
  );
  for (const { data } of writes) {
    assert.deepEqual(Object.keys(data).sort(), ['indexVersion', 'lastIndexedAt']);
  }
  assert.deepEqual(childScopes, [['present']]);
  await syncWorkspaceToPostgres(db, { ...payload, projects: [] }, 'runtime');
});

test('summary job checkpoints keep manual results, skip reasons and usage', async () => {
  const createdAt = new Date('2026-12-01T00:00:00.000Z');
  const receipt = {
    chapterNo: 1,
    summary: '作者摘要',
    summarySource: 'manual',
    skipped: true,
    reason: '已保留作者摘要',
  };
  const operationUsage = {
    attempts: 2,
    input: { covered: 2, tokens: 40 },
    output: { covered: 1 },
    cache: { covered: 0 },
  };
  const job = readSummaryJobRow({
    id: 'j1',
    projectId: 'p1',
    scope: 'batch',
    chapterNo: null,
    status: 'processing',
    totalChapters: 2,
    processedChapters: 1,
    chapterNosJson: [1, 2],
    summariesJson: [receipt],
    operationUsage,
    runLeaseUntil: null,
    createdAt,
    completedAt: null,
    errorMessage: null,
  });
  assert.deepEqual(job.summaries, [receipt]);
  assert.deepEqual(job.operationUsage, operationUsage);

  const checkpoint: Prisma.SummaryJobUpdateManyArgs[] = [];
  const tx = {
    summaryJob: {
      async updateMany(args: Prisma.SummaryJobUpdateManyArgs) {
        checkpoint.push(args);
        return { count: 1 };
      },
    },
  } as unknown as Prisma.TransactionClient;
  await commitSummaryJobInPostgres(tx, job, false);
  assert.deepEqual(checkpoint, [
    {
      where: { id: 'j1', projectId: 'p1', status: 'processing' },
      data: {
        status: 'processing',
        processedChapters: 1,
        summariesJson: [receipt],
        operationUsage,
        completedAt: null,
        errorMessage: null,
      },
    },
  ]);
});

test('scoped settings preserve committed columns and unknown or untouched extension data', async () => {
  const updatedAt = '2026-12-01T00:00:00.000Z';
  const settings = {
    systemPromptText: 'previous prompt',
    activePersonaId: 'active',
    updatedAt,
    writingStyleGuide: { version: 1, entries: [], updatedAt },
  };
  const rawExtensions = {
    writingStyleGuide: { version: 1, entries: [], updatedAt, futureMetadata: { value: 7 } },
    futureExtension: { id: 'preserve' },
  };
  const writes: Prisma.ProjectSettingsUpdateArgs[] = [];
  const tx = {
    projectSettings: {
      async update(args: Prisma.ProjectSettingsUpdateArgs) {
        writes.push(args);
      },
    },
  } as unknown as Prisma.TransactionClient;

  await persistProjectSettingsInPostgres(
    tx,
    'p1',
    { ...settings, systemPromptText: 'committed prompt' },
    { settings, rawExtensions }
  );
  assert.deepEqual(writes[0], {
    where: { projectId: 'p1' },
    data: { updatedAt: new Date(updatedAt), systemPromptText: 'committed prompt' },
  });

  await persistProjectSettingsInPostgres(
    tx,
    'p1',
    { ...settings, updatePersonaOnSave: false },
    { settings, rawExtensions }
  );
  assert.deepEqual(writes[1], {
    where: { projectId: 'p1' },
    data: {
      updatedAt: new Date(updatedAt),
      settingsExtensions: { ...rawExtensions, updatePersonaOnSave: false },
    },
  });
});

test('graph commits write only changed persona and relationship columns in the target project', async () => {
  const date = new Date('2026-12-01T00:00:00.000Z');
  const persona: PersonaRecord = {
    id: 'character',
    name: 'character',
    profile: 'profile',
    state: 'state',
    status: 'draft',
    relationEventIds: ['relationship'],
    appearedChapterNos: [],
    lastAppearedChapterNo: null,
    createdAt: date,
    updatedAt: date,
  };
  const event: RelationEventRecord = {
    id: 'relationship',
    projectId: 'p1',
    protagonist: 'character',
    counterparty: 'other',
    actors: ['character', 'other'],
    summary: 'before',
    chapterNo: 1,
    protagonistPersonaId: persona.id,
    counterpartyPersonaId: null,
    createdAt: date,
    updatedAt: date,
    deletedAt: null,
  };
  const untouched = { ...event, id: 'independent' };
  const writes: Array<{ model: string; args: unknown }> = [];
  const tx = {
    persona: {
      async updateMany(args: unknown) {
        writes.push({ model: 'persona', args });
        return { count: 1 };
      },
    },
    relationEvent: {
      async updateMany(args: unknown) {
        writes.push({ model: 'relationEvent', args });
        return { count: 1 };
      },
    },
  } as unknown as Prisma.TransactionClient;

  await persistProjectGraphChanges(
    tx,
    'p1',
    graphRecordChanges([persona], [{ ...persona, relationEventIds: [] }]),
    graphRecordChanges([event, untouched], [{ ...event, deletedAt: date }, { ...untouched }])
  );

  assert.deepEqual(writes, [
    {
      model: 'persona',
      args: { where: { id: persona.id, projectId: 'p1' }, data: { relationEventIds: [] } },
    },
    {
      model: 'relationEvent',
      args: { where: { id: event.id, projectId: 'p1' }, data: { deletedAt: date } },
    },
  ]);
});

test('formal draft consumption locks project before chapter and removes the captured draft after writing', async () => {
  const order: string[] = [];
  const tx = {
    async $queryRaw() {
      order.push('project lock');
    },
    chapter: {
      async updateMany() {
        order.push('chapter update');
        return { count: 1 };
      },
    },
    async $executeRaw() {
      order.push('draft cleanup');
    },
  };
  const db = {
    $transaction: (run: (connection: typeof tx) => Promise<void>) => run(tx),
  } as unknown as PrismaClient;
  const date = '2026-12-01T00:00:00.000Z';
  await upsertChapterInPostgres(
    db,
    'p1',
    {
      chapterNo: 1,
      title: 'chapter',
      content: 'saved',
      summary: '',
      updatedAt: date,
    },
    undefined,
    { type: 'existing', title: 'chapter', content: 'previous' },
    {
      workbenchDraft: { matchingText: 'captured draft' },
    }
  );
  assert.deepEqual(order, ['project lock', 'chapter update', 'draft cleanup']);
});
