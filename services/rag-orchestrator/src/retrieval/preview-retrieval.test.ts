import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { SiliconFlowEmbeddingProvider } from '@aether-quill/model-providers';
import { QdrantClient } from '@qdrant/js-client-rest';
import axios, { type AxiosRequestConfig } from 'axios';
import { runPreviewRetrieval } from './preview-retrieval';
import { Reranker } from './reranker';
import { VectorStore } from './vector-store';

function configureEmbeddingFixture(t: TestContext) {
  const embeddingEnv = {
    EMBEDDING_PROVIDER: 'siliconflow',
    EMBEDDING_MODEL: 'test-embedding',
    SILICONFLOW_API_KEY: 'test-key',
    DOCS_RAG_TOKEN: 'rag-test-credential',
  };
  for (const [key, value] of Object.entries(embeddingEnv)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test('章摘要只进入语义记忆，设定文档仍进入其他文档', async (t) => {
  const request = t.mock.method(axios, 'get', async (url: string, config?: AxiosRequestConfig) => {
    assert.match(
      url,
      /\/api\/internal\/projects\/preview-evidence-test\/documents\/published-index$/
    );
    assert.deepEqual(config?.headers, {
      'x-aq-rag-token': 'rag-test-credential',
      Authorization: 'Bearer preview-test-token',
    });
    assert.equal(config?.maxRedirects, 0);
    return { data: { code: 0, data: [{ id: 'key-setting', publishedIndexAttemptId: null }] } };
  });
  configureEmbeddingFixture(t);
  t.mock.method(SiliconFlowEmbeddingProvider.prototype, 'embed', async () => ({
    embeddings: [[1, 0]],
  }));
  t.mock.method(QdrantClient.prototype, 'getCollection', async () => ({}));

  const points = [
    {
      id: 1,
      score: 0.99,
      payload: {
        project_id: 'preview-evidence-test',
        document_id: 'chapter-summary:12',
        doc_type: 'chapter_summary',
        chapter_no: 12,
        docTitle: '钥匙交接',
        content: '林策把钥匙交给顾宁。',
      },
    },
    {
      id: 2,
      score: 0.98,
      payload: {
        project_id: 'preview-evidence-test',
        document_id: 'discussion-summary:12',
        doc_type: 'discussion_summary_entry',
        content: '讨论专用的章节摘要条目。',
      },
    },
    {
      id: 3,
      score: 0.95,
      payload: {
        project_id: 'preview-evidence-test',
        document_id: 'key-setting',
        doc_type: 'world_setting',
        docTitle: '钥匙设定',
        content: '钥匙只能开启北门。',
      },
    },
    {
      id: 4,
      score: 0.94,
      payload: {
        project_id: 'preview-evidence-test',
        document_id: 'key-setting',
        index_attempt_id: 'unpublished-version',
        doc_type: 'world_setting',
        content: '未发布资料',
      },
    },
    {
      id: 5,
      score: 0.93,
      payload: {
        project_id: 'outside-project',
        document_id: 'key-setting',
        doc_type: 'world_setting',
        content: '其他项目资料',
      },
    },
  ];
  type MatchCondition = { key: string; match: { value: string } } | { is_empty: { key: string } };
  type FixtureFilter = {
    must?: MatchCondition[];
    must_not?: MatchCondition[];
    should?: Array<{ must: MatchCondition[] }>;
  };
  t.mock.method(
    QdrantClient.prototype,
    'search',
    async (_collection: string, { filter, limit }: { filter?: FixtureFilter; limit: number }) => {
      return points
        .filter(({ payload }) => {
          const values = payload as Record<string, unknown>;
          const matches = (condition: MatchCondition) =>
            'is_empty' in condition
              ? values[condition.is_empty.key] == null
              : values[condition.key] === condition.match.value;
          return (
            (filter?.must ?? []).every(matches) &&
            !(filter?.must_not ?? []).some(matches) &&
            (!filter?.should || filter.should.some(({ must }) => must.every(matches)))
          );
        })
        .slice(0, limit);
    }
  );

  const preview = await runPreviewRetrieval(new VectorStore(), new Reranker(), 'http://unused', {
    projectId: 'preview-evidence-test',
    documentCredentials: { authorization: 'Bearer preview-test-token' },
    chapterNo: 80,
    prompt: '顾宁用钥匙试着开启北门',
    retrievalMode: 'vector_only',
    projectCtx: {
      outlineSummary: '',
      personaProfile: '',
      chapters: [],
      chapterSummaryPromptCount: 0,
      chapterSummaryMemoryCount: 3,
    },
  });

  assert.equal(request.mock.callCount(), 1);
  assert.equal(preview.retrievalStatus, 'matched');
  assert.deepEqual(
    preview.items.map(({ pool, id, preview }) => [pool, id, preview]),
    [
      ['other_docs', 'key-setting', '钥匙只能开启北门。'],
      ['memory_chapters', 'memory:12', '林策把钥匙交给顾宁。'],
    ]
  );
});

test('cancelling while published index metadata is pending does not start an embedding', async (t) => {
  configureEmbeddingFixture(t);
  const controller = new AbortController();
  let resolveMetadata = () => {};
  const pendingMetadata = new Promise<void>((resolve) => {
    resolveMetadata = resolve;
  });
  const receivedSignals: Array<AxiosRequestConfig['signal']> = [];
  t.mock.method(axios, 'get', async (...args: [string, AxiosRequestConfig?]) => {
    receivedSignals.push(args[1]?.signal);
    await pendingMetadata;
    return { data: { code: 0, data: [{ id: 'key-setting', publishedIndexAttemptId: null }] } };
  });
  const embed = t.mock.method(SiliconFlowEmbeddingProvider.prototype, 'embed', async () => ({
    embeddings: [],
  }));

  const result = new VectorStore().retrieve({
    projectId: 'aborted-metadata-fixture',
    query: 'Synthetic chapter evidence',
    documentCredentials: { projectScope: 'synthetic-project-scope' },
    signal: controller.signal,
  });
  controller.abort();
  resolveMetadata();

  assert.deepEqual(await result, []);
  assert.equal(embed.mock.callCount(), 0);
  assert.deepEqual(receivedSignals, [controller.signal]);
});

test('预览向量超时时保留标题命中', async (t) => {
  configureEmbeddingFixture(t);
  t.mock.method(axios, 'get', async () => ({
    data: { data: [{ id: 'd1', publishedIndexAttemptId: 'published-d1' }] },
  }));
  let query = '';
  t.mock.method(SiliconFlowEmbeddingProvider.prototype, 'embed', async (texts: string[]) => {
    query = texts[0] ?? '';
    return { embeddings: [[1, 0]] };
  });
  t.mock.method(QdrantClient.prototype, 'search', async () => {
    throw new Error('timeout');
  });
  const result = await runPreviewRetrieval(new VectorStore(), new Reranker(), 'http://unused', {
    projectId: 'preview-timeout',
    documentCredentials: { authorization: 'Bearer preview-test-token' },
    chapterNo: 2,
    prompt: '渡口备用查询',
    projectCtx: {
      outlineSummary: '',
      personaProfile: '',
      chapters: [{ chapterNo: 2, title: '二', content: '', structuredMatchingText: '河埠设定' }],
      knowledgeDocuments: [
        { id: 'd1', title: '河埠设定', content: '标题证据', docType: 'world_setting' },
      ],
      chapterSummaryPromptCount: 0,
      chapterSummaryMemoryCount: 0,
    },
  });
  assert.match(query, /河埠设定/);
  assert.equal(result.retrievalStatus, 'degraded');
  assert.ok(result.items.some((item) => item.id === 'd1' && item.preview.includes('标题证据')));
});

test('成功搜不到资料时显示无匹配，发布元数据失效时显示降级', async (t) => {
  configureEmbeddingFixture(t);
  let metadata: unknown = [{ id: 'd1', publishedIndexAttemptId: 'published-d1' }];
  t.mock.method(axios, 'get', async () => ({ data: { data: metadata } }));
  t.mock.method(SiliconFlowEmbeddingProvider.prototype, 'embed', async () => ({
    embeddings: [[1, 0]],
  }));
  const search = t.mock.method(QdrantClient.prototype, 'search', async () => []);
  const run = () =>
    runPreviewRetrieval(new VectorStore(), new Reranker(), 'http://unused', {
      projectId: 'preview-status',
      documentCredentials: { projectScope: 'local-fixture-project' },
      prompt: '旅人进城',
      retrievalMode: 'vector_only',
      projectCtx: {
        outlineSummary: '',
        personaProfile: '',
        chapters: [],
        chapterSummaryPromptCount: 0,
        chapterSummaryMemoryCount: 0,
      },
    });
  assert.equal((await run()).retrievalStatus, 'no_match');
  assert.equal(search.mock.callCount(), 1);
  metadata = [];
  assert.equal((await run()).retrievalStatus, 'no_match');
  metadata = null;
  assert.equal((await run()).retrievalStatus, 'degraded');
  assert.equal(search.mock.callCount(), 1);
});

test('缺少结构化文本时预览使用作者请求作为向量备用查询', async (t) => {
  let query = '';
  t.mock.method(VectorStore.prototype, 'retrieve', async (request) => {
    query = request.embeddingQuery ?? '';
    return [];
  });
  await runPreviewRetrieval(new VectorStore(), new Reranker(), 'http://unused', {
    projectId: 'preview-fallback',
    chapterNo: 2,
    prompt: '渡口备用查询',
    projectCtx: {
      outlineSummary: '',
      personaProfile: '',
      chapters: [{ chapterNo: 2, title: '二', content: '' }],
      chapterSummaryPromptCount: 0,
      chapterSummaryMemoryCount: 0,
    },
  });
  assert.match(query, /渡口备用查询/);
});
