import assert from 'node:assert/strict';
import test from 'node:test';
import axios from 'axios';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import {
  ProjectsService,
  type ChapterRecord,
  type PersonaRecord,
  type RelationEventRecord,
} from './projects.service';
import { hashChapterContent } from './chapter-content-hash.util';

const PROJECT_ID = 'p-persona-1';

interface ProgressEvent {
  event: string;
  action: string;
  status: string;
}

interface PersistScope {
  type: string;
  projectId?: string;
  stagedPersonas?: ReadonlyMap<string, PersonaRecord>;
  onDurable?: () => void;
}

interface ServiceInternals {
  knowledgeStore: Map<string, { chapters: ChapterRecord[] }>;
  personasStore: Map<string, PersonaRecord[]>;
  relationEventsStore: Map<string, RelationEventRecord[]>;
  commitProjectGraph<T>(
    projectId: string,
    prepare: (draft: { personas: PersonaRecord[]; relationEvents: RelationEventRecord[] }) => T,
    options: { chapterBasis: { chapterNo: number; contentHash: string } }
  ): Promise<T | null>;
  getProjectOrThrow: (projectId: string) => unknown;
  settingsStore: Map<string, { updatePersonaOnSave?: boolean }>;
  indexChapterSummaryVector: () => Promise<void>;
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
  internals.relationEventsStore = new Map([[PROJECT_ID, []]]);
  internals.getProjectOrThrow = () => ({ id: PROJECT_ID });
  internals.settingsStore = new Map([[PROJECT_ID, { updatePersonaOnSave: false }]]);
  internals.indexChapterSummaryVector = async () => {};
  internals.ensureProjectState = () => {};
  internals.syncPersonaGraphFromChapter = async () => ({ stateUpdated: true, stateFailed: false });
  internals.persistStateAndAwaitPgSync = async (scope) => {
    if (flags.persistFails) {
      throw new Error('persist failed');
    }
    persistedScopes.push(scope);
    scope.onDurable?.();
  };
  internals.commitProjectGraph = async (projectId, prepare, { chapterBasis }) => {
    const chapter = internals.knowledgeStore
      .get(projectId)
      ?.chapters.find((item) => item.chapterNo === chapterBasis.chapterNo);
    if (!chapter || hashChapterContent(chapter.content) !== chapterBasis.contentHash) return null;
    const current = internals.personasStore.get(projectId)!;
    const staged = structuredClone(current);
    const currentEvents = internals.relationEventsStore.get(projectId)!;
    const stagedEvents = structuredClone(currentEvents);
    const result = prepare({ personas: staged, relationEvents: stagedEvents });
    if (!isDeepStrictEqual(staged, current) || !isDeepStrictEqual(stagedEvents, currentEvents)) {
      await internals.persistStateAndAwaitPgSync({ type: 'graph', projectId });
      for (let i = 0; i < staged.length; i += 1) Object.assign(current[i]!, staged[i]);
      internals.relationEventsStore.set(projectId, stagedEvents);
    }
    return result;
  };
  internals.relinkRelationEventsForProject = () => {};
  internals.persistState = () => {};
  internals.generatePersonaState = async () => null;

  return { service, internals, persistedScopes, flags };
}

