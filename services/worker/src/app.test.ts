import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createWorkerApp } from './app';
import { readWorkerToken } from './config/worker-auth';
import type { IngestionJobData } from './jobs/types';

test('production requires a worker credential and the error does not contain its value', (t) => {
  const nodeEnv = process.env.NODE_ENV;
  const token = process.env.DOCS_WORKER_TOKEN;
  t.after(() => {
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    if (token === undefined) delete process.env.DOCS_WORKER_TOKEN;
    else process.env.DOCS_WORKER_TOKEN = token;
  });

  delete process.env.DOCS_WORKER_TOKEN;
  process.env.NODE_ENV = 'development';
  assert.equal(readWorkerToken(), '');

  process.env.NODE_ENV = 'production';
  for (const value of [
    '',
    'fixture-short-credential',
    'change-me-please-replace-this-credential',
  ]) {
    process.env.DOCS_WORKER_TOKEN = value;
    assert.throws(readWorkerToken, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /DOCS_WORKER_TOKEN/);
      if (value) assert.equal(error.message.includes(value), false);
      return true;
    });
  }
  const workerToken = 'worker-only-config-fixture-key-1234';
  process.env.DOCS_WORKER_TOKEN = workerToken;
  assert.equal(readWorkerToken(), workerToken);
});

test('the worker only enqueues authenticated document assignments with the whole attempt', async (t) => {
  const credential = 'fixture-worker-secret';
  const enqueued: IngestionJobData[] = [];
  let checks: { redis: 'ok' | 'unavailable'; qdrant: 'ok' | 'unavailable' } = {
    redis: 'unavailable',
    qdrant: 'ok',
  };
  let readinessCalls = 0;
  let enqueueError = false;
  const app = createWorkerApp(
    {
      async createIngestionJob(job) {
        if (enqueueError) throw new Error('redis://fixture-password@fixture-host');
        enqueued.push(job);
        const now = new Date();
        return {
          id: 'fixture-job',
          type: 'ingestion',
          status: 'pending',
          progress: 0,
          data: { ...job },
          createdAt: now,
          updatedAt: now,
        };
      },
      async listJobs() {
        return [];
      },
      async getJob() {
        return undefined;
      },
    },
    credential,
    async () => {
      readinessCalls += 1;
      return checks;
    }
  );
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;

  const assignment: IngestionJobData = {
    type: 'ingestion',
    targetType: 'document',
    targetId: 'fixture-document',
    projectId: 'fixture-project',
    mode: 'full',
    version: 3,
    attemptId: '02a9e026-5378-4eb2-a1a3-140856601bec',
  };
  const submit = (body: object, token?: string) =>
    fetch(`http://127.0.0.1:${port}/api/jobs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { 'x-aq-worker-token': token } : {}),
      },
      body: JSON.stringify(body),
    });

  for (const token of [undefined, 'fixture-wrong-service']) {
    assert.equal((await submit(assignment, token)).status, 401);
    assert.deepEqual(enqueued, []);
  }
  assert.equal((await submit({ ...assignment, version: undefined }, credential)).status, 400);
  assert.equal(readinessCalls, 0);
  assert.deepEqual(enqueued, []);

  const origin = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(origin + '/health')).status, 200);
  const unavailable = await fetch(origin + '/ready');
  assert.equal(unavailable.status, 503);
  assert.deepEqual((await unavailable.json()).checks, checks);
  assert.equal((await submit(assignment, credential)).status, 503);
  assert.deepEqual(enqueued, []);

  checks = { redis: 'ok', qdrant: 'unavailable' };
  assert.equal((await fetch(origin + '/ready')).status, 503);
  assert.equal((await submit(assignment, credential)).status, 503);
  assert.deepEqual(enqueued, []);

  checks = { redis: 'ok', qdrant: 'ok' };
  assert.equal((await fetch(origin + '/ready')).status, 200);
  enqueueError = true;
  const interrupted = await submit(assignment, credential);
  assert.equal(interrupted.status, 503);
  assert.doesNotMatch(await interrupted.text(), /fixture-password|fixture-host/);
  assert.deepEqual(enqueued, []);
  enqueueError = false;
  const accepted = await submit(assignment, credential);
  assert.equal(accepted.status, 201);
  assert.deepEqual(enqueued, [assignment]);
  assert.equal((await accepted.json()).job.id, 'fixture-job');
});
