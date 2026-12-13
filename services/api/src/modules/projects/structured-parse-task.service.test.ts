import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';
import { ConflictException } from '@nestjs/common';
import axios from 'axios';
import type { PersistedProjectState, StructuredParseAttempt } from './persisted-workspace.types';
import { ProjectsService, type ChapterRecord } from './projects.service';

const PROJECT = 'structured-test';
type Knowledge = PersistedProjectState['knowledge'][string];
type CurrentKnowledge = Omit<Knowledge, 'chapters'> & { chapters: ChapterRecord[] };
let originalDatabaseUrl: string | undefined;

beforeEach(() => {
  originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = '';
});

afterEach(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

function fixture(initial?: PersistedProjectState) {
  const now = new Date('2026-12-12T00:00:00.000Z');
  const knowledge: CurrentKnowledge = {
    outlineSummary: '',
    indexVersion: 0,
    lastIndexedAt: null,
    workbenchStructuredByChapter: {},
    chapters: [
      {
        chapterNo: 1,
        chapterHistoryId: 'first-chapter',
        savedVersions: [],
        title: '第1章',
        content: '需要解析的旧正文。',
        summary: '已保存摘要',
        structuredInfo: { matchingText: '原有结果', parseSource: 'chapter' },
        isLocked: false,
        updatedAt: now,
      },
    ],
  };
  const taskStore = new Map<string, StructuredParseAttempt[]>([
    [PROJECT, initial?.structuredParseTasks?.[PROJECT] ?? []],
  ]);
  const service = Object.create(ProjectsService.prototype) as ProjectsService;
  let state: PersistedProjectState | undefined = initial;
  let refuse: StructuredParseAttempt['status'] | undefined;
  Object.assign(service, {
    knowledgeStore: new Map([[PROJECT, knowledge]]),
    structuredParseTasksStore: taskStore,
    activeStructuredParseAttempts: new Set(),
    checkAccess: () => ({ role: 'editor' }),
    getProjectOrThrow: () => ({ id: PROJECT }),
    ensureProjectState: () => undefined,
    documentsService: { findAll: () => [] },
    afterSaveUsage: () => ({}),
    getRagOrchestratorUrl: () => 'http://structured-model-stub.invalid',
    buildPersistedPayload: () => ({
      knowledge: {
        [PROJECT]: {
          ...structuredClone(knowledge),
          chapters: knowledge.chapters.map((chapter) => ({
            ...structuredClone(chapter),
            updatedAt: chapter.updatedAt.toISOString(),
          })),
        },
      },
      structuredParseTasks: Object.fromEntries(taskStore),
    }),
    writeJsonMirror: (payload: PersistedProjectState) => {
      if (payload.structuredParseTasks?.[PROJECT]?.some((task) => task.status === refuse)) {
        throw new Error('synthetic write failure');
      }
      state = structuredClone(payload);
    },
  });
  return {
    service,
    knowledge,
    state: () => state,
    refuseWrite: (status: StructuredParseAttempt['status']) => {
      refuse = status;
    },
  };
}

test('任务先提交，重启只读标记，完成后保留解析期间更新的摘要和正文版本', async (t) => {
  const { service, knowledge, state } = fixture();
  let started!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const upstream = t.mock.method(axios, 'post', async () => {
    started();
    await pending;
    return { data: { matchingText: '新结果' } };
  });
  const running = service.parseChapterStructuredInfo(PROJECT, 1, { mode: 'chapter' });
  await waiting;
  assert.equal(state()?.structuredParseTasks?.[PROJECT]?.[0]?.status, 'processing');
  assert.equal(knowledge.chapters[0]?.structuredInfo?.matchingText, '原有结果');

  const restarted = fixture(state()).service;
  const afterRestart = await restarted.getKnowledgeWithStructuredTasks(PROJECT, 'author');
  assert.equal(afterRestart.structuredParseTasks?.[0]?.status, 'failed');
  assert.equal(upstream.mock.callCount(), 1);

  knowledge.chapters[0]!.summary = '作者刚改的独立摘要';
  release();
  const finished = await running;
  assert.equal(finished.structuredInfo.matchingText, '新结果');
  assert.equal(finished.chapter.summary, '作者刚改的独立摘要');
  assert.equal(state()?.structuredParseTasks?.[PROJECT]?.[0]?.status, 'completed');
  assert.equal(state()?.knowledge[PROJECT]?.chapters[0]?.chapterHistoryId, 'first-chapter');
  assert.equal(state()?.knowledge[PROJECT]?.chapters[0]?.updatedAt, '2026-12-12T00:00:00.000Z');
});

test('后发工作台解析保存最新结果和既有讨论资料，把迟到回执留在正式章节之外', async (t) => {
  const { service, knowledge, state } = fixture();
  knowledge.workbenchStructuredByChapter![2] = {
    matchingText: '既有工作台文本',
    narrativeSummary: '已采纳大纲',
    discussionOutlineDigest: 'existing-outline-digest',
    discussionEvidenceRefs: [
      {
        chapterNo: 1,
        field: 'characters',
        kind: 'character',
        fingerprint: 'earlier-source',
        hits: ['旧章人名'],
      },
    ],
  };
  let started!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.mock.method(axios, 'post', async (_url: string, data: { sourceText: string }) => {
    if (data.sourceText === '第一份工作台目标') {
      started();
      await pending;
      return { data: { matchingText: '迟到稿' } };
    }
    return { data: { matchingText: '当前工作台结果', narrativeSummary: '模型建议的其他大纲' } };
  });
  const old = service.parseChapterStructuredInfo(PROJECT, 2, {
    mode: 'workbench',
    goal: '第一份工作台目标',
  });
  await waiting;
  const latest = await service.parseChapterStructuredInfo(PROJECT, 2, {
    mode: 'workbench',
    goal: '第二份工作台目标',
  });
  release();
  await assert.rejects(old, ConflictException);
  assert.equal(latest.chapter.content, '');
  assert.equal(state()?.knowledge[PROJECT]?.chapters.length, 1);
  const draft = state()?.knowledge[PROJECT]?.workbenchStructuredByChapter?.[2];
  assert.equal(draft?.matchingText, '当前工作台结果');
  assert.equal(draft?.narrativeSummary, '已采纳大纲');
  assert.equal(draft?.discussionOutlineDigest, 'existing-outline-digest');
  assert.equal(draft?.discussionEvidenceRefs?.[0]?.fingerprint, 'earlier-source');
  assert.equal(state()?.structuredParseTasks?.[PROJECT]?.[0]?.status, 'completed');
});

test('落盘失败保留上次结构化结果，并且准入落盘失败不启动模型', async (t) => {
  const { service, knowledge, state, refuseWrite } = fixture();
  const upstream = t.mock.method(axios, 'post', async () => ({ data: { matchingText: '未提交' } }));
  t.mock.method(console, 'error', () => undefined);
  refuseWrite('processing');
  await assert.rejects(
    service.parseChapterStructuredInfo(PROJECT, 1, { mode: 'chapter' }),
    /未提交/
  );
  assert.equal(upstream.mock.callCount(), 0);

  refuseWrite('completed');
  await assert.rejects(
    service.parseChapterStructuredInfo(PROJECT, 1, { mode: 'chapter' }),
    /未提交/
  );
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(knowledge.chapters[0]?.structuredInfo?.matchingText, '原有结果');
  assert.equal(state()?.structuredParseTasks?.[PROJECT]?.[0]?.status, 'failed');
  assert.equal(state()?.knowledge[PROJECT]?.chapters[0]?.structuredInfo?.matchingText, '原有结果');
});
