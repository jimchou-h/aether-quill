import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProjectsService } from './projects.service';

interface GuideHarness {
  settingsStore: Map<
    string,
    {
      writingStyleGuide?: unknown;
      updatedAt: Date;
    }
  >;
  knowledgeStore: Map<
    string,
    {
      chapters: Array<{
        chapterNo: number;
        title: string;
        content: string;
        contentHash?: string;
        updatedAt: Date;
      }>;
    }
  >;
  personasStore: Map<string, unknown>;
  checkAccess: () => void;
  getProjectOrThrow: () => void;
  ensureProjectState: () => void;
  writeProjectSettingsJson: () => void;
  syncProjectContextToOrchestrator: () => Promise<void>;
  callOrchestratorGeneratePlainTextDetailed: (input: Record<string, unknown>) => Promise<{
    text: string;
    traceId: string;
    completed: boolean;
    finishReason: string | null;
    sawEnd: boolean;
  }>;
  getWritingStyleGuide: ProjectsService['getWritingStyleGuide'];
  saveWritingStyleGuide: ProjectsService['saveWritingStyleGuide'];
  extractWritingStyleGuide: (
    projectId: string,
    payload: unknown,
    userId?: string
  ) => Promise<{
    traceId: string;
    guideVersion: number;
    chapters: Array<{ chapterNo: number; title: string; contentHash: string }>;
    suggestions: Array<{ suggestionId: string; quote?: string; baseEntryId?: string }>;
    unverified: Array<{ reason: string }>;
  }>;
}

const PROJECT_ID = 'p1';
const CONTENT = '第一段。\n\n第二段有“短句。”收束。';

const entry = {
  id: 'entry-1',
  text: '叙述保持近距离视角。',
  scope: 'book',
  source: 'manual',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function createHarness(
  options: {
    guide?: unknown;
    chapters?: GuideHarness['knowledgeStore'] extends Map<string, infer T>
      ? T extends { chapters: infer C }
        ? C
        : never
      : never;
    orchestrator?: GuideHarness['callOrchestratorGeneratePlainTextDetailed'];
  } = {}
): GuideHarness {
  const service = Object.create(ProjectsService.prototype) as unknown as GuideHarness;
  service.settingsStore = new Map([
    [PROJECT_ID, { writingStyleGuide: options.guide, updatedAt: new Date('2026-01-01') }],
  ]);
  service.knowledgeStore = new Map([
    [
      PROJECT_ID,
      {
        chapters: options.chapters ?? [
          {
            chapterNo: 1,
            title: '雨夜',
            content: CONTENT,
            contentHash: 'hash-1',
            updatedAt: new Date('2026-01-02T00:00:00.000Z'),
          },
        ],
      },
    ],
  ]);
  service.personasStore = new Map([[PROJECT_ID, []]]);
  service.checkAccess = () => undefined;
  service.getProjectOrThrow = () => undefined;
  service.ensureProjectState = () => undefined;
  service.writeProjectSettingsJson = () => undefined;
  service.syncProjectContextToOrchestrator = async () => undefined;
  service.callOrchestratorGeneratePlainTextDetailed =
    options.orchestrator ??
    (async () => ({
      text: '{"suggestions":[]}',
      traceId: 'trace-1',
      completed: true,
      finishReason: 'stop',
      sawEnd: true,
    }));
  return service;
}

function errorCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('getResponse' in error)) {
    return undefined;
  }
  const response = (error as { getResponse: () => unknown }).getResponse();
  return response && typeof response === 'object'
    ? ((response as { code?: number }).code ?? undefined)
    : undefined;
}

test('get returns an empty guide for projects without one', () => {
  const service = createHarness();
  assert.deepEqual(service.getWritingStyleGuide(PROJECT_ID), {
    version: 0,
    entries: [],
    updatedAt: null,
  });
});

test('get keeps legacy guides above the limit so the author can see every entry', () => {
  const entries = Array.from({ length: 21 }, (_, index) => ({
    ...entry,
    id: `entry-${index + 1}`,
    text: `偏好 ${index + 1}`,
  }));
  const service = createHarness({
    guide: { version: 5, entries, updatedAt: '2026-01-01T00:00:00.000Z' },
  });
  const guide = service.getWritingStyleGuide(PROJECT_ID);
  assert.equal(guide.entries.length, 21);
  assert.equal(guide.entries.at(-1)?.id, 'entry-21');
});

test('save rejects more than twenty entries with 1346', async () => {
  const service = createHarness({ guide: { version: 0, entries: [] } });
  const entries = Array.from({ length: 21 }, (_, index) => ({
    ...entry,
    id: `entry-${index + 1}`,
    text: `偏好 ${index + 1}`,
  }));
  try {
    await service.saveWritingStyleGuide(PROJECT_ID, { baseVersion: 0, entries });
    assert.fail('expected over-limit rejection');
  } catch (error) {
    assert.equal(errorCode(error), 1346);
  }
});

