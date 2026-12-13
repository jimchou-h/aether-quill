import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { test, type TestContext } from 'node:test';
import { Module, NotFoundException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { HttpExceptionFilter } from '../../filters/http-exception.filter';
import { ResponseInterceptor } from '../../interceptors/response.interceptor';
import { JwtStrategy } from '../auth/jwt.strategy';
import { ProjectsService } from '../projects/projects.service';
import { RagProxyController } from './rag-proxy.controller';

const projectId = '1730000000001';
const externalProjectId = '1730000000002';
const owner = 'owner';
const editor = 'editor';
const viewer = 'viewer';
const outsider = 'outsider';
const secret = 'isolated-rag-proxy-http-fixture';
const gatewayToken = 'isolated-rag-gateway-http-fixture-token';
const savedSnapshot = {
  outlineSummary: 'authorized saved outline',
  personaProfile: 'authorized saved persona',
  chapters: [{ chapterNo: 4, title: 'four', summary: 'saved' }],
  knowledgeDocuments: [{ id: 'saved-doc', title: 'saved', content: 'authorized saved material' }],
};
const preview = { items: [], tokenBudget: 900, tokenUsed: 0, query: 'query' };
type Role = 'owner' | 'editor' | 'viewer';

interface UpstreamCall {
  path: string;
  body: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
}

async function fixture(
  t: TestContext,
  options: {
    prepare?: (signal?: AbortSignal) => Promise<void>;
    upstream?: (call: UpstreamCall, response: ServerResponse) => void;
  } = {}
) {
  const previous = new Map(
    [
      'DATABASE_URL',
      'JWT_SECRET',
      'RAG_ORCHESTRATOR_URL',
      'DOCS_SCOPE_SIGNING_SECRET',
      'RAG_GATEWAY_TOKEN',
    ].map((key) => [key, process.env[key]])
  );
  process.env.DATABASE_URL = '';
  assert.equal(process.env.DATABASE_URL, '');
  process.env.JWT_SECRET = secret;
  process.env.DOCS_SCOPE_SIGNING_SECRET = 'isolated-rag-document-scope-fixture-key';
  process.env.RAG_GATEWAY_TOKEN = gatewayToken;

  const calls: UpstreamCall[] = [];
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const call = {
      path: request.url ?? '',
      body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>,
      headers: request.headers,
    };
    calls.push(call);
    if (options.upstream) return options.upstream(call, response);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(preview));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  process.env.RAG_ORCHESTRATOR_URL = `http://127.0.0.1:${address.port}`;
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const roles = new Map<string, Role>([
    [owner, 'owner'],
    [editor, 'editor'],
    [viewer, 'viewer'],
  ]);
  const authorize = (id: string, user: string, allowed?: Role[]) => {
    const role = roles.get(user);
    if (id !== projectId || !role || (allowed && !allowed.includes(role))) {
      throw new NotFoundException('project not found');
    }
  };
  const prepared: Array<{ id: string; user: string; selectedEventIds?: string[] }> = [];
  let reads = 0;
  const projects = {
    checkAccess: authorize,
    findOne: authorize,
    readWorkbenchRagContext(id: string, user: string) {
      authorize(id, user);
      reads++;
      return savedSnapshot;
    },
    async prepareWorkbenchRagContext(
      id: string,
      user: string,
      selectedEventIds?: string[],
      signal?: AbortSignal
    ) {
      authorize(id, user, ['owner', 'editor']);
      prepared.push({ id, user, selectedEventIds });
      await options.prepare?.(signal);
    },
  };

  Reflect.defineMetadata('design:paramtypes', [ProjectsService], RagProxyController);
  @Module({
    controllers: [RagProxyController],
    providers: [JwtStrategy, { provide: ProjectsService, useValue: projects }],
  })
  class RagProxyTestModule {}
  const app = await NestFactory.create(RagProxyTestModule, { abortOnError: false, logger: false });
  t.after(() => app.close());
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseInterceptor());
  await app.listen(0, '127.0.0.1');
  const baseUrl = await app.getUrl();
  const jwt = new JwtService({ secret });
  return {
    calls,
    prepared,
    get reads() {
      return reads;
    },
    request(path: string, input: { user?: string; body?: unknown; signal?: AbortSignal } = {}) {
      const headers = new Headers();
      if (input.user) headers.set('authorization', `Bearer ${jwt.sign({ sub: input.user })}`);
      if (input.body !== undefined) headers.set('content-type', 'application/json');
      return fetch(baseUrl + path, {
        headers,
        method: input.body === undefined ? 'GET' : 'POST',
        body: input.body === undefined ? undefined : JSON.stringify(input.body),
        signal: input.signal,
      });
    },
  };
}

