import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeChapterReviewRulesVersion,
  type ProjectChapterReviewRule,
} from '@aether-quill/config';
import { ProjectsService } from './projects.service';

interface FixHarness {
  settingsStore: Map<string, { chapterReviewRules: ProjectChapterReviewRule[] }>;
  knowledgeStore: Map<string, { chapters: Array<Record<string, unknown>> }>;
  personasStore: Map<string, unknown>;
  chapterAiReviewInFlight: Set<string>;
  chapterAiReviewFixInFlight: Set<string>;
  checkAccess: () => void;
  getProjectOrThrow: () => void;
  ensureProjectState: () => void;
  normalizeChapterNo: (value: number) => number;
  syncProjectContextToOrchestrator: () => Promise<void>;
  callOrchestratorGeneratePlainTextDetailed: (input: Record<string, unknown>) => Promise<{
    text: string;
    traceId: string;
    completed: boolean;
    finishReason: string | null;
    sawEnd: boolean;
  }>;
  optimizeChapterAiReviewFix: (
    projectId: string,
    chapterNo: number,
    payload: { draftText?: unknown; rulesVersion?: unknown; items?: unknown },
    userId?: string
  ) => Promise<{
    traceId: string;
    rulesVersion: string;
    draftText: string;
    applied: Array<{
      findingId: string;
      startOffset: number;
      endOffset: number;
      replacement: string;
    }>;
  }>;
}

const PROJECT_ID = 'p1';
const RULES: ProjectChapterReviewRule[] = [
  { id: 'dash', text: '紧张场面不要连续使用破折号', enabled: true },
  { id: 'off', text: '停用规则', enabled: false },
];
const RULES_VERSION = computeChapterReviewRulesVersion(RULES);
const DRAFT = '甲——乙。\n丙——丁。\n戊。';

function createHarness(
  options: {
    orchestrator?: FixHarness['callOrchestratorGeneratePlainTextDetailed'];
    checkAccess?: () => void;
  } = {}
): FixHarness {
  const service = Object.create(ProjectsService.prototype) as unknown as FixHarness;
  service.settingsStore = new Map([[PROJECT_ID, { chapterReviewRules: RULES }]]);
  service.knowledgeStore = new Map([
    [
      PROJECT_ID,
      {
        chapters: [{ chapterNo: 1, title: '样章', summary: '', content: '旧正文' }],
      },
    ],
  ]);
  service.personasStore = new Map([[PROJECT_ID, {}]]);
  service.chapterAiReviewInFlight = new Set();
  service.chapterAiReviewFixInFlight = new Set();
  service.checkAccess = options.checkAccess ?? (() => undefined);
  service.getProjectOrThrow = () => undefined;
  service.ensureProjectState = () => undefined;
  service.normalizeChapterNo = (value: number) => value;
  service.syncProjectContextToOrchestrator = async () => undefined;
  service.callOrchestratorGeneratePlainTextDetailed =
    options.orchestrator ??
    (async () => ({
      text: '{"fixes":[]}',
      traceId: 'trace-fix',
      completed: true,
      finishReason: 'stop',
      sawEnd: true,
    }));
  return service;
}

function httpCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('getResponse' in error)) {
    return undefined;
  }
  const response = (error as { getResponse: () => unknown }).getResponse();
  return response && typeof response === 'object'
    ? ((response as { code?: number }).code ?? undefined)
    : undefined;
}

function selectRange(start: number, end: number, findingId: string) {
  return {
    findingId,
    ruleId: 'dash',
    quote: DRAFT.slice(start, end),
    startOffset: start,
    endOffset: end,
  };
}

function payload(items = [selectRange(0, 4, 'f1'), selectRange(6, 10, 'f2')]) {
  return { draftText: DRAFT, rulesVersion: RULES_VERSION, items };
}

test('fixes only the selected ranges and returns applied records in draft order', async () => {
  let capturedPrompt = '';
  const service = createHarness({
    orchestrator: async (input) => {
      capturedPrompt = String(input.prompt ?? '');
      return {
        text: JSON.stringify({
          fixes: [
            { findingId: 'f2', replacement: '丙丁' },
            { findingId: 'f1', replacement: '甲乙' },
          ],
        }),
        traceId: 'trace-fix',
        completed: true,
        finishReason: 'stop',
        sawEnd: true,
      };
    },
  });

  const result = await service.optimizeChapterAiReviewFix(PROJECT_ID, 1, payload(), 'u1');
  assert.equal(result.draftText, '甲乙。\n丙丁。\n戊。');
  assert.equal(result.rulesVersion, RULES_VERSION);
  assert.deepEqual(
    result.applied.map((item) => item.findingId),
    ['f1', 'f2']
  );
  assert.match(capturedPrompt, /findingId=f1/);
  assert.match(capturedPrompt, /findingId=f2/);
});

