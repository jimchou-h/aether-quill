import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const execute = promisify(execFile);
const apiDirectory = fileURLToPath(new URL('../services/api/', import.meta.url));
const workerDirectory = fileURLToPath(new URL('../services/worker/', import.meta.url));
const loadApi = createRequire(join(apiDirectory, 'package.json'));
const loadWorker = createRequire(join(workerDirectory, 'package.json'));

async function waitFor(predicate, reason) {
  for (let attempt = 0; attempt < 180; attempt++) {
    const result = await predicate();
    if (result) return result;
    await delay(200);
  }
  throw new Error(reason);
}

async function fixtureContainer(cleanup, image, port, environment = {}) {
  const name = `aq-index-fixture-${randomUUID().replaceAll('-', '')}`;
  const docker = async (...args) =>
    (await execute('docker', args, { windowsHide: true })).stdout.trim();
  const envArgs = Object.entries(environment).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
  await docker(
    'run',
    '--rm',
    '-d',
    '--name',
    name,
    '--label',
    'aether-quill.index-recovery-test',
    '-p',
    `127.0.0.1::${port}`,
    ...envArgs,
    image
  );
  cleanup.push(() => docker('stop', name));
  const address = await docker('port', name, `${port}/tcp`);
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  return { address, docker, name };
}

async function listen(cleanup, handler) {
  const server = typeof handler === 'function' ? createServer(handler) : handler;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(
    () =>
      new Promise((done) => {
        server.close(done);
        server.closeAllConnections();
      })
  );
  return `http://127.0.0.1:${server.address().port}`;
}

async function input(request) {
  const parts = [];
  for await (const part of request) parts.push(part);
  return Buffer.concat(parts).toString();
}

