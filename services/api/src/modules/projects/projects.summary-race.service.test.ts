import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { chapterSummaryFingerprint } from '@aether-quill/config';
import { ProjectsService } from './projects.service';

function makeService() {
  // 只覆盖 runSummaryJob 用到的依赖；构造器本身不发起 IO。
  return new ProjectsService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never
  );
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
