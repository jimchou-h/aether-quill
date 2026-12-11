import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { chapterSummaryFingerprint } from '@aether-quill/config';
import { ProjectsService } from './projects.service';

function makeService() {
  // 覆盖 runSummaryJob 的依赖，避免构造器读取或初始化工作区。
  return Object.create(ProjectsService.prototype) as ProjectsService;
}

function jobRecord() {
  return {
    id: 'job-1',
    projectId: 'p1',
    scope: 'single',
    chapterNo: 1,
    chapterNos: [1],
    status: 'processing',
    totalChapters: 1,
    processedChapters: 0,
    summaries: [],
    createdAt: new Date().toISOString(),
    completedAt: null,
    errorMessage: null,
  } as never;
}

describe('摘要任务晚到写回', () => {
  it('AI 返回期间作者保存人工摘要时，副本入参也不得覆盖权威章节', async () => {
    const service = makeService();
    const live = {
      chapterNo: 1,
      title: '第1章',
      content: '原文',
      summary: '情节：旧版',
      summarySource: 'fallback',
      summaryUpdatedAt: new Date(),
      updatedAt: new Date(),
    };
    (service as never as { knowledgeStore: Map<string, unknown> }).knowledgeStore = new Map([
      ['p1', { chapters: [live], indexVersion: 1 }],
    ]);
    const internals = service as never as Record<string, unknown>;
    internals.summarizeChapterContent = async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { chapterNo: 1, summary: '情节：AI新版', summarySource: 'llm' };
    };
    internals.indexChapterSummaryVectorWithRateLimit = async () => undefined;
    internals.extractAndMergeIdentityRelationsFromChapter = async () => undefined;
    internals.persistState = () => undefined;
    internals.persistStateAndAwaitPgSync = async () => undefined;

    const staleCopy = { ...live };
    const job = jobRecord();
    const running = (internals.runSummaryJob as (...args: unknown[]) => Promise<void>)(
      'p1',
      job,
      [staleCopy],
      { confirmReplace: false }
    );
    // 模型调用期间作者保存人工摘要
    live.summary = '情节：人工版\n人物：阿蘅\n未收线：无';
    live.summarySource = 'manual';
    await running;

    const summaries = (job as { summaries: Array<{ skipped?: boolean; reason?: string }> })
      .summaries;
    assert.equal(summaries[0]?.skipped, true);
    assert.match(summaries[0]?.reason ?? '', /变化/);
    assert.match(live.summary, /人工版/);
    assert.equal(live.summarySource, 'manual');
  });

  it('AI 替换确认后、返回前人工保存了同样文字，也不得被晚到结果覆盖', async () => {
    const service = makeService();
    const originalSummary = '情节：相同文字\n人物：阿蘅\n未收线：无';
    const live = {
      chapterNo: 1,
      title: '第1章',
      content: '原文',
      summary: originalSummary,
      summarySource: 'manual',
      summaryUpdatedAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date(),
    };
    (service as never as { knowledgeStore: Map<string, unknown> }).knowledgeStore = new Map([
      ['p1', { chapters: [live], indexVersion: 1 }],
    ]);
    const internals = service as never as Record<string, unknown>;
    internals.summarizeChapterContent = async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { chapterNo: 1, summary: '情节：AI新版', summarySource: 'llm' };
    };
    internals.indexChapterSummaryVectorWithRateLimit = async () => undefined;
    internals.extractAndMergeIdentityRelationsFromChapter = async () => undefined;
    internals.persistState = () => undefined;
    internals.persistStateAndAwaitPgSync = async () => undefined;

    const staleCopy = { ...live };
    const job = jobRecord();
    const running = (internals.runSummaryJob as (...args: unknown[]) => Promise<void>)(
      'p1',
      job,
      [staleCopy],
      {
        confirmReplace: true,
        expectedVersion: chapterSummaryFingerprint(originalSummary),
        expectedChapterUpdatedAt: live.updatedAt.toISOString(),
      }
    );
    // 作者保存了与原摘要完全相同的文字，仅 summaryUpdatedAt 与来源变化
    live.summaryUpdatedAt = new Date('2026-01-02T00:00:00.000Z');
    await running;

    const summaries = (job as { summaries: Array<{ skipped?: boolean; reason?: string }> })
      .summaries;
    assert.equal(summaries[0]?.skipped, true);
    assert.match(summaries[0]?.reason ?? '', /变化/);
    assert.equal(live.summary, originalSummary);
    assert.equal(live.summarySource, 'manual');
  });
});

