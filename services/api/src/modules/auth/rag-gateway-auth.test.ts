import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDocumentScope } from './document-scope';
import {
  assertRagGatewayAuthConfig,
  ragGatewayHeaders,
  ragGatewayRequestOptions,
} from './rag-gateway-auth';

test('generation requests use separate gateway and project-document credentials', (t) => {
  const gateway = 'synthetic-rag-gateway-key-for-tests';
  const previous = {
    RAG_GATEWAY_TOKEN: process.env.RAG_GATEWAY_TOKEN,
    DOCS_SCOPE_SIGNING_SECRET: process.env.DOCS_SCOPE_SIGNING_SECRET,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.RAG_GATEWAY_TOKEN = gateway;
  process.env.DOCS_SCOPE_SIGNING_SECRET = 'synthetic-doc-signing-key-for-tests';

  assert.deepEqual(ragGatewayHeaders(), { 'x-aq-rag-gateway-token': gateway });
  const options = ragGatewayRequestOptions('project-a');
  assert.equal(options.maxRedirects, 0);
  assert.equal(options.headers?.['x-aq-rag-gateway-token'], gateway);
  const grant = options.headers?.['x-aq-docs-scope'];
  assert.ok(grant);
  assert.equal(verifyDocumentScope(grant, 'project-a'), true);
  assert.equal(verifyDocumentScope(grant, 'project-b'), false);
});

test('the production gateway requires a distinct credential', () => {
  assert.throws(() => assertRagGatewayAuthConfig({ NODE_ENV: 'production' }), /RAG_GATEWAY_TOKEN/);
  const token = 'g'.repeat(32);
  assert.doesNotThrow(() =>
    assertRagGatewayAuthConfig({ NODE_ENV: 'production', RAG_GATEWAY_TOKEN: token })
  );
  assert.throws(
    () => assertRagGatewayAuthConfig({ RAG_GATEWAY_TOKEN: token, DOCS_RAG_TOKEN: token }),
    /distinct/
  );
});