test('rejects stale rulesVersion before calling the model (1343)', async () => {
  let called = false;
  const service = createHarness({
    orchestrator: async () => {
      called = true;
      return {
        text: '{"fixes":[]}',
        traceId: 'trace-fix',
        completed: true,
        finishReason: 'stop',
        sawEnd: true,
      };
    },
  });
  await assert.rejects(
    () =>
      service.optimizeChapterAiReviewFix(
        PROJECT_ID,
        1,
        { ...payload(), rulesVersion: 'r1:stale' },
        'u1'
      ),
    (error: unknown) => {
      assert.equal(httpCode(error), 1343);
      return true;
    }
  );
  assert.equal(called, false);
});

test('rejects a selection whose quote no longer matches the work draft (1343)', async () => {
  const service = createHarness();
  await assert.rejects(
    () =>
      service.optimizeChapterAiReviewFix(
        PROJECT_ID,
        1,
        {
          ...payload(),
          items: [{ ...selectRange(0, 4, 'f1'), quote: '甲--乙' }],
        },
        'u1'
      ),
    (error: unknown) => {
      assert.equal(httpCode(error), 1343);
      return true;
    }
  );
});

test('rejects overlapping selections (1343)', async () => {
  const service = createHarness();
  await assert.rejects(
    () =>
      service.optimizeChapterAiReviewFix(
        PROJECT_ID,
        1,
        payload([selectRange(0, 6, 'f1'), selectRange(4, 9, 'f2')]),
        'u1'
      ),
    (error: unknown) => {
      assert.equal(httpCode(error), 1343);
      return true;
    }
  );
});

test('rejects an incomplete model batch without writing any partial result (1344)', async () => {
  const service = createHarness({
    orchestrator: async () => ({
      text: JSON.stringify({ fixes: [{ findingId: 'f1', replacement: '甲乙' }] }),
      traceId: 'trace-fix',
      completed: true,
      finishReason: 'stop',
      sawEnd: true,
    }),
  });
  await assert.rejects(
    () => service.optimizeChapterAiReviewFix(PROJECT_ID, 1, payload(), 'u1'),
    (error: unknown) => {
      assert.equal(httpCode(error), 1344);
      return true;
    }
  );
});

test('rejects truncated model output (1344)', async () => {
  const service = createHarness({
    orchestrator: async () => ({
      text: '{"fixes":[{"findingId":"f1"',
      traceId: 'trace-fix',
      completed: true,
      finishReason: 'length',
      sawEnd: true,
    }),
  });
  await assert.rejects(
    () => service.optimizeChapterAiReviewFix(PROJECT_ID, 1, payload(), 'u1'),
    (error: unknown) => {
      assert.equal(httpCode(error), 1344);
      return true;
    }
  );
});

test('rejects a second fix while the first is still running (1345)', async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const service = createHarness({
    orchestrator: async () => {
      await gate;
      return {
        text: JSON.stringify({
          fixes: [
            { findingId: 'f1', replacement: '甲乙' },
            { findingId: 'f2', replacement: '丙丁' },
          ],
        }),
        traceId: 'trace-fix',
        completed: true,
        finishReason: 'stop',
        sawEnd: true,
      };
    },
  });

  const first = service.optimizeChapterAiReviewFix(PROJECT_ID, 1, payload(), 'u1');
  await assert.rejects(
    () => service.optimizeChapterAiReviewFix(PROJECT_ID, 1, payload(), 'u1'),
    (error: unknown) => {
      assert.equal(httpCode(error), 1345);
      return true;
    }
  );
  release?.();
  await first;
});

test('requires project edit access before calling the model', async () => {
  let called = false;
  const service = createHarness({
    checkAccess: () => {
      throw new Error('forbidden');
    },
    orchestrator: async () => {
      called = true;
      return {
        text: '{"fixes":[]}',
        traceId: 'trace-fix',
        completed: true,
        finishReason: 'stop',
        sawEnd: true,
      };
    },
  });
  await assert.rejects(
    () => service.optimizeChapterAiReviewFix(PROJECT_ID, 1, payload(), 'u1'),
    /forbidden/
  );
  assert.equal(called, false);
});