test('save bumps the version and keeps createdAt for unchanged entries', async () => {
  const service = createHarness({
    guide: { version: 3, entries: [entry], updatedAt: '2026-01-01T00:00:00.000Z' },
  });
  const saved = (await service.saveWritingStyleGuide(
    PROJECT_ID,
    {
      baseVersion: 3,
      entries: [{ ...entry, text: '叙述保持近距离视角，句长克制。' }],
    },
    'u1'
  )) as { version: number; entries: Array<{ createdAt: string; updatedAt: string }> };
  assert.equal(saved.version, 4);
  assert.equal(saved.entries[0]?.createdAt, entry.createdAt);
  assert.notEqual(saved.entries[0]?.updatedAt, entry.updatedAt);
});

test('save and read preserve the original evidence and appended evidence', async () => {
  const first = {
    chapterNo: 1,
    chapterTitle: '雨夜',
    chapterUpdatedAt: '2026-01-01T00:00:00.000Z',
    contentHash: 'hash-1',
    quote: '第二段',
    startOffset: 6,
    endOffset: 9,
  };
  const second = { ...first, chapterNo: 2, contentHash: 'hash-2' };
  const existing = { ...entry, source: 'extracted' as const, evidence: first };
  const service = createHarness({
    guide: { version: 3, entries: [existing] },
    chapters: [
      {
        chapterNo: 1,
        title: '雨夜',
        content: CONTENT,
        contentHash: 'hash-1',
        updatedAt: new Date('2026-01-02T00:00:00.000Z'),
      },
      {
        chapterNo: 2,
        title: '晨光',
        content: CONTENT,
        contentHash: 'hash-2',
        updatedAt: new Date('2026-01-03T00:00:00.000Z'),
      },
    ],
  });
  await service.saveWritingStyleGuide(PROJECT_ID, {
    baseVersion: 3,
    entries: [{ ...existing, additionalEvidence: [second] }],
  });
  const saved = service.getWritingStyleGuide(PROJECT_ID).entries[0];
  assert.equal(saved?.id, existing.id);
  assert.deepEqual(saved?.evidence, first);
  assert.deepEqual(saved?.additionalEvidence, [second]);
});

test('save rejects a stale base version with 1348', async () => {
  const service = createHarness({ guide: { version: 2, entries: [] } });
  try {
    await service.saveWritingStyleGuide(PROJECT_ID, { baseVersion: 1, entries: [] });
    assert.fail('expected conflict');
  } catch (error) {
    assert.equal(errorCode(error), 1348);
  }
});

test('save rejects forged evidence that no longer matches the current chapter text', async () => {
  const service = createHarness({ guide: { version: 0, entries: [] } });
  try {
    await service.saveWritingStyleGuide(PROJECT_ID, {
      baseVersion: 0,
      entries: [
        {
          ...entry,
          source: 'extracted',
          evidence: {
            chapterNo: 1,
            chapterTitle: '雨夜',
            chapterUpdatedAt: '2026-01-02T00:00:00.000Z',
            contentHash: 'hash-1',
            quote: '正文里没有这句',
            startOffset: 0,
            endOffset: 7,
          },
        },
      ],
    });
    assert.fail('expected evidence rejection');
  } catch (error) {
    assert.equal(errorCode(error), 1346);
  }
});

test('save keeps historical evidence already stored when the chapter changed afterwards', async () => {
  const historical = {
    chapterNo: 1,
    chapterTitle: '雨夜',
    chapterUpdatedAt: '2025-12-01T00:00:00.000Z',
    contentHash: 'hash-old',
    quote: '旧版本里的句子',
    startOffset: 0,
    endOffset: 7,
  };
  const existing = { ...entry, source: 'extracted' as const, evidence: historical };
  const service = createHarness({ guide: { version: 2, entries: [existing] } });
  const saved = (await service.saveWritingStyleGuide(PROJECT_ID, {
    baseVersion: 2,
    entries: [{ ...existing, text: '叙述保持近距离视角，句长克制。' }],
  })) as { entries: Array<{ evidence?: unknown }> };
  assert.deepEqual(saved.entries[0]?.evidence, historical);
});

test('save rejects new evidence whose chapter changed after extraction', async () => {
  const service = createHarness({ guide: { version: 0, entries: [] } });
  try {
    await service.saveWritingStyleGuide(PROJECT_ID, {
      baseVersion: 0,
      entries: [
        {
          ...entry,
          source: 'extracted',
          evidence: {
            chapterNo: 1,
            chapterTitle: '雨夜',
            chapterUpdatedAt: '2025-12-01T00:00:00.000Z',
            contentHash: 'hash-old',
            quote: '旧版本里的句子',
            startOffset: 0,
            endOffset: 7,
          },
        },
      ],
    });
    assert.fail('expected stale evidence rejection');
  } catch (error) {
    assert.equal(errorCode(error), 1346);
  }
});

