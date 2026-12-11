import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import axios from 'axios';
import { PlotContextCache, plotContextCacheKey } from './plot-context-cache';

test('same effective input hits without extending fixed TTL; scope and input changes miss', async () => {
  let now = 0;
  const entries = new Map<string, { value: string; expires: number }>();
  const store = {
    get: async (key: string) => {
      const item = entries.get(key);
      return item && item.expires > now ? item.value : null;
    },
    set: async (key: string, value: string, _mode: 'EX', ttl: number) => {
      entries.set(key, { value, expires: now + ttl });
      return 'OK';
    },
  };
  const cache = new PlotContextCache(store);
  const input = {
    projectId: 'p',
    chapterNo: 3,
    messages: [{ role: 'user', content: '原文' }],
    model: 'model',
    temperature: 0.5,
    maxTokens: 100,
  };
  const validate = (text: string) => text === '完整结果';
  await cache.write(input, '完整结果', validate);
  now = 3599;
  assert.equal(await cache.read(input, validate), '完整结果');
  assert.equal(await cache.read({ ...input, projectId: 'other' }, validate), null);
  assert.equal(
    await cache.read({ ...input, messages: [{ role: 'user', content: '修改' }] }, validate),
    null
  );
  now = 3600;
  assert.equal(await cache.read(input, validate), null);
  assert.notEqual(plotContextCacheKey(input), plotContextCacheKey({ ...input, chapterNo: 4 }));
});

test('invalid and corrupt entries, storage failures and aborted writes fail open', async () => {
  let written = false;
  const cache = new PlotContextCache({
    get: async () => '{bad',
    set: async () => {
      written = true;
      throw new Error('offline');
    },
  });
  const input = {
    projectId: 'p',
    chapterNo: 1,
    messages: [],
    model: 'm',
    temperature: 0,
    maxTokens: 1,
  };
  assert.equal(await cache.read(input, () => true), null);
  await cache.write(input, 'bad', () => false);
  assert.equal(written, false);
  const abort = new AbortController();
  abort.abort();
  await cache.write(input, 'valid', () => true, abort.signal);
  assert.equal(written, false);
  await cache.write(input, 'valid', () => true);
  assert.equal(written, true);
});

test(
  'real Redis round trip uses fixed expiry and does not refresh it',
  { skip: !process.env.PLOT_CACHE_TEST_REDIS_URL },
  async () => {
    const { createPlotContextRedisCache } = await import('./plot-context-redis');
    const instance = createPlotContextRedisCache(process.env.PLOT_CACHE_TEST_REDIS_URL);
    const input = {
      projectId: `test-${Date.now()}`,
      chapterNo: 1,
      messages: [{ role: 'user', content: 'test' }],
      model: 'm',
      temperature: 0,
      maxTokens: 10,
    };
    try {
      // Lazy connection intentionally permits an initial fail-open miss while connecting.
      await instance.cache.read(input, () => true);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await instance.cache.write(input, 'valid', () => true);
      assert.equal(await instance.cache.read(input, (text) => text === 'valid'), 'valid');
    } finally {
      instance.close();
    }
  }
);

