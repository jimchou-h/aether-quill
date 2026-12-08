import assert from 'node:assert/strict';
import test from 'node:test';
import { ProjectsService, type ChapterRecord, type PersonaRecord } from './projects.service';

const PROJECT_ID = 'p-persona-1';

interface ProgressEvent {
  event: string;
  action: string;
  status: string;
}

interface PersistScope {
  type: string;
  projectId?: string;
}

interface ServiceInternals {
  knowledgeStore: Map<string, { chapters: ChapterRecord[] }>;
  personasStore: Map<string, PersonaRecord[]>;
  getProjectOrThrow: (projectId: string) => unknown;
  ensureProjectState: (projectId: string) => void;
  syncPersonaGraphFromChapter: (
    projectId: string,
    chapterNo: number,
    content: string,
    title?: string
  ) => Promise<{ stateUpdated: boolean; stateFailed: boolean }>;
  persistStateAndAwaitPgSync: (scope: PersistScope) => Promise<void>;
  relinkRelationEventsForProject: (projectId: string) => void;
  persistState: () => void;
  generatePersonaState: (input: {
    projectId: string;
    chapterNo: number;
    chapterContent: string;
    personaName: string;
    personaProfile: string;
    currentState: string;
    priorSnapshot?: unknown;
  }) => Promise<{ snapshot: Record<string, string>; summaryLine: string } | null>;
}

function makeChapter(): ChapterRecord {
  return {
    chapterNo: 2,
    title: '第2章 夜谈',
    content: '沈砚披着斗篷走进城门。',
    summary: '摘要',
    summarySource: 'fallback',
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    isLocked: false,
  } as ChapterRecord;
}

