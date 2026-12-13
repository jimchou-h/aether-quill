import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import axios from 'axios';
import { VectorStore } from '../retrieval/vector-store';
import { GenerationService } from '../generation/generation.service';

test('generate endpoint applies segment anchors to final message and trace', async () => {
  let server: Server | undefined;
  let service: GenerationService | undefined;
  const originalCwd = process.cwd();
  const tempCwd = mkdtempSync(join(tmpdir(), 'aq-segment-'));
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (
      url.hostname !== '127.0.0.1' ||
      url.port !== String((server?.address() as { port: number } | null)?.port)
    ) {
      throw new Error('Unexpected network request');
    }
    return originalFetch(input, init);
  };
  const retrieve = VectorStore.prototype.retrieve;
  VectorStore.prototype.retrieve = async () => [];
  const adapter = axios.defaults.adapter;
  axios.defaults.adapter = async () => {
    throw new Error('Unexpected network request');
  };
  process.chdir(tempCwd);
  const listen = express.application.listen;
  express.application.listen = function (...args: Parameters<typeof listen>) {
    server = listen.apply(this, args);
    return server;
  } as typeof listen;
  process.env.RAG_ORCHESTRATOR_PORT = '0';
  const gatewayToken = 'synthetic-rag-gateway-token-for-tests';
  process.env.RAG_GATEWAY_TOKEN = gatewayToken;
  process.env.QDRANT_URL = 'http://127.0.0.1:1';
  process.env.EMBEDDING_PROVIDER = 'siliconflow';
  process.env.EMBEDDING_MODEL = 'synthetic';
  process.env.EMBEDDING_API_KEY = 'synthetic';
  process.env.CHAPTER_OPTIMIZE_PERSONA_MATCH = '0';
  let message = '';
  let traceContext: Record<string, unknown> = {};
  const generate = GenerationService.prototype.generateStream;
  GenerationService.prototype.generateStream = async function* (trace, context) {
    // Keep the service so its trace timer is closed during fixture cleanup.
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    service = this;
    message = this.buildLlmMessages(context, trace.prompt)
      .map((item) => item.content)
      .join('\n');
    traceContext = trace.context ?? {};
    yield 'synthetic response';
  };
  try {
    await import('../main');
    assert.ok(server);
    if (!server.listening) await new Promise<void>((resolve) => server!.once('listening', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const post = async (path: string, body: unknown) => {
      const response = await fetch(base + path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aq-rag-gateway-token': gatewayToken,
        },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      return text;
    };
    await post('/api/projects/synthetic/context', {
      chapters: [
        { chapterNo: 1, title: 'one', summary: '', content: 'PREVIOUS_TAIL' },
        { chapterNo: 2, title: 'two', summary: '', content: 'CURRENT' },
        { chapterNo: 3, title: 'three', summary: '', content: 'NEXT_HEAD' },
      ],
      chapterSummaryPromptCount: 0,
      chapterSummaryMemoryCount: 0,
      priorChapterTailChars: 800,
    });
    for (const templateKey of ['chapter.optimize.draft', 'chapter.optimize.direct-draft']) {
      for (const [index, first, last] of [
        [0, true, false],
        [1, false, false],
        [2, false, true],
      ] as const) {
        await post('/api/generate', {
          projectId: 'synthetic',
          prompt: 'synthetic request',
          useSSE: true,
          templateKey,
          context: {
            chapterNo: 2,
            task: 'chapter.optimize.segment',
            segmentIndex: index,
            segmentTotal: 3,
            frozenRetrievedEvidence: '',
          },
        });
        assert.equal(message.includes('PREVIOUS_TAIL'), first);
        assert.equal(message.includes('NEXT_HEAD'), last);
        assert.equal(traceContext.prior_chapter_tail_injected, first);
        assert.equal(traceContext.next_chapter_head_injected, last);
        assert.equal(Number(traceContext.prior_chapter_tail_chars) > 0, first);
        assert.equal(Number(traceContext.next_chapter_head_chars) > 0, last);
      }
    }
    for (const context of [
      { chapterNo: 2 },
      { chapterNo: 2, task: 'chapter.optimize.segment', segmentIndex: 0, segmentTotal: 1 },
      { chapterNo: 2, task: 'chapter.optimize.segment', segmentIndex: -1, segmentTotal: 3 },
    ]) {
      await post('/api/generate', {
        projectId: 'synthetic',
        prompt: 'synthetic request',
        useSSE: true,
        templateKey: 'chapter.optimize.draft',
        context: { ...context, frozenRetrievedEvidence: '' },
      });
      assert.ok(message.includes('PREVIOUS_TAIL'));
      assert.ok(message.includes('NEXT_HEAD'));
    }
    await post('/api/generate', {
      projectId: 'synthetic',
      prompt: 'synthetic request',
      useSSE: true,
      templateKey: 'chapter.optimize.draft',
      context: {
        chapterNo: 2,
        task: 'chapter.optimize.segment',
        segmentIndex: 1,
        segmentTotal: 2,
        includeNextChapterHead: false,
        frozenRetrievedEvidence: '',
      },
    });
    assert.equal(message.includes('NEXT_HEAD'), false);
    assert.equal(traceContext.next_chapter_head_chars, 0);
    const request = async (matching: string, extra: Record<string, unknown> = {}) => {
      await post('/api/projects/synthetic/context', {
        personaProfile: '无关主角资料',
        chapters: [{ chapterNo: 2, title: 'two', summary: '', structuredMatchingText: matching }],
        personas: [{ id: 'p1', name: '林策', status: 'published', state: '动态冷静' }],
        knowledgeDocuments: [
          {
            id: 'd1',
            title: '林策角色卡',
            content: '独有设定正文',
            docType: 'persona_card',
            personaId: 'p1',
          },
          {
            id: 'd2',
            title: '林策别名角色卡',
            content: '另一设定正文',
            docType: 'persona_card',
            personaId: 'p1',
          },
        ],
        chapterSummaryPromptCount: 0,
        chapterSummaryMemoryCount: 0,
      });
      await post('/api/generate', {
        projectId: 'synthetic',
        prompt: '请求',
        useSSE: true,
        templateKey: 'chapter.optimize.draft',
        context: {
          chapterNo: 2,
          task: 'chapter.optimize.segment',
          segmentIndex: 0,
          segmentTotal: 3,
          appearingCharacters: ['林策'],
          ...extra,
        },
      });
    };
    await request('林策角色卡');
    assert.equal(message.split('独有设定正文').length - 1, 1);
    assert.match(message, /动态冷静/);
    assert.match(message, /document_id=d1/);
    await request('不相关标题');
    assert.doesNotMatch(message, /document_id=d1/);
    assert.match(message, /独有设定正文/);
    await request('林策角色卡', { segmentTotal: 1 });
    assert.equal(message.split('独有设定正文').length - 1, 2);
    await post('/api/projects/selection/context', {
      chapters: [{ chapterNo: 2, title: 'two', structuredMatchingText: '林策角色卡 沈禾角色卡' }],
      personas: [
        { id: 'p1', name: '林策', status: 'published', state: '人物动态标记' },
        { id: 'p2', name: '沈禾', status: 'published', state: '沈禾动态' },
      ],
      knowledgeDocuments: [
        {
          id: 'd1',
          title: '林策角色卡',
          content: '角色卡独有标记',
          docType: 'persona_card',
          personaId: 'p1',
        },
        {
          id: 'd2',
          title: '沈禾角色卡',
          content: '未选卡独有标记',
          docType: 'persona_card',
          personaId: 'p2',
        },
      ],
      chapterSummaryPromptCount: 0,
      chapterSummaryMemoryCount: 0,
    });
    for (const selected of [[], ['d1'], undefined] as const) {
      await post('/api/generate', {
        projectId: 'selection',
        prompt: '写作请求',
        templateKey: 'write.chapter.outline',
        useSSE: true,
        ...(selected === undefined ? {} : { selectedEvidenceIds: selected }),
        context: { chapterNo: 2, appearingCharacters: ['林策', '沈禾'] },
      });
      if (selected !== undefined) assert.doesNotMatch(message, /未选卡独有标记/);
      assert.equal(
        message.includes('角色卡独有标记'),
        selected === undefined || selected.includes('d1')
      );
      if (selected?.includes('d1')) assert.equal(message.split('角色卡独有标记').length - 1, 1);
    }
    for (const selected of [[], ['d1'], undefined] as const) {
      await post('/api/generate/draft', {
        projectId: 'selection',
        confirmedOutlineText: '主角抵达渡口。',
        task: {
          chapterNo: 2,
          appearingCharacters: ['林策', '沈禾'],
          ...(selected === undefined ? {} : { selectedEvidenceIds: selected }),
        },
      });
      if (selected !== undefined) assert.doesNotMatch(message, /未选卡独有标记/);
      assert.equal(
        message.includes('角色卡独有标记'),
        selected === undefined || selected.includes('d1')
      );
      if (selected?.includes('d1')) assert.equal(message.split('角色卡独有标记').length - 1, 1);
    }
    await post('/api/projects/receipt/context', {
      chapters: [
        {
          chapterNo: 1,
          title: 'one',
          content: '前章正文',
          summary: '情节：前章事件\n人物：甲\n未收线：无',
        },
        { chapterNo: 2, title: 'two', content: '本章' },
      ],
      chapterSummaryPromptCount: 3,
      chapterSummaryMemoryCount: 0,
      priorChapterTailChars: 800,
    });
    for (const draft of [false, true]) {
      const selectedEvidenceIds = ['prior_tail:1', 'recent:1', 'recent:99'];
      const stream = draft
        ? await post('/api/generate/draft', {
            projectId: 'receipt',
            confirmedOutlineText: '继续写',
            task: { chapterNo: 2, selectedEvidenceIds },
          })
        : await post('/api/generate', {
            projectId: 'receipt',
            prompt: '继续写',
            templateKey: 'write.chapter.outline',
            selectedEvidenceIds,
            context: { chapterNo: 2 },
          });
      const events = stream
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)));
      const receipt = events.find((event) => event.event === 'end').evidenceSelection;
      assert.deepEqual(receipt.includedIds, ['prior_tail:1', 'recent:1']);
      assert.deepEqual(receipt.unknownIds, ['recent:99']);
    }
  } finally {
    GenerationService.prototype.generateStream = generate;
    VectorStore.prototype.retrieve = retrieve;
    globalThis.fetch = originalFetch;
    express.application.listen = listen;
    if (service) (service as unknown as { traceStore: { close(): void } }).traceStore.close();
    axios.defaults.adapter = adapter;
    process.chdir(originalCwd);
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    try {
      if (server) {
        server.closeIdleConnections();
        await new Promise<void>((resolve, reject) =>
          server!.close((error) => (error ? reject(error) : resolve()))
        );
      }
    } finally {
      await rm(tempCwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});