test('save rejects new evidence pointing at a deleted chapter', async () => {
  const service = createHarness({ guide: { version: 0, entries: [] } });
  try {
    await service.saveWritingStyleGuide(PROJECT_ID, {
      baseVersion: 0,
      entries: [
        {
          ...entry,
          source: 'extracted',
          evidence: {
            chapterNo: 9,
            chapterTitle: '已删章',
            chapterUpdatedAt: '2026-01-02T00:00:00.000Z',
            contentHash: 'hash-9',
            quote: '任意引文',
            startOffset: 0,
            endOffset: 4,
          },
        },
      ],
    });
    assert.fail('expected missing chapter rejection');
  } catch (error) {
    assert.equal(errorCode(error), 1346);
  }
});

test('save rejects invalid guide input with 1346', async () => {
  const service = createHarness({ guide: { version: 0, entries: [] } });
  try {
    await service.saveWritingStyleGuide(PROJECT_ID, {
      baseVersion: 0,
      entries: [{ ...entry, scope: 'scene' }],
    });
    assert.fail('expected bad request');
  } catch (error) {
    assert.equal(errorCode(error), 1346);
  }
});

test('extract rejects unavailable, duplicate and oversized chapter selections with 1346', async () => {
  const service = createHarness();
  for (const payload of [
    { chapterNos: [] },
    { chapterNos: [1, 1] },
    { chapterNos: [2] },
    { chapterNos: [1, 2, 3, 4] },
  ]) {
    try {
      await service.extractWritingStyleGuide(PROJECT_ID, payload);
      assert.fail(`expected rejection for ${JSON.stringify(payload)}`);
    } catch (error) {
      assert.equal(errorCode(error), 1346);
    }
  }

  const oversized = createHarness({
    chapters: [
      {
        chapterNo: 1,
        title: '长章',
        content: '甲'.repeat(60001),
        contentHash: 'hash-long',
        updatedAt: new Date(),
      },
    ],
  });
  try {
    await oversized.extractWritingStyleGuide(PROJECT_ID, { chapterNos: [1] });
    assert.fail('expected budget rejection');
  } catch (error) {
    assert.equal(errorCode(error), 1346);
  }
});

test('extract rejects selected chapter versions that changed after selection with 1346', async () => {
  const service = createHarness();
  for (const chapterVersions of [
    [{ chapterNo: 1, contentHash: 'hash-old' }],
    [{ chapterNo: 1, updatedAt: '2026-01-01T00:00:00.000Z' }],
  ]) {
    try {
      await service.extractWritingStyleGuide(PROJECT_ID, { chapterNos: [1], chapterVersions });
      assert.fail(`expected version rejection for ${JSON.stringify(chapterVersions)}`);
    } catch (error) {
      assert.equal(errorCode(error), 1346);
    }
  }

  const result = await service.extractWritingStyleGuide(PROJECT_ID, {
    chapterNos: [1],
    chapterVersions: [
      { chapterNo: 1, contentHash: 'hash-1', updatedAt: '2026-01-02T00:00:00.000Z' },
    ],
  });
  assert.deepEqual(
    result.chapters.map((item) => [item.chapterNo, item.contentHash]),
    [[1, 'hash-1']]
  );

  // 正文哈希一致时，摘要等操作刷新 updatedAt 不应误判为正文变化
  const hashOnly = await service.extractWritingStyleGuide(PROJECT_ID, {
    chapterNos: [1],
    chapterVersions: [
      { chapterNo: 1, contentHash: 'hash-1', updatedAt: '2025-12-31T00:00:00.000Z' },
    ],
  });
  assert.deepEqual(
    hashOnly.chapters.map((item) => [item.chapterNo, item.contentHash]),
    [[1, 'hash-1']]
  );
});

test('extract surfaces incomplete model responses as 1347', async () => {
  for (const orchestrator of [
    async () => ({
      text: '{"suggestions":[]}',
      traceId: 'trace-1',
      completed: false,
      finishReason: 'length',
      sawEnd: false,
    }),
    async () => ({
      text: '{"suggestions":[]}',
      traceId: 'trace-1',
      completed: true,
      finishReason: 'length',
      sawEnd: true,
    }),
    async () => ({
      text: '这里没有建议',
      traceId: 'trace-1',
      completed: true,
      finishReason: 'stop',
      sawEnd: true,
    }),
  ]) {
    const service = createHarness({ orchestrator });
    try {
      await service.extractWritingStyleGuide(PROJECT_ID, { chapterNos: [1] });
      assert.fail('expected 1347');
    } catch (error) {
      assert.equal(errorCode(error), 1347);
    }
  }
});