function send(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

test(
  'recover indexing after restart and reclaim only expired or deleted document vectors',
  {
    skip: process.env.AQ_DOCUMENT_INDEX_RECOVERY_TEST !== '1',
    timeout: 150_000,
  },
  async (t) => {
    const savedEnvironment = { ...process.env };
    const originalDirectory = process.cwd();
    const scratch = await mkdtemp(join(tmpdir(), 'aq-index-recovery-'));
    const cleanup = [];
    let unblockEmbeddings;
    let unblockPublication;
    let app;
    let queue;
    t.after(async () => {
      const errors = [];
      unblockEmbeddings?.();
      unblockPublication?.();
      for (const finish of [() => queue?.close(), () => app?.close(), ...cleanup.reverse()]) {
        try {
          await finish();
        } catch (error) {
          errors.push(error);
        }
      }
      process.chdir(originalDirectory);
      for (const key of Object.keys(process.env)) {
        if (!(key in savedEnvironment)) delete process.env[key];
      }
      Object.assign(process.env, savedEnvironment);
      await rm(scratch, { recursive: true, force: true });
      if (errors.length) throw new AggregateError(errors, 'index fixture cleanup failed');
    });
    const username = 'aq_index_fixture';
    const password = randomUUID();
    const [
      { address: pgAddress, docker, name },
      { address: redisAddress },
      { address: qdrantAddress },
    ] = await Promise.all([
      fixtureContainer(cleanup, 'postgres:16-alpine', 5432, {
        POSTGRES_USER: username,
        POSTGRES_DB: username,
        POSTGRES_PASSWORD: password,
      }),
      fixtureContainer(cleanup, 'redis:7-alpine', 6379),
      fixtureContainer(cleanup, 'qdrant/qdrant:v1.7.4', 6333),
    ]);
    const database = `postgresql://${username}:${password}@${pgAddress}/${username}`;
    await waitFor(
      () =>
        docker('exec', name, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', username).then(
          () => true,
          () => false
        ),
      'isolated PostgreSQL did not come up'
    );
    const qdrant = `http://${qdrantAddress}`;
    await waitFor(
      () =>
        fetch(`${qdrant}/collections`).then(
          (response) => response.ok,
          () => false
        ),
      'isolated Qdrant did not come up'
    );
    let embeddingGate;
    let publicationGate;
    let embeddingCalls = 0;
    let activeApi;

    const embeddingBase = await listen(cleanup, async (request, response) => {
      const { input: texts } = JSON.parse(await input(request));
      embeddingCalls++;
      await embeddingGate;
      send(response, 200, {
        data: texts.map((_, index) => ({ index, embedding: [1, 0, 0] })),
        usage: { total_tokens: texts.length },
      });
    });
    const toApi = await listen(cleanup, async (request, response) => {
      try {
        const payload = await input(request);
        const headers = { 'x-aq-worker-token': request.headers['x-aq-worker-token'] };
        if (request.method === 'PUT' && request.url.endsWith('/index-result'))
          await publicationGate;
        if (!activeApi) return send(response, 503, {});
        const result = await fetch(activeApi + request.url, {
          method: request.method,
          headers: { ...headers, ...(payload && { 'Content-Type': 'application/json' }) },
          ...(payload && { body: payload }),
        });
        send(response, result.status, await result.json());
      } catch {
        send(response, 503, {});
      }
    });
    let workerBase;
    let dropAcknowledgment = false;
    let dispatchOffline = false;
    const dispatches = [];
    const toWorker = await listen(cleanup, async (request, response) => {
      try {
        const payload = JSON.parse(await input(request));
        if (dispatchOffline) return send(response, 503, {});
        const result = await fetch(workerBase + request.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-aq-worker-token': request.headers['x-aq-worker-token'],
          },
          body: JSON.stringify(payload),
        });
        const receipt = await result.json();
        dispatches.push({ payload, receipt });
        if (dropAcknowledgment && result.ok) {
          dropAcknowledgment = false;
          response.destroy();
        } else {
          send(response, result.status, receipt);
        }
      } catch {
        send(response, 503, {});
      }
    });

    Object.assign(process.env, {
      NODE_ENV: 'test',
      DATABASE_URL: database,
      REDIS_URL: '',
      QDRANT_URL: qdrant,
      QDRANT_API_KEY: '',
      JWT_SECRET: randomUUID(),
      DOCS_WORKER_TOKEN: randomUUID(),
      DOCS_RAG_TOKEN: randomUUID(),
      RAG_ORCHESTRATOR_URL: 'http://127.0.0.1:1',
      WORKER_URL: toWorker,
      SILICONFLOW_API_BASE: embeddingBase,
      SILICONFLOW_API_KEY: 'local-fixture-only',
      EMBEDDING_PROVIDER: 'siliconflow',
      EMBEDDING_MODEL: 'index-recovery-fixture',
      LLM_API_KEY: '',
      DEEPSEEK_API_KEY: '',
    });
    await execute(
      process.execPath,
      [
        loadApi.resolve('prisma'),
        'migrate',
        'deploy',
        '--schema',
        join(apiDirectory, 'prisma/schema.prisma'),
      ],
      { cwd: scratch, env: process.env, windowsHide: true }
    );
    process.chdir(scratch);
    const { PrismaClient } = loadApi('@prisma/client');
    const prisma = new PrismaClient({ datasources: { db: { url: database } } });
    cleanup.push(() => prisma.$disconnect());
    const actor = {
      id: 'fixture-owner',
      email: 'owner@index-fixture.invalid',
      name: 'Fixture Owner',
    };
    const actorPassword = randomUUID();
    await prisma.user.create({
      data: {
        ...actor,
        password: await loadApi('bcrypt').hash(actorPassword, 7),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    loadApi('reflect-metadata');
    const { NestFactory } = loadApi('@nestjs/core');
    const { AppModule } = loadApi(join(apiDirectory, 'dist/app.module.js'));
    const { ResponseInterceptor } = loadApi(
      join(apiDirectory, 'dist/interceptors/response.interceptor.js')
    );
    const { createWorkerApp } = loadWorker(join(workerDirectory, 'dist/app.js'));
    const { QueueService } = loadWorker(join(workerDirectory, 'dist/queue/queue.service.js'));
    const { createQdrantClient, createQdrantReadinessCheck } = loadWorker(
      join(workerDirectory, 'dist/retrieval/qdrant-sync.js')
    );
    const { reclaimRetiredDocumentVectors } = loadWorker(
      join(workerDirectory, 'dist/retrieval/qdrant-reclamation.js')
    );
    const { DocumentIndexApi } = loadWorker(
      join(workerDirectory, 'dist/jobs/document-index-api.js')
    );
    const qdrantClient = createQdrantClient(qdrant, 5000);
    const retention = new DocumentIndexApi(toApi, process.env.DOCS_WORKER_TOKEN);
    const reclaim = () => reclaimRetiredDocumentVectors(qdrantClient, retention);
    queue = new QueueService({
      redisUrl: `redis://${redisAddress}`,
      apiBaseUrl: toApi,
      workerToken: process.env.DOCS_WORKER_TOKEN,
    });
    const checkQdrant = createQdrantReadinessCheck();
    workerBase = await listen(
      cleanup,
      createWorkerApp(queue, process.env.DOCS_WORKER_TOKEN, async () => ({
        redis: (await queue.isRedisReady()) ? 'ok' : 'unavailable',
        qdrant: (await checkQdrant()) ? 'ok' : 'unavailable',
      }))
    );
    await waitFor(() => queue.isRedisReady(), 'isolated Redis did not come up');

    async function startApi() {
      app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
      app.useGlobalInterceptors(new ResponseInterceptor());
      await app.listen(0, '127.0.0.1');
      activeApi = await app.getUrl();
    }
    let token;
    async function api(path, method = 'GET', body, status = 200, headers = {}) {
      const result = await fetch(activeApi + path, {
        method,
        signal: AbortSignal.timeout(10000),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          ...headers,
        },
        ...(body && { body: JSON.stringify(body) }),
      });
      const response = await result.json();
      assert.equal(result.status, status, JSON.stringify(response));
      return response.data;
    }
    await startApi();
    token = (
      await api('/api/auth/login', 'POST', { email: actor.email, password: actorPassword }, 201)
    ).accessToken;
    const project = await api(
      '/api/projects',
      'POST',
      { name: 'Synthetic index recovery book' },
      201
    );
    const chapterPath = `/api/projects/${project.id}/knowledge/chapters`;
    const chapterText = 'The stationmaster kept the old timetable.';
    await api(chapterPath, 'POST', { chapterNo: 1, title: 'Timetable', content: chapterText }, 201);
    const history = await api(`${chapterPath}/1/versions`);
    const doc = await api(
      `/api/projects/${project.id}/documents`,
      'POST',
      {
        title: 'Railway station',
        content: 'The first clock had stopped.',
        docType: 'world_setting',
      },
      201
    );
    const basis = await prisma.document.findUniqueOrThrow({ where: { id: doc.id } });
    assert.equal(basis.indexStatus, 'pending');
    assert.ok(basis.indexAttemptId);
    await app.close();
    app = undefined;
    assert.equal(dispatches.length, 0);
    await startApi();
    const documentPath = `/api/documents/${doc.id}`;
    const publicationPath = `/api/internal/projects/${project.id}/documents/published-index`;
    const publication = () =>
      api(publicationPath, 'GET', undefined, 200, {
        'x-aq-rag-token': process.env.DOCS_RAG_TOKEN,
      });
    const first = await waitFor(async () => {
      const current = await api(documentPath);
      return current.indexStatus === 'completed' && current;
    }, 'saved attempt did not recover');
    assert.equal(first.publishedIndexAttemptId, basis.indexAttemptId);
    assert.deepEqual(await publication(), [
      { id: doc.id, publishedIndexAttemptId: basis.indexAttemptId },
    ]);

    embeddingGate = new Promise((resolve) => {
      unblockEmbeddings = resolve;
    });
    dropAcknowledgment = true;
    await api(documentPath, 'PUT', { content: 'The replacement clock was still moving.' });
    const second = await waitFor(
      () => dispatches.find(({ receipt, payload }) => payload.version === 2 && receipt.job),
      'worker did not acknowledge the updated document'
    );
    assert.equal((await api(documentPath)).publishedIndexAttemptId, basis.indexAttemptId);
    assert.deepEqual(await publication(), [
      { id: doc.id, publishedIndexAttemptId: basis.indexAttemptId },
    ]);
    const collection = `aq_${project.id}_chunks`;
    const chapterPoints = [
      {
        docType: 'chapter_summary',
        documentId: 'chapter-summary:1',
        chunkId: 'chapter-summary:1:0',
      },
      {
        docType: 'discussion_summary_entry',
        documentId: 'discussion-entry:1:facts:0',
        chunkId: 'discussion-entry:1:0',
      },
    ].map(({ docType, documentId, chunkId }) => ({
      id: randomUUID(),
      vector: [1, 0, 0],
      payload: {
        project_id: project.id,
        document_id: documentId,
        doc_type: docType,
        document_type: docType,
        chunk_id: chunkId,
        chapter_no: 1,
      },
    }));
    await qdrantClient.upsert(collection, { points: chapterPoints, wait: true });
    const search = async (attemptId, collectionName = collection) => {
      const response = await fetch(`${qdrant}/collections/${collectionName}/points/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          vector: [1, 0, 0],
          limit: 5,
          with_payload: true,
          filter: { must: [{ key: 'index_attempt_id', match: { value: attemptId } }] },
        }),
      });
      assert.ok(response.ok, await response.clone().text());
      return (await response.json()).result;
    };
    assert.ok((await search(basis.indexAttemptId)).length);
    const repeated = await waitFor(() => {
      const attempts = dispatches.filter(
        ({ payload, receipt }) => payload.version === 2 && receipt.job
      );
      return attempts[1];
    }, 'API did not repeat the unacknowledged dispatch');
    assert.equal(repeated.payload.attemptId, second.payload.attemptId);
    assert.equal(repeated.receipt.job.id, second.receipt.job.id);
    publicationGate = new Promise((resolve) => {
      unblockPublication = resolve;
    });
    unblockEmbeddings();
    await waitFor(
      async () => (await search(second.payload.attemptId)).length,
      'new vector not staged'
    );
    assert.equal(await reclaim(), 0);
    assert.ok((await search(basis.indexAttemptId)).length);
    assert.ok((await search(second.payload.attemptId)).length);
    unblockPublication();
    publicationGate = undefined;
    const current = await waitFor(async () => {
      const detail = await api(documentPath);
      return detail.publishedIndexAttemptId === second.payload.attemptId && detail;
    }, 'second attempt did not publish');
    assert.equal(current.publishedIndexVersion, 2);
    assert.equal(embeddingCalls, 2);
    assert.ok((await search(current.publishedIndexAttemptId)).length);
    assert.deepEqual(await publication(), [
      { id: doc.id, publishedIndexAttemptId: current.publishedIndexAttemptId },
    ]);
    const retiredPoints = Array.from({ length: 130 }, (_, index) => ({
      id: randomUUID(),
      vector: [1, 0, 0],
      payload: {
        project_id: project.id,
        document_id: doc.id,
        index_attempt_id: basis.indexAttemptId,
        chunk_id: `${doc.id}-seg-${index + 1}`,
        doc_type: 'world_doc',
      },
    }));
    await qdrantClient.upsert(collection, { points: retiredPoints, wait: true });
    assert.ok((await reclaim()) >= retiredPoints.length);
    assert.equal((await search(basis.indexAttemptId)).length, 0);
    assert.ok((await search(current.publishedIndexAttemptId)).length);
    await api(
      `${documentPath}/index-result`,
      'PUT',
      {
        projectId: project.id,
        version: 2,
        attemptId: current.publishedIndexAttemptId,
        status: 'completed',
        chunks: [],
      },
      404,
      { 'x-aq-worker-token': process.env.DOCS_WORKER_TOKEN }
    );
    assert.equal((await api(documentPath)).updatedAt, current.updatedAt);

    dispatchOffline = true;
    await api(`${documentPath}/reindex`, 'POST', {}, 201);
    const rebuild = await prisma.document.findUniqueOrThrow({ where: { id: doc.id } });
    assert.equal(rebuild.indexStatus, 'indexing');
    assert.notEqual(rebuild.indexAttemptId, current.publishedIndexAttemptId);
    assert.equal(rebuild.publishedIndexAttemptId, current.publishedIndexAttemptId);
    await app.close();
    app = undefined;
    dispatchOffline = false;
    await startApi();
    await waitFor(
      async () => (await api(documentPath)).publishedIndexAttemptId === rebuild.indexAttemptId,
      'the accepted rebuild did not survive its first dispatch outage'
    );
    assert.equal(embeddingCalls, 3);

    const other = await api('/api/projects', 'POST', { name: 'Synthetic independent book' }, 201);
    const otherDoc = await api(
      `/api/projects/${other.id}/documents`,
      'POST',
      {
        title: 'Independent publication',
        content: 'The garden clock still works.',
        docType: 'world_setting',
      },
      201
    );
    const otherPublication = await waitFor(async () => {
      const detail = await api(`/api/documents/${otherDoc.id}`);
      return detail.publishedIndexAttemptId;
    }, 'the independent fixture did not publish');
    assert.ok((await search(otherPublication, `aq_${other.id}_chunks`)).length);
    const retentionPath = `/api/internal/projects/${project.id}/documents/retained-index-attempts`;
    await api(retentionPath, 'POST', { documentIds: [doc.id] }, 401);
    assert.deepEqual(
      await api(retentionPath, 'POST', { documentIds: [doc.id, otherDoc.id] }, 200, {
        'x-aq-worker-token': process.env.DOCS_WORKER_TOKEN,
      }),
      [{ id: doc.id, publishedIndexAttemptId: rebuild.indexAttemptId, activeIndexAttemptId: null }]
    );

    embeddingGate = new Promise((resolve) => {
      unblockEmbeddings = resolve;
    });
    await api(`${documentPath}/reindex`, 'POST', {}, 201);
    const late = await prisma.document.findUniqueOrThrow({ where: { id: doc.id } });
    await waitFor(() => embeddingCalls === 5, 'worker did not read the attempt before deletion');
    await api(documentPath, 'DELETE');
    assert.deepEqual(await publication(), []);
    assert.ok((await reclaim()) > 0);
    assert.equal((await search(rebuild.indexAttemptId)).length, 0);
    unblockEmbeddings();
    await waitFor(
      async () => (await search(late.indexAttemptId)).length,
      'late worker did not write vectors'
    );
    assert.deepEqual(await publication(), []);
    const invalidWorker = new DocumentIndexApi(toApi, 'invalid-fixture-worker-token');
    await assert.rejects(
      () => reclaimRetiredDocumentVectors(qdrantClient, invalidWorker),
      /待重试/
    );
    assert.ok((await search(late.indexAttemptId)).length);
    const blockedDeletion = {
      getCollections: qdrantClient.getCollections.bind(qdrantClient),
      scroll: qdrantClient.scroll.bind(qdrantClient),
      async delete() {
        throw new Error('reclamation interrupted');
      },
    };
    await assert.rejects(() => reclaimRetiredDocumentVectors(blockedDeletion, retention), /待重试/);
    assert.ok((await search(late.indexAttemptId)).length);
    assert.ok((await reclaim()) > 0);
    assert.equal((await search(late.indexAttemptId)).length, 0);
    assert.equal(await reclaim(), 0);
    assert.ok((await search(otherPublication, `aq_${other.id}_chunks`)).length);
    const retainedMemory = await qdrantClient.retrieve(collection, {
      ids: chapterPoints.map(({ id }) => id),
      with_payload: true,
    });
    assert.equal(retainedMemory.length, chapterPoints.length);
    for (const point of chapterPoints) {
      assert.deepEqual(retainedMemory.find(({ id }) => id === point.id)?.payload, point.payload);
    }
    const knowledge = await api(`/api/projects/${project.id}/knowledge`);
    assert.equal(knowledge.chapters[0].content, chapterText);
    assert.deepEqual(await api(`${chapterPath}/1/versions`), history);
    await api(`/api/projects/${project.id}`, 'DELETE');
    assert.equal(await prisma.document.count({ where: { id: doc.id } }), 0);
  }
);
