import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { Server } from 'node:http';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import express, { type Application } from 'express';
import { GenerationService, type GenerationContext } from './generation/generation.service';
import type { GenerateRequest, TraceRecord } from './generation/types';
import { createRagGatewayAuth } from './rag-gateway-auth';
import { VectorStore } from './retrieval/vector-store';

test('production requires a configured RAG gateway token', () => {
  const placeholder = 'change-me-please-replace-this-credential';
  assert.throws(() => createRagGatewayAuth({ NODE_ENV: 'production' }), /RAG_GATEWAY_TOKEN/);
  assert.throws(
    () => createRagGatewayAuth({ NODE_ENV: 'production', RAG_GATEWAY_TOKEN: 'too-short' }),
    /RAG_GATEWAY_TOKEN/
  );
  assert.throws(
    () => createRagGatewayAuth({ NODE_ENV: 'production', RAG_GATEWAY_TOKEN: placeholder }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /RAG_GATEWAY_TOKEN/);
      assert.equal(error.message.includes(placeholder), false);
      return true;
    }
  );
  assert.doesNotThrow(() =>
    createRagGatewayAuth({ NODE_ENV: 'production', RAG_GATEWAY_TOKEN: 'synthetic-'.repeat(4) })
  );
  assert.doesNotThrow(() => createRagGatewayAuth({ NODE_ENV: 'development' }));
});

