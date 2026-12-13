import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { test, type TestContext } from 'node:test';
import { verifyDocumentScope } from '../auth/document-scope';
import { NextChapterDiscussionController } from './next-chapter-discussion.controller';
import {
  NextChapterDiscussionService,
  OrchestratorNextChapterDiscussionGateway,
  type NextChapterDiscussionProjectsPort,
} from './next-chapter-discussion.service';
import type { AuthorOperationUsageDetails } from './projects.service';

const GATEWAY_TOKEN = 'synthetic-discussion-gateway-token';
const ragJsonHeaders = {
  'Content-Type': 'application/json',
  'x-aq-rag-gateway-token': GATEWAY_TOKEN,
};
const previousGatewayToken = process.env.RAG_GATEWAY_TOKEN;
test.before(() => {
  process.env.RAG_GATEWAY_TOKEN = GATEWAY_TOKEN;
});
test.after(() => {
  if (previousGatewayToken === undefined) delete process.env.RAG_GATEWAY_TOKEN;
  else process.env.RAG_GATEWAY_TOKEN = previousGatewayToken;
});

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as { port: number }).port;
}

async function close(server: Server): Promise<void> {
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function startOrchestrator(
  testContext: TestContext,
  provider: Server,
  historicalTraces: unknown[] = [],
  documentsToken?: string
): Promise<string> {
  testContext.after(() => close(provider));
  const providerPort = await listen(provider);
  const reserved = createServer();
  const orchestratorPort = await listen(reserved);
  await close(reserved);
  const orchestratorUrl = `http://127.0.0.1:${orchestratorPort}`;
  const providerUrl = `http://127.0.0.1:${providerPort}`;
  const root = path.resolve(process.cwd(), '..', 'rag-orchestrator');
  const load = createRequire(path.join(root, 'package.json'));
  const cwd = await mkdtemp(path.join(tmpdir(), 'aq-discussion-entry-'));
  if (historicalTraces.length) {
    await mkdir(path.join(cwd, 'data'), { recursive: true });
    await writeFile(
      path.join(cwd, 'data', 'traces.json'),
      JSON.stringify({ traces: historicalTraces })
    );
  }
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  Object.assign(env, {
    NODE_ENV: 'test',
    RAG_ORCHESTRATOR_PORT: String(orchestratorPort),
    RAG_GATEWAY_TOKEN: GATEWAY_TOKEN,
    DEEPSEEK_API_URL: `${providerUrl}/v1`,
    SILICONFLOW_API_URL: `${providerUrl}/v1`,
    PROVIDER_API_KEY: 'discussion-test-only',
    QDRANT_URL: providerUrl,
    EMBEDDING_PROVIDER: 'siliconflow',
    EMBEDDING_MODEL: 'BAAI/bge-m3',
    EMBEDDING_API_KEY: 'discussion-test-only',
    EMBEDDING_API_BASE: `${providerUrl}/v1`,
    API_BASE_URL: providerUrl,
    ...(documentsToken ? { DOCS_RAG_TOKEN: documentsToken } : {}),
    NO_PROXY: '127.0.0.1,localhost',
  });
  const child = spawn(
    process.execPath,
    ['--import', pathToFileURL(load.resolve('tsx')).href, path.join(root, 'src', 'main.ts')],
    { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const closed = once(child, 'close');
  testContext.after(async () => {
    child.kill();
    await closed;
    await rm(cwd, { recursive: true, force: true });
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += String(chunk)));
  child.stderr.on('data', (chunk) => (output += String(chunk)));
  const startup = AbortSignal.timeout(30_000);
  while (child.exitCode === null && !startup.aborted) {
    if (
      output.includes(`RAG Orchestrator service running on http://localhost:${orchestratorPort}`)
    ) {
      return orchestratorUrl;
    }
    await setTimeout(100);
  }
  throw new Error(`编排器启动失败：${output.slice(-2_000)}`);
}

test('重连后按操作查询已送出的请求和用量，项目间隔离', async (testContext) => {
  const projectId = 'author-operation-fixture';
  const operationId = randomUUID();
  let requests = 0;
  let interruptedRequestStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    interruptedRequestStarted = resolve;
  });
  const provider = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    req.resume();
    req.once('end', () => {
      requests += 1;
      if (requests === 2) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end('{"error":{"message":"fixture rate limit"}}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"测试文本"}}]}\n\n');
      if (requests === 4) {
        interruptedRequestStarted();
        return;
      }
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
      if (requests === 1) {
        res.write(
          'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":2,"prompt_cache_hit_tokens":0}}\n\n'
        );
        res.write(
          'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":2,"prompt_cache_hit_tokens":0}}\n\n'
        );
      }
      res.end('data: [DONE]\n\n');
    });
  });
  const base = await startOrchestrator(testContext, provider);
  const generate = (phase: string, signal: AbortSignal) =>
    fetch(`${base}/api/generate`, {
      method: 'POST',
      headers: ragJsonHeaders,
      body: JSON.stringify({
        projectId,
        operationId,
        operationType: 'new-chapter',
        phase,
        templateKey: 'chapter.optimize.direct-draft',
        useSSE: true,
        prompt: '试写一段',
        context: { chapterNo: 1, frozenRetrievedEvidence: '' },
      }),
      signal,
    });
  const scriptedCalls = [
    { phase: 'plot-context', event: /"event":"end"/ },
    { phase: 'draft', event: /"event":"error"/ },
    { phase: 'draft', event: /"event":"end"/ },
  ];
  for (const { phase, event } of scriptedCalls) {
    const response = await generate(phase, AbortSignal.timeout(5000));
    assert.equal(response.status, 200);
    const stream = await response.text();
    assert.match(stream, event);
  }

  const interrupted = new AbortController();
  const timer = setTimeout(5000, undefined, { signal: interrupted.signal }).then(
    () => interrupted.abort(),
    () => undefined
  );
  try {
    const pending = await generate('draft', interrupted.signal);
    assert.equal(interrupted.signal.aborted, false);
    await Promise.race([
      started,
      once(interrupted.signal, 'abort').then(() => {
        throw new Error('待断开的模拟模型请求未发出');
      }),
    ]);
    interrupted.abort();
    await pending.body?.cancel().catch(() => undefined);
  } finally {
    interrupted.abort();
    provider.closeAllConnections();
    await timer;
  }

  const usageUrl = (project: string) => `${base}/api/projects/${project}/author-operation-usage`;
  const headers = { Authorization: `Bearer ${operationId}` };
  const lookup = async () => {
    const response = await fetch(usageUrl(projectId), {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    return (await response.json()) as AuthorOperationUsageDetails;
  };
  const usage = await lookup();
  assert.equal(usage.attempts, 4);
  assert.ok(usage.failed >= 1);
  assert.deepEqual(usage.input, { tokens: 12, covered: 1 });
  assert.deepEqual(usage.output, { tokens: 2, covered: 1 });
  assert.deepEqual(usage.cache, { tokens: 0, covered: 1 });
  assert.deepEqual(usage.phases, { 'plot-context': 1, draft: 3 });
  assert.equal((await lookup()).attempts, 4);
  assert.equal(requests, 4);

  const foreign = await fetch(usageUrl('another-project'), { headers });
  assert.equal(foreign.status, 200);
  assert.equal(await foreign.json(), null);
  const anonymous = await fetch(usageUrl(projectId));
  assert.equal(anonymous.status, 401);
});

test('整理大纲保留可用内容，并从暂时故障恢复', async (testContext) => {
  const partialOutline = '场景一：周鸣当众改口。\n场景二：众人决定';
  let modelText = partialOutline;
  let providerCalls = 0;
  let adoptedOutline: string | undefined;
  const nextResponses: Array<{ status: number } | { text: string; finish?: 'stop' }> = [];
  const provider = createServer((req, res) => {
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    req.resume();
    req.on('end', () => {
      providerCalls += 1;
      const scripted = nextResponses.shift();
      if (scripted && 'status' in scripted) {
        res.writeHead(scripted.status, { 'Content-Type': 'application/json' });
        res.end('{"error":{"message":"供应商拒绝请求"}}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"reasoning_content":"内部推理"}}]}\n\n');
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: scripted?.text ?? modelText } }] })}\n\n`
      );
      if (scripted && !scripted.finish) {
        res.end();
        return;
      }
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: scripted?.finish ?? 'length' }] })}\n\n`
      );
      res.end('data: [DONE]\n\n');
    });
  });
  const orchestratorUrl = await startOrchestrator(testContext, provider);
  const project: NextChapterDiscussionProjectsPort = {
    checkAccess: () => undefined,
    getChapters: () => [],
    getOutlineSummary: () => '',
    getChapterSummaryMemoryCount: () => 0,
    resolveProjectSystemPromptText: () => '',
    getRagOrchestratorUrl: () => orchestratorUrl,
    adoptDiscussionOutline: (_projectId, _chapterNo, payload) => {
      adoptedOutline = payload.outlineText;
      return true;
    },
  };
  const discussion = new NextChapterDiscussionService(
    project,
    new OrchestratorNextChapterDiscussionGateway()
  );
  const controller = new NextChapterDiscussionController(discussion, {} as never, {} as never);
  const organize = () =>
    controller.organizeOutline(
      'discussion-length-test',
      { question: '周鸣怎样当众改口？', targetChapterNo: 1 },
      { user: { userId: 'author-test' } } as never
    );

  await testContext.test('返回已有部分草案，并标记未完整', async () => {
    const result = await organize();
    assert.equal(result.outlineText, partialOutline);
    assert.equal(result.completed, false);
    assert.ok(result.traceId);
  });

  await testContext.test('无新草案可返回时提示大纲未完整生成', async () => {
    modelText = '';
    const previousCalls = providerCalls;
    await assert.rejects(organize(), /大纲未完整生成/);
    assert.equal(providerCalls, previousCalls + 3);
  });

  await testContext.test('限流和断流后补试，最终返回完整长稿且没有混入旧片段', async () => {
    const longOutline = `${'周鸣对照笔迹，逐场推敲当晚发生的事。'.repeat(480)}\n收束：两人约定天亮再见。`;
    nextResponses.push(
      { status: 429 },
      { text: '失效草案片段' },
      { text: longOutline, finish: 'stop' }
    );
    const previousCalls = providerCalls;
    const result = await organize();
    assert.equal(providerCalls, previousCalls + 3);
    assert.equal(result.outlineText, longOutline);
    assert.equal(result.completed, true);
    assert.equal(adoptedOutline, undefined);
    await discussion.adoptOutline({
      projectId: 'discussion-length-test',
      userId: 'author-test',
      targetChapterNo: 1,
      outlineText: result.outlineText,
      goal: result.goal,
      evidenceRefs: result.evidenceRefs,
    });
    assert.equal(adoptedOutline, longOutline);
  });

  await testContext.test('模型明确拒绝的请求只调用一次', async () => {
    nextResponses.length = 0;
    nextResponses.push({ status: 400 });
    const previousCalls = providerCalls;
    await assert.rejects(organize(), /HTTP 400/);
    assert.equal(providerCalls, previousCalls + 1);
  });
});