test('generation entry reuses only completed validated results and changes in effective input miss', async () => {
  const { GenerationService } = await import('./generation.service');
  const old = process.env.PROVIDER_API_KEY;
  process.env.PROVIDER_API_KEY = 'test';
  const entries = new Map<string, string>();
  const service = new GenerationService();
  const internal = service as unknown as {
    plotContextCache: PlotContextCache;
    callProviderStream: (...args: unknown[]) => AsyncGenerator<string>;
  };
  internal.plotContextCache = new PlotContextCache({
    get: async (key) => entries.get(key) ?? null,
    set: async (key, value) => {
      entries.set(key, value);
      return 'OK';
    },
  });
  let calls = 0;
  internal.callProviderStream = async function* (
    _messages: unknown,
    _trace: unknown,
    _signal: unknown,
    options: unknown
  ) {
    calls++;
    const stats = (options as { stats: { sawDone: boolean; finishReason: string } }).stats;
    stats.sawDone = true;
    stats.finishReason = 'stop';
    yield JSON.stringify({
      chapterSynopsis: '概述',
      segments: [{ segmentIndex: 1, plotChecklist: ['保留'], continuityBoundaryUncertain: true }],
    });
  };
  const context = {
    systemPromptText: '',
    taskSystemPrompt: '',
    narrativeContext: '',
    retrievedEvidence: '',
  };
  const run = async (prompt: string, commit = true) => {
    const trace = await service.createTrace({
      projectId: 'p',
      prompt: `<chapter-original-with-segments>\n<segment index="1" paragraphs="1-1">\n${prompt}\n</segment>\n</chapter-original-with-segments>`,
      context: { templateKey: 'chapter.optimize.plot-context', chapterNo: 1, segmentTotal: 1 },
      model: 'm',
    });
    let text = '';
    let ready: (() => Promise<void>) | undefined;
    for await (const part of service.generateStream(trace, context, undefined, {
      onPlotContextReady: (callback) => {
        ready = callback;
      },
    }))
      text += part;
    if (commit && ready) await ready();
    return text;
  };
  try {
    assert.equal(await run('原文'), await run('原文'));
    assert.equal(calls, 1);
    const firstKey = [...entries.keys()][0]!;
    entries.set(
      firstKey,
      JSON.stringify({
        version: 1,
        text: JSON.stringify({
          chapterSynopsis: '概述',
          segments: [
            {
              segmentIndex: 1,
              plotChecklist: ['保留'],
              continuityBoundaries: [{ kind: 'scene-change', anchor: '伪造' }],
            },
          ],
        }),
      })
    );
    await run('原文');
    assert.equal(calls, 2);
    await run('正文变更', false);
    assert.equal(calls, 3);
    await run('正文变更');
    assert.equal(calls, 4);
    await run('正文变更');
    assert.equal(calls, 4);
  } finally {
    if (old === undefined) delete process.env.PROVIDER_API_KEY;
    else process.env.PROVIDER_API_KEY = old;
  }
});

