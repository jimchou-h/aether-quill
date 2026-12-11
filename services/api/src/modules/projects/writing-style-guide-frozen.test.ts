import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import axios from 'axios';
import { runContentSafetyPipeline } from './content-safety.pipeline';
import { ProjectsService } from './projects.service';

const PROJECT_ID = 'guide-frozen-test';
const FIRST_PARAGRAPH = '他潜入门厅，避开守卫。';
const SECOND_PARAGRAPH = '她在地牢里等着。';
const ORIGINAL_TEXT = `${FIRST_PARAGRAPH}\n\n${SECOND_PARAGRAPH}`;

const GUIDE = {
  version: 7,
  updatedAt: '2026-11-01T00:00:00.000Z',
  entries: [
    {
      id: 'entry-style',
      text: '冲突段落用短句推进。',
      scope: 'book',
      source: 'manual',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    },
  ],
};

type OrchestratorEvent = Record<string, unknown>;

function sseEvents(events: OrchestratorEvent[]) {
  return Readable.from(events.map((event) => Buffer.from(`data: ${JSON.stringify(event)}\n\n`)));
}

function completedSegment(text: string, traceId: string): OrchestratorEvent[] {
  return [
    { event: 'content', data: text.slice(0, 2) },
    { event: 'content', data: text.slice(2) },
    { event: 'end', traceId },
  ];
}

function plotAnalysis(): OrchestratorEvent[] {
  return [
    {
      event: 'content',
      data: JSON.stringify({
        chapterSynopsis: '主角潜入地牢救人。',
        segments: [
          { segmentIndex: 1, plotChecklist: ['潜入门厅'] },
          { segmentIndex: 2, plotChecklist: ['在地牢等待救援'] },
        ],
      }),
    },
    { event: 'end', traceId: 'plot-context' },
  ];
}

function createService(segmented: boolean, guide: unknown): ProjectsService {
  const service = Object.create(ProjectsService.prototype) as ProjectsService;
  Object.assign(service, {
    knowledgeStore: new Map([
      [
        PROJECT_ID,
        {
          chapters: [
            {
              chapterNo: 1,
              title: '中性样章',
              content: ORIGINAL_TEXT,
              summary: '',
              updatedAt: new Date('2026-11-02T00:00:00.000Z'),
            },
          ],
        },
      ],
    ]),
    settingsStore: new Map([[PROJECT_ID, { writingStyleGuide: guide }]]),
    personasStore: new Map([[PROJECT_ID, []]]),
    getProjectOrThrow: () => ({ id: PROJECT_ID }),
    ensureProjectState: () => undefined,
    resolveSelectedRelationEvents: () => [],
    syncProjectContextToOrchestrator: async () => undefined,
    resolveChapterOptimizeConfig: () => ({
      segmentationEnabled: segmented,
      singleSegmentThreshold: 0,
      segmentCharSize: Math.ceil(ORIGINAL_TEXT.length / 2),
    }),
    runContentSafetyForText: (_projectId: string, text: string, traceId: string, taskKey: string) =>
      runContentSafetyPipeline({ text, traceId, taskKey, enabled: false }),
  });
  return service;
}

interface PostedCall {
  templateKey: string;
  writingStyleGuide: unknown;
}

async function runDraft(input: {
  streams: OrchestratorEvent[][];
  segmented?: boolean;
  rewriteMode?: 'direct' | 'from-plan';
  guide: unknown;
}) {
  const originalPost = axios.post;
  const calls: PostedCall[] = [];
  axios.post = (async (_url: string, body: Record<string, unknown>) => {
    calls.push({
      templateKey: String(body.templateKey ?? ''),
      writingStyleGuide: body.writingStyleGuide,
    });
    const events = input.streams[calls.length - 1];
    assert.ok(events, '不应发起额外的编排或模型请求');
    return { data: sseEvents(events) };
  }) as typeof axios.post;

  const errors: string[] = [];
  const rewriteMode = input.rewriteMode ?? 'direct';

  try {
    await createService(input.segmented ?? true, input.guide).optimizeChapterDraftStream(
      PROJECT_ID,
      1,
      {
        instruction: '保留事件与段落结构，调整表达。',
        rewriteMode,
        ...(rewriteMode === 'from-plan' ? { planText: '保留事实，改善表达。' } : {}),
      },
      undefined,
      {
        onStart: () => undefined,
        onStage: () => undefined,
        onContent: () => undefined,
        onEnd: () => undefined,
        onError: (message) => errors.push(message),
      }
    );
    return { calls, errors };
  } finally {
    axios.post = originalPost;
  }
}

test('from-plan segments share the frozen guide snapshot', async () => {
  const result = await runDraft({
    rewriteMode: 'from-plan',
    guide: GUIDE,
    streams: [
      completedSegment(FIRST_PARAGRAPH, 'segment-1'),
      completedSegment(SECOND_PARAGRAPH, 'segment-2'),
    ],
  });

  assert.deepEqual(result.errors, []);
  assert.equal(result.calls.length, 2);
  assert.ok(result.calls.every((call) => call.templateKey === 'chapter.optimize.draft'));
  for (const call of result.calls) {
    const guide = call.writingStyleGuide as { version: number; entryIds: string[]; block: string };
    assert.equal(guide.version, 7);
    assert.deepEqual(guide.entryIds, ['entry-style']);
    assert.match(guide.block, /【项目文风指南 v7】/);
    assert.match(guide.block, /- \[全书\] 冲突段落用短句推进。/);
  }
});

test('direct draft freezes the guide for body calls only', async () => {
  const result = await runDraft({
    guide: GUIDE,
    streams: [
      plotAnalysis(),
      completedSegment(FIRST_PARAGRAPH, 'segment-1'),
      completedSegment(SECOND_PARAGRAPH, 'segment-2'),
    ],
  });

  assert.deepEqual(result.errors, []);
  assert.equal(result.calls[0]?.templateKey, 'chapter.optimize.plot-context');
  assert.equal(result.calls[0]?.writingStyleGuide, undefined);
  const bodyCalls = result.calls.filter(
    (call) => call.templateKey === 'chapter.optimize.direct-draft'
  );
  assert.equal(bodyCalls.length, 2);
  for (const call of bodyCalls) {
    assert.equal((call.writingStyleGuide as { version: number }).version, 7);
    assert.deepEqual((call.writingStyleGuide as { entryIds: string[] }).entryIds, ['entry-style']);
  }
});

test('an empty guide still freezes an explicit empty block', async () => {
  const result = await runDraft({
    rewriteMode: 'from-plan',
    guide: { version: 0, entries: [], updatedAt: null },
    streams: [
      completedSegment(FIRST_PARAGRAPH, 'segment-1'),
      completedSegment(SECOND_PARAGRAPH, 'segment-2'),
    ],
  });

  assert.deepEqual(result.errors, []);
  assert.equal(result.calls.length, 2);
  for (const call of result.calls) {
    assert.deepEqual(call.writingStyleGuide, { version: 0, entryIds: [], block: '' });
  }
});
