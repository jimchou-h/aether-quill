import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { SiliconFlowEmbeddingProvider } from '@aether-quill/model-providers';
import { DocumentIndexApi } from './document-index-api';
import { runDocumentIngestionJob } from './run-document-ingestion';
import type { IngestionJobData } from './types';
import type { replaceDocumentVectorsInQdrant } from '../retrieval/qdrant-sync';

const credential = 'fixture-worker-secret';
const assignment: IngestionJobData = {
  type: 'ingestion',
  targetType: 'document',
  targetId: 'fixture-document',
  projectId: 'fixture-project',
  mode: 'full',
  version: 3,
  attemptId: '02a9e026-5378-4eb2-a1a3-140856601bec',
};

async function startDocumentApiFixture(t: TestContext) {
  const requests: Array<{
    method?: string;
    url: URL;
    token?: string | string[];
    body?: Record<string, unknown>;
  }> = [];
  const responseStatus = { source: 200, receipt: 200 };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    const call: (typeof requests)[number] = {
      method: req.method,
      url,
      token: req.headers['x-aq-worker-token'],
    };
    requests.push(call);
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') {
      res.statusCode = responseStatus.source;
      res.end(
        JSON.stringify({
          data: {
            id: assignment.targetId,
            projectId: assignment.projectId,
            title: '设定',
            content: '只有北门能开启。',
            docType: 'world_setting',
            version: 4,
            indexAttemptId: assignment.attemptId,
            indexAttemptVersion: 3,
          },
        })
      );
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    call.body = JSON.parse(Buffer.concat(chunks).toString());
    res.statusCode = responseStatus.receipt;
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const port = (server.address() as AddressInfo).port;
  const writes: Parameters<typeof replaceDocumentVectorsInQdrant>[0][] = [];
  const deps = {
    documents: new DocumentIndexApi(`http://127.0.0.1:${port}`, credential),
    writeVectors: async (input: (typeof writes)[number]) => {
      writes.push(input);
    },
    finalAttempt: true,
  };

  const embeddingEnv = {
    EMBEDDING_PROVIDER: 'siliconflow',
    EMBEDDING_MODEL: 'fixture-embedding',
    SILICONFLOW_API_KEY: 'fixture-no-network',
  };
  for (const [key, value] of Object.entries(embeddingEnv)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  t.mock.method(SiliconFlowEmbeddingProvider.prototype, 'embed', async (texts: string[]) => ({
    embeddings: texts.map(() => [1, 0]),
  }));
  return { requests, writes, responseStatus, deps };
}

test('a verified indexing attempt reads and publishes using the assigned version and service identity', async (t) => {
  const fixture = await startDocumentApiFixture(t);
  const outcome = await runDocumentIngestionJob(assignment, fixture.deps);

  assert.equal(outcome.status, 'completed');
  const [read, receipt] = fixture.requests;
  assert.equal(read.method, 'GET');
  assert.equal(read.url.pathname, '/api/internal/documents/fixture-document/ingestion-source');
  assert.deepEqual(Object.fromEntries(read.url.searchParams), {
    projectId: assignment.projectId,
    version: '3',
    attemptId: assignment.attemptId,
  });
  assert.equal(read.token, credential);
  assert.equal(fixture.writes.length, 1);
  assert.equal(fixture.writes[0].versionId, 3);
  assert.equal(fixture.writes[0].attemptId, assignment.attemptId);
  assert.equal(receipt.method, 'PUT');
  assert.equal(receipt.url.pathname, '/api/documents/fixture-document/index-result');
  assert.equal(receipt.token, credential);
  assert.equal(receipt.body?.projectId, assignment.projectId);
  assert.equal(receipt.body?.version, 3);
  assert.equal(receipt.body?.attemptId, assignment.attemptId);
  assert.equal(receipt.body?.status, 'completed');
});

test('incomplete and obsolete assignments finish without failure callbacks', async (t) => {
  const fixture = await startDocumentApiFixture(t);

  const legacy = { ...assignment, attemptId: undefined };
  assert.equal((await runDocumentIngestionJob(legacy, fixture.deps)).status, 'skipped');
  assert.deepEqual(fixture.requests, []);

  fixture.responseStatus.source = 404;
  assert.equal((await runDocumentIngestionJob(assignment, fixture.deps)).status, 'skipped');
  assert.deepEqual(
    fixture.requests.map(({ method }) => method),
    ['GET']
  );
  assert.deepEqual(fixture.writes, []);

  fixture.requests.length = 0;
  fixture.responseStatus.source = 200;
  fixture.responseStatus.receipt = 404;
  assert.equal((await runDocumentIngestionJob(assignment, fixture.deps)).status, 'skipped');
  assert.deepEqual(
    fixture.requests.map(({ method }) => method),
    ['GET', 'PUT']
  );
  assert.equal(fixture.requests[1].body?.status, 'completed');
});

test('a service outage still retries and only the final attempt reports failure without credentials', async (t) => {
  const fixture = await startDocumentApiFixture(t);
  fixture.responseStatus.source = 503;

  const hasSanitizedError = (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /503/);
    assert.doesNotMatch(JSON.stringify(error), /fixture-worker-secret/);
    return true;
  };
  await assert.rejects(
    runDocumentIngestionJob(assignment, { ...fixture.deps, finalAttempt: false }),
    hasSanitizedError
  );
  assert.deepEqual(
    fixture.requests.map(({ method }) => method),
    ['GET']
  );

  await assert.rejects(runDocumentIngestionJob(assignment, fixture.deps), hasSanitizedError);
  assert.deepEqual(
    fixture.requests.map(({ method }) => method),
    ['GET', 'GET', 'PUT']
  );
  const errorReceipt = fixture.requests[2];
  assert.equal(errorReceipt.token, credential);
  assert.deepEqual(errorReceipt.body, {
    projectId: assignment.projectId,
    version: 3,
    attemptId: assignment.attemptId,
    status: 'failed',
    errorMessage: '文档索引接口不可用（HTTP 503）',
  });
});
