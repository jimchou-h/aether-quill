import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Readable } from 'node:stream';
import axios from 'axios';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { identifyChapter } from './chapter-directory';
import { FileReviewSessionRepository } from './chapter-review-session.repository';
import { ChapterSegmentReview } from './chapter-segment-review';
import { ProjectsService } from './projects.service';
import { ContinuityStateStore } from './direct-rewrite-continuity-state';
import { hashChapterContent } from './chapter-content-hash.util';

const originalDatabaseUrl = process.env.DATABASE_URL;
before(() => {
  delete process.env.DATABASE_URL;
});
after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

test('首段空状态补提取同一操作并在确认后继承，正文不变', async () => {
  const service = Object.create(ProjectsService.prototype) as ProjectsService;
  const calls: Array<Record<string, unknown>> = [];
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
        chapterSynopsis: '',
        segments: [
          { segmentIndex: 1, plotChecklist: [] },
          { segmentIndex: 2, plotChecklist: [] },
        ],
      },
    }),
    generateOptimizeDraftSegment: async (input: Record<string, unknown>) => {
      calls.push(input);
      return {
        ok: true,
        segmentText: calls.length === 1 ? '林舟坐在门厅。' : '林舟继续等待。',
        continuityStateTail: '{"changes":[]}',
      };
    },
    callOrchestratorGeneratePlainTextDetailed: async (input: Record<string, unknown>) => {
      calls.push(input);
      return {
        completed: true,
        sawEnd: true,
        text: JSON.stringify({
          changes: [
            {
              subject: '林舟',
              field: 'location',
              value: '门厅',
              evidence: '林舟坐在门厅',
              timeline: 'main',
            },
          ],
        }),
      };
    },
  });
  const first = await service.startSegmentReview('p', 1, '改善表达', 'u');
  assert.ok('id' in first);
  assert.equal(first.pending, '林舟坐在门厅。');
  assert.equal(first.changes[0]?.value, '门厅');
  assert.equal(calls[1]?.phase, 'continuity-state-recovery');
  assert.equal(calls[1]?.operationId, calls[0]?.operationId);
  const second = await service.confirmSegmentReview('p', 1, first.id, first.pending, 0, 'u');
  assert.match(String(calls[2]?.prompt), /林舟｜location=门厅/);
  assert.equal(second.pending, '林舟继续等待。');
  assert.equal(calls.length, 3);
});

test('逐段改写等待确认后才生成下一段，并使用确认正文', async () => {
  const calls: Array<{ original: string; previousDraft?: string; index: number }> = [];
  const review = new ChapterSegmentReview(async (input) => {
    calls.push(input);
    return `成稿：${input.original}`;
  });

  const first = await review.start(['第一段', '第二段']);
  assert.deepEqual(calls, [{ original: '第一段', previousDraft: undefined, index: 0 }]);
  assert.equal(first.pending, '成稿：第一段');
  assert.equal(first.pendingOriginal, '第一段');
  assert.deepEqual(first.confirmed, []);

  const second = await review.confirm(first.id, '作者确认的第一段', 0);
  assert.deepEqual(calls, [
    { original: '第一段', previousDraft: undefined, index: 0 },
    { original: '第二段', previousDraft: '作者确认的第一段', index: 1 },
  ]);
  assert.deepEqual(second.confirmed, ['作者确认的第一段']);
  assert.equal(second.pending, '成稿：第二段');
  assert.equal(second.pendingOriginal, '第二段');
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
          {
            segmentIndex: 1,
            plotChecklist: [],
            continuityBoundaries: [{ kind: 'scene-change', anchor: '第一段' }],
          },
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
  assert.match(prompts[0]!, /"timeline":"main:1:1"/);
  assert.equal(first.pending, '成稿1');
  assert.deepEqual(
    first.timelineOptions.map((option) => option.id),
    ['main', 'main:1:1']
  );
  assert.match(first.timelineOptions[0]!.label, /第一段.*之前/);
  assert.match(first.timelineOptions[1]!.label, /第一段.*之后/);
  await assert.rejects(
    service.confirmSegmentReview('p', 1, first.id, '确认后的正文', 0, 'u', [
      { subject: '人', field: 'location', value: '车站', evidence: '确认后的正文' },
    ])
  );
  assert.equal(prompts.length, 1);
  const second = await service.confirmSegmentReview('p', 1, first.id, '确认后的正文', 0, 'u');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /确认后的正文/);
  assert.equal(second.pending, '成稿2');
  assert.deepEqual(second.timelineOptions, []);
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
      { event: 'content', data: calls.length === 1 ? '钥匙仍在周衡手里' : '周衡收起钥匙' },
      {
        event: 'content',
        data:
          calls.length === 1
            ? '<continuity-state>{"changes":[{"subject":"钥匙","field":"holder","value":"林岚","evidence":"钥匙仍在周衡手里"}]}</continuity-state>'
            : '<continuity-state>{"changes":[]}</continuity-state>',
      },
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
    await service.confirmSegmentReview('p', 1, first.id, first.pending, 0, 'u', [
      { subject: '钥匙', field: 'holder', value: '周衡', evidence: '钥匙仍在周衡手里' },
    ]);
    assert.equal(calls.length, 2);
    assert.ok(calls[0]!.operationId);
    assert.equal(calls[0]!.operationId, calls[1]!.operationId);
    assert.match(String(calls[1]!.prompt), /钥匙.*holder=周衡/);
    assert.doesNotMatch(String(calls[1]!.prompt), /holder=林岚/);
  } finally {
    axios.post = originalPost;
  }
});

