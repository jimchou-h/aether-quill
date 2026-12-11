import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProjectsService } from './projects.service';

interface ReviewHarness {
  settingsStore: Map<string, { chapterReviewRules: unknown[] }>;
  knowledgeStore: Map<string, { chapters: Array<Record<string, unknown>> }>;
  personasStore: Map<string, unknown>;
  chapterAiReviewInFlight: Set<string>;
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
  optimizeChapterAiReview: (
    projectId: string,
    chapterNo: number,
    payload: { draftText?: unknown; appearingCharacters?: unknown },
    userId?: string
  ) => Promise<{
    traceId: string;
    rulesVersion: string;
    findings: Array<{ findingId: string; quote: string; ruleId: string }>;
    unverified: Array<{ quote: string; reason: string }>;
  }>;
}

const PROJECT_ID = 'p1';
const DRAFT = '他推开门。\n\n门缝里透出一点光。';

function createHarness(
  options: {
    rules?: unknown[];
    orchestrator?: ReviewHarness['callOrchestratorGeneratePlainTextDetailed'];
  } = {}
): ReviewHarness {
  const service = Object.create(ProjectsService.prototype) as unknown as ReviewHarness;
  service.settingsStore = new Map([[PROJECT_ID, { chapterReviewRules: options.rules ?? [] }]]);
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
  service.checkAccess = () => undefined;
  service.getProjectOrThrow = () => undefined;
  service.ensureProjectState = () => undefined;
  service.normalizeChapterNo = (value: number) => value;
  service.syncProjectContextToOrchestrator = async () => undefined;
  service.callOrchestratorGeneratePlainTextDetailed =
    options.orchestrator ??
    (async () => ({
      text: '{"findings":[]}',
      traceId: 'trace-1',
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

test('returns verified findings and rulesVersion using only enabled rules', async () => {
  let capturedInput: Record<string, unknown> | undefined;
  const service = createHarness({
    rules: [
      { id: 'a', text: '破折号滥用要改', enabled: true },
      { id: 'b', text: '停用规则不参与', enabled: false },
    ],
    orchestrator: async (input) => {
      capturedInput = input;
      return {
        text: JSON.stringify({
          findings: [
            {
              ruleId: 'a',
              paragraph: 1,
              quote: '他推开门',
              reason: '连续破折号',
              instruction: '改为逗号',
              confidence: 'high',
            },
          ],
        }),
        traceId: 'trace-1',
        completed: true,
        finishReason: 'stop',
        sawEnd: true,
      };
    },
  });

  const result = await service.optimizeChapterAiReview(PROJECT_ID, 1, { draftText: DRAFT }, 'u1');
  assert.match(result.rulesVersion, /^r1:/);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0]?.quote, '他推开门');
  assert.equal(result.findings[0]?.ruleId, 'a');
  const prompt = String(capturedInput?.prompt ?? '');
  assert.match(prompt, /破折号滥用要改/);
  assert.equal(prompt.includes('停用规则不参与'), false);
});

test('rejects when the project has no enabled review rules (1341)', async () => {
  let calls = 0;
  const service = createHarness({
    rules: [{ id: 'a', text: '停用', enabled: false }],
    orchestrator: async () => {
      calls += 1;
      return {
        text: '{"findings":[]}',
        traceId: 'trace-1',
        completed: true,
        finishReason: 'stop',
        sawEnd: true,
      };
    },
  });
  await assert.rejects(
    () => service.optimizeChapterAiReview(PROJECT_ID, 1, { draftText: DRAFT }, 'u1'),
    (error: unknown) => {
      assert.equal(httpCode(error), 1341);
      return true;
    }
  );
  assert.equal(calls, 0);
});

test('rejects when the model findings are all unverifiable (1342)', async () => {
  const service = createHarness({
    rules: [{ id: 'a', text: '规则', enabled: true }],
    orchestrator: async () => ({
      text: JSON.stringify({ findings: [{ ruleId: 'a', reason: '缺少原句' }] }),
      traceId: 'trace-1',
      completed: true,
      finishReason: 'stop',
      sawEnd: true,
    }),
  });
  await assert.rejects(
    () => service.optimizeChapterAiReview(PROJECT_ID, 1, { draftText: DRAFT }, 'u1'),
    (error: unknown) => {
      assert.equal(httpCode(error), 1342);
      return true;
    }
  );
});

test('rejects empty draft text (1341)', async () => {
  const service = createHarness({
    rules: [{ id: 'a', text: '规则', enabled: true }],
  });
  await assert.rejects(
    () => service.optimizeChapterAiReview(PROJECT_ID, 1, { draftText: '   ' }, 'u1'),
    (error: unknown) => {
      assert.equal(httpCode(error), 1341);
      return true;
    }
  );
});

test('rejects truncated orchestrator output (1342)', async () => {
  const service = createHarness({
    rules: [{ id: 'a', text: '规则', enabled: true }],
    orchestrator: async () => ({
      text: '{"findings":[',
      traceId: 'trace-1',
      completed: true,
      finishReason: 'length',
      sawEnd: true,
    }),
  });
  await assert.rejects(
    () => service.optimizeChapterAiReview(PROJECT_ID, 1, { draftText: DRAFT }, 'u1'),
    (error: unknown) => {
      assert.equal(httpCode(error), 1342);
      return true;
    }
  );
});

test('rejects unparseable orchestrator output (1342)', async () => {
  const service = createHarness({
    rules: [{ id: 'a', text: '规则', enabled: true }],
    orchestrator: async () => ({
      text: '这不是 JSON',
      traceId: 'trace-1',
      completed: true,
      finishReason: 'stop',
      sawEnd: true,
    }),
  });
  await assert.rejects(
    () => service.optimizeChapterAiReview(PROJECT_ID, 1, { draftText: DRAFT }, 'u1'),
    (error: unknown) => {
      assert.equal(httpCode(error), 1342);
      return true;
    }
  );
});

test('rejects concurrent review of the same chapter work draft (1345)', async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const service = createHarness({
    rules: [{ id: 'a', text: '规则', enabled: true }],
    orchestrator: async () => {
      await gate;
      return {
        text: '{"findings":[]}',
        traceId: 'trace-1',
        completed: true,
        finishReason: 'stop',
        sawEnd: true,
      };
    },
  });

  const first = service.optimizeChapterAiReview(PROJECT_ID, 1, { draftText: DRAFT }, 'u1');
  await assert.rejects(
    () => service.optimizeChapterAiReview(PROJECT_ID, 1, { draftText: DRAFT }, 'u1'),
    (error: unknown) => {
      assert.equal(httpCode(error), 1345);
      return true;
    }
  );
  release?.();
  await first;
});