test('authorized viewer preview reads only the saved context and retains the raw response', async (t) => {
  const api = await fixture(t);
  const path = '/api/preview-retrieval';
  const body = {
    projectId,
    prompt: 'query',
    chapterNo: 4,
    retrievalMode: 'structured_only',
    projectCtx: { outlineSummary: 'untrusted fake outline' },
    extraContext: { goal: 'goal', omitProjectSystemPrompt: true },
  };
  assert.equal((await api.request(path, { body })).status, 401);
  assert.equal((await api.request(path, { user: outsider, body })).status, 404);
  assert.equal(
    (await api.request(path, { user: viewer, body: { ...body, projectId: externalProjectId } }))
      .status,
    404
  );
  assert.equal(api.calls.length, 0);
  assert.equal(api.reads, 0);
  const allowed = await api.request(path, { user: viewer, body });
  assert.equal(allowed.status, 200);
  assert.deepEqual(await allowed.json(), preview);
  assert.equal(api.reads, 1);
  const [call] = api.calls;
  assert.equal(call.path, path);
  assert.deepEqual(call.body.projectCtx, savedSnapshot);
  assert.deepEqual(call.body.extraContext, { goal: 'goal' });
  assert.equal(call.body.retrievalMode, 'structured_only');
  assert.equal(call.headers.authorization, undefined);
  assert.ok(call.headers['x-aq-rag-gateway-token']);
  assert.ok(call.headers['x-aq-docs-scope']);
});

test('context reads stay project scoped and context preparation accepts only author selections', async (t) => {
  const api = await fixture(t);
  const path = `/api/projects/${projectId}/context`;
  assert.equal((await api.request(path)).status, 401);
  assert.equal((await api.request(path, { user: outsider })).status, 404);
  assert.equal(api.reads, 0);
  assert.deepEqual(await (await api.request(path, { user: viewer })).json(), savedSnapshot);

  const selectedEventIds = ['accepted-event'];
  assert.equal((await api.request(path, { user: viewer, body: { selectedEventIds } })).status, 404);
  assert.equal(
    (await api.request(path, { user: owner, body: { chapters: [], systemPromptText: 'fake' } }))
      .status,
    400
  );
  assert.deepEqual(api.prepared, []);
  const ready = await api.request(path, { user: editor, body: { chapterNo: 4, selectedEventIds } });
  assert.equal(ready.status, 200);
  const json = (await ready.json()) as { ok: boolean; projectId: string; updatedAt: string };
  assert.equal(json.ok, true);
  assert.equal(json.projectId, projectId);
  assert.ok(Number.isFinite(Date.parse(json.updatedAt)));
  assert.deepEqual(api.prepared, [{ id: projectId, user: editor, selectedEventIds }]);
});

