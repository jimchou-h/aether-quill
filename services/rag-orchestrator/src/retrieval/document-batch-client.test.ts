import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import axios, { type AxiosRequestConfig } from 'axios';
import {
  assertDocumentRagAuthEnv,
  fetchDocumentsBatch,
  fetchPublishedIndexDocuments,
  readDocumentCredentials,
} from './document-batch-client';
import { enrichVectorRetrieval } from './retrieval-enrichment';

test('production requires a configured RAG document service credential', () => {
  const placeholder = 'change-me-please-replace-this-credential';
  assert.throws(() => assertDocumentRagAuthEnv({ NODE_ENV: 'production' }), /DOCS_RAG_TOKEN/);
  assert.throws(
    () => assertDocumentRagAuthEnv({ NODE_ENV: 'production', DOCS_RAG_TOKEN: 'too-short' }),
    /DOCS_RAG_TOKEN/
  );
  assert.throws(
    () => assertDocumentRagAuthEnv({ NODE_ENV: 'production', DOCS_RAG_TOKEN: placeholder }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /DOCS_RAG_TOKEN/);
      assert.equal(error.message.includes(placeholder), false);
      return true;
    }
  );
  assert.doesNotThrow(() =>
    assertDocumentRagAuthEnv({ NODE_ENV: 'production', DOCS_RAG_TOKEN: 'test-token-'.repeat(4) })
  );
  assert.doesNotThrow(() => assertDocumentRagAuthEnv({ NODE_ENV: 'development' }));
});

test('without the RAG service credential, document reads do not call the API', async (t) => {
  const previousToken = process.env.DOCS_RAG_TOKEN;
  delete process.env.DOCS_RAG_TOKEN;
  t.after(() => {
    if (previousToken !== undefined) process.env.DOCS_RAG_TOKEN = previousToken;
  });

  const get = t.mock.method(axios, 'get', async () => ({ data: [] }));
  const post = t.mock.method(axios, 'post', async () => ({ data: [] }));
  const apiBaseUrl = 'http://not-used.invalid';
  const browser = readDocumentCredentials({ authorization: 'Bearer author-token' });
  assert.deepEqual(await fetchPublishedIndexDocuments(apiBaseUrl, 'project', browser), []);
  assert.deepEqual(await fetchDocumentsBatch(apiBaseUrl, 'project', ['one'], browser), []);
  assert.equal(get.mock.callCount(), 0);
  assert.equal(post.mock.callCount(), 0);
});

test('isolates document read credentials across concurrent projects', async (t) => {
  const previousToken = process.env.DOCS_RAG_TOKEN;
  process.env.DOCS_RAG_TOKEN = 'rag-service-credential';
  t.after(() => {
    if (previousToken === undefined) delete process.env.DOCS_RAG_TOKEN;
    else process.env.DOCS_RAG_TOKEN = previousToken;
  });

  const requests: Array<[string, { documentIds: string[] }, AxiosRequestConfig | undefined]> = [];
  t.mock.method(
    axios,
    'post',
    async (url: string, body: { documentIds: string[] }, config?: AxiosRequestConfig) => {
      requests.push([url, body, config]);
      await setImmediate();
      return {
        data: {
          data: {
            documents: body.documentIds.map((id) => ({
              id,
              title: 'Title',
              content: 'Document',
              type: 'persona_card',
            })),
          },
        },
      };
    }
  );

  const credentialFromBrowser = readDocumentCredentials({
    authorization: 'Bearer author-token',
    'x-aq-rag-token': 'untrusted-service-header',
  });
  const credentialFromApi = readDocumentCredentials({ 'x-aq-docs-scope': 'signed-project-scope' });
  const anonymousCredentials = readDocumentCredentials({ authorization: 'Basic not-a-bearer' });
  const apiBaseUrl = 'http://not-used.invalid';
  const results = await Promise.all([
    fetchDocumentsBatch(apiBaseUrl, 'project-one', ['one', 'one'], credentialFromBrowser),
    fetchDocumentsBatch(apiBaseUrl, 'project-two', ['two'], credentialFromApi),
    fetchDocumentsBatch(apiBaseUrl, 'anonymous-project', ['three'], anonymousCredentials),
  ]);

  assert.deepEqual(
    results.map((documents) => documents.map(({ id }) => id)),
    [['one'], ['two'], []]
  );
  assert.deepEqual(
    requests.map(([url, body, config]) => [url, body, config?.headers, config?.maxRedirects]),
    [
      [
        `${apiBaseUrl}/api/internal/projects/project-one/documents/batch-get`,
        { documentIds: ['one'] },
        { 'x-aq-rag-token': 'rag-service-credential', Authorization: 'Bearer author-token' },
        0,
      ],
      [
        `${apiBaseUrl}/api/internal/projects/project-two/documents/batch-get`,
        { documentIds: ['two'] },
        { 'x-aq-rag-token': 'rag-service-credential', 'x-aq-docs-scope': 'signed-project-scope' },
        0,
      ],
    ]
  );
});

test('document source errors preserve matched excerpts and log only status and code', async (t) => {
  const previousToken = process.env.DOCS_RAG_TOKEN;
  process.env.DOCS_RAG_TOKEN = 'rag-service-credential';
  t.after(() => {
    if (previousToken === undefined) delete process.env.DOCS_RAG_TOKEN;
    else process.env.DOCS_RAG_TOKEN = previousToken;
  });

  t.mock.method(axios, 'post', async () => {
    throw {
      isAxiosError: true,
      response: { status: 404 },
      code: 'ERR_BAD_REQUEST',
      config: { headers: { 'x-aq-docs-scope': 'signed-project-scope' } },
    };
  });
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => logs.push(args));

  const result = await enrichVectorRetrieval(
    'http://not-used.invalid',
    'project',
    'Lin',
    [
      {
        id: 'chunk',
        documentId: 'document',
        content: 'Lin carries the key.',
        embedding: [],
        metadata: { doc_type: 'persona_card', docTitle: 'Lin' },
        score: 0.9,
      },
    ],
    { documentCredentials: { projectScope: 'signed-project-scope' } }
  );

  assert.equal(result.fullDocuments[0]?.content, 'Lin carries the key.');
  assert.deepEqual(logs, [
    ['fetchDocumentsBatch failed:', { status: 404, code: 'ERR_BAD_REQUEST' }],
  ]);
});