test('修改正文使旧快照待更新，单改标题保留，重新提取后使用新版', async (t) => {
  const { service, internals, persistedScopes } = createHarness();
  Reflect.deleteProperty(internals, 'syncPersonaGraphFromChapter');
  const chapter = internals.knowledgeStore.get(PROJECT_ID)!.chapters[0]!;
  const persona = internals.personasStore.get(PROJECT_ID)![0]!;
  const original = chapter.content;
  persona.chapterStates = [
    {
      chapterNo: 2,
      appeared: true,
      snapshot: { clothing: '披着斗篷' },
      summaryLine: '披着斗篷',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  ];
  await service.upsertChapter(PROJECT_ID, { chapterNo: 2, title: '改章名', content: original });
  assert.deepEqual(
    service.getWriteContextReadiness(PROJECT_ID, 3).priorChapterMissingPersonaStates,
    []
  );
  assert.equal(persona.chapterStates[0]?.sourceContentHash, undefined);

  const revised = '沈砚把斗篷留在门边，只穿里衣去了城外。';
  await service.upsertChapter(PROJECT_ID, { chapterNo: 2, title: '改正文', content: revised });
  assert.deepEqual(
    service.getWriteContextReadiness(PROJECT_ID, 3).priorChapterMissingPersonaStates,
    ['沈砚']
  );
  assert.equal(persona.chapterStates[0]?.sourceContentHash, hashChapterContent(original));
  assert.equal(
    persistedScopes.at(-1)?.stagedPersonas?.get(persona.id)?.chapterStates?.[0]?.sourceContentHash,
    hashChapterContent(original)
  );

  t.mock.method(axios, 'post', async () => ({
    data: { personas: [{ name: '沈砚', appeared: true, snapshot: { clothing: '只穿里衣' } }] },
  }));
  const action = await service.executeChapterAfterSave(PROJECT_ID, 2, { actions: ['persona'] });
  assert.equal(action.completed, true);
  assert.equal(persona.chapterStates[0]?.sourceContentHash, hashChapterContent(revised));
  assert.deepEqual(
    service.getWriteContextReadiness(PROJECT_ID, 3).priorChapterMissingPersonaStates,
    []
  );
});

test('人物提取未结束时改写正文，旧结果不能落成当前快照', async (t) => {
  const { service, internals } = createHarness();
  Reflect.deleteProperty(internals, 'syncPersonaGraphFromChapter');
  const chapter = internals.knowledgeStore.get(PROJECT_ID)!.chapters[0]!;
  const persona = internals.personasStore.get(PROJECT_ID)![0]!;
  const revised = '沈砚把斗篷脱下来放在城门边。';
  t.mock.method(axios, 'post', async () => {
    await service.upsertChapter(PROJECT_ID, {
      chapterNo: 2,
      title: chapter.title,
      content: revised,
    });
    return {
      data: { personas: [{ name: '沈砚', appeared: true, snapshot: { clothing: '披着斗篷' } }] },
    };
  });
  const action = await service.executeChapterAfterSave(PROJECT_ID, 2, { actions: ['persona'] });
  assert.equal(action.completed, false);
  assert.equal(persona.chapterStates, undefined);
  assert.deepEqual(
    service.getWriteContextReadiness(PROJECT_ID, 3).priorChapterMissingPersonaStates,
    ['沈砚']
  );
});

test('首个人物提取成功后另一人物仍在兜底，旧正文的整批结果不得写入', async (t) => {
  const { service, internals } = createHarness();
  Reflect.deleteProperty(internals, 'syncPersonaGraphFromChapter');
  const chapter = internals.knowledgeStore.get(PROJECT_ID)!.chapters[0]!;
  chapter.content = '沈砚披着斗篷，陆遥推开城门。';
  const first = makePersona();
  const second = makePersona({ id: 'per-2', name: '陆遥' });
  internals.personasStore.set(PROJECT_ID, [first, second]);
  t.mock.method(axios, 'post', async () => ({
    data: { personas: [{ name: first.name, appeared: true, snapshot: { clothing: '斗篷' } }] },
  }));

  let fallbackStarted!: () => void;
  const waitingForFallback = new Promise<void>((resolve) => {
    fallbackStarted = resolve;
  });
  let completeFallback!: () => void;
  const fallback = new Promise<void>((resolve) => {
    completeFallback = resolve;
  });
  internals.generatePersonaState = async () => {
    fallbackStarted();
    await fallback;
    return { snapshot: { location: '城门' }, summaryLine: '位置：城门' };
  };

  const running = service.executeChapterAfterSave(PROJECT_ID, 2, { actions: ['persona'] });
  await waitingForFallback;
  const prematurelyVisible = first.chapterStates;
  await service.upsertChapter(PROJECT_ID, {
    chapterNo: 2,
    title: chapter.title,
    content: '沈砚已经脱下斗篷。',
  });
  completeFallback();
  const result = await running;

  assert.equal(result.completed, false);
  assert.equal(prematurelyVisible, undefined);
  assert.equal(first.chapterStates, undefined);
  assert.deepEqual(first.appearedChapterNos, []);
  assert.equal(second.chapterStates, undefined);
});

test('迟到的同版人物结果只合并本章快照和出场，不覆盖后续章或独立人物字段', async (t) => {
  const { service, internals } = createHarness();
  Reflect.deleteProperty(internals, 'syncPersonaGraphFromChapter');
  const persona = internals.personasStore.get(PROJECT_ID)![0]!;
  const newerSnapshot = {
    chapterNo: 3,
    appeared: true,
    snapshot: { clothing: '里衣' },
    summaryLine: '第三章状态',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  t.mock.method(axios, 'post', async () => {
    persona.chapterStates = [newerSnapshot];
    persona.appearedChapterNos = [3];
    persona.state = newerSnapshot.summaryLine;
    persona.relationEventIds = ['independent-event'];
    return {
      data: { personas: [{ name: '沈砚', appeared: true, snapshot: { clothing: '斗篷' } }] },
    };
  });

  const result = await service.executeChapterAfterSave(PROJECT_ID, 2, { actions: ['persona'] });
  assert.equal(result.completed, true);
  assert.deepEqual(
    persona.chapterStates?.map((snapshot) => snapshot.chapterNo),
    [2, 3]
  );
  assert.deepEqual(persona.chapterStates?.[1], newerSnapshot);
  assert.deepEqual(persona.appearedChapterNos, [2, 3]);
  assert.equal(persona.state, newerSnapshot.summaryLine);
  assert.deepEqual(persona.relationEventIds, ['independent-event']);
});

test('关系抽取保护在途期间的同章手改，其他章的手改与本章去重生成可并存', async (t) => {
  const { service, internals, persistedScopes } = createHarness();
  const persona = internals.personasStore.get(PROJECT_ID)![0]!;
  const event = {
    id: 'target-chapter',
    projectId: PROJECT_ID,
    protagonist: persona.name,
    counterparty: '陆遥',
    actors: [persona.name, '陆遥'],
    summary: '原有关系',
    chapterNo: 2,
    protagonistPersonaId: persona.id,
    counterpartyPersonaId: null,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    deletedAt: null,
  };
  const otherChapterEvent = { ...event, id: 'other-chapter', chapterNo: 3 };
  internals.relationEventsStore.set(PROJECT_ID, [event, otherChapterEvent]);
  persona.relationEventIds = [event.id, otherChapterEvent.id];
  let authorEdit = event;
  const candidate = { counterparty: '陆遥', summary: '一次新的相遇' };
  t.mock.method(axios, 'post', async () => {
    authorEdit.summary = '作者编辑后的关系';
    return { data: { events: [candidate, candidate] } };
  });

  await assert.rejects(
    service.generateChapterRelationEvents(PROJECT_ID, 2),
    /本章关系事件已被其他操作更新/
  );
  assert.equal(event.summary, '作者编辑后的关系');
  assert.equal(event.deletedAt, null);
  assert.equal(persistedScopes.length, 0);

  authorEdit = otherChapterEvent;
  const committed = await service.generateChapterRelationEvents(PROJECT_ID, 2);
  assert.equal(committed.removedCount, 1);
  assert.equal(committed.createdCount, 1);
  assert.equal(committed.skippedCount, 1);
  const events = internals.relationEventsStore.get(PROJECT_ID)!;
  assert.equal(events.find(({ id }) => id === otherChapterEvent.id)?.summary, '作者编辑后的关系');
  assert.deepEqual(persona.relationEventIds, [otherChapterEvent.id, committed.events[0]!.id]);
});

test('写下一章前发现已出场角色缺少章末状态，补提取后就绪', async (t) => {
  const { service, internals } = createHarness();
  Reflect.deleteProperty(internals, 'syncPersonaGraphFromChapter');
  const chapter = makeChapter();
  chapter.content = '沈砚披着斗篷进门，临走把斗篷脱下来挂在门边。';
  internals.knowledgeStore.set(PROJECT_ID, { chapters: [chapter] });
  internals.personasStore.set(PROJECT_ID, [
    makePersona({
      chapterStates: [
        {
          chapterNo: 1,
          appeared: true,
          snapshot: { clothing: '斗篷' },
          summaryLine: '着装：斗篷',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    }),
    makePersona({ id: 'per-2', name: '陆遥' }),
  ]);
  assert.deepEqual(
    service.getWriteContextReadiness(PROJECT_ID, 3).priorChapterMissingPersonaStates,
    ['沈砚']
  );
  t.mock.method(axios, 'post', async () => ({
    data: {
      personas: [
        {
          name: '沈砚',
          appeared: true,
          snapshot: { clothing: '只穿里衣', possessions: '斗篷留在门边' },
          summaryLine: '披着斗篷进门',
        },
      ],
    },
  }));
  assert.equal(
    (await service.executeChapterAfterSave(PROJECT_ID, 2, { actions: ['persona'] })).completed,
    true
  );
  assert.deepEqual(
    service.getWriteContextReadiness(PROJECT_ID, 3).priorChapterMissingPersonaStates,
    []
  );
  assert.equal(
    internals.personasStore.get(PROJECT_ID)?.[0]?.state,
    '着装：只穿里衣；持有：斗篷留在门边'
  );
});

test('保存后动作之间正文变化时不启动下一动作', async () => {
  const { service, internals } = createHarness();
  const chapter = internals.knowledgeStore.get(PROJECT_ID)!.chapters[0]!;
  const expectedContentHash = hashChapterContent(chapter.content);
  let relationStarted = false;
  service.parseChapterStructuredInfo = async () => {
    chapter.content = '更新后的正文';
    return {} as Awaited<ReturnType<ProjectsService['parseChapterStructuredInfo']>>;
  };
  service.generateChapterRelationEvents = async () => {
    relationStarted = true;
    return {} as Awaited<ReturnType<ProjectsService['generateChapterRelationEvents']>>;
  };
  await assert.rejects(
    service.executeChapterAfterSave(PROJECT_ID, 2, {
      actions: ['structuredInfo', 'relationEvents'],
      expectedContentHash,
    })
  );
  assert.equal(relationStarted, false);
});

test('人物更新成功时先等人物快照落库，再报告 completed', async (t) => {
  const { service } = createHarness();
  const timeline: string[] = [];
  const internals = service as unknown as ServiceInternals;
  Reflect.deleteProperty(internals, 'syncPersonaGraphFromChapter');
  t.mock.method(axios, 'post', async () => ({
    data: { personas: [{ name: '沈砚', appeared: true, snapshot: { clothing: '斗篷' } }] },
  }));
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

  assert.deepEqual(timeline, ['persona:started', 'persist:graph', 'persona:completed']);
  assert.deepEqual(result, { chapterNo: 2, completed: true });
});

test('无人出场时报告 skipped，但仍持久化出场变化', async (t) => {
  const { service, internals, persistedScopes } = createHarness();
  Reflect.deleteProperty(internals, 'syncPersonaGraphFromChapter');
  internals.knowledgeStore.get(PROJECT_ID)!.chapters[0]!.content = '城门在风中关上。';
  const persona = internals.personasStore.get(PROJECT_ID)![0]!;
  persona.appearedChapterNos = [2];
  t.mock.method(axios, 'post', async () => ({ data: { personas: [] } }));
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
  assert.deepEqual(persistedScopes, [{ type: 'graph', projectId: PROJECT_ID }]);
  assert.deepEqual(persona.appearedChapterNos, []);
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

test('人物快照持久化失败时报告 failed 且整体标记未完成', async (t) => {
  const { service, internals, flags } = createHarness();
  Reflect.deleteProperty(internals, 'syncPersonaGraphFromChapter');
  t.mock.method(axios, 'post', async () => ({
    data: { personas: [{ name: '沈砚', appeared: true, snapshot: { clothing: '斗篷' } }] },
  }));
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
  assert.equal(internals.personasStore.get(PROJECT_ID)![0]!.chapterStates, undefined);
});

test('批量误判出场时单人兜底，部分失败仍保留成功快照并报告失败', async (t) => {
  const { service, internals, persistedScopes } = createHarness();
  const first = makePersona({ id: 'p1', name: '周鸣', state: '旧状态' });
  const second = makePersona({ id: 'p2', name: '沈砚', state: '旧状态' });
  internals.personasStore.set(PROJECT_ID, [first, second]);
  internals.knowledgeStore.get(PROJECT_ID)!.chapters[0]!.content = '周鸣受伤。沈砚走来。';
  delete (internals as Partial<ServiceInternals>).syncPersonaGraphFromChapter;
  (internals as unknown as { getRagOrchestratorUrl: () => string }).getRagOrchestratorUrl = () =>
    'http://mock';
  t.mock.method(
    axios,
    'post',
    async () =>
      ({
        data: {
          personas: [
            { name: '周鸣', appeared: false, summaryLine: '旧状态' },
            { name: '沈砚', appeared: true, summaryLine: '', snapshot: {} },
          ],
        },
      }) as never
  );
  const called: string[] = [];
  internals.generatePersonaState = async (input) => {
    called.push(input.personaName);
    assert.equal(input.chapterContent, '周鸣受伤。沈砚走来。');
    return input.personaName === '周鸣'
      ? { snapshot: { status: '受伤' }, summaryLine: '状态：受伤' }
      : null;
  };
  const events: ProgressEvent[] = [];
  const result = await service.executeChapterAfterSave(
    PROJECT_ID,
    2,
    { actions: ['persona'] },
    undefined,
    (event) => events.push(event)
  );
  assert.deepEqual(called, ['周鸣', '沈砚']);
  assert.equal(first.chapterStates?.[0]?.summaryLine, '状态：受伤');
  assert.equal(second.state, '旧状态');
  assert.equal(second.chapterStates, undefined);
  assert.equal(events.at(-1)?.status, 'failed');
  assert.equal(result.completed, false);
  assert.deepEqual(persistedScopes, [{ type: 'graph', projectId: PROJECT_ID }]);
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

test('新章保存后人物提取沿用作者操作，独立请求不继承', async (t) => {
  const { service, internals } = createHarness();
  Reflect.deleteProperty(internals, 'syncPersonaGraphFromChapter');
  (
    internals as unknown as { afterSaveUsageScope: AsyncLocalStorage<unknown> }
  ).afterSaveUsageScope = new AsyncLocalStorage();
  (internals as unknown as { getRagOrchestratorUrl: () => string }).getRagOrchestratorUrl = () =>
    'http://mock';
  const bodies: Array<Record<string, unknown>> = [];
  t.mock.method(axios, 'post', async (_url: string, data: unknown) => {
    bodies.push(data as Record<string, unknown>);
    return {
      data: { personas: [{ name: '沈砚', appeared: true, snapshot: { clothing: '斗篷' } }] },
    } as never;
  });
  const operationId = 'c22fb843-e3bb-4de4-9a9a-c9a518e717ff';
  await service.runWithAfterSaveUsage(PROJECT_ID, 2, operationId, () =>
    service.executeChapterAfterSave(PROJECT_ID, 2, { actions: ['persona'] })
  );
  await service.runWithAfterSaveUsage(PROJECT_ID, 2, undefined, () =>
    service.executeChapterAfterSave(PROJECT_ID, 2, { actions: ['persona'] })
  );
  assert.equal(bodies[0]?.operationId, operationId);
  assert.equal(bodies[0]?.phase, 'persona-state');
  assert.equal(bodies[0]?.chapterNo, 2);
  assert.match(String(bodies[1]?.operationId), /^[0-9a-f-]{36}$/);
  assert.notEqual(bodies[1]?.operationId, operationId);
  assert.equal(bodies[1]?.operationType, 'post-processing');
});
