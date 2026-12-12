import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import axios from 'axios';
import { runContentSafetyPipeline } from './content-safety.pipeline';
import { ProjectsService } from './projects.service';
import { parsePlotContextResult, splitIntoSegments } from './chapter-optimize.util';
import {
  CONTINUITY_STATE_FIELD_LABELS,
  recoverContinuityStateTail,
  repairMissingContinuityTimelines,
  validateContinuityStateTail,
} from './direct-rewrite-continuity-state';

test('review timeline repair requires unique ordered anchors and evidence and rejects ambiguity', () => {
  const prose = '林舟坐下。三天后，林舟站起。';
  const item = { subject: '林舟', field: 'posture', value: '坐着', evidence: '林舟坐下' };
  const input = {
    prose,
    raw: JSON.stringify({ changes: [item, { ...item, value: '站着', evidence: '林舟站起' }] }),
    scopes: [
      {
        kind: 'time-jump' as const,
        anchor: '三天后',
        beforeTimeline: 'main',
        afterTimeline: 'main:1:1',
      },
    ],
    allowedTimelines: new Set(['main', 'main:1:1']),
    defaultTimeline: 'main:1:1',
  };
  const repaired = repairMissingContinuityTimelines(input);
  assert.ok(repaired);
  assert.deepEqual(
    JSON.parse(repaired).changes.map((v: { timeline: string }) => v.timeline),
    ['main', 'main:1:1']
  );
  assert.equal(repairMissingContinuityTimelines({ ...input, prose: `${prose}三天后` }), undefined);
  assert.equal(
    repairMissingContinuityTimelines({ ...input, prose: `${prose}林舟坐下` }),
    undefined
  );
  assert.equal(
    repairMissingContinuityTimelines({ ...input, prose: '林舟坐下。数日后，林舟站起。' }),
    undefined
  );
  assert.equal(
    repairMissingContinuityTimelines({
      ...input,
      raw: JSON.stringify({ changes: [{ ...item, evidence: '坐下。三天后' }] }),
    }),
    undefined
  );
  assert.equal(
    repairMissingContinuityTimelines({
      ...input,
      raw: JSON.stringify({
        changes: [
          { ...item, timeline: 'wrong' },
          { ...item, evidence: '林舟站起' },
        ],
      }),
    }),
    undefined
  );
  assert.equal(
    repairMissingContinuityTimelines({
      ...input,
      raw: JSON.stringify({
        changes: [
          { ...item, timeline: 'main:1:1' },
          { ...item, evidence: '林舟站起' },
        ],
      }),
    }),
    undefined
  );
});

test('review recovery is bounded and keeps exact evidence and timeline validation', async () => {
  const prose = '林舟坐在门厅。';
  const valid = JSON.stringify({
    changes: [
      {
        subject: '林舟',
        field: 'location',
        value: '门厅',
        evidence: '林舟坐在门厅',
        timeline: 'main',
      },
    ],
  });
  const input = {
    raw: '{"changes":[]}',
    prose,
    allowedTimelines: new Set(['main']),
    defaultTimeline: 'main',
    requireTimeline: false,
    establishFacts: true,
  };
  let calls = 0;
  const recovered = await recoverContinuityStateTail({
    ...input,
    extract: async () => {
      calls++;
      return valid;
    },
  });
  assert.equal(recovered.validation.status, 'valid');
  assert.equal(calls, 1);
  const invalid = await recoverContinuityStateTail({
    ...input,
    raw: '',
    extract: async () =>
      JSON.stringify({
        changes: [
          {
            subject: '林舟',
            field: 'location',
            value: '门厅',
            evidence: '不存在',
            timeline: 'main',
          },
        ],
      }),
  });
  assert.equal(invalid.validation.status, 'invalid');
  const empty = await recoverContinuityStateTail({
    ...input,
    extract: async () => '{"changes":[]}',
  });
  assert.equal(empty.validation.status, 'valid-empty');
  const retained = await recoverContinuityStateTail({
    ...input,
    extract: async () => {
      throw new Error('unavailable');
    },
  });
  assert.equal(retained.validation.status, 'valid-empty');
  await recoverContinuityStateTail({
    ...input,
    raw: valid,
    extract: async () => {
      calls++;
      return '';
    },
  });
  await recoverContinuityStateTail({
    ...input,
    establishFacts: false,
    extract: async () => {
      calls++;
      return '';
    },
  });
  assert.equal(calls, 1);
  const wrongTimeline = await recoverContinuityStateTail({
    ...input,
    raw: '',
    requireTimeline: true,
    extract: async () =>
      JSON.stringify({
        changes: [
          {
            subject: '林舟',
            field: 'location',
            value: '门厅',
            evidence: '林舟坐在门厅',
            timeline: 'other',
          },
        ],
      }),
  });
  assert.equal(wrongTimeline.validation.status, 'invalid');
});

