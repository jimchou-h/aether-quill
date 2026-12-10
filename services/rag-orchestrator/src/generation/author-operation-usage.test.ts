import assert from 'node:assert/strict';
import test from 'node:test';
import { AuthorOperationUsage } from './author-operation-usage';

test('deduplicates attempts and distinguishes zero from missing coverage', () => {
  const usage = new AuthorOperationUsage();
  usage.record('p', 'o', { attemptId: 'a', model: 'm', phase: 'draft', usage: { inputTokens: 0 } });
  usage.record('p', 'o', {
    attemptId: 'a',
    model: 'm',
    phase: 'draft',
    usage: { inputTokens: 99 },
  });
  usage.record('p', 'o', { attemptId: 'b', model: 'm', phase: 'draft', status: 'failed' });
  assert.deepEqual(usage.snapshot('p', 'o'), {
    attempts: 2,
    failed: 1,
    input: { tokens: 0, covered: 1 },
    output: { tokens: undefined, covered: 0 },
    cache: { tokens: undefined, covered: 0 },
    phases: { draft: 2 },
    models: { m: 2 },
  });
  assert.equal(usage.snapshot('other', 'o').attempts, 0);
});

test('retains all attempts while bounding operations', () => {
  const usage = new AuthorOperationUsage(1);
  usage.record('p', 'first', { attemptId: 'a', model: 'm', phase: 'draft' });
  usage.record('p', 'first', { attemptId: 'b', model: 'm', phase: 'draft' });
  for (let i = 0; i < 150; i++)
    usage.record('p', 'first', { attemptId: `more-${i}`, model: 'm', phase: 'draft' });
  assert.equal(usage.snapshot('p', 'first').attempts, 152);
  usage.record('p', 'second', { attemptId: 'a', model: 'm', phase: 'draft' });
  assert.equal(usage.snapshot('p', 'first').attempts, 0);
});

test('counts dispatch before settlement and accepts only the first terminal update', () => {
  const usage = new AuthorOperationUsage();
  const attempt = { attemptId: 'a', model: 'm', phase: 'draft' };
  usage.record('p', 'o', attempt);
  assert.equal(usage.lookup('p', 'o')?.attempts, 1);
  assert.equal(usage.lookup('p', 'o')?.input.covered, 0);
  usage.record('p', 'o', { ...attempt, status: 'succeeded', usage: { inputTokens: 7 } });
  usage.record('p', 'o', { ...attempt, status: 'failed', usage: { inputTokens: 99 } });
  assert.equal(usage.lookup('p', 'o')?.attempts, 1);
  assert.equal(usage.lookup('p', 'o')?.failed, 0);
  assert.deepEqual(usage.lookup('p', 'o')?.input, { tokens: 7, covered: 1 });
});

test('lookup distinguishes absent observations from reported zero and isolates projects', () => {
  const usage = new AuthorOperationUsage();
  assert.equal(usage.lookup('p', 'o'), null);
  usage.record('p', 'o', {
    attemptId: 'a',
    model: 'm',
    phase: 'draft',
    status: 'succeeded',
    usage: { inputTokens: 0 },
  });
  assert.deepEqual(usage.lookup('p', 'o')?.input, { tokens: 0, covered: 1 });
  assert.equal(usage.lookup('other', 'o'), null);
});