test('generation checks project write access, preserves author selections and relays SSE without changing its frames', async (t) => {
  const sse =
    'event: stage\r\ndata: {"event":"start"}\r\n\r\n' +
    'data: {"event":"delta","data":"小说片段"}\n\n' +
    'data: {"event":"end","chapterNo":4}\n\n';
  const api = await fixture(t, {
    upstream: (_call, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      response.end(sse);
    },
  });
  const draftPath = '/api/generate/draft';
  const body = {
    projectId,
    confirmedOutlineText: 'author-approved outline',
    outlineId: 'outline',
    outlineTraceId: 'outline-trace',
    operationId: 'author-operation',
    task: {
      chapterNo: 4,
      goal: 'author goal',
      pov: 'third person',
      selectedEvidenceIds: [],
      selectedEventIds: ['accepted-event'],
      systemPromptText: 'fake',
    },
    citations: [
      { sourceType: 'knowledge', sourceId: 'saved-doc', snippet: 'author-facing citation' },
    ],
    projectCtx: { outlineSummary: 'fake' },
    systemPromptOverride: 'fake',
  };
  assert.equal((await api.request(draftPath, { body })).status, 401);
  assert.equal((await api.request(draftPath, { user: outsider, body })).status, 404);
  assert.equal((await api.request(draftPath, { user: viewer, body })).status, 404);
  assert.equal(api.prepared.length, 0);
  assert.equal(api.calls.length, 0);

  const draft = await api.request(draftPath, { user: owner, body });
  assert.equal(draft.status, 200);
  assert.equal(draft.headers.get('content-type'), 'text/event-stream');
  assert.equal(await draft.text(), sse);
  assert.deepEqual(api.prepared, [
    { id: projectId, user: owner, selectedEventIds: ['accepted-event'] },
  ]);
  const [call] = api.calls;
  assert.equal(call.path, draftPath);
  assert.equal(call.body.outlineTraceId, body.outlineTraceId);
  assert.equal(call.body.operationId, body.operationId);
  assert.ok(!('projectCtx' in call.body));
  assert.ok(!('systemPromptOverride' in call.body));
  assert.deepEqual(call.body.task, {
    chapterNo: 4,
    goal: 'author goal',
    pov: 'third person',
    selectedEvidenceIds: [],
    selectedEventIds: ['accepted-event'],
  });
  assert.deepEqual(call.body.citations, body.citations);

  const outline = await api.request('/api/generate', {
    user: editor,
    body: {
      projectId,
      prompt: 'chapter outline',
      templateKey: 'write.chapter.outline',
      selectedEvidenceIds: ['saved-doc'],
      context: { goal: 'author goal', omitProjectSystemPrompt: true },
      writingStyleGuide: 'fake',
    },
  });
  assert.equal(outline.status, 200);
  assert.equal(await outline.text(), sse);
  assert.deepEqual(api.calls[1].body.context, { goal: 'author goal' });
  assert.deepEqual(api.calls[1].body.selectedEvidenceIds, ['saved-doc']);
  assert.ok(!('writingStyleGuide' in api.calls[1].body));
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test(
  'cancellation before context preparation ends prevents upstream generation',
  { timeout: 15000 },
  async (t) => {
    const started = deferred();
    const stopped = deferred();
    const api = await fixture(t, {
      prepare: (signal) =>
        new Promise((_resolve, reject) => {
          assert.ok(signal);
          signal.addEventListener(
            'abort',
            () => {
              stopped.resolve();
              reject(signal.reason);
            },
            { once: true }
          );
          started.resolve();
        }),
    });
    const client = new AbortController();
    const result = api.request('/api/generate', {
      user: owner,
      body: { projectId, prompt: 'chapter outline' },
      signal: client.signal,
    });
    await started.promise;
    client.abort();
    await assert.rejects(result, { name: 'AbortError' });
    await stopped.promise;
    assert.equal(api.calls.length, 0);
  }
);

test(
  'cancellation before or after the first SSE piece closes the upstream stream',
  { timeout: 15000 },
  async (t) => {
    const entered = [deferred(), deferred()];
    const closed = [deferred(), deferred()];
    let callNumber = 0;
    const api = await fixture(t, {
      upstream: (_call, response) => {
        const call = callNumber++;
        response.once('close', closed[call].resolve);
        entered[call].resolve();
        if (call === 1) {
          response.writeHead(200, { 'Content-Type': 'text/event-stream' });
          response.write('data: {"event":"start"}\n\n');
        }
      },
    });

    const before = new AbortController();
    const pending = api.request('/api/generate', {
      user: owner,
      body: { projectId, prompt: 'before' },
      signal: before.signal,
    });
    await entered[0].promise;
    before.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await closed[0].promise;

    const after = new AbortController();
    const response = await api.request('/api/generate', {
      user: owner,
      body: { projectId, prompt: 'after' },
      signal: after.signal,
    });
    const piece = await response.body?.getReader().read();
    assert.equal(new TextDecoder().decode(piece?.value), 'data: {"event":"start"}\n\n');
    after.abort();
    await closed[1].promise;
  }
);