it('批量任务复用输入未变化的有效 AI 摘要且不调用下游', async () => {
  const service = makeService();
  const live = {
    chapterNo: 1,
    title: '第1章',
    content: '正文',
    summary: '',
    summarySource: 'fallback',
    updatedAt: new Date(),
  };
  const knowledge = { chapters: [live], indexVersion: 1 };
  const internals = service as never as Record<string, unknown>;
  internals.knowledgeStore = new Map([['p1', knowledge]]);
  let calls = 0;
  let downstream = 0;
  internals.summarizeChapterContent = async () => {
    calls++;
    return { summary: '情节：发生事件。\n人物：阿蘅。\n未收线：无', summarySource: 'llm' };
  };
  internals.indexChapterSummaryVectorWithRateLimit = async () => {
    downstream++;
  };
  internals.extractAndMergeIdentityRelationsFromChapter = async () => {
    downstream++;
  };
  internals.persistState = () => undefined;
  internals.persistStateAndAwaitPgSync = async () => undefined;
  const run = (internals.runSummaryJob as (...args: unknown[]) => Promise<void>).bind(service);
  const first = { ...(jobRecord() as object), scope: 'batch', summaries: [] };
  await run('p1', first, [live]);
  const second = { ...(jobRecord() as object), scope: 'batch', summaries: [] };
  await run('p1', second, [live]);
  assert.equal(calls, 1);
  assert.equal(downstream, 2);
  assert.equal(knowledge.indexVersion, 2);
  assert.equal((second.summaries as Array<{ skipped?: boolean }>)[0]?.skipped, true);
  live.title = '修改后的标题';
  const third = { ...(jobRecord() as object), scope: 'batch', summaries: [] };
  await run('p1', third, [live]);
  assert.equal(calls, 2);
  assert.equal(downstream, 4);
  assert.equal(knowledge.indexVersion, 3);
});

it('批量任务使用权威章节而非过期队列副本', async () => {
  const service = makeService();
  const live = {
    chapterNo: 1,
    title: '新标题',
    content: '新正文',
    summary: '',
    summarySource: 'fallback',
    updatedAt: new Date(),
  };
  const internals = service as never as Record<string, unknown>;
  internals.knowledgeStore = new Map([['p1', { chapters: [live], indexVersion: 1 }]]);
  let seen = '';
  internals.summarizeChapterContent = async (chapter: typeof live) => {
    seen = chapter.title;
    return { summary: '情节：事件\n人物：甲\n未收线：无', summarySource: 'llm' };
  };
  internals.indexChapterSummaryVectorWithRateLimit = async () => undefined;
  internals.extractAndMergeIdentityRelationsFromChapter = async () => undefined;
  internals.persistState = () => undefined;
  internals.persistStateAndAwaitPgSync = async () => undefined;
  await (internals.runSummaryJob as (...args: unknown[]) => Promise<void>).call(
    service,
    'p1',
    { ...(jobRecord() as object), scope: 'batch', summaries: [] },
    [{ ...live, title: '旧标题' }]
  );
  assert.equal(seen, '新标题');
});

it('索引失败后批量任务只重试索引', async () => {
  const service = makeService();
  const live = {
    chapterNo: 1,
    title: '标题',
    content: '正文',
    summary: '',
    summarySource: 'fallback',
    updatedAt: new Date(),
  };
  const internals = service as never as Record<string, unknown>;
  internals.knowledgeStore = new Map([['p1', { chapters: [live], indexVersion: 1 }]]);
  let summaries = 0;
  let indexes = 0;
  let identities = 0;
  internals.summarizeChapterContent = async () => {
    summaries++;
    return { summary: '情节：事件\n人物：甲\n未收线：无', summarySource: 'llm' };
  };
  internals.indexChapterSummaryVectorWithRateLimit = async () => {
    if (++indexes === 1) throw new Error('index failed');
  };
  internals.extractAndMergeIdentityRelationsFromChapter = async () => {
    identities++;
  };
  internals.persistState = () => undefined;
  internals.persistStateAndAwaitPgSync = async () => undefined;
  const run = (internals.runSummaryJob as (...args: unknown[]) => Promise<void>).bind(service);
  await run('p1', { ...(jobRecord() as object), scope: 'batch', summaries: [] }, [live]);
  await run('p1', { ...(jobRecord() as object), scope: 'batch', summaries: [] }, [live]);
  assert.equal(summaries, 1);
  assert.equal(indexes, 2);
  assert.equal(identities, 1);
  assert.equal(
    (live as typeof live & { summaryIndexPending?: boolean }).summaryIndexPending,
    false
  );
});