test('作者纠正有原句依据的持有人后，下一段收到修正值', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const review = new ChapterSegmentReview(async (input) => {
    calls.push(input);
    return {
      text: input.index === 0 ? '钥匙仍在周衡手里' : '周衡收起钥匙',
      changes:
        input.index === 0
          ? [{ subject: '钥匙', field: 'holder', value: '林岚', evidence: '钥匙仍在周衡手里' }]
          : [],
      stateKnown: true,
    };
  });
  const first = await review.start(['原文一', '原文二']);
  assert.equal(first.changes[0]?.value, '林岚');
  await review.confirm(first.id, first.pending, 0, [
    { subject: '钥匙', field: 'holder', value: '周衡', evidence: '钥匙仍在周衡手里' },
  ]);
  assert.equal((calls[1]!.previousChanges as Array<{ value: string }>)[0]?.value, '周衡');
});

test('重写当前段保留已确认段，并以上一确认正文为基准', async () => {
  const calls: Array<{ index: number; previousDraft?: string }> = [];
  const review = new ChapterSegmentReview(async (input) => {
    calls.push(input);
    return `第${input.index}段第${calls.length}次`;
  });
  const first = await review.start(['一', '二']);
  const second = await review.confirm(first.id, '已确认首段', 0);
  const retried = await review.rewrite(first.id, 1);
  assert.deepEqual(retried.confirmed, ['已确认首段']);
  assert.notEqual(retried.pending, second.pending);
  assert.equal(retried.pendingOriginal, '二');
  assert.equal(calls[2]?.previousDraft, '已确认首段');
});

test('末段跨转场时也必须指定有效时间线', async () => {
  const review = new ChapterSegmentReview(async ({ index }) => ({
    text: '可核对正文',
    changes: [],
    stateKnown: true,
    timelineOptions:
      index === 1
        ? [
            { id: 'main', label: '转场前' },
            { id: 'main:2:1', label: '转场后' },
          ]
        : [],
  }));
  const first = await review.start(['一', '二']);
  const second = await review.confirm(first.id, first.pending, 0);
  await assert.rejects(
    review.confirm(first.id, second.pending, 1, [
      { subject: '人', field: 'location', value: '车站', evidence: '可核对正文' },
    ])
  );
  const complete = await review.confirm(first.id, second.pending, 1, [
    {
      subject: '人',
      field: 'location',
      value: '车站',
      evidence: '可核对正文',
      timeline: 'main:2:1',
    },
  ]);
  assert.equal(complete.pending, '');
  assert.equal('pendingOriginal' in complete, false);
});

test('序列化衔接状态后可在重启中保留事实和时间线', () => {
  const state = new ContinuityStateStore();
  const first = state.beginSegment([], 1);
  state.apply(
    '{"changes":[{"subject":"钥匙","field":"holder","value":"周衡","evidence":"周衡拿着钥匙"}]}',
    '周衡拿着钥匙',
    first.allowedTimelines,
    first.endTimeline
  );
  const snapshot = state.snapshot();
  assert.equal(snapshot.entries[0]?.[0], '["main","钥匙","holder"]');
  // File-mode checkpoints from before the change stored raw NUL separators.
  const legacy = {
    ...snapshot,
    entries: snapshot.entries.map(([, entry]): (typeof snapshot.entries)[number] => [
      `${entry.timeline}\u0000${entry.subject}\u0000${entry.field}`,
      entry,
    ]),
  };
  const restored = ContinuityStateStore.restore(JSON.parse(JSON.stringify(legacy)));
  assert.match(restored.format('钥匙', ['main']), /钥匙.*holder=周衡/);
  restored.apply(
    '{"changes":[{"subject":"钥匙","field":"holder","value":"林岚","evidence":"林岚拿着钥匙"}]}',
    '林岚拿着钥匙',
    first.allowedTimelines,
    first.endTimeline
  );
  assert.equal(restored.snapshot().entries.length, 1);
  const next = restored.beginSegment([{ kind: 'scene-change', anchor: '到家后' }], 2);
  assert.match(restored.format('钥匙', [next.endTimeline]), /钥匙.*holder=林岚/);
  assert.equal(restored.snapshot().entries.length, 2);
  assert.ok(restored.snapshot().entries.every(([key]) => !key.includes('\u0000')));
});

