import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Readable } from 'node:stream';
import axios from 'axios';
import { ChapterSegmentReview } from './chapter-segment-review';
import { ProjectsService } from './projects.service';

test('逐段改写等待确认后才生成下一段，并使用确认正文', async () => {
  const calls: Array<{ original: string; previousDraft?: string; index: number }> = [];
  const review = new ChapterSegmentReview(async (input) => {
    calls.push(input);
    return `成稿：${input.original}`;
  });

  const first = await review.start(['第一段', '第二段']);
  assert.deepEqual(calls, [{ original: '第一段', previousDraft: undefined, index: 0 }]);
  assert.equal(first.pending, '成稿：第一段');
  assert.deepEqual(first.confirmed, []);

  const second = await review.confirm(first.id, '作者确认的第一段', 0);
  assert.deepEqual(calls, [
    { original: '第一段', previousDraft: undefined, index: 0 },
    { original: '第二段', previousDraft: '作者确认的第一段', index: 1 },
  ]);
  assert.deepEqual(second.confirmed, ['作者确认的第一段']);
  assert.equal(second.pending, '成稿：第二段');
  await assert.rejects(review.confirm(first.id, '作者确认的第一段', 0));
  assert.equal(calls.length, 2);
});

test('服务入口首段结束后不调用下一段，确认正文进入下一段提示词', async () => {
  const service = Object.create(ProjectsService.prototype) as ProjectsService;
  const prompts: string[] = [];
  Object.assign(service, {
    checkAccess: () => undefined,
    getProjectOrThrow: () => ({}),
    ensureProjectState: () => undefined,
    knowledgeStore: new Map([
      [
        'p',
        {
          chapters: [
            { chapterNo: 1, title: '章', content: '第一段。\n\n第二段。', updatedAt: new Date() },
          ],
        },
      ],
    ]),
    settingsStore: new Map([['p', {}]]),
    personasStore: new Map([['p', []]]),
    syncProjectContextToOrchestrator: async () => undefined,
    resolveSelectedRelationEvents: () => [],
    resolveChapterOptimizeConfig: () => ({
      segmentationEnabled: true,
      singleSegmentThreshold: 0,
      segmentCharSize: 4,
    }),
    preparePlotContext: async () => ({
      ok: true,
      value: {
        chapterSynopsis: '故事',
        segments: [
          { segmentIndex: 1, plotChecklist: [] },
          { segmentIndex: 2, plotChecklist: [] },
        ],
      },
    }),
    generateOptimizeDraftSegment: async (input: { prompt: string }) => {
      prompts.push(input.prompt);
      return { ok: true, segmentText: `成稿${prompts.length}` };
    },
  });
  const first = await service.startSegmentReview('p', 1, '改善表达', 'u');
  assert.ok('id' in first);
  assert.equal(prompts.length, 1);
  assert.equal(first.pending, '成稿1');
  const second = await service.confirmSegmentReview('p', 1, first.id, '确认后的正文', 0, 'u');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /确认后的正文/);
  assert.equal(second.pending, '成稿2');
});

test('真实正文调用每次只生成一段，并沿用操作标识', async () => {
  const service = Object.create(ProjectsService.prototype) as ProjectsService;
  Object.assign(service, {
    checkAccess: () => undefined,
    getProjectOrThrow: () => ({}),
    ensureProjectState: () => undefined,
    knowledgeStore: new Map([
      [
        'p',
        {
          chapters: [
            { chapterNo: 1, title: '章', content: '第一段。\n\n第二段。', updatedAt: new Date() },
          ],
        },
      ],
    ]),
    settingsStore: new Map([['p', {}]]),
    personasStore: new Map([['p', []]]),
    syncProjectContextToOrchestrator: async () => undefined,
    resolveSelectedRelationEvents: () => [],
    resolveChapterOptimizeConfig: () => ({
      segmentationEnabled: true,
      singleSegmentThreshold: 0,
      segmentCharSize: 4,
    }),
    preparePlotContext: async () => ({
      ok: true,
      value: {
        chapterSynopsis: '故事',
        segments: [
          { segmentIndex: 1, plotChecklist: [] },
          { segmentIndex: 2, plotChecklist: [] },
        ],
      },
    }),
    getRagOrchestratorUrl: () => 'http://fixture',
  });
  const calls: Array<Record<string, unknown>> = [];
  const originalPost = axios.post;
  axios.post = (async (_url: string, body: Record<string, unknown>) => {
    calls.push(body);
    const events = [
      { event: 'content', data: `成稿${calls.length}` },
      { event: 'content', data: '<continuity-state>{"changes":[]}</continuity-state>' },
      { event: 'end', traceId: 'body' },
    ];
    return {
      data: Readable.from(events.map((event) => Buffer.from(`data: ${JSON.stringify(event)}\n\n`))),
    };
  }) as typeof axios.post;
  try {
    const first = await service.startSegmentReview('p', 1, '改善表达', 'u');
    assert.ok('id' in first);
    assert.equal(calls.length, 1);
    await service.confirmSegmentReview('p', 1, first.id, first.pending, 0, 'u');
    assert.equal(calls.length, 2);
    assert.ok(calls[0]!.operationId);
    assert.equal(calls[0]!.operationId, calls[1]!.operationId);
    assert.match(String(calls[1]!.prompt), /成稿1/);
  } finally {
    axios.post = originalPost;
  }
});