test('generation returns JSON for persona fallback and keeps retrieval progress for SSE', async (t) => {
  const skipInfraCheck = process.env.AETHER_QUILL_SKIP_RAG_INFRA_ENV_VALIDATION;
  const previousGatewayToken = process.env.RAG_GATEWAY_TOKEN;
  const gatewayToken = 'synthetic-rag-gateway-token-for-tests';
  process.env.AETHER_QUILL_SKIP_RAG_INFRA_ENV_VALIDATION = 'true';
  process.env.RAG_GATEWAY_TOKEN = gatewayToken;
  t.after(() => {
    if (skipInfraCheck === undefined) {
      delete process.env.AETHER_QUILL_SKIP_RAG_INFRA_ENV_VALIDATION;
    } else {
      process.env.AETHER_QUILL_SKIP_RAG_INFRA_ENV_VALIDATION = skipInfraCheck;
    }
    if (previousGatewayToken === undefined) delete process.env.RAG_GATEWAY_TOKEN;
    else process.env.RAG_GATEWAY_TOKEN = previousGatewayToken;
  });
  const personaState = JSON.stringify({ clothing: '只穿里衣', location: '门外' });
  const retrieve = t.mock.method(VectorStore.prototype, 'retrieve', async () => []);
  let narrative = '';
  const generateNonStream = t.mock.method(
    GenerationService.prototype,
    'generateNonStream',
    async (_trace: TraceRecord, context: GenerationContext) => {
      narrative = context.narrativeContext;
      return personaState;
    }
  );
  const generateStream = t.mock.method(
    GenerationService.prototype,
    'generateStream',
    async function* (trace: TraceRecord) {
      yield trace.projectId === 'draft-abort-test' ? '这里是本地测试待审标记。' : '正文';
    }
  );

  const listen = express.application.listen;
  let server: Server | undefined;
  t.mock.method(express.application, 'listen', function (this: Application) {
    server = listen.call(this, { port: 0, host: '127.0.0.1' });
    return server;
  });
  t.after(() => server?.close());
  await import('./main');
  assert.ok(server);
  if (!server.listening) {
    await once(server, 'listening');
  }
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const boundaryProjectId = 'gateway-boundary-test';
  const boundaryContextPath = `/api/projects/${boundaryProjectId}/context`;
  const boundaryRequest = (path: string, body?: Record<string, unknown>, token?: string) =>
    fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'x-aq-rag-gateway-token': token } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(4000),
    });

  const savedContext = await boundaryRequest(
    boundaryContextPath,
    { outlineSummary: 'trusted saved outline', chapterSummaryMemoryCount: 0 },
    gatewayToken
  );
  assert.equal(savedContext.status, 200);
  await savedContext.text();

  const rejectedRequests = [
    [boundaryContextPath, undefined, undefined],
    [boundaryContextPath, { outlineSummary: 'untrusted outline' }, 'invalid-token'],
    [
      '/api/preview-retrieval',
      { projectId: boundaryProjectId, prompt: 'test', projectCtx: { chapters: [] } },
      undefined,
    ],
    ['/api/generate', { projectId: boundaryProjectId, prompt: 'test' }, 'invalid-token'],
    [
      '/api/generate/draft',
      { projectId: boundaryProjectId, confirmedOutlineText: 'test' },
      undefined,
    ],
  ] as const;
  for (const [path, body, token] of rejectedRequests) {
    const denied = await boundaryRequest(path, body, token);
    assert.equal(denied.status, 401, path);
    assert.match(denied.headers.get('content-type') ?? '', /^application\/json/);
    assert.match(denied.headers.get('x-request-id') ?? '', /\S/);
    await denied.text();
  }
  assert.equal(retrieve.mock.callCount(), 0);
  assert.equal(generateNonStream.mock.callCount(), 0);
  assert.equal(generateStream.mock.callCount(), 0);

  const usagePath = `/api/projects/${boundaryProjectId}/token-usage`;
  const signUsage = (secret: string, projectId: string) =>
    createHmac('sha256', secret).update(`token-usage:${projectId}`).digest('hex');
  const queryUsage = (signature: string) =>
    fetch(base + usagePath, {
      headers: { 'x-aq-usage-signature': signature },
      signal: AbortSignal.timeout(4000),
    });
  const previousNodeEnv = process.env.NODE_ENV;
  const previousJwtSecret = process.env.JWT_SECRET;
  const jwtSecret = 'explicit-fixture-user-signing-secret';
  try {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = jwtSecret;
    const legacy = await queryUsage(signUsage(jwtSecret, boundaryProjectId));
    assert.equal(legacy.status, 200);
    await legacy.json();

    process.env.NODE_ENV = 'production';
    const usingJwt = await queryUsage(signUsage(jwtSecret, boundaryProjectId));
    assert.equal(usingJwt.status, 401);
    assert.equal(await usingJwt.json(), null);

    delete process.env.JWT_SECRET;
    const scopedUsage = await queryUsage(signUsage(gatewayToken, boundaryProjectId));
    assert.equal(scopedUsage.status, 200);
    assert.ok(Array.isArray((await scopedUsage.json()).operations));

    const wrongProject = await queryUsage(signUsage(gatewayToken, 'other-project'));
    assert.equal(wrongProject.status, 401);
    assert.equal(await wrongProject.json(), null);
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousJwtSecret;
  }

  const retainedContext = await boundaryRequest(boundaryContextPath, undefined, gatewayToken);
  assert.equal(retainedContext.status, 200);
  assert.equal((await retainedContext.json()).outlineSummary, 'trusted saved outline');

  const preview = await boundaryRequest(
    '/api/preview-retrieval',
    {
      projectId: boundaryProjectId,
      prompt: 'test',
      projectCtx: {
        outlineSummary: 'trusted saved outline',
        personaProfile: '',
        chapters: [],
        chapterSummaryMemoryCount: 0,
      },
    },
    gatewayToken
  );
  assert.equal(preview.status, 200);
  assert.ok(Array.isArray((await preview.json()).items));

  const request = (useSSE: boolean, fields?: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${address.port}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-aq-rag-gateway-token': gatewayToken },
      body: JSON.stringify({
        projectId: 'persona-response-test',
        prompt: '林策脱掉外套后走出门。',
        useSSE,
        context: { task: { chapterNo: 106, purpose: 'persona-state-update' } },
        ...fields,
      }),
      signal: AbortSignal.timeout(4000),
    });

  const jsonResponse = await request(false);
  assert.equal(jsonResponse.status, 200);
  assert.match(jsonResponse.headers.get('content-type') ?? '', /^application\/json/);
  assert.equal((await jsonResponse.json()).content, personaState);

  const streamResponse = await request(true);
  assert.equal(streamResponse.status, 200);
  assert.match(streamResponse.headers.get('content-type') ?? '', /^text\/event-stream/);
  const events = (await streamResponse.text())
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));
  assert.deepEqual(events[0], { event: 'stage', stage: 'retrieving' });
  assert.ok(events.some((event) => event.event === 'content' && event.data === '正文'));
  assert.equal(events.at(-1)?.event, 'end');

  const syncContext = (body: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${address.port}/api/projects/persona-response-test/context`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-aq-rag-gateway-token': gatewayToken },
      body: JSON.stringify(body),
    });
  const contextResponse = await syncContext({
    chapterSummaryMemoryCount: 0,
    chapters: [{ chapterNo: 106, title: '离开', summary: '', contentHash: 'version-a' }],
    personas: [
      {
        name: '林策',
        profile: '平时穿外套',
        state: '只穿里衣',
        status: 'published',
        chapterStates: [
          {
            chapterNo: 106,
            appeared: true,
            snapshot: { clothing: '只穿里衣' },
            summaryLine: '披着外套',
            sourceContentHash: 'version-a',
            updatedAt: '2026-12-10T00:00:00.000Z',
          },
        ],
      },
      { name: '沈砚', profile: '门卫', state: '蓝色大衣', status: 'published' },
    ],
  });
  assert.equal(contextResponse.status, 200);
  const outline = await request(false, {
    templateKey: 'write.chapter.outline',
    context: { chapterNo: 107, appearingCharacters: ['林策'] },
  });
  await outline.json();
  assert.match(narrative, /第106章结束：着装：只穿里衣/);
  assert.doesNotMatch(narrative, /披着外套|蓝色大衣/);

  const revisedContext = await syncContext({
    chapters: [
      {
        chapterNo: 106,
        title: '离开',
        summary: '',
        contentTail: '林策重新穿上了外套。',
        contentHash: 'version-b',
      },
    ],
  });
  assert.equal(revisedContext.status, 200);
  const revisedOutline = await request(false, {
    templateKey: 'write.chapter.outline',
    context: { chapterNo: 107, appearingCharacters: ['林策'] },
  });
  await revisedOutline.json();
  assert.match(narrative, /重新穿上了外套/);
  assert.doesNotMatch(narrative, /只穿里衣|披着外套/);

  const discussionOutline = await request(false, {
    templateKey: 'next_chapter_discussion',
    context: { chapterNo: 107, organizeOutline: true },
  });
  await discussionOutline.json();
  assert.doesNotMatch(narrative, /只穿里衣|蓝色大衣/);

  const discussionChat = await request(false, {
    templateKey: 'next_chapter_discussion',
    context: { chapterNo: 107 },
  });
  await discussionChat.json();
  assert.doesNotMatch(narrative, /只穿里衣|蓝色大衣|平时穿外套/);

  const draftContext = await boundaryRequest(
    '/api/projects/draft-abort-test/context',
    {
      chapterSummaryMemoryCount: 0,
      chapterSummaryPromptCount: 0,
      contentSafetyCustomRules: [
        { id: 'test-marker', pattern: '本地测试待审标记', severity: 'medium', enabled: true },
      ],
    },
    gatewayToken
  );
  assert.equal(draftContext.status, 200);
  await draftContext.text();

  const rewriteEvents = new EventEmitter();
  const waitUntil = (event: string) =>
    once(rewriteEvents, event, { signal: AbortSignal.timeout(4000) });
  const rewriteEntered = waitUntil('entered');
  let resumeRewrite = () => {};
  const holdRewrite = new Promise<void>((resolve) => {
    resumeRewrite = resolve;
  });
  t.after(resumeRewrite);
  const createTrace = GenerationService.prototype.createTrace;
  t.mock.method(
    GenerationService.prototype,
    'createTrace',
    async function (this: GenerationService, body: GenerateRequest) {
      if (
        body.projectId !== 'draft-abort-test' ||
        body.context?.task !== 'content-safety.rewrite'
      ) {
        return createTrace.call(this, body);
      }
      rewriteEvents.emit('entered');
      await holdRewrite;
      const trace = await createTrace.call(this, body);
      rewriteEvents.emit('created');
      return trace;
    }
  );
  server.once('request', (_request, response) => {
    response.once('close', () => rewriteEvents.emit('closed'));
  });
  const rewritesBeforeAbort = generateNonStream.mock.callCount();
  const clientAbort = new AbortController();
  t.after(() => clientAbort.abort());
  const draft = await fetch(`${base}/api/generate/draft`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-aq-rag-gateway-token': gatewayToken },
    body: JSON.stringify({ projectId: 'draft-abort-test', confirmedOutlineText: '测试大纲' }),
    signal: clientAbort.signal,
  });
  assert.equal(draft.status, 200);
  assert.match(draft.headers.get('content-type') ?? '', /^text\/event-stream/);
  await rewriteEntered;
  const responseClosed = waitUntil('closed');
  clientAbort.abort();
  await responseClosed;
  const rewriteCreated = waitUntil('created');
  resumeRewrite();
  await rewriteCreated;
  await setImmediate();
  assert.equal(generateNonStream.mock.callCount(), rewritesBeforeAbort);

  let releaseRetrieval = () => {};
  const heldRetrieval = new Promise<void>((resolve) => {
    releaseRetrieval = resolve;
  });
  t.after(releaseRetrieval);
  const retrievalEntered = waitUntil('retrieving');
  let retrievalSignal: AbortSignal | undefined;
  retrieve.mock.mockImplementationOnce(async (input: Parameters<VectorStore['retrieve']>[0]) => {
    retrievalSignal = input.signal;
    rewriteEvents.emit('retrieving');
    await heldRetrieval;
    rewriteEvents.emit('retrieved');
    return [];
  });
  server.once('request', (_request, response) => {
    response.once('close', () => rewriteEvents.emit('outline-closed'));
  });
  const streamsBeforeAbort = generateStream.mock.callCount();
  const outlineAbort = new AbortController();
  t.after(() => outlineAbort.abort());
  const cancelledOutline = await fetch(`${base}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-aq-rag-gateway-token': gatewayToken },
    body: JSON.stringify({
      projectId: 'gateway-boundary-test',
      prompt: '测试大纲',
      templateKey: 'write.chapter.outline',
      useSSE: true,
    }),
    signal: outlineAbort.signal,
  });
  assert.equal(cancelledOutline.status, 200);
  await retrievalEntered;
  const outlineClosed = waitUntil('outline-closed');
  outlineAbort.abort();
  await outlineClosed;
  const retrievalFinished = waitUntil('retrieved');
  releaseRetrieval();
  await retrievalFinished;
  await setImmediate();
  assert.equal(retrievalSignal?.aborted, true);
  assert.equal(generateStream.mock.callCount(), streamsBeforeAbort);
});
