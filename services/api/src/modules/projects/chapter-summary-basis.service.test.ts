import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { hashChapterContent } from './chapter-content-hash.util';
import { ProjectsService, type ChapterRecord } from './projects.service';

const PROJECT_ID = 'p-basis-1';
const BASE_AT = new Date('2026-12-01T00:00:00.000Z');
const LATER_AT = new Date('2026-12-01T02:00:00.000Z');

interface ServiceInternals {
  projects: Array<{ id: string }>;
  members: unknown[];
  settingsStore: Map<string, unknown>;
  personasStore: Map<string, unknown>;
  knowledgeStore: Map<string, { outlineSummary: string; chapters: ChapterRecord[] }>;
  indexJobsStore: Map<string, unknown>;
  summarizeJobsStore: Map<string, unknown>;
  relationEventsStore: Map<string, unknown>;
  identityRelationsStore: Map<string, unknown>;
  reservedProjectRouteNames: Set<string>;
  eventCardsService: { ensureProject: (projectId: string) => void };
  persistStateAndAwaitPgSync: (scope: unknown) => Promise<void>;
  indexChapterSummaryVector: (projectId: string, chapter: ChapterRecord) => Promise<void>;
}

function makeService(chapters: ChapterRecord[]) {
  const service = Object.create(ProjectsService.prototype) as ProjectsService;
  const internals = service as unknown as ServiceInternals;
  internals.projects = [{ id: PROJECT_ID }];
  internals.members = [];
  internals.settingsStore = new Map();
  internals.personasStore = new Map();
  internals.knowledgeStore = new Map([[PROJECT_ID, { outlineSummary: '', chapters }]]);
  internals.indexJobsStore = new Map();
  internals.summarizeJobsStore = new Map();
  internals.relationEventsStore = new Map();
  internals.identityRelationsStore = new Map();
  internals.reservedProjectRouteNames = new Set();
  internals.eventCardsService = { ensureProject: () => {} };
  internals.persistStateAndAwaitPgSync = async () => {};
  internals.indexChapterSummaryVector = async () => {};
  return { service, chapters };
}

function manualChapter(
  summaryUpdatedAt: Date,
  updatedAt: Date,
  overrides: Partial<ChapterRecord> = {}
) {
  return {
    chapterNo: 1,
    title: '第1章',
    content: '第一章正文',
    contentHash: hashChapterContent('第一章正文'),
    summary: '情节：旧版\n人物：阿蘅\n未收线：无',
    summarySource: 'manual',
    summaryUpdatedAt,
    updatedAt,
    isLocked: false,
    ...overrides,
  } as ChapterRecord;
}

describe('旧摘要依据版本的补写', () => {
  it('仅标题保存时，摘要早于正文的旧数据不补版本，避免把旧摘要标为已确认', async () => {
    const chapter = manualChapter(BASE_AT, LATER_AT);
    const { service } = makeService([chapter]);
    await service.upsertChapter(PROJECT_ID, {
      chapterNo: 1,
      title: '第1章·改',
      content: '第一章正文',
    });
    assert.equal(chapter.title, '第1章·改');
    assert.equal(chapter.summaryContentVersion, undefined);
  });

  it('摘要不早于正文的旧数据在标题保存时补齐当前正文版本', async () => {
    const chapter = manualChapter(LATER_AT, BASE_AT);
    const { service } = makeService([chapter]);
    await service.upsertChapter(PROJECT_ID, {
      chapterNo: 1,
      title: '第1章·改',
      content: '第一章正文',
    });
    assert.equal(chapter.summaryContentVersion, chapter.contentHash);
  });

  it('规则摘要随正文生成，标题保存时可直接确认其依据版本', async () => {
    const chapter = manualChapter(BASE_AT, LATER_AT, { summarySource: 'fallback' });
    const { service } = makeService([chapter]);
    await service.upsertChapter(PROJECT_ID, {
      chapterNo: 1,
      title: '第1章·改',
      content: '第一章正文',
    });
    assert.equal(chapter.summaryContentVersion, chapter.contentHash);
  });
});

describe('手动章节编辑基准', () => {
  it('持久化进行中仍读取旧标题，成功后才发布手改章节', async () => {
    const chapter = manualChapter(BASE_AT, LATER_AT);
    const { service } = makeService([chapter]);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const persist = new Promise<void>((resolve) => {
      release = resolve;
    });
    (service as unknown as ServiceInternals).persistStateAndAwaitPgSync = async () => {
      enter();
      await persist;
    };
    const pending = service.upsertChapter(PROJECT_ID, {
      chapterNo: 1,
      title: '新标题',
      content: chapter.content,
      expectedEditBasis: { title: chapter.title, contentHash: hashChapterContent(chapter.content) },
    });
    await entered;
    try {
      assert.equal(chapter.title, '第1章');
    } finally {
      release();
      await pending;
    }
    assert.equal(chapter.title, '新标题');
  });

  it('两个请求使用同一基准，后写入的请求冲突并保留先写入的标题', async () => {
    const chapter = manualChapter(BASE_AT, LATER_AT);
    const { service } = makeService([chapter]);
    const expectedEditBasis = {
      title: chapter.title,
      contentHash: hashChapterContent(chapter.content),
    };
    const outcomes = await Promise.allSettled([
      service.upsertChapter(PROJECT_ID, {
        chapterNo: 1,
        title: '先保存',
        content: chapter.content,
        expectedEditBasis,
      }),
      service.upsertChapter(PROJECT_ID, {
        chapterNo: 1,
        title: '旧标签的修改',
        content: chapter.content,
        expectedEditBasis,
      }),
    ]);
    assert.equal(outcomes[0].status, 'fulfilled');
    assert.equal(outcomes[1].status, 'rejected');
    if (outcomes[1].status === 'rejected') {
      assert.equal(outcomes[1].reason.getStatus(), 409);
      assert.equal(outcomes[1].reason.getResponse().code, 1307);
    }
    assert.equal(chapter.title, '先保存');
  });

  it('摘要更新时间与正文哈希无关，旧章节也可用编辑基准保存', async () => {
    const chapter = manualChapter(LATER_AT, LATER_AT, { contentHash: undefined });
    const { service } = makeService([chapter]);
    const saved = await service.upsertChapter(PROJECT_ID, {
      chapterNo: 1,
      title: '修改后的标题',
      content: chapter.content,
      expectedEditBasis: { title: chapter.title, contentHash: hashChapterContent(chapter.content) },
    });
    assert.equal(saved.title, '修改后的标题');
    assert.equal(saved.summary, chapter.summary);
  });
});
