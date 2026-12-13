import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import axios from 'axios';
import { Readable } from 'node:stream';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { GenerationService } from './generation/generation.service';

test(
  'HTTP SSE finish writes valid plot result to Redis and next request hits',
  { skip: !process.env.PLOT_CACHE_TEST_REDIS_URL },
  async () => {
    let server: Server | undefined;
    let service: GenerationService | undefined;
    let calls = 0;
    const cwd = process.cwd(),
      temp = mkdtempSync(join(cwd, 'node_modules', '.aq-plot-http-')),
      oldEnv = { ...process.env };
    const listen = express.application.listen,
      post = axios.post,
      original = GenerationService.prototype.generateStream;
    express.application.listen = function (...args: Parameters<typeof listen>) {
      server = listen.apply(this, args);
      return server;
    } as typeof listen;
    GenerationService.prototype.generateStream = async function* (...args) {
      // Preserve the instance for resource cleanup and receipt assertions.
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      service = this;
      yield* original.apply(this, args);
    };
    axios.post = (async () => {
      calls++;
      const text = JSON.stringify({
        chapterSynopsis: '概述',
        segments: [{ segmentIndex: 1, plotChecklist: ['保留'] }],
      });
      return {
        status: 200,
        data: Readable.from([
          `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        ]),
      };
    }) as typeof axios.post;
    process.chdir(temp);
    const gatewayToken = 'synthetic-rag-gateway-token-for-tests';
    Object.assign(process.env, {
      RAG_ORCHESTRATOR_PORT: '0',
      RAG_GATEWAY_TOKEN: gatewayToken,
      REDIS_URL: process.env.PLOT_CACHE_TEST_REDIS_URL,
      PROVIDER_API_KEY: 'test',
      QDRANT_URL: 'http://127.0.0.1:1',
      EMBEDDING_PROVIDER: 'siliconflow',
      EMBEDDING_MODEL: 'synthetic',
      EMBEDDING_API_KEY: 'synthetic',
      CHAPTER_OPTIMIZE_PERSONA_MATCH: '0',
    });
    try {
      await import('./main');
      assert.ok(server);
      if (!server.listening)
        await new Promise<void>((resolve) => server!.once('listening', resolve));
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const base = `http://127.0.0.1:${address.port}`;
      const projectId = `http-plot-${Date.now()}`;
      const request = async (operationId: string) => {
        const response = await fetch(`${base}/api/generate`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-aq-rag-gateway-token': gatewayToken,
          },
          body: JSON.stringify({
            projectId,
            operationId,
            phase: 'plot-context',
            useSSE: true,
            templateKey: 'chapter.optimize.plot-context',
            prompt:
              '<chapter-original-with-segments>\n<segment index="1" paragraphs="1-1">\n原文\n</segment>\n</chapter-original-with-segments>',
            context: { chapterNo: 1, segmentTotal: 1, frozenRetrievedEvidence: '' },
          }),
        });
        return response.text();
      };
      await new Promise((resolve) => setTimeout(resolve, 500));
      const first = await request('old');
      assert.match(first, /"event":"end"/);
      await new Promise((resolve) => setTimeout(resolve, 250));
      const second = await request('new');
      assert.match(second, /"event":"end"/);
      assert.equal(calls, 1);
      assert.deepEqual(
        service?.authorOperationUsage.events(projectId, 'new').map((e) => e.result),
        ['reused']
      );
    } finally {
      axios.post = post;
      express.application.listen = listen;
      GenerationService.prototype.generateStream = original;
      if (service) {
        (service as unknown as { traceStore: { close(): void } }).traceStore.close();
        (
          service as unknown as { plotContextCache: { store: { disconnect(): void } } }
        ).plotContextCache.store.disconnect();
      }
      if (server) {
        server.closeIdleConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      process.chdir(cwd);
      for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
      Object.assign(process.env, oldEnv);
      await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
);