const PROJECT_ID = 'continuity-state-test';
const ORIGINAL = [
  'A坐在房间里。',
  'A脱下外套，挂在门后。',
  'A和B谈了很久。',
  'A伸手去取钥匙。',
].join('\n\n');

type Event = Record<string, unknown>;

function stream(events: Event[]) {
  return Readable.from(events.map((event) => Buffer.from(`data: ${JSON.stringify(event)}\n\n`)));
}

function completed(prose: string, changes: unknown[] = []): Event[] {
  const tail = `<continuity-state>${JSON.stringify({ changes })}</continuity-state>`;
  return [
    { event: 'content', data: prose },
    { event: 'content', data: tail.slice(0, 13) },
    { event: 'content', data: tail.slice(13) },
    { event: 'end', traceId: 'body' },
  ];
}

type Boundary = {
  segmentIndex: number;
  kind: 'time-jump' | 'scene-change' | 'flashback' | 'return';
  anchor: string;
};

function createService(content = ORIGINAL, boundaries: Boundary[] = []): ProjectsService {
  const service = Object.create(ProjectsService.prototype) as ProjectsService;
  // 本组每个 mock 成稿对应一个原文章节段落，单段预算应能容纳最长的原文段落。
  const segmentCharSize = Math.max(...content.split('\n\n').map((paragraph) => paragraph.length));
  Object.assign(service, {
    knowledgeStore: new Map([
      [
        PROJECT_ID,
        {
          chapters: [{ chapterNo: 1, title: '样章', content, summary: '', updatedAt: new Date() }],
        },
      ],
    ]),
    settingsStore: new Map([[PROJECT_ID, {}]]),
    personasStore: new Map([[PROJECT_ID, []]]),
    getProjectOrThrow: () => ({ id: PROJECT_ID }),
    ensureProjectState: () => undefined,
    resolveSelectedRelationEvents: () => [],
    syncProjectContextToOrchestrator: async () => undefined,
    resolveChapterOptimizeConfig: () => ({
      segmentationEnabled: true,
      singleSegmentThreshold: 0,
      segmentCharSize,
    }),
    preparePlotContext: async ({ segments }: { segments: Array<{ index: number }> }) => ({
      ok: true,
      value: {
        chapterSynopsis: '连续场景。',
        segments: segments.map((segment) => ({
          segmentIndex: segment.index + 1,
          plotChecklist: ['保留本段事件'],
          continuityBoundaries: boundaries.filter(
            (boundary) => boundary.segmentIndex === segment.index + 1
          ),
        })),
      },
    }),
    runContentSafetyForText: (_projectId: string, text: string, traceId: string, taskKey: string) =>
      runContentSafetyPipeline({ text, traceId, taskKey, enabled: false }),
  });
  return service;
}