test(
  'Redis reconnects after an outage without blocking generation',
  { skip: !process.env.PLOT_CACHE_TEST_REDIS_URL },
  async () => {
    const net = await import('node:net');
    const target = new URL(process.env.PLOT_CACHE_TEST_REDIS_URL!);
    const proxy = net.createServer((client) => {
      const upstream = net.connect(Number(target.port), target.hostname);
      client.pipe(upstream).pipe(client);
      client.on('error', () => {});
      upstream.on('error', () => client.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = (proxy.address() as import('node:net').AddressInfo).port;
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    const { createPlotContextRedisCache } = await import('./plot-context-redis');
    const instance = createPlotContextRedisCache(`redis://127.0.0.1:${port}`);
    const input = {
      projectId: `recover-${Date.now()}`,
      chapterNo: 1,
      messages: [],
      model: 'm',
      temperature: 0,
      maxTokens: 10,
    };
    try {
      assert.equal(await instance.cache.read(input, () => true), null);
      await new Promise((resolve) => setTimeout(resolve, 400));
      await new Promise<void>((resolve) => proxy.listen(port, '127.0.0.1', resolve));
      for (let i = 0; i < 30; i++) {
        await instance.cache.write(input, 'valid', () => true);
        if ((await instance.cache.read(input, () => true)) === 'valid') break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(await instance.cache.read(input, () => true), 'valid');
    } finally {
      instance.close();
      proxy.close();
    }
  }
);
test('missing provider terminal and consumer cancellation never prepare cache writes', async () => {
  const { GenerationService } = await import('./generation.service');
  const previous = process.env.PROVIDER_API_KEY;
  process.env.PROVIDER_API_KEY = 'test';
  const service = new GenerationService();
  const internal = service as unknown as {
    plotContextCache: PlotContextCache;
    callProviderStream: (...args: unknown[]) => AsyncGenerator<string>;
  };
  let writes = 0;
  internal.plotContextCache = new PlotContextCache({
    get: async () => null,
    set: async () => {
      writes++;
      return 'OK';
    },
  });
  let complete = false;
  internal.callProviderStream = async function* (
    _m: unknown,
    _t: unknown,
    _s: unknown,
    options: unknown
  ) {
    const stats = (options as { stats: { sawDone: boolean; finishReason: string | null } }).stats;
    if (complete) {
      stats.sawDone = true;
      stats.finishReason = 'stop';
    }
    yield JSON.stringify({
      chapterSynopsis: '概述',
      segments: [{ segmentIndex: 1, plotChecklist: ['保留'] }],
    });
  };
  const context = {
    systemPromptText: '',
    taskSystemPrompt: '',
    narrativeContext: '',
    retrievedEvidence: '',
  };
  const make = () =>
    service.createTrace({
      projectId: 'p',
      prompt:
        '<chapter-original-with-segments>\n<segment index="1" paragraphs="1-1">\n原文\n</segment>\n</chapter-original-with-segments>',
      context: { templateKey: 'chapter.optimize.plot-context', chapterNo: 1, segmentTotal: 1 },
      model: 'm',
    });
  let ready = 0;
  const options = {
    onPlotContextReady: () => {
      ready++;
    },
  };
  try {
    const missing = service.generateStream(await make(), context, undefined, options);
    await assert.rejects(async () => {
      for await (const chunk of missing) {
        assert.ok(chunk);
      }
    }, /缺少供应商结束标记/);
    complete = true;
    const cancelled = service.generateStream(await make(), context, undefined, options);
    assert.equal((await cancelled.next()).done, false);
    await cancelled.return();
    assert.equal(ready, 0);
    assert.equal(writes, 0);
  } finally {
    if (previous === undefined) delete process.env.PROVIDER_API_KEY;
    else process.env.PROVIDER_API_KEY = previous;
  }
});
test('cache reuse and new draft keep independent operation receipts', async () => {
  const { GenerationService } = await import('./generation.service');
  const { Readable } = await import('node:stream');
  const oldKey = process.env.PROVIDER_API_KEY;
  process.env.PROVIDER_API_KEY = 'test';
  const original = axios.post;
  let calls = 0;
  axios.post = (async () => {
    calls++;
    const content =
      calls === 1
        ? JSON.stringify({
            chapterSynopsis: '概述',
            segments: [{ segmentIndex: 1, plotChecklist: ['保留'] }],
          })
        : '正文';
    return {
      status: 200,
      data: Readable.from([
        `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 60 } } })}\n\ndata: [DONE]\n\n`,
      ]),
    };
  }) as typeof axios.post;
  const service = new GenerationService();
  const entries = new Map<string, string>();
  (service as unknown as { plotContextCache: PlotContextCache }).plotContextCache =
    new PlotContextCache({
      get: async (key) => entries.get(key) ?? null,
      set: async (key, value) => {
        entries.set(key, value);
        return 'OK';
      },
    });
  const context = {
    systemPromptText: '',
    taskSystemPrompt: '',
    narrativeContext: '',
    retrievedEvidence: '',
  };
  const prompt =
    '<chapter-original-with-segments>\n<segment index="1" paragraphs="1-1">\n原文\n</segment>\n</chapter-original-with-segments>';
  const run = async (operationId: string, phase: string, plot: boolean) =>
    service.runWithAuthorOperation(
      { projectId: 'p', operationId, phase, chapterNo: 1 },
      async () => {
        const trace = await service.createTrace({
          projectId: 'p',
          prompt: plot ? prompt : '生成正文',
          context: plot
            ? { templateKey: 'chapter.optimize.plot-context', chapterNo: 1, segmentTotal: 1 }
            : { templateKey: 'chapter.optimize.direct-draft', chapterNo: 1 },
          model: 'm',
        });
        let ready: (() => Promise<void>) | undefined;
        for await (const chunk of service.generateStream(trace, context, undefined, {
          onPlotContextReady: (callback) => {
            ready = callback;
          },
        }))
          assert.ok(chunk);
        if (ready) await ready();
      }
    );
  try {
    await run('old', 'plot-context', true);
    await run('new', 'plot-context', true);
    await run('new', 'draft', false);
    assert.equal(calls, 2);
    assert.deepEqual(
      service.authorOperationUsage
        .events('p', 'new')
        .map((event) => ({ phase: event.phase, result: event.result })),
      [{ phase: 'plot-context', result: 'reused' }]
    );
    const usage = service.authorOperationUsage.snapshot('p', 'new');
    assert.equal(usage.attempts, 1);
    assert.equal(usage.input.tokens, 100);
    assert.equal(usage.output.tokens, 20);
    assert.equal(usage.cache.tokens, 60);
    assert.equal(service.authorOperationUsage.snapshot('p', 'old').attempts, 1);
  } finally {
    axios.post = original;
    if (oldKey === undefined) delete process.env.PROVIDER_API_KEY;
    else process.env.PROVIDER_API_KEY = oldKey;
  }
});