function makePersona(overrides: Partial<PersonaRecord> = {}): PersonaRecord {
  return {
    id: 'per-1',
    name: '沈砚',
    profile: '主角',
    state: '待更新',
    status: 'published',
    relationEventIds: [],
    appearedChapterNos: [],
    lastAppearedChapterNo: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function createHarness() {
  const service = Object.create(ProjectsService.prototype) as ProjectsService;
  const internals = service as unknown as ServiceInternals;
  const persistedScopes: PersistScope[] = [];
  const flags = { persistFails: false };

  internals.knowledgeStore = new Map([[PROJECT_ID, { chapters: [makeChapter()] }]]);
  internals.personasStore = new Map([[PROJECT_ID, [makePersona()]]]);
  internals.getProjectOrThrow = () => ({ id: PROJECT_ID });
  internals.ensureProjectState = () => {};
  internals.syncPersonaGraphFromChapter = async () => ({ stateUpdated: true, stateFailed: false });
  internals.persistStateAndAwaitPgSync = async (scope) => {
    if (flags.persistFails) {
      throw new Error('persist failed');
    }
    persistedScopes.push(scope);
  };
  internals.relinkRelationEventsForProject = () => {};
  internals.persistState = () => {};
  internals.generatePersonaState = async () => null;

  return { service, internals, persistedScopes, flags };
}

test('人物更新成功时先等人物快照落库，再报告 completed', async () => {
  const { service } = createHarness();
  const timeline: string[] = [];
  const internals = service as unknown as ServiceInternals;
  internals.persistStateAndAwaitPgSync = async (scope) => {
    timeline.push(`persist:${scope.type}`);
  };

  const result = await service.executeChapterAfterSave(
    PROJECT_ID,
    2,
    { actions: ['persona'] },
    undefined,
    (event) => timeline.push(`${event.action}:${event.status}`)
  );

  assert.deepEqual(timeline, ['persona:started', 'persist:personas', 'persona:completed']);
  assert.deepEqual(result, { chapterNo: 2, completed: true });
});

test('无人出场时报告 skipped，但仍持久化出场变化', async () => {
  const { service, internals, persistedScopes } = createHarness();
  internals.syncPersonaGraphFromChapter = async () => ({
    stateUpdated: false,
    stateFailed: false,
  });
  const events: ProgressEvent[] = [];

  const result = await service.executeChapterAfterSave(
    PROJECT_ID,
    2,
    { actions: ['persona'] },
    undefined,
    (event) => events.push(event)
  );

  assert.equal(events.at(-1)?.status, 'skipped');
  assert.equal(result.completed, true);
  assert.deepEqual(persistedScopes, [{ type: 'personas', projectId: PROJECT_ID }]);
});

test('出场人物提取状态失败时报告 failed 且整体未完成', async () => {
  const { service, internals } = createHarness();
  internals.syncPersonaGraphFromChapter = async () => ({
    stateUpdated: false,
    stateFailed: true,
  });
  const events: ProgressEvent[] = [];

  const result = await service.executeChapterAfterSave(
    PROJECT_ID,
    2,
    { actions: ['persona'] },
    undefined,
    (event) => events.push(event)
  );

  assert.equal(events.at(-1)?.status, 'failed');
  assert.equal(result.completed, false);
});

test('人物快照持久化失败时报告 failed 且整体标记未完成', async () => {
  const { service, flags } = createHarness();
  flags.persistFails = true;
  const events: ProgressEvent[] = [];

  const result = await service.executeChapterAfterSave(
    PROJECT_ID,
    2,
    { actions: ['persona'] },
    undefined,
    (event) => events.push(event)
  );

  assert.equal(events.at(-1)?.status, 'failed');
  assert.equal(result.completed, false);
});

test('回退路径：提取失败不编造状态，仍记录出场', async () => {
  const { service, internals } = createHarness();
  const persona = makePersona();
  const roster = [{ id: persona.id, name: persona.name }];

  const result = await (
    service as unknown as {
      applyFallbackPersonaChapterSync: (
        projectId: string,
        persona: PersonaRecord,
        roster: Array<{ id: string; name: string }>,
        chapterNo: number,
        chapterContent: string
      ) => Promise<{ stateUpdated: boolean; stateFailed: boolean }>;
    }
  ).applyFallbackPersonaChapterSync(PROJECT_ID, persona, roster, 2, '沈砚披着斗篷走进城门。');

  assert.deepEqual(result, { stateUpdated: false, stateFailed: true });
  assert.equal(persona.state, '待更新');
  assert.equal(persona.chapterStates, undefined);
  assert.deepEqual(persona.appearedChapterNos, [2]);
  assert.equal(internals.personasStore.get(PROJECT_ID)![0]!.state, '待更新');
});

test('回退路径：提取成功写入快照与状态，未见人物章节不写快照', async () => {
  const { service, internals } = createHarness();
  internals.generatePersonaState = async () => ({
    snapshot: { clothing: '斗篷', status: '负伤' },
    summaryLine: '着装：斗篷；状态：负伤',
  });
  const persona = makePersona();
  const roster = [{ id: persona.id, name: persona.name }];

  const result = await (
    service as unknown as {
      applyFallbackPersonaChapterSync: (
        projectId: string,
        persona: PersonaRecord,
        roster: Array<{ id: string; name: string }>,
        chapterNo: number,
        chapterContent: string
      ) => Promise<{ stateUpdated: boolean; stateFailed: boolean }>;
    }
  ).applyFallbackPersonaChapterSync(PROJECT_ID, persona, roster, 2, '沈砚披着斗篷走进城门。');

  assert.deepEqual(result, { stateUpdated: true, stateFailed: false });
  assert.equal(persona.state, '着装：斗篷；状态：负伤');
  assert.equal(persona.chapterStates?.[0]?.summaryLine, '着装：斗篷；状态：负伤');
  assert.deepEqual(persona.appearedChapterNos, [2]);

  const absent = makePersona({ id: 'per-2', name: '苏晚' });
  await (
    service as unknown as {
      applyFallbackPersonaChapterSync: (
        projectId: string,
        persona: PersonaRecord,
        roster: Array<{ id: string; name: string }>,
        chapterNo: number,
        chapterContent: string
      ) => Promise<{ stateUpdated: boolean; stateFailed: boolean }>;
    }
  ).applyFallbackPersonaChapterSync(PROJECT_ID, absent, roster, 2, '沈砚披着斗篷走进城门。');
  assert.equal(absent.chapterStates, undefined);
  assert.deepEqual(absent.appearedChapterNos, []);
});
