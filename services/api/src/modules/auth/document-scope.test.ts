import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertDocumentAuthConfig,
  documentScopeHeaders,
  verifyDocumentScope,
} from './document-scope';

test('a document scope grant binds the project and expires', (t) => {
  const previousSecret = process.env.DOCS_SCOPE_SIGNING_SECRET;
  t.after(() => {
    if (previousSecret === undefined) delete process.env.DOCS_SCOPE_SIGNING_SECRET;
    else process.env.DOCS_SCOPE_SIGNING_SECRET = previousSecret;
  });
  process.env.DOCS_SCOPE_SIGNING_SECRET = 'mock-api-only-scope-secret-for-tests';
  const now = t.mock.method(Date, 'now', () => 1_800_000_000_000);
  const grant = documentScopeHeaders('1780000000001')['x-aq-docs-scope'];
  assert.ok(grant);
  assert.equal(verifyDocumentScope(grant, '1780000000001'), true);
  assert.equal(verifyDocumentScope(grant, '1780000000002'), false);
  const [claims] = grant.split('.');
  assert.equal(verifyDocumentScope(`${claims}.${'A'.repeat(43)}`, '1780000000001'), false);
  assert.equal(verifyDocumentScope('invalid-scope', '1780000000001'), false);

  now.mock.mockImplementation(() => 1_800_000_300_000);
  assert.equal(verifyDocumentScope(grant, '1780000000001'), false);
});

test('document scopes are unavailable without an API signing key', (t) => {
  const previousSecret = process.env.DOCS_SCOPE_SIGNING_SECRET;
  t.after(() => {
    if (previousSecret === undefined) delete process.env.DOCS_SCOPE_SIGNING_SECRET;
    else process.env.DOCS_SCOPE_SIGNING_SECRET = previousSecret;
  });
  delete process.env.DOCS_SCOPE_SIGNING_SECRET;
  assert.deepEqual(documentScopeHeaders('1780000000001'), {});
  assert.equal(verifyDocumentScope('untrusted-grant', '1780000000001'), false);
});

test('production requires separate credentials for the two services and the scope signer', () => {
  assert.doesNotThrow(() => assertDocumentAuthConfig({ NODE_ENV: 'development' }));
  assert.throws(() => assertDocumentAuthConfig({ NODE_ENV: 'production' }), /DOCS_WORKER_TOKEN/);
  const config = {
    NODE_ENV: 'production',
    DOCS_WORKER_TOKEN: 'w'.repeat(32),
    DOCS_RAG_TOKEN: 'r'.repeat(32),
    DOCS_SCOPE_SIGNING_SECRET: 's'.repeat(32),
  };
  assert.doesNotThrow(() => assertDocumentAuthConfig(config));
  assert.throws(
    () => assertDocumentAuthConfig({ ...config, DOCS_SCOPE_SIGNING_SECRET: config.DOCS_RAG_TOKEN }),
    /distinct/
  );
});