test('会话可序列化后重建并从待确认段继续', async () => {
  const generate = async (input: { original: string }) => `改写${input.original}`;
  const original = new ChapterSegmentReview(generate);
  const first = await original.start(['一', '二']);
  const saved = JSON.parse(JSON.stringify(original.snapshot(first.id)));
  assert.equal('pendingOriginal' in saved, false);
  const restored = new ChapterSegmentReview(generate);
  restored.restore(saved);
  const next = await restored.confirm(first.id, first.pending, 0);
  assert.deepEqual(next.confirmed, ['改写一']);
  assert.equal(next.pending, '改写二');
});

test('按原启动请求中断逐段改写，并丢弃准备与首段生成迟到结果', { timeout: 10_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aq-cancel-segment-start-'));
  const repo = new FileReviewSessionRepository<null, Record<string, unknown>>(
    join(dir, 'review.json')
  );
  const service = Object.create(ProjectsService.prototype) as ProjectsService;
  type Phase = 'context' | 'plot' | 'draft';
  let block: {
    phase: Phase;
    started: (signal: AbortSignal) => void;
    done: Promise<void>;
  } | null = null;
  let plotCalls = 0;
  let draftCalls = 0;
  async function pause(phase: Phase, signal: AbortSignal) {
    if (block?.phase !== phase) return;
    block.started(signal);
    await block.done;
  }
  Object.assign(service, {
    reviewRepository: repo,
    checkAccess: () => undefined,
    getProjectOrThrow: () => ({}),
    ensureProjectState: () => undefined,
    knowledgeStore: new Map([
      [
        'p',
        {
          chapters: [
            {
              chapterNo: 1,
              title: '章',
              content: '第一段。\n\n第二段。',
              updatedAt: new Date('2026-01-01'),
            },
          ],
        },
      ],
    ]),
    settingsStore: new Map([['p', {}]]),
    personasStore: new Map([['p', []]]),
    syncProjectContextToOrchestrator: (...args: unknown[]) =>
      pause('context', args[6] as AbortSignal),
    resolveSelectedRelationEvents: () => [],
    resolveChapterOptimizeConfig: () => ({
      segmentationEnabled: true,
      singleSegmentThreshold: 0,
      segmentCharSize: 4,
    }),
    preparePlotContext: async ({ signal }: { signal: AbortSignal }) => {
      plotCalls++;
      await pause('plot', signal);
      return {
        ok: true,
        value: {
          chapterSynopsis: '故事',
          segments: [
            { segmentIndex: 1, plotChecklist: [] },
            { segmentIndex: 2, plotChecklist: [] },
          ],
        },
      };
    },
    generateOptimizeDraftSegment: async ({ signal }: { signal: AbortSignal }) => {
      draftCalls++;
      await pause('draft', signal);
      return { ok: true, segmentText: '成稿', continuityStateTail: '{"changes":[]}' };
    },
  });
  const start = (startRequestId: string, user = 'u') =>
    service.startSegmentReview('p', 1, '改善表达', user, [], [], startRequestId);
  try {
    const previous = await start('existing');
    assert.ok('id' in previous && 'status' in previous);
    const early = await service.cancelSegmentReviewStart('p', 1, 'delayed', 'u');
    assert.equal(early.status, 'cancelled');
    assert.equal((await service.getSegmentReview('p', 1, 'u'))?.id, previous.id);
    const replay = await start('delayed');
    assert.ok('status' in replay);
    assert.equal(replay.status, 'cancelled');
    assert.equal(plotCalls, 1);
    assert.equal(draftCalls, 1);
    const otherAuthor = await start('delayed', 'other');
    assert.ok('status' in otherAuthor);
    assert.equal(otherAuthor.status, 'waiting');

    for (const phase of ['context', 'plot', 'draft'] as const) {
      let started!: (signal: AbortSignal) => void;
      let release!: () => void;
      const active = new Promise<AbortSignal>((resolve) => (started = resolve));
      block = { phase, started, done: new Promise<void>((resolve) => (release = resolve)) };
      const delayed = assert.rejects(start(phase));
      const signal = await active;
      const before: { plotCalls: number; draftCalls: number } = { plotCalls, draftCalls };
      try {
        const cancelled = await service.cancelSegmentReviewStart('p', 1, phase, 'u');
        assert.equal(cancelled.status, 'cancelled');
        assert.equal(signal.aborted, true);
        assert.equal(
          (await service.cancelSegmentReviewStart('p', 1, phase, 'u')).revision,
          cancelled.revision
        );
      } finally {
        release();
        block = null;
      }
      await delayed;
      assert.deepEqual({ plotCalls, draftCalls }, before);
      const latest = await service.getSegmentReview('p', 1, 'u');
      assert.equal(latest?.status, 'cancelled');
      assert.equal(latest?.pending, '');
    }

    const prepared = await start('prepared');
    assert.ok('id' in prepared);
    const preparedCancellation = await service.cancelSegmentReviewStart('p', 1, 'prepared', 'u');
    assert.equal(preparedCancellation.id, prepared.id);
    assert.equal(preparedCancellation.status, 'cancelled');

    const next = await start('advanced');
    assert.ok('id' in next && 'revision' in next && typeof next.revision === 'number');
    await service.confirmSegmentReview(
      'p',
      1,
      next.id,
      next.pending,
      0,
      'u',
      [],
      false,
      next.revision,
      'continue'
    );
    await assert.rejects(
      service.cancelSegmentReviewStart('p', 1, 'advanced', 'u'),
      /已进入后续步骤/
    );

    const resumed = await start('resume');
    assert.ok('id' in resumed && 'revision' in resumed && typeof resumed.revision === 'number');
    let started!: (signal: AbortSignal) => void;
    let release!: () => void;
    const active = new Promise<AbortSignal>((resolve) => (started = resolve));
    block = { phase: 'draft', started, done: new Promise<void>((resolve) => (release = resolve)) };
    const finishing = assert.rejects(
      service.confirmSegmentReview(
        'p',
        1,
        resumed.id,
        '确认的正文',
        0,
        'u',
        [],
        false,
        resumed.revision,
        'later'
      )
    );
    const signal = await active;
    try {
      await assert.rejects(service.cancelSegmentReviewStart('p', 1, 'resume', 'u'));
      assert.equal(signal.aborted, false);
      const cancelled = await service.cancelSegmentReview(
        'p',
        1,
        resumed.id,
        resumed.revision,
        'u'
      );
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(signal.aborted, true);
      assert.equal(cancelled.pending, '确认的正文');
      assert.deepEqual(cancelled.confirmed, []);
    } finally {
      release();
    }
    await finishing;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('文件会话跨服务重启恢复并从确认段继续，不重新梳理', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aq-segment-restart-'));
  let calls = 0;
  let plots = 0;
  let applies = 0;
  const chapter = {
    chapterNo: 1,
    title: '章',
    content: '第一段。\n\n第二段。',
    updatedAt: new Date('2026-01-01'),
  };
  const create = () => {
    const service = Object.create(ProjectsService.prototype) as ProjectsService;
    Object.assign(service, {
      reviewRepository: new FileReviewSessionRepository(join(dir, 'review.json')),
      storagePath: join(dir, 'workspace.json'),
      checkAccess: () => undefined,
      getProjectOrThrow: () => ({}),
      ensureProjectState: () => undefined,
      knowledgeStore: new Map([['p', { chapters: [chapter] }]]),
      settingsStore: new Map([['p', {}]]),
      personasStore: new Map([['p', []]]),
      syncProjectContextToOrchestrator: async () => undefined,
      resolveSelectedRelationEvents: () => [],
      resolveChapterOptimizeConfig: () => ({
        segmentationEnabled: true,
        singleSegmentThreshold: 0,
        segmentCharSize: 4,
      }),
      preparePlotContext: async () => {
        plots++;
        return {
          ok: true,
          value: {
            chapterSynopsis: '故事',
            segments: [
              { segmentIndex: 1, plotChecklist: [] },
              { segmentIndex: 2, plotChecklist: [] },
            ],
          },
        };
      },
      generateOptimizeDraftSegment: async (input: { onContent?: (text: string) => void }) => {
        const segmentText = `成稿${++calls}`;
        input.onContent?.(segmentText);
        return { ok: true, segmentText, continuityStateTail: '{"changes":[]}' };
      },
      applyChapterOptimization: async (
        _project: string,
        _number: number,
        payload: { draftText: string },
        _user: string,
        hooks: {
          onPrepared: (prepared: { contentHash: string; updatedAt: string }) => Promise<void>;
          onCommitted: () => void;
        }
      ) => {
        applies++;
        await hooks.onPrepared({
          contentHash: hashChapterContent(payload.draftText),
          updatedAt: new Date('2026-01-02').toISOString(),
        });
        chapter.content = payload.draftText;
        chapter.updatedAt = new Date('2026-01-02');
        await writeFile(
          join(dir, 'workspace.json'),
          JSON.stringify({
            knowledge: {
              p: { chapters: [{ ...chapter, updatedAt: chapter.updatedAt.toISOString() }] },
            },
          })
        );
        hooks.onCommitted();
        return { chapter };
      },
    });
    return service;
  };
  try {
    const streamEvents: string[] = [];
    const first = await create().startSegmentReview('p', 1, '改善表达', 'u', [], [], 'start-key', {
      onSegmentStart: ({ pendingOriginal, segmentIndex }) =>
        streamEvents.push(`start:${segmentIndex}:${pendingOriginal}`),
      onContent: (chunk) => streamEvents.push(`content:${chunk}`),
    });
    assert.deepEqual(streamEvents, ['start:1:第一段。\n\n', 'content:成稿1']);
    assert.ok('id' in first && 'revision' in first);
    assert.ok(typeof first.revision === 'number');
    assert.equal(first.pendingOriginal, '第一段。\n\n');
    const repo = new FileReviewSessionRepository<Record<string, unknown>, Record<string, unknown>>(
      join(dir, 'review.json')
    );
    const interrupted = await repo.save(
      {
        id: first.id,
        projectId: 'p',
        chapterNo: 1,
        chapterId: identifyChapter('p', { chapterNo: 1 }),
        userId: 'u',
      },
      first.revision,
      { status: 'generating' }
    );
    assert.ok(interrupted);
    const restarted = create();
    const restored = await restarted.getSegmentReview('p', 1, 'u');
    assert.equal(restored?.pending, '成稿1');
    assert.equal(restored?.pendingOriginal, '第一段。\n\n');
    assert.equal(restored?.status, 'generating');
    assert.equal(restored?.canRetry, false);
    await assert.rejects(
      restarted.retrySegmentReview('p', 1, first.id, interrupted.revision, 'u', 'retry-key')
    );
    const failed = await repo.save(
      {
        id: first.id,
        projectId: 'p',
        chapterNo: 1,
        chapterId: identifyChapter('p', { chapterNo: 1 }),
        userId: 'u',
      },
      interrupted.revision,
      { status: 'failed' }
    );
    assert.ok(failed);
    const recovered = await restarted.retrySegmentReview(
      'p',
      1,
      first.id,
      failed.revision,
      'u',
      'retry-key'
    );
    assert.equal(recovered.status, 'waiting');
    assert.equal(calls, 1);
    const second = await restarted.confirmSegmentReview(
      'p',
      1,
      first.id,
      first.pending,
      0,
      'u',
      [],
      false,
      recovered.revision,
      'continue-key'
    );
    assert.equal(second.pending, '成稿2');
    assert.equal(second.pendingOriginal, '第二段。');
    assert.equal(plots, 1);
    assert.equal(calls, 2);
    assert.ok('revision' in second && typeof second.revision === 'number');
    const complete = await restarted.confirmSegmentReview(
      'p',
      1,
      first.id,
      second.pending,
      1,
      'u',
      [],
      false,
      second.revision,
      'last-key'
    );
    assert.ok('revision' in complete && typeof complete.revision === 'number');
    assert.equal('pendingOriginal' in complete, false);
    assert.ok('chapterOriginal' in complete && 'completedDraft' in complete);
    assert.equal(complete.chapterOriginal, '第一段。\n\n第二段。');
    assert.equal(complete.completedDraft, '成稿1\n\n成稿2');
    await assert.rejects(
      restarted.applySegmentReview(
        'p',
        1,
        first.id,
        complete.revision,
        'apply-key',
        'u',
        7 as never
      ),
      /正文必须是文本/
    );
    chapter.content = '并发修改';
    await assert.rejects(
      restarted.applySegmentReview('p', 1, first.id, complete.revision, 'apply-key', 'u')
    );
    chapter.content = '第一段。\n\n第二段。';
    const durable = new FileReviewSessionRepository<
      Record<string, unknown>,
      Record<string, unknown>
    >(join(dir, 'review.json'));
    let failApplied = true;
    Object.assign(restarted, {
      reviewRepository: {
        create: durable.create.bind(durable),
        get: durable.get.bind(durable),
        findLatest: durable.findLatest.bind(durable),
        findIdentityCandidates: durable.findIdentityCandidates.bind(durable),
        bind: durable.bind.bind(durable),
        save: async (...args: Parameters<typeof durable.save>) => {
          if (args[2].status === 'applied' && failApplied) {
            failApplied = false;
            throw new Error('写会话失败');
          }
          return durable.save(...args);
        },
      },
    });
    await assert.rejects(
      restarted.applySegmentReview(
        'p',
        1,
        first.id,
        complete.revision,
        'apply-key',
        'u',
        '作者编辑稿'
      )
    );
    const applied = await restarted.applySegmentReview(
      'p',
      1,
      first.id,
      complete.revision,
      'apply-key',
      'u',
      '作者编辑稿'
    );
    assert.equal(applied.status, 'applied');
    assert.equal(chapter.content, '作者编辑稿');
    await assert.rejects(
      restarted.applySegmentReview(
        'p',
        1,
        first.id,
        complete.revision,
        'apply-key',
        'u',
        '不同编辑稿'
      )
    );
    const replay = await restarted.applySegmentReview(
      'p',
      1,
      first.id,
      complete.revision,
      'apply-key',
      'u',
      '作者编辑稿'
    );
    assert.equal(replay.status, 'applied');
    const key = {
      id: first.id,
      projectId: 'p',
      chapterNo: 1,
      chapterId: identifyChapter('p', { chapterNo: 1 }),
      userId: 'u',
    };
    const stored = await durable.get(key);
    assert.ok(stored);
    await durable.save(key, stored.revision, {
      checkpoint: {
        ...stored.checkpoint,
        applyFingerprint: undefined,
        attemptFingerprint: 'legacy-continue-fingerprint',
      },
    });
    const legacyReplay = await restarted.applySegmentReview(
      'p',
      1,
      first.id,
      complete.revision,
      'apply-key',
      'u'
    );
    assert.equal(legacyReplay.status, 'applied');
    assert.equal(applies, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('生成过程中移动章节后可从新章号取消，旧位置和迟到结果不能覆盖草稿', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aq-segment-cancel-'));
  let started!: () => void;
  let release!: () => void;
  const called = new Promise<void>((resolve) => {
    started = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const service = Object.create(ProjectsService.prototype) as ProjectsService;
  const original = {
    chapterId: 'original-chapter',
    chapterNo: 1,
    title: '同名章',
    content: '第一段。\n\n第二段。',
    updatedAt: new Date('2026-01-01'),
  };
  const chapters = [original];
  Object.assign(service, {
    reviewRepository: new FileReviewSessionRepository(join(dir, 'review.json')),
    checkAccess: () => undefined,
    getProjectOrThrow: () => ({}),
    ensureProjectState: () => undefined,
    knowledgeStore: new Map([['p', { chapters }]]),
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
    generateOptimizeDraftSegment: async () => {
      calls++;
      if (calls === 2) {
        started();
        await wait;
      }
      return { ok: true, segmentText: `成稿${calls}`, continuityStateTail: '{"changes":[]}' };
    },
  });
  try {
    const first = await service.startSegmentReview('p', 1, '改善表达', 'u', [], [], 'start');
    assert.ok('id' in first && 'revision' in first && typeof first.revision === 'number');
    const pending = service.confirmSegmentReview(
      'p',
      1,
      first.id,
      '作者修改后的正文',
      0,
      'u',
      [],
      false,
      first.revision,
      'continue'
    );
    await called;
    original.chapterNo = 2;
    chapters.push({ ...original, chapterNo: 1, chapterId: 'replacement-chapter' });
    assert.equal(await service.getSegmentReview('p', 1, 'u'), null);
    await assert.rejects(
      service.getSegmentReview('p', 1, 'u', original.chapterId),
      /章节目录已变更/
    );
    await assert.rejects(
      service.cancelSegmentReview('p', 1, first.id, first.revision, 'u', 'stale-cancel')
    );
    const sameStart = await service.startSegmentReview('p', 2, '改善表达', 'u', [], [], 'start');
    assert.ok('id' in sameStart);
    assert.equal(sameStart.id, first.id);
    const cancelled = await service.cancelSegmentReview(
      'p',
      2,
      first.id,
      first.revision,
      'u',
      'cancel-key'
    );
    assert.equal(cancelled.status, 'cancelled');
    const replay = await service.cancelSegmentReview(
      'p',
      2,
      first.id,
      first.revision,
      'u',
      'cancel-key'
    );
    assert.equal(replay.revision, cancelled.revision);
    release();
    await assert.rejects(pending);
    const restored = await service.getSegmentReview('p', 2, 'u');
    assert.equal(restored?.pending, '作者修改后的正文');
    assert.equal(restored?.status, 'cancelled');
    assert.equal(calls, 2);
  } finally {
    release();
    await rm(dir, { recursive: true, force: true });
  }
});

test('下一段失败后重启保留作者编辑和纠偏，显式恢复才重试', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aq-segment-failed-confirm-'));
  let calls = 0;
  const prompts: string[] = [];
  const create = () => {
    const service = Object.create(ProjectsService.prototype) as ProjectsService;
    Object.assign(service, {
      reviewRepository: new FileReviewSessionRepository(join(dir, 'review.json')),
      checkAccess: () => undefined,
      getProjectOrThrow: () => ({}),
      ensureProjectState: () => undefined,
      knowledgeStore: new Map([
        [
          'p',
          {
            chapters: [
              {
                chapterNo: 1,
                title: '章',
                content: '第一段。\n\n第二段。',
                updatedAt: new Date('2026-01-01'),
              },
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
      generateOptimizeDraftSegment: async ({ prompt }: { prompt: string }) => {
        calls++;
        prompts.push(prompt);
        if (calls === 2) return { ok: false, segmentText: '', errorMessage: '供应商失败' };
        return {
          ok: true,
          segmentText: calls === 1 ? '钥匙在林岚手里' : '周衡收好钥匙',
          continuityStateTail: '{"changes":[]}',
        };
      },
    });
    return service;
  };
  try {
    const first = await create().startSegmentReview('p', 1, '改善表达', 'u', [], [], 'start');
    assert.ok('id' in first && 'revision' in first && typeof first.revision === 'number');
    const text = '钥匙仍在周衡手里';
    const changes = [{ subject: '钥匙', field: 'holder', value: '周衡', evidence: text }];
    await assert.rejects(
      create().confirmSegmentReview(
        'p',
        1,
        first.id,
        text,
        0,
        'u',
        changes,
        false,
        first.revision,
        'continue'
      )
    );
    const restarted = create();
    const failed = await restarted.getSegmentReview('p', 1, 'u');
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.pending, text);
    assert.equal(failed?.changes[0]?.value, '周衡');
    assert.equal(calls, 2);
    const recovered = await restarted.retrySegmentReview(
      'p',
      1,
      first.id,
      failed!.revision,
      'u',
      'recover'
    );
    assert.equal(calls, 2);
    const second = await restarted.confirmSegmentReview(
      'p',
      1,
      first.id,
      recovered.pending,
      0,
      'u',
      recovered.changes,
      false,
      recovered.revision,
      'continue-again'
    );
    assert.equal(second.pending, '周衡收好钥匙');
    assert.match(prompts[2]!, /holder=周衡/);
    assert.equal(calls, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('正式正文已落盘后人物同步失败，应用仍可按安全处理后的持久内容恢复', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aq-segment-apply-'));
  const file = join(dir, 'workspace.json');
  const repo = new FileReviewSessionRepository<Record<string, unknown>, Record<string, unknown>>(
    join(dir, 'review.json')
  );
  const original = '原章节正文';
  const updatedAt = new Date('2026-01-01T00:00:00Z');
  const chapter = {
    chapterNo: 1,
    title: '章',
    content: original,
    summary: '',
    updatedAt,
    isLocked: false,
  };
  const session = {
    id: 's',
    segments: ['一', '二'],
    confirmed: ['草稿一', '草稿二'],
    pending: '',
    segmentTotal: 2,
    changes: [],
    stateKnown: true,
    inheritedState: '',
    timelineOptions: [],
    busy: false,
    confirmedChanges: [[], []],
    confirmedUnknown: [false, false],
  };
  const now = updatedAt.toISOString();
  await repo.create({
    id: 's',
    projectId: 'p',
    chapterNo: 1,
    userId: 'u',
    revision: 0,
    status: 'waiting',
    baseUpdatedAt: now,
    baseContentHash: hashChapterContent(original),
    operationId: 'op',
    snapshot: {},
    checkpoint: { session },
    createdAt: now,
    updatedAt: now,
  });
  const service = Object.create(ProjectsService.prototype) as ProjectsService;
  Object.assign(service, {
    reviewRepository: repo,
    storagePath: file,
    checkAccess: () => undefined,
    getProjectOrThrow: () => ({}),
    ensureProjectState: () => undefined,
    knowledgeStore: new Map([['p', { chapters: [chapter], indexVersion: 0 }]]),
    settingsStore: new Map([['p', { updatePersonaOnSave: true }]]),
    runContentSafetyForText: async () => ({ blocked: false, text: '安全处理后的正文' }),
    bindLegacyPersonaSnapshots: () => false,
    relinkRelationEventsForProject: () => undefined,
    persistStateAndAwaitPgSync: async (scope: {
      type: string;
      stagedChapter?: typeof chapter;
      onDurable?: () => void;
    }) => {
      if (scope.type === 'chapter')
        await writeFile(
          file,
          JSON.stringify({
            knowledge: {
              p: {
                chapters: [
                  {
                    ...scope.stagedChapter,
                    updatedAt: scope.stagedChapter!.updatedAt.toISOString(),
                  },
                ],
              },
            },
          })
        );
      scope.onDurable?.();
    },
    syncPersonaGraphFromChapter: async () => {
      throw new Error('人物同步失败');
    },
  });
  try {
    const result = await service.applySegmentReview('p', 1, 's', 0, 'apply', 'u');
    assert.equal(result.status, 'applied');
    assert.equal(result.chapter.content, '安全处理后的正文');
    assert.ok('postprocessWarning' in result);
    assert.equal(result.postprocessWarning, '正文已应用，但后处理未完成');
    const replay = await service.applySegmentReview('p', 1, 's', 0, 'apply', 'u');
    assert.equal(replay.status, 'applied');
    assert.equal(replay.chapter.content, '安全处理后的正文');
    assert.ok('postprocessWarning' in replay);
    assert.equal(replay.postprocessWarning, '正文已应用，但后处理未完成');
    chapter.content = original;
    chapter.updatedAt = updatedAt;
    const secondSession = { ...session, id: 's2' };
    await repo.create({
      id: 's2',
      projectId: 'p',
      chapterNo: 1,
      userId: 'u',
      revision: 0,
      status: 'waiting',
      baseUpdatedAt: now,
      baseContentHash: hashChapterContent(original),
      operationId: 'op',
      snapshot: {},
      checkpoint: { session: secondSession },
      createdAt: now,
      updatedAt: now,
    });
    let failApplied = true;
    Object.assign(service, {
      reviewRepository: {
        create: repo.create.bind(repo),
        get: repo.get.bind(repo),
        findLatest: repo.findLatest.bind(repo),
        findIdentityCandidates: repo.findIdentityCandidates.bind(repo),
        bind: repo.bind.bind(repo),
        save: async (...args: Parameters<typeof repo.save>) => {
          if (args[2].status === 'applied' && failApplied) {
            failApplied = false;
            throw new Error('会话写入失败');
          }
          return repo.save(...args);
        },
      },
    });
    await assert.rejects(service.applySegmentReview('p', 1, 's2', 0, 'apply2', 'u'));
    const durable = await readFile(file, 'utf8');
    chapter.content = '仅内存变化';
    await writeFile(
      file,
      JSON.stringify({
        knowledge: {
          p: { chapters: [{ ...chapter, updatedAt: chapter.updatedAt.toISOString() }] },
        },
      })
    );
    await assert.rejects(service.applySegmentReview('p', 1, 's2', 0, 'apply2', 'u'));
    await writeFile(file, durable);
    const recovered = await service.applySegmentReview('p', 1, 's2', 0, 'apply2', 'u');
    assert.equal(recovered.status, 'applied');
    assert.equal(recovered.chapter.content, '安全处理后的正文');
    chapter.content = original;
    chapter.updatedAt = updatedAt;
    await assert.rejects(
      service.applyChapterOptimization(
        'p',
        1,
        { draftText: '普通改写', expectedChapterUpdatedAt: now },
        'u'
      ),
      /人物同步失败/
    );
    chapter.content = original;
    chapter.updatedAt = updatedAt;
    await writeFile(
      file,
      JSON.stringify({ knowledge: { p: { chapters: [{ ...chapter, updatedAt: now }] } } })
    );
    await repo.create({
      id: 's3',
      projectId: 'p',
      chapterNo: 1,
      userId: 'u',
      revision: 0,
      status: 'waiting',
      baseUpdatedAt: now,
      baseContentHash: hashChapterContent(original),
      operationId: 'op',
      snapshot: {},
      checkpoint: { session: { ...session, id: 's3' } },
      createdAt: now,
      updatedAt: now,
    });
    Object.assign(service, {
      persistStateAndAwaitPgSync: async () => {
        throw new Error('章节写入失败');
      },
    });
    await assert.rejects(
      service.applySegmentReview('p', 1, 's3', 0, 'apply3', 'u'),
      /章节写入失败/
    );
    assert.equal(
      (
        await repo.get({
          id: 's3',
          projectId: 'p',
          chapterNo: 1,
          chapterId: identifyChapter('p', { chapterNo: 1 }),
          userId: 'u',
        })
      )?.status,
      'waiting'
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