test('讨论与整理最终入模时剔除已删除角色卡的旧标题和普通向量', async (testContext) => {
  const projectId = 'discussion-stale-card';
  const documentsToken = 'synthetic-discussion-docs-token';
  const previousSigningSecret = process.env.DOCS_SCOPE_SIGNING_SECRET;
  testContext.after(() => {
    if (previousSigningSecret === undefined) delete process.env.DOCS_SCOPE_SIGNING_SECRET;
    else process.env.DOCS_SCOPE_SIGNING_SECRET = previousSigningSecret;
  });
  process.env.DOCS_SCOPE_SIGNING_SECRET = 'synthetic-discussion-scope-signing-key';
  const modelRequests: string[] = [];
  let authorizedDocumentRequests = 0;
  const staleTitle = '旧标题正文：周鸣从不离开钟楼。';
  const staleVector = '旧向量正文：周鸣有一份暗号册。';
  const currentTitle = '当前标题正文：河埠有两艘渡船。';
  const currentVector = '当前向量正文：渡船停在北岸。';
  const vectorHit = (id: string, content: string) => ({
    id,
    score: 0.95,
    payload: { document_id: id, content, doc_type: 'world_setting' },
  });
  const provider = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += String(chunk);
    if (req.url === '/v1/chat/completions') {
      modelRequests.push(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"周鸣乘渡船离开。"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
      res.end('data: [DONE]\n\n');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/embeddings') {
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
      return;
    }
    if (req.url === `/api/internal/projects/${projectId}/documents/published-index`) {
      const grant = req.headers['x-aq-docs-scope'];
      if (
        req.headers['x-aq-rag-token'] !== documentsToken ||
        typeof grant !== 'string' ||
        !verifyDocumentScope(grant, projectId)
      ) {
        res.writeHead(401).end('{}');
        return;
      }
      authorizedDocumentRequests++;
      res.end(
        JSON.stringify({
          code: 0,
          data: ['current-title-document', 'current-vector-document'].map((id) => ({
            id,
            publishedIndexAttemptId: null,
          })),
        })
      );
      return;
    }
    const collection = '/collections/aq_discussion-stale-card_chunks';
    if (req.url === collection) {
      res.end(JSON.stringify({ result: { status: 'green' }, status: 'ok' }));
      return;
    }
    if (req.url === `${collection}/points/search`) {
      res.end(
        JSON.stringify({
          result: [
            vectorHit('deleted-vector-card', staleVector),
            vectorHit('current-vector-document', currentVector),
          ],
          status: 'ok',
        })
      );
      return;
    }
    res.writeHead(404).end('{}');
  });
  const orchestratorUrl = await startOrchestrator(testContext, provider, [], documentsToken);
  const snapshot = await fetch(`${orchestratorUrl}/api/projects/${projectId}/context`, {
    method: 'POST',
    headers: ragJsonHeaders,
    body: JSON.stringify({
      chapters: [{ chapterNo: 1, structuredMatchingText: '周鸣旧档案，河埠渡船' }],
      knowledgeDocuments: [
        {
          id: 'deleted-title-card',
          title: '周鸣旧档案',
          content: staleTitle,
          docType: 'world_setting',
        },
        { id: 'current-title-document', title: '河埠渡船', content: currentTitle },
      ],
    }),
  });
  assert.equal(snapshot.status, 200);
  await snapshot.text();

  const project: NextChapterDiscussionProjectsPort = {
    checkAccess: () => undefined,
    getChapters: () => [],
    getOutlineSummary: () => '',
    getChapterSummaryMemoryCount: () => 0,
    getRagOrchestratorUrl: () => orchestratorUrl,
    resolveProjectSystemPromptText: () => '',
    listCurrentDiscussionDocumentIds: () => ['current-title-document', 'current-vector-document'],
    listPersonaCardOptions: () => [],
    getPersonaCardsByIds: () => [],
    adoptDiscussionOutline: () => true,
  };
  const discussion = new NextChapterDiscussionService(
    project,
    new OrchestratorNextChapterDiscussionGateway()
  );
  const input = {
    projectId,
    userId: 'author-test',
    targetChapterNo: 1,
    question: '周鸣如何到达河埠渡船？',
    personaCardIds: ['deleted-title-card'],
  };
  const events: Record<string, unknown>[] = [];
  await discussion.streamDiscussion({
    ...input,
    sse: {
      writeEvent: (event) => events.push(event) > 0,
      isAborted: () => false,
      abortSignal: new AbortController().signal,
    },
  });
  const outline = await discussion.organizeOutline(input);

  assert.equal(modelRequests.length, 2);
  assert.ok(authorizedDocumentRequests >= 2);
  for (const request of modelRequests) {
    assert.ok(!request.includes(staleTitle));
    assert.ok(!request.includes(staleVector));
    assert.ok(request.includes(currentTitle));
    assert.ok(request.includes(currentVector));
  }
  const excluded = [
    { cardId: 'deleted-title-card', status: 'excluded', reason: 'unavailable', chars: 0 },
  ];
  assert.deepEqual(events.find((event) => event.event === 'end')?.personaCards, excluded);
  assert.deepEqual(outline.personaCards, excluded);
});

