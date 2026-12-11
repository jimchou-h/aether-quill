import assert from 'node:assert/strict';
import test from 'node:test';
import { SiliconFlowEmbeddingProvider } from '@aether-quill/model-providers';
import { QdrantClient } from '@qdrant/js-client-rest';
import axios from 'axios';
import { runPreviewRetrieval } from './preview-retrieval';
import { Reranker } from './reranker';
import { VectorStore } from './vector-store';

test('章摘要只进入语义记忆，设定文档仍进入其他文档', async (t) => {
  t.mock.method(axios, 'get', async (url) => {
    if (!String(url).endsWith('/api/projects/preview-evidence-test/documents')) {
      throw new Error(`Unexpected axios GET: ${url}`);
    }
    return { data: { code: 0, data: [{ id: 'key-setting', publishedIndexAttemptId: null }] } };
  });
  const embeddingEnv = {
    EMBEDDING_PROVIDER: 'siliconflow',
    EMBEDDING_MODEL: 'test-embedding',
    SILICONFLOW_API_KEY: 'test-key',
  };
  for (const [key, value] of Object.entries(embeddingEnv)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  t.mock.method(SiliconFlowEmbeddingProvider.prototype, 'embed', async () => ({
    embeddings: [[1, 0]],
  }));
  t.mock.method(QdrantClient.prototype, 'getCollection', async () => ({}));

  const points = [
    {
      id: 1,
      score: 0.99,
      payload: {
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
        document_id: 'discussion-summary:12',
        doc_type: 'discussion_summary_entry',
        content: '讨论专用的章节摘要条目。',
      },
    },
    {
      id: 3,
      score: 0.95,
      payload: {
        document_id: 'key-setting',
        doc_type: 'world_setting',
        docTitle: '钥匙设定',
        content: '钥匙只能开启北门。',
      },
    },
  ];
  type MatchCondition = { key: string; match: { value: string } };
  t.mock.method(
    QdrantClient.prototype,
    'search',
    async (
      _collection: string,
      {
        filter,
        limit,
      }: { filter?: { must?: MatchCondition[]; must_not?: MatchCondition[] }; limit: number }
    ) => {
      return points
        .filter(({ payload }) => {
          const matches = ({ key, match }: MatchCondition) =>
            (payload as Record<string, unknown>)[key] === match.value;
          return (filter?.must ?? []).every(matches) && !(filter?.must_not ?? []).some(matches);
        })
        .slice(0, limit);
    }
  );

  const preview = await runPreviewRetrieval(new VectorStore(), new Reranker(), 'http://unused', {
    projectId: 'preview-evidence-test',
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

  assert.deepEqual(
    preview.items.map(({ pool, id, preview }) => [pool, id, preview]),
    [
      ['other_docs', 'key-setting', '钥匙只能开启北门。'],
      ['memory_chapters', 'memory:12', '林策把钥匙交给顾宁。'],
    ]
  );
});

test('预览向量超时时保留标题命中', async (t) => {
  let query = '';
  t.mock.method(VectorStore.prototype, 'retrieve', async (request) => {
    query = request.embeddingQuery ?? '';
    throw new Error('timeout');
  });
  const result = await runPreviewRetrieval(new VectorStore(), new Reranker(), 'http://unused', {
    projectId: 'preview-timeout',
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
  assert.ok(result.items.some((item) => item.id === 'd1' && item.preview.includes('标题证据')));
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
