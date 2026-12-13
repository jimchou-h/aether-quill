import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express, { type Application } from 'express';

test('RAG reports empty Qdrant ready, times out on outage and recovers', async (t) => {
  const credential = 'fixture-qdrant-key';
  let behavior: 'responsive' | 'reject' | 'hang' = 'reject';
  const qdrant = createServer((req, res) => {
    assert.equal(req.url, '/collections');
    assert.equal(req.headers['api-key'], credential);
    if (behavior === 'hang') return;
    res.setHeader('content-type', 'application/json');
    if (behavior === 'reject') {
      res.writeHead(502).end(JSON.stringify({ status: { error: credential } }));
    } else {
      res.end(JSON.stringify({ status: 'ok', time: 0, result: { collections: [] } }));
    }
  });
  qdrant.listen(0, '127.0.0.1');
  await once(qdrant, 'listening');

  const originalCwd = process.cwd();
  const originalEnv = { ...process.env };
  const cwd = await mkdtemp(join(tmpdir(), 'aq-rag-readiness-'));
  const listen = express.application.listen;
  let rag: Server | undefined;
  t.after(async () => {
    for (const server of [rag, qdrant]) {
      server?.closeAllConnections();
      if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    process.env = originalEnv;
    process.chdir(originalCwd);
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  process.chdir(cwd);
  Object.assign(process.env, {
    NODE_ENV: 'test',
    RAG_GATEWAY_TOKEN: 'synthetic-rag-gateway-token-for-tests',
    AETHER_QUILL_SKIP_RAG_INFRA_ENV_VALIDATION: 'true',
    VECTOR_PROVIDER: 'qdrant',
    QDRANT_URL: `http://127.0.0.1:${(qdrant.address() as AddressInfo).port}`,
    QDRANT_API_KEY: credential,
    REDIS_URL: '',
  });
  t.mock.method(express.application, 'listen', function (this: Application) {
    rag = listen.call(this, { port: 0, host: '127.0.0.1' });
    return rag;
  });

  await import('./main');
  assert.ok(rag);
  if (!rag.listening) await once(rag, 'listening');
  const origin = `http://127.0.0.1:${(rag.address() as AddressInfo).port}`;
  const get = (path: string) => fetch(origin + path, { signal: AbortSignal.timeout(3000) });

  assert.equal((await get('/health')).status, 200);
  const rejected = await get('/ready');
  assert.equal(rejected.status, 503);
  assert.doesNotMatch(await rejected.text(), /fixture-qdrant-key/);
  behavior = 'responsive';
  const ready = await get('/ready');
  assert.equal(ready.status, 200);
  assert.deepEqual((await ready.json()).checks, { qdrant: 'ok' });
  behavior = 'hang';
  assert.equal((await get('/ready')).status, 503);
  assert.equal((await get('/health')).status, 200);
  behavior = 'responsive';
  assert.equal((await get('/ready')).status, 200);
});