test('讨论和整理最终请求开启思考，保留较长会话并只带入所选章节', async (testContext) => {
  const requests: string[] = [];
  const provider = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += String(chunk);
    if (req.url === '/v1/chat/completions') {
      requests.push(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"reasoning_content":"内部推理"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"沿用十二章钥匙。"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(404).end('{}');
  });
  const url = await startOrchestrator(testContext, provider);
  const chapters = [12, 118, 119].map((chapterNo) => ({
    chapterNo,
    title: `章${chapterNo}`,
    content: `正文标记${chapterNo}`,
    summary: `情节：情节标记${chapterNo}\n人物：无\n未收线：钥匙${chapterNo}`,
  }));
  await fetch(`${url}/api/projects/selected/context`, {
    method: 'POST',
    headers: ragJsonHeaders,
    body: JSON.stringify({
      chapters,
      priorChapterTailChars: 800,
      chapterSummaryPromptCount: 10,
      chapterSummaryMemoryCount: 10,
    }),
  });
  const port: NextChapterDiscussionProjectsPort = {
    checkAccess() {},
    getChapters: () => chapters,
    getOutlineSummary: () => '',
    getChapterSummaryMemoryCount: () => 10,
    resolveProjectSystemPromptText: () => '',
    getRagOrchestratorUrl: () => url,
    listCurrentDiscussionDocumentIds: () => [],
    adoptDiscussionOutline: () => true,
  };
  const service = new NextChapterDiscussionService(
    port,
    new OrchestratorNextChapterDiscussionGateway()
  );
  const base = {
    projectId: 'selected',
    userId: 'u',
    targetChapterNo: 120,
    question: '第12章如何？',
    history: Array.from({ length: 42 }, (_, index) => ({
      role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `对话标记【${index}】`,
    })),
  };
  const events: Record<string, unknown>[] = [];
  await service.streamDiscussion({
    ...base,
    referenceChapterNos: [119, 12],
    sse: {
      writeEvent: (event) => events.push(event) > 0,
      isAborted: () => false,
      abortSignal: new AbortController().signal,
    },
  });
  const outline = await service.organizeOutline({ ...base, referenceChapterNos: [118] });
  assert.equal(requests.length, 2);
  for (const request of requests) {
    const body = JSON.parse(request) as { thinking?: unknown; max_tokens: number };
    assert.deepEqual(body.thinking, { type: 'enabled' });
    assert.equal(body.max_tokens, 393_216);
    assert.match(request, /对话标记【2】.*对话标记【41】/);
    assert.doesNotMatch(request, /对话标记【[01]】/);
  }
  assert.doesNotMatch(JSON.stringify(events), /内部推理/);
  assert.deepEqual(
    events.slice(0, 3).map(({ event, stage }) => [event, stage]),
    [
      ['start', 'next_chapter_discussion'],
      ['stage', 'thinking'],
      ['content', undefined],
    ]
  );
  assert.doesNotMatch(outline.outlineText, /内部推理/);
  assert.match(requests[0]!, /情节标记12/);
  assert.match(requests[0]!, /已保存章节摘要：\\n情节：情节标记119/);
  assert.match(requests[0]!, /正文标记119/);
  assert.doesNotMatch(requests[0]!, /情节标记118/);
  assert.match(requests[1]!, /情节标记118/);
  assert.doesNotMatch(requests[1]!, /情节标记12(?!\d)|正文标记119/);
  assert.deepEqual(
    (
      events.find((event) => event.event === 'end')?.referenceChapters as Array<{
        chapterNo: number;
      }>
    ).map((item) => item.chapterNo),
    [119, 12]
  );
  assert.ok(
    (
      events.find((event) => event.event === 'end')?.referenceChapters as Array<{
        summaryStatus: string;
      }>
    ).every(({ summaryStatus }) => summaryStatus === 'included')
  );
  assert.deepEqual(
    outline.referenceChapters?.map((item) => item.chapterNo),
    [118]
  );
});