it('身份关系失败后仅重试身份关系', async () => {
  const service = makeService();
  const live = {
    chapterNo: 1,
    title: '标题',
    content: '正文',
    summary: '',
    summarySource: 'fallback',
    updatedAt: new Date(),
  };
  const internals = service as never as Record<string, unknown>;
  internals.knowledgeStore = new Map([['p1', { chapters: [live], indexVersion: 1 }]]);
  let summaries = 0;
  let indexes = 0;
  let identities = 0;
  internals.summarizeChapterContent = async () => {
    summaries++;
    return { summary: '情节：事件\n人物：甲\n未收线：无', summarySource: 'llm' };
  };
  internals.indexChapterSummaryVectorWithRateLimit = async () => {
    indexes++;
  };
  internals.extractAndMergeIdentityRelationsFromChapter = async () => {
    if (++identities === 1) throw new Error('failed');
  };
  internals.persistState = () => undefined;
  internals.persistStateAndAwaitPgSync = async () => undefined;
  const run = (internals.runSummaryJob as (...args: unknown[]) => Promise<void>).bind(service);
  await run('p1', { ...(jobRecord() as object), scope: 'batch', summaries: [] }, [live]);
  await run('p1', { ...(jobRecord() as object), scope: 'batch', summaries: [] }, [live]);
  assert.equal(summaries, 1);
  assert.equal(indexes, 1);
  assert.equal(identities, 2);
  assert.equal(
    (live as typeof live & { summaryIdentityPending?: boolean }).summaryIdentityPending,
    false
  );
});

it('多章节批量只重算变更及旧记录，保护人工摘要并允许单章显式重算', async () => {
  const service = makeService();
  const chapters = [51, 52, 53, 54].map((chapterNo) => ({
    chapterNo,
    title: `第${chapterNo}章`,
    content: `正文${chapterNo}`,
    summary: chapterNo === 54 ? '情节：人工\n人物：甲\n未收线：无' : '',
    summarySource: chapterNo === 54 ? 'manual' : 'fallback',
    updatedAt: new Date(),
    summaryInputFingerprint: undefined as string | undefined,
  }));
  const internals = service as never as Record<string, unknown>;
  internals.knowledgeStore = new Map([['p1', { chapters, indexVersion: 1 }]]);
  const calls: number[] = [];
  internals.summarizeChapterContent = async (chapter: (typeof chapters)[number]) => {
    calls.push(chapter.chapterNo);
    return {
      summary: `情节：事件${chapter.chapterNo}\n人物：甲\n未收线：无`,
      summarySource: 'llm',
    };
  };
  internals.indexChapterSummaryVectorWithRateLimit = async () => undefined;
  internals.extractAndMergeIdentityRelationsFromChapter = async () => undefined;
  internals.persistState = () => undefined;
  internals.persistStateAndAwaitPgSync = async () => undefined;
  const run = (internals.runSummaryJob as (...args: unknown[]) => Promise<void>).bind(service);
  const job = (scope: string) => ({ ...(jobRecord() as object), scope, summaries: [] });

  await run('p1', job('batch'), chapters);
  assert.deepEqual(calls, [51, 52, 53]);
  calls.length = 0;
  chapters[1]!.content = '第52章修改后的正文';
  await run(
    'p1',
    job('batch'),
    chapters.map((chapter) => ({ ...chapter }))
  );
  assert.deepEqual(calls, [52]);
  assert.match(chapters[3]!.summary, /人工/);
  assert.equal(chapters[3]!.summarySource, 'manual');

  calls.length = 0;
  chapters[2]!.summaryInputFingerprint = undefined; // 旧记录没有输入指纹
  await run('p1', job('batch'), chapters);
  assert.deepEqual(calls, [53]);
  calls.length = 0;
  await run('p1', job('single'), [chapters[0]]);
  assert.deepEqual(calls, [51]);
});
