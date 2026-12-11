import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Server } from 'node:http';
import test from 'node:test';
import express, { type Application } from 'express';
import { GenerationService, type GenerationContext } from './generation/generation.service';
import type { TraceRecord } from './generation/trace-store';
import { VectorStore } from './retrieval/vector-store';

test('generation returns JSON for persona fallback and keeps retrieval progress for SSE', async (t) => {
  const skipInfraCheck = process.env.AETHER_QUILL_SKIP_RAG_INFRA_ENV_VALIDATION;
  process.env.AETHER_QUILL_SKIP_RAG_INFRA_ENV_VALIDATION = 'true';
  t.after(() => {
    if (skipInfraCheck === undefined) {
      delete process.env.AETHER_QUILL_SKIP_RAG_INFRA_ENV_VALIDATION;
    } else {
      process.env.AETHER_QUILL_SKIP_RAG_INFRA_ENV_VALIDATION = skipInfraCheck;
    }
  });
  const personaState = JSON.stringify({ clothing: '只穿里衣', location: '门外' });
  t.mock.method(VectorStore.prototype, 'retrieve', async () => []);
  let narrative = '';
  t.mock.method(
    GenerationService.prototype,
    'generateNonStream',
    async (_trace: TraceRecord, context: GenerationContext) => {
      narrative = context.narrativeContext;
      return personaState;
    }
  );
  t.mock.method(GenerationService.prototype, 'generateStream', async function* () {
    yield '正文';
  });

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

  const request = (useSSE: boolean, fields?: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${address.port}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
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
      headers: { 'Content-Type': 'application/json' },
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
});