test('工作台的预览、大纲及正文保留证据、流终态、追踪和同一操作的用量', async (t) => {
  const projectId = 'write-usage-fixture';
  const operationId = randomUUID();
  const evidenceId = 'approved-dock-note';
  const evidence = '合成资料：值守员在北门交接簿写下时刻。';
  const modelInputs: string[] = [];
  let pauseDraft = false;
  let notifyDraftStarted!: () => void;
  let notifyDraftClosed!: () => void;
  const draftStarted = new Promise<void>((resolve) => (notifyDraftStarted = resolve));
  const draftClosed = new Promise<void>((resolve) => (notifyDraftClosed = resolve));
  const provider = createServer((req, res) => {
    if (req.url === '/v1/chat/completions') {
      let input = '';
      req.on('data', (chunk) => (input += String(chunk)));
      req.once('end', () => {
        modelInputs.push(input);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (pauseDraft) {
          res.once('close', notifyDraftClosed);
          res.write('data: {"choices":[{"delta":{"content":"合成片段"}}]}\n\n');
          notifyDraftStarted();
          return;
        }
        res.end(
          'data: {"choices":[{"delta":{"content":"示例正文"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":2}}\n\ndata: [DONE]\n\n'
        );
      });
      return;
    }
    req.resume();
    res.writeHead(503).end();
  });
  const base = await startOrchestrator(t, provider);
  const send = (path: string, data: unknown, signal = AbortSignal.timeout(10_000)) =>
    fetch(base + path, {
      method: 'POST',
      headers: ragJsonHeaders,
      body: JSON.stringify(data),
      signal,
    });
  const post = async (path: string, data: unknown) => {
    const response = await send(path, data);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return { text, headers: response.headers };
  };
  const context = {
    outlineSummary: '记录值守。',
    personaProfile: '',
    chapters: [{ chapterNo: 3, title: '夜值', summary: '', structuredMatchingText: '北门交接簿' }],
    chapterSummaryMemoryCount: 0,
    contentSafetyScanEnabled: false,
    knowledgeDocuments: [{ id: evidenceId, title: '北门交接簿', content: evidence }],
  };
  await post('/api/projects/' + projectId + '/context', context);
  const preview = JSON.parse(
    (await post('/api/preview-retrieval', { projectId, chapterNo: 3, projectCtx: context })).text
  ) as { retrievalStatus: string; items: Array<{ id: string; preview: string }> };
  assert.equal(preview.retrievalStatus, 'degraded');
  assert.ok(
    preview.items.some((item) => item.id === evidenceId && item.preview.includes(evidence))
  );
  assert.equal(modelInputs.length, 0);
  await post('/api/generate', {
    projectId,
    operationId,
    operationType: 'new-chapter',
    phase: 'outline',
    prompt: '大纲',
    useSSE: true,
    context: { chapterNo: 3, frozenRetrievedEvidence: '' },
  });
  const draftRequest = {
    projectId,
    operationId,
    operationType: 'new-chapter',
    phase: 'draft',
    task: { chapterNo: 3, goal: '推进情节', pov: '第三人称', selectedEvidenceIds: [evidenceId] },
    confirmedOutlineText: '章节大纲',
  };
  const invalid = await send('/api/generate/draft', { ...draftRequest, confirmedOutlineText: ' ' });
  assert.equal(invalid.status, 400);
  assert.equal(((await invalid.json()) as { code: number }).code, 1321);
  assert.equal(modelInputs.length, 1);
  const draft = await post('/api/generate/draft', draftRequest);
  assert.match(draft.headers.get('content-type') ?? '', /^text\/event-stream/);
  assert.ok(modelInputs[1]?.includes(evidence));
  const frames = draft.text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data: '))
    .map(
      (line) =>
        JSON.parse(line.slice(6)) as {
          event: string;
          traceId?: string;
          evidenceSelection?: { includedIds: string[] };
        }
    );
  const last = frames.at(-1);
  const modelTrace = frames.find((frame) => frame.event === 'start')?.traceId;
  assert.ok(modelTrace);
  assert.ok(frames.some((frame) => frame.event === 'content' && frame.traceId === modelTrace));
  assert.equal(last?.event, 'end');
  assert.equal(last.traceId, modelTrace);
  assert.deepEqual(last.evidenceSelection?.includedIds, [evidenceId]);
  const fetchTrace = async (traceId: string) => {
    const response = await fetch(base + '/api/observability/traces/' + traceId, {
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.status, 200);
    return (
      (await response.json()) as {
        spans: Array<{
          operation: string;
          spanId: string;
          parentSpanId?: string;
          attributes: Record<string, unknown>;
        }>;
      }
    ).spans;
  };
  const requestTrace = draft.headers.get('x-trace-id');
  assert.ok(requestTrace);
  const requestSpans = await fetchTrace(requestTrace);
  const http = requestSpans.find((span) => span.operation === 'POST /api/generate/draft');
  assert.equal(http?.attributes.requestId, draft.headers.get('x-request-id'));
  assert.equal(
    requestSpans.find((span) => span.operation === 'retrieval.status')?.attributes.retrieval_status,
    'degraded'
  );
  const draftSpan = requestSpans.find((span) => span.operation === 'generate.draft');
  assert.ok(draftSpan);
  assert.equal(
    (await fetchTrace(modelTrace)).find((span) => span.operation === 'generate.stream')
      ?.parentSpanId,
    draftSpan.spanId
  );
  const signature = createHmac('sha256', 'aether-quill-secret-key')
    .update('token-usage:' + projectId)
    .digest('hex');
  const response = await fetch(base + '/api/projects/' + projectId + '/token-usage', {
    headers: { 'x-aq-usage-signature': signature },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  const result = (await response.json()) as {
    total: {
      attempts: number;
      input: { tokens?: number; covered: number };
      output: { tokens?: number; covered: number };
    };
    operations: Array<{
      operationId: string;
      attempts: Array<{ phase: string; chapterNo: number }>;
    }>;
  };
  const operation = result.operations.find((item) => item.operationId === operationId);
  assert.ok(operation);
  assert.deepEqual(
    operation.attempts.map((item) => item.phase),
    ['outline', 'draft']
  );
  assert.ok(operation.attempts.every((item) => item.chapterNo === 3));
  assert.equal(result.total.attempts, 2);
  assert.deepEqual(result.total.input, { tokens: 24, covered: 2 });
  assert.deepEqual(result.total.output, { tokens: 4, covered: 2 });

  pauseDraft = true;
  const abort = new AbortController();
  try {
    const cancellable = await send(
      '/api/generate/draft',
      { ...draftRequest, operationId: undefined },
      AbortSignal.any([abort.signal, AbortSignal.timeout(5_000)])
    );
    await Promise.race([
      draftStarted,
      setTimeout(5_000).then(() => {
        throw new Error('Draft provider did not start');
      }),
    ]);
    abort.abort();
    await assert.rejects(cancellable.text());
    await Promise.race([
      draftClosed,
      setTimeout(5_000).then(() => {
        throw new Error('Draft provider did not close');
      }),
    ]);
  } finally {
    abort.abort();
  }
});

test('分段改写和批量摘要按操作聚合到项目明细', async (t) => {
  const projectId = 'project-usage-fixture';
  const rewrite = randomUUID();
  const summary = randomUUID();
  const provider = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404).end();
        return;
      }
      const body = JSON.parse(raw) as { stream?: boolean };
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          'data: {"choices":[{"delta":{"content":"正文"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3,"prompt_cache_hit_tokens":0}}\n\ndata: [DONE]\n\n'
        );
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              { message: { content: '情节：前进\n人物：登场\n悬念：未解' }, finish_reason: 'stop' },
            ],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
          })
        );
      }
    });
  });
  const base = await startOrchestrator(t, provider);
  const post = async (path: string, data: unknown) => {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: ragJsonHeaders,
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(10000),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
  };
  for (const [phase, index] of [
    ['plot-context', 0],
    ['draft', 0],
    ['draft', 1],
  ] as const) {
    await post('/api/generate', {
      projectId,
      operationId: rewrite,
      phase,
      prompt: '改写',
      useSSE: true,
      context: { chapterNo: 3, segmentIndex: index, segmentTotal: 2, frozenRetrievedEvidence: '' },
    });
  }
  for (const chapterNo of [1, 2])
    await post('/api/summarize', {
      projectId,
      operationId: summary,
      phase: 'summary',
      chapterNo,
      title: '章节',
      content: '正文',
    });
  const signature = createHmac('sha256', 'aether-quill-secret-key')
    .update('token-usage:' + projectId)
    .digest('hex');
  const response = await fetch(base + '/api/projects/' + projectId + '/token-usage', {
    headers: { 'x-aq-usage-signature': signature },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  const result = (await response.json()) as {
    total: { attempts: number; input: { tokens: number }; output: { tokens: number } };
    operations: Array<{
      operationId: string;
      attempts: Array<{ phase: string; segmentNo?: number }>;
    }>;
  };
  assert.equal(result.total.attempts, 5);
  assert.equal(result.total.input.tokens, 38);
  assert.equal(result.total.output.tokens, 13);
  assert.deepEqual(
    result.operations
      .find((op) => op.operationId === rewrite)
      ?.attempts.map((attempt) => attempt.phase),
    ['plot-context', 'draft', 'draft']
  );
  assert.deepEqual(
    result.operations
      .find((op) => op.operationId === summary)
      ?.attempts.map((attempt) => attempt.phase),
    ['summary', 'summary']
  );
});

