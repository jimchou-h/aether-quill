import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertProductionAuthCredential,
  resolveApiJwtSecret,
  resolveProjectUsageSigningSecret,
} from './auth-env';

test('production rejects missing or placeholder credentials without printing their value', () => {
  const placeholder = 'replace-with-production-credentials';
  for (const value of [undefined, ' ', 'too-short', placeholder]) {
    assert.throws(
      () =>
        assertProductionAuthCredential('JWT_SECRET', { NODE_ENV: 'production', JWT_SECRET: value }),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes('JWT_SECRET') &&
        !error.message.includes(placeholder)
    );
  }

  assert.doesNotThrow(() =>
    assertProductionAuthCredential('DOCS_RAG_TOKEN', {
      NODE_ENV: 'production',
      DOCS_RAG_TOKEN: '0123456789abcdef'.repeat(3),
    })
  );
  assert.doesNotThrow(() => assertProductionAuthCredential('DOCS_RAG_TOKEN', { NODE_ENV: 'test' }));
});

test('API JWT signing and production project usage use separate credentials', () => {
  const jwt = '0123456789abcdef'.repeat(3);
  const gateway = 'abcdef0123456789'.repeat(3);
  const env = { NODE_ENV: 'production', JWT_SECRET: jwt, RAG_GATEWAY_TOKEN: gateway };
  assert.equal(resolveApiJwtSecret(env), jwt);
  assert.equal(resolveProjectUsageSigningSecret(env), gateway);
  assert.equal(resolveProjectUsageSigningSecret({ ...env, JWT_SECRET: undefined }), gateway);
  assert.throws(() => resolveProjectUsageSigningSecret({ ...env, RAG_GATEWAY_TOKEN: undefined }));
});

test('development still uses the existing JWT signing behavior for tokens and usage', () => {
  const env = { NODE_ENV: 'development', JWT_SECRET: '  test-only value  ' };
  assert.equal(resolveApiJwtSecret(env), env.JWT_SECRET);
  assert.equal(resolveProjectUsageSigningSecret(env), env.JWT_SECRET);
  assert.equal(resolveApiJwtSecret({}), 'aether-quill-secret-key');
});