async function run(content: string, streams: Event[][], boundaries: Boundary[] = []) {
  const originalPost = axios.post;
  const prompts: string[] = [];
  const systemPrompts: string[] = [];
  axios.post = (async (_url: string, body: Record<string, unknown>) => {
    prompts.push(String(body.prompt ?? ''));
    systemPrompts.push(String(body.systemPromptOverride ?? ''));
    const events = streams[prompts.length - 1];
    assert.ok(events, '不应增加正文模型调用');
    return { data: stream(events) };
  }) as typeof axios.post;
  const visible: string[] = [];
  let finalDraftText = '';
  const errors: string[] = [];
  try {
    await createService(content, boundaries).optimizeChapterDraftStream(
      PROJECT_ID,
      1,
      { rewriteMode: 'direct', instruction: '改善表达。' },
      undefined,
      {
        onStart: () => undefined,
        onContent: (piece) => visible.push(piece),
        onEnd: (event) => {
          finalDraftText = event.finalDraftText;
        },
        onError: (message) => errors.push(message),
      }
    );
  } finally {
    axios.post = originalPost;
  }
  return { prompts, systemPrompts, visible: visible.join(''), finalDraftText, errors };
}

test('direct segments retain evidenced state across a silent segment without exposing metadata', async () => {
  const prose = ORIGINAL.split('\n\n');
  const result = await run(ORIGINAL, [
    completed(prose[0]!, [
      { subject: 'A', field: 'location', value: '房间', evidence: 'A坐在房间里' },
    ]),
    completed(prose[1]!, [
      {
        subject: 'A',
        field: 'clothing',
        value: '未穿外套',
        evidence: 'A脱下外套',
        timeline: 'main',
      },
      {
        subject: '外套',
        field: 'object_location',
        value: '门后',
        evidence: '挂在门后',
        timeline: 'main',
      },
    ]),
    completed(prose[2]!),
    completed(prose[3]!),
  ]);

  assert.equal(result.prompts.length, 4);
  assert.match(result.systemPrompts[0]!, /多段直接改写内部输出协议/);
  assert.match(result.systemPrompts[0]!, /只输出正文.*内部信封/);
  for (const [field, label] of Object.entries(CONTINUITY_STATE_FIELD_LABELS)) {
    assert.ok(result.prompts[0]!.includes(`${field}（${label}）`));
  }
  assert.match(result.prompts[0]!, /<continuity-state>\{"changes":\[\{.*"field":"location"/);
  assert.match(result.prompts[0]!, /"evidence":"林舟坐在门厅"/);
  assert.match(result.prompts[0]!, /首段或进入新场景时，即使没有发生变化，也要登记/);
  assert.match(result.prompts[0]!, /只有本段没有可靠且需要承接的状态事实时才输出 changes 空数组/);
  assert.match(result.prompts[1]!, /A｜location=房间｜当前确认/);
  assert.match(result.prompts[3]!, /A｜clothing=未穿外套｜当前确认/);
  assert.match(result.prompts[3]!, /外套｜object_location=门后｜当前确认/);
  assert.equal(result.visible.includes('continuity-state'), false);
  assert.equal(result.finalDraftText.includes('continuity-state'), false);
  assert.deepEqual(result.errors, []);
});

test('state footer validation distinguishes unsupported field IDs from a valid empty result', () => {
  const prose = '林舟走进门厅。';
  const scope = new Set(['main']);
  const candidate = { subject: '林舟', field: 'location', value: '门厅', evidence: '林舟走进门厅' };
  assert.equal(
    validateContinuityStateTail(JSON.stringify({ changes: [candidate] }), prose, scope, 'main')
      .status,
    'valid'
  );
  assert.deepEqual(validateContinuityStateTail('{"changes":[]}', prose, scope, 'main'), {
    status: 'valid-empty',
    changes: [],
  });
  assert.deepEqual(
    validateContinuityStateTail(
      JSON.stringify({ changes: [candidate, { ...candidate, field: '人物位置' }] }),
      prose,
      scope,
      'main'
    ),
    { status: 'invalid', changes: [] }
  );
});

test('a truncated state marker does not leak into streamed or final prose', async () => {
  const prose = ['A走进房间。', 'A脱下外套。', '两人继续交谈。', 'A伸手去取钥匙。'];
  const result = await run(prose.join('\n\n'), [
    completed(prose[0]!),
    [
      { event: 'content', data: prose[1] },
      { event: 'content', data: '<conti' },
      { event: 'content', data: 'nuity-sta' },
      { event: 'end', traceId: 'body' },
    ],
    completed(prose[2]!),
    completed(prose[3]!),
  ]);

  assert.equal(result.visible, prose.join('\n\n'));
  assert.equal(result.finalDraftText, prose.join('\n\n'));
  assert.deepEqual(result.errors, []);
});

test('an explicit anchored time jump downgrades volatile state before drafting', async () => {
  const content = ['A脱下外套。', '两人继续交谈。', '三天后，A来到车站。'].join('\n\n');
  const result = await run(
    content,
    [
      completed('A脱下外套。', [
        { subject: 'A', field: 'location', value: '房间', evidence: 'A脱下外套' },
      ]),
      completed('两人继续交谈。'),
      completed('三天后，A来到车站。'),
    ],
    [{ segmentIndex: 3, kind: 'time-jump', anchor: '三天后' }]
  );

  assert.equal(result.prompts.length, 3);
  assert.match(result.prompts[2]!, /A｜location=房间｜最后已知/);
  assert.match(result.prompts[2]!, /time-jump「三天后」/);
  assert.deepEqual(result.errors, []);
});

test('dialogue mentioning a future date is not a boundary unless plot context marks an anchored boundary', async () => {
  const content = ['A仍在门厅。', 'A说：“三天后我们见。”', 'A转身拿起门边的钥匙。'].join('\n\n');
  const result = await run(content, [
    completed('A仍在门厅。', [
      { subject: 'A', field: 'location', value: '门厅', evidence: 'A仍在门厅' },
    ]),
    completed('A说：“三天后我们见。”'),
    completed('A转身拿起门边的钥匙。'),
  ]);

  assert.match(result.prompts[2]!, /A｜location=门厅｜当前确认/);
  assert.equal(result.prompts[1]!.includes('time-jump边界'), false);
});

test('flashback state stays isolated and returning to main restores only the main snapshot', async () => {
  const content = [
    'A在门厅握着钥匙。',
    '她想起那年，幼时的A把木牌交给B。',
    '回到现实，A推开眼前的门。',
  ].join('\n\n');
  const result = await run(
    content,
    [
      completed('A在门厅握着钥匙。', [
        { subject: '钥匙', field: 'holder', value: 'A', evidence: '握着钥匙', timeline: 'main' },
      ]),
      completed('她想起那年，幼时的A把木牌交给B。', [
        {
          subject: '木牌',
          field: 'holder',
          value: 'B',
          evidence: '木牌交给B',
          timeline: 'flashback:2:1',
        },
      ]),
      completed('回到现实，A推开眼前的门。'),
    ],
    [
      { segmentIndex: 2, kind: 'flashback', anchor: '她想起那年' },
      { segmentIndex: 3, kind: 'return', anchor: '回到现实' },
    ]
  );

  assert.match(result.prompts[2]!, /钥匙｜holder=A/);
  assert.equal(result.prompts[2]!.includes('木牌｜holder=B'), false);
});

test('a mid-segment flashback keeps the pre-anchor main snapshot visible and requires scoped changes', async () => {
  const content = ['A在门厅握着钥匙。', 'A摸到钥匙，忽然想起那年把木牌交给B。'].join('\n\n');
  const result = await run(
    content,
    [
      completed('A在门厅握着钥匙。', [
        { subject: '钥匙', field: 'holder', value: 'A', evidence: '握着钥匙' },
      ]),
      completed('A摸到钥匙，忽然想起那年把木牌交给B。', [
        { subject: '木牌', field: 'holder', value: 'B', evidence: '木牌交给B' },
      ]),
    ],
    [{ segmentIndex: 2, kind: 'flashback', anchor: '忽然想起那年' }]
  );

  assert.match(result.prompts[1]!, /钥匙｜holder=A.*时空=main/);
  assert.match(result.prompts[1]!, /之前使用 timeline=main/);
  assert.match(result.prompts[1]!, /之后使用 timeline=flashback:2:1/);
});

test('a mid-segment jump preserves the pre-anchor current snapshot and only downgrades its post-anchor clone', async () => {
  const content = ['A坐在窗边。', 'A看完信。三天后，他来到车站。'].join('\n\n');
  const result = await run(
    content,
    [
      completed('A坐在窗边。', [
        { subject: 'A', field: 'posture', value: '坐着', evidence: '坐在窗边' },
      ]),
      completed('A看完信。三天后，他来到车站。', []),
    ],
    [{ segmentIndex: 2, kind: 'time-jump', anchor: '三天后' }]
  );

  assert.match(result.prompts[1]!, /A｜posture=坐着｜当前确认｜时空=main/);
  assert.match(result.prompts[1]!, /A｜posture=坐着｜最后已知｜时空=main:2:1/);
});

test('valid empty footer preserves certainty, while missing or atomically invalid footer downgrades prior facts', async () => {
  const content = ['A在门厅。', 'A保持沉默。', 'A继续等待。', 'A看向门口。'].join('\n\n');
  const invalidTail = completed('A保持沉默。', [
    { subject: 'A', field: 'location', value: '走廊', evidence: '不存在' },
    { subject: 'A', field: 'posture', value: '站立', evidence: 'A保持沉默' },
  ]);
  const missingFooter: Event[] = [
    { event: 'content', data: 'A继续等待。' },
    { event: 'end', traceId: 'body' },
  ];
  const result = await run(content, [
    completed('A在门厅。', [
      { subject: 'A', field: 'location', value: '门厅', evidence: 'A在门厅' },
    ]),
    invalidTail,
    missingFooter,
    completed('A看向门口。'),
  ]);

  assert.equal(
    result.prompts[2]!.includes('posture=站立'),
    false,
    'invalid tail must merge nothing'
  );
  assert.match(result.prompts[2]!, /A｜location=门厅｜最后已知/);
  assert.match(result.prompts[3]!, /A｜location=门厅｜最后已知/);

  const emptyResult = await run(['A在门厅。', 'A保持沉默。', 'A看向门口。'].join('\n\n'), [
    completed('A在门厅。', [
      { subject: 'A', field: 'location', value: '门厅', evidence: 'A在门厅' },
    ]),
    completed('A保持沉默。', []),
    completed('A看向门口。'),
  ]);
  assert.match(emptyResult.prompts[2]!, /A｜location=门厅｜当前确认/);
});

test('plot-context keeps legacy output compatible and degrades non-unique boundary anchors to uncertain', () => {
  const segments = splitIntoSegments('后来，A离开。后来，B抵达。\n\n两人见面。', '', 2);
  const parsed = parsePlotContextResult(
    JSON.stringify({
      chapterSynopsis: '先后离开与抵达。',
      segments: [
        {
          segmentIndex: 1,
          plotChecklist: ['A离开，B抵达'],
          continuityBoundaries: [{ kind: 'time-jump', anchor: '后来' }],
        },
        { segmentIndex: 2, plotChecklist: ['两人见面'] },
      ],
    }),
    2,
    segments
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value.segments[0]?.continuityBoundaries, []);
  assert.equal(parsed.value.segments[0]?.continuityBoundaryUncertain, true);
  assert.equal(parsed.value.segments[1]?.continuityBoundaryUncertain, false);
});