test('已有可核实 trace 只作为历史基线计入一次', async (t) => {
  const projectId = 'history-usage-fixture';
  const provider = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(
      'data: {"choices":[{"delta":{"content":"正文"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\ndata: [DONE]\n\n'
    );
  });
  const old = {
    id: 'old-trace',
    projectId,
    prompt: '',
    context: {},
    providerType: 'deepseek',
    model: 'test',
    status: 'completed',
    usage: { promptTokens: 10, completionTokens: 3, totalTokens: 13 },
    createdAt: '2025-01-01T00:00:00.000Z',
    completedAt: '2025-01-01T00:00:01.000Z',
  };
  const base = await startOrchestrator(t, provider, [old]);
  const operationId = randomUUID();
  const generation = await fetch(base + '/api/generate', {
    method: 'POST',
    headers: ragJsonHeaders,
    body: JSON.stringify({
      projectId,
      operationId,
      phase: 'draft',
      prompt: '正文',
      useSSE: true,
      context: { chapterNo: 1, frozenRetrievedEvidence: '' },
    }),
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(generation.status, 200);
  await generation.text();
  const signature = createHmac('sha256', 'aether-quill-secret-key')
    .update('token-usage:' + projectId)
    .digest('hex');
  const read = async () => {
    const response = await fetch(base + '/api/projects/' + projectId + '/token-usage', {
      headers: { 'x-aq-usage-signature': signature },
    });
    assert.equal(response.status, 200);
    return (await response.json()) as {
      total: { attempts: number; input: { tokens: number }; output: { tokens: number } };
      operations: Array<{ history?: { count: number } }>;
    };
  };
  const first = await read();
  const second = await read();
  assert.equal(first.total.attempts, 1);
  assert.equal(first.total.input.tokens, 15);
  assert.equal(first.total.output.tokens, 5);
  assert.equal(first.operations.find((operation) => operation.history)?.history?.count, 1);
  assert.deepEqual(second.total, first.total);
});