test('extract returns verified suggestions with the frozen chapter snapshot', async () => {
  let capturedInput: Record<string, unknown> | undefined;
  const service = createHarness({
    guide: { version: 5, entries: [entry] },
    orchestrator: async (input) => {
      capturedInput = input;
      return {
        text: JSON.stringify({
          suggestions: [
            {
              action: 'add',
              text: '短句推进冲突。',
              scope: 'book',
              reason: '短句与冲突节奏一致。',
              confidence: 'high',
              evidence: { chapterNo: 1, paragraph: 2, quote: '短句。', observation: '句长短促' },
            },
          ],
        }),
        traceId: 'trace-9',
        completed: true,
        finishReason: 'stop',
        sawEnd: true,
      };
    },
  });

  const result = await service.extractWritingStyleGuide(PROJECT_ID, { chapterNos: [1] }, 'u1');
  assert.equal(result.traceId, 'trace-9');
  assert.equal(result.guideVersion, 5);
  assert.deepEqual(
    result.chapters.map((item) => [item.chapterNo, item.title, item.contentHash]),
    [[1, '雨夜', 'hash-1']]
  );
  assert.equal(result.suggestions.length, 1);
  assert.equal(result.unverified.length, 0);
  const prompt = String(capturedInput?.prompt ?? '');
  assert.match(prompt, /【当前指南 v5】/);
  assert.match(prompt, /entryId=entry-1/);
  assert.equal(capturedInput?.templateKey, 'chapter.writing-style.extract');
  assert.equal(
    (capturedInput?.context as { omitProjectSystemPrompt?: boolean } | undefined)
      ?.omitProjectSystemPrompt,
    true
  );
});

test('extract falls back to computed content hashes for legacy chapters', async () => {
  const service = createHarness({
    chapters: [
      {
        chapterNo: 1,
        title: '旧章',
        content: CONTENT,
        updatedAt: new Date('2026-01-02T00:00:00.000Z'),
      },
    ],
    orchestrator: async () => ({
      text: '{"suggestions":[]}',
      traceId: 'trace-1',
      completed: true,
      finishReason: 'stop',
      sawEnd: true,
    }),
  });
  const result = await service.extractWritingStyleGuide(PROJECT_ID, { chapterNos: [1] });
  assert.match(result.chapters[0]!.contentHash, /^[0-9a-f]{8,}$/);
});

test('extract normalizes empty chapter titles so extracted evidence stays saveable', async () => {
  const service = createHarness({
    chapters: [
      {
        chapterNo: 1,
        title: '   ',
        content: CONTENT,
        contentHash: 'hash-1',
        updatedAt: new Date('2026-01-02T00:00:00.000Z'),
      },
    ],
    orchestrator: async () => ({
      text: JSON.stringify({
        suggestions: [
          {
            action: 'add',
            text: '短句收束。',
            scope: 'book',
            reason: '短句收束稳定。',
            confidence: 'high',
            evidence: { chapterNo: 1, paragraph: 2, quote: '短句。', observation: '句长偏短' },
          },
        ],
      }),
      traceId: 'trace-1',
      completed: true,
      finishReason: 'stop',
      sawEnd: true,
    }),
  });
  const result = await service.extractWritingStyleGuide(PROJECT_ID, { chapterNos: [1] });
  assert.equal(result.chapters[0]?.title, '第1章');
  assert.equal(
    (result.suggestions[0] as { evidence?: { chapterTitle?: string } }).evidence?.chapterTitle,
    '第1章'
  );
});

test('extract rejects a structurally invalid suggestions payload with 1347', async () => {
  const service = createHarness({
    orchestrator: async () => ({
      text: '{"suggestions":"not-an-array"}',
      traceId: 'trace-1',
      completed: true,
      finishReason: 'stop',
      sawEnd: true,
    }),
  });
  try {
    await service.extractWritingStyleGuide(PROJECT_ID, { chapterNos: [1] });
    assert.fail('expected 1347');
  } catch (error) {
    assert.equal(errorCode(error), 1347);
  }
});

test('extract rejects when no suggestion can be verified', async () => {
  const service = createHarness({
    orchestrator: async () => ({
      text: JSON.stringify({
        suggestions: [
          {
            text: '无依据偏好。',
            scope: 'book',
            reason: '无',
            evidence: { chapterNo: 1, paragraph: 1, quote: '不在正文中', observation: '无' },
          },
        ],
      }),
      traceId: 'trace-1',
      completed: true,
      finishReason: 'stop',
      sawEnd: true,
    }),
  });
  try {
    await service.extractWritingStyleGuide(PROJECT_ID, { chapterNos: [1] });
    assert.fail('expected 1347');
  } catch (error) {
    assert.equal(errorCode(error), 1347);
  }
});
