import assert from 'node:assert/strict';
import test from 'node:test';
import axios from 'axios';
import type { ChapterStructuredInfoPersisted } from './persisted-workspace.types';
import { ProjectsService, type ChapterRecord } from './projects.service';

const PROJECT = 'legacy-workbench';

function chapter(chapterNo: number, fields: Partial<ChapterRecord> = {}): ChapterRecord {
  return {
    chapterNo,
    title: `第${chapterNo}章`,
    content: '',
    summary: '',
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    isLocked: false,
    structuredInfo: { matchingText: `旧章-${chapterNo}`, parseSource: 'workbench' },
    ...fields,
  };
}

function fixture() {
  const outline = '已采纳的大纲';
  const digest = 'saved-discussion-digest';
  const fallbackDraft: ChapterStructuredInfoPersisted = {
    matchingText: '守城\n已采纳的大纲',
    narrativeSummary: outline,
    parseSource: 'workbench',
    discussionOutlineDigest: digest,
    discussionEvidenceRefs: [
      {
        chapterNo: 1,
        field: 'characters',
        kind: 'character',
        fingerprint: 'prior-source',
        hits: ['章一人物'],
      },
    ],
  };
  const knowledge = {
    chapters: [
      chapter(1, { content: '这是已保存正文。' }),
      chapter(2),
      chapter(3, { structuredInfo: fallbackDraft }),
      chapter(4, {
        chapterHistoryId: 'formal-empty-4',
        savedVersions: [
          {
            id: 'saved-4',
            title: '第4章',
            content: '',
            source: 'save',
            createdAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      }),
      chapter(5, { isLocked: true }),
    ],
    workbenchStructuredByChapter: {
      2: { matchingText: '当前工作台草稿', parseSource: 'workbench' },
      6: { matchingText: '其他草稿', parseSource: 'workbench' },
    } satisfies Record<number, ChapterStructuredInfoPersisted>,
    outlineSummary: '已保存全书大纲',
    indexVersion: 1,
    lastIndexedAt: null,
  };
  let writes = 0;
  const service = Object.create(ProjectsService.prototype) as ProjectsService;
  Object.assign(service, {
    knowledgeStore: new Map([[PROJECT, knowledge]]),
    identityRelationsStore: new Map(),
    checkAccess: () => ({ role: 'viewer' }),
    getProjectOrThrow: () => ({ id: PROJECT, name: '旧工作台' }),
    ensureProjectState: () => undefined,
    getSettings: () => ({}),
    getPersonas: () => [],
    getLatestIndexJob: () => null,
    getLatestSummaryJob: () => null,
    getRagOrchestratorUrl: () => 'http://workbench-stub.invalid',
    persistState: () => {
      writes += 1;
    },
  });
  return { service, knowledge, writes: () => writes, outline, digest };
}

test('知识和工作区读取投影旧草稿，保留正式空章和历史，不改工作区内存或写回', () => {
  const { service, knowledge, writes, outline } = fixture();
  const original = structuredClone(knowledge);
  for (const snapshot of [
    service.getKnowledge(PROJECT, 'viewer'),
    service.getWorkspace(PROJECT, 'viewer').knowledge,
  ]) {
    assert.deepEqual(
      snapshot.chapters.map(({ chapterNo }) => chapterNo),
      [1, 4, 5]
    );
    assert.equal(snapshot.workbenchStructuredByChapter?.[2]?.matchingText, '当前工作台草稿');
    assert.equal(snapshot.workbenchStructuredByChapter?.[3]?.narrativeSummary, outline);
    assert.equal(snapshot.workbenchStructuredByChapter?.[6]?.matchingText, '其他草稿');
  }
  assert.deepEqual(knowledge, original);
  assert.equal(writes(), 0);
});

test('讨论读取和编排上下文直接解析旧草稿，优先使用现有目标草稿', () => {
  const { service, knowledge, writes, outline, digest } = fixture();
  const original = structuredClone(knowledge);
  const state = service.getWorkbenchDiscussionState(PROJECT, 3, 'editor');
  assert.equal(state?.goal, '守城');
  assert.equal(state?.narrativeSummary, outline);
  assert.equal(state?.outlineDigest, digest);
  assert.equal(state?.discussionEvidenceRefs?.length, 1);

  const contexts = (
    service as unknown as {
      buildOrchestratorChapterContexts(
        knowledge: unknown,
        settings: {
          priorChapterTailChars: number;
          contextExcerptMaxChars: number;
        }
      ): Array<{ chapterNo: number; structuredMatchingText?: string; updatedAt?: string }>;
    }
  ).buildOrchestratorChapterContexts(knowledge, {
    priorChapterTailChars: 100,
    contextExcerptMaxChars: 100,
  });
  assert.equal(
    contexts.find((row) => row.chapterNo === 2)?.structuredMatchingText,
    '当前工作台草稿'
  );
  assert.equal(contexts.find((row) => row.chapterNo === 2)?.updatedAt, undefined);
  assert.match(contexts.find((row) => row.chapterNo === 3)?.structuredMatchingText ?? '', /守城/);
  assert.ok(contexts.find((row) => row.chapterNo === 4)?.updatedAt);
  assert.deepEqual(knowledge, original);
  assert.equal(writes(), 0);
});

test('项目字数统计只归入正式章节，保留正式空章的零字数', async (t) => {
  const { service, knowledge, writes } = fixture();
  t.mock.method(axios, 'get', async () => ({ data: {} }));
  const stats = await service.getProjectStats(PROJECT);
  assert.deepEqual(stats.chapterCharCounts, [
    { chapterNo: 1, charCount: knowledge.chapters[0]!.content.length },
    { chapterNo: 4, charCount: 0 },
    { chapterNo: 5, charCount: 0 },
  ]);
  assert.equal(writes(), 0);
});
