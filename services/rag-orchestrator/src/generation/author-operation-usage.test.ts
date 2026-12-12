import assert from 'node:assert/strict';
import test from 'node:test';
import { AuthorOperationUsage } from './author-operation-usage';
import { GenerationService } from './generation.service';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('journal survives restart and pages share totals and cutoff', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-usage-'));
  try {
    const path = join(dir, 'usage.jsonl');
    const usage = new AuthorOperationUsage(1000, path);
    for (let i = 0; i < 21; i++) {
      usage.record('p', `op-${i}`, {
        attemptId: `a-${i}`,
        model: 'm',
        phase: 'draft',
        status: 'succeeded',
        usage: { inputTokens: 2, outputTokens: 0 },
      });
    }
    usage.record('other', 'secret', {
      attemptId: 'x',
      model: 'm',
      phase: 'draft',
      usage: { inputTokens: 100 },
    });
    const restored = new AuthorOperationUsage(1000, path);
    const first = restored.projectSnapshot('p');
    restored.record('p', 'later', { attemptId: 'later', model: 'm', phase: 'draft' });
    const second = restored.projectSnapshot('p', first.cutoff, 2);
    assert.equal(first.total.input.tokens, 42);
    assert.deepEqual(second.total, first.total);
    assert.equal(first.operations.length, 20);
    assert.equal(second.operations.length, 1);
    assert.equal(
      new Set([...first.operations, ...second.operations].map((o) => o.operationId)).size,
      21
    );
    assert.equal(first.total.output.tokens, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('journal errors do not interrupt generation and are visible to queries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-usage-'));
  try {
    const broken = new AuthorOperationUsage(1000, dir);
    assert.doesNotThrow(() =>
      broken.record('p', 'o', { attemptId: 'a', model: 'm', phase: 'draft' })
    );
    assert.equal(broken.lookup('p', 'o')?.attempts, 1);
    assert.throws(() => broken.projectSnapshot('p'));
    const path = join(dir, 'usage.jsonl');
    const initial = new AuthorOperationUsage(1000, path);
    initial.record('p', 'o', { attemptId: 'a', model: 'm', phase: 'draft' });
    appendFileSync(path, '{truncated');
    const restored = new AuthorOperationUsage(1000, path);
    assert.equal(restored.lookup('p', 'o')?.attempts, 1);
    assert.throws(() => restored.projectSnapshot('p'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('records a reused phase without counting a provider request', () => {
  const usage = new AuthorOperationUsage();
  const event = { eventId: 'reuse-1', phase: 'outline', result: 'reused' as const };
  usage.recordEvent('p', 'o', event);
  usage.recordEvent('p', 'o', event);
  assert.equal(usage.snapshot('p', 'o').attempts, 0);
  assert.deepEqual(usage.events('p', 'o'), [event]);
  assert.deepEqual(usage.events('other', 'o'), []);
});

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

test('historical baseline is frozen, deduplicated, and included in total', () => {
  const usage = new AuthorOperationUsage();
  usage.seedHistory('p', [{ input: 8, output: 2 }]);
  usage.seedHistory('p', [{ input: 99, output: 99 }]);
  usage.record('p', 'new', {
    attemptId: 'a',
    phase: 'draft',
    model: 'm',
    usage: { inputTokens: 3, outputTokens: 0 },
  });
  const result = usage.projectSnapshot('p');
  assert.equal(result.total.input.tokens, 11);
  assert.equal(result.total.output.tokens, 2);
  assert.equal(result.total.attempts, 1);
  assert.equal(result.operations.find((op) => op.history)?.history?.count, 1);
});

test('generation service only persists usage when explicitly configured', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-service-usage-'));
  const path = join(dir, 'usage.jsonl');
  try {
    const transient = new GenerationService();
    transient.authorOperationUsage.record('p', 'transient', {
      attemptId: 'a',
      phase: 'draft',
      model: 'm',
    });
    const persisted = new GenerationService(path);
    persisted.authorOperationUsage.record('p', 'durable', {
      attemptId: 'a',
      phase: 'draft',
      model: 'm',
    });
    const restarted = new GenerationService(path);
    assert.equal(restarted.authorOperationUsage.lookup('p', 'durable')?.attempts, 1);
    assert.equal(restarted.authorOperationUsage.lookup('p', 'transient'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('写失败后恢复写入并重启时仍提示计量缺口', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-gap-'));
  const path = join(dir, 'usage.jsonl');
  const backup = join(dir, 'backup');
  try {
    const usage = new AuthorOperationUsage(1000, path);
    usage.record('p', 'o', { attemptId: 'first', phase: 'draft', model: 'm' });
    renameSync(path, backup);
    mkdirSync(path);
    usage.record('p', 'o', { attemptId: 'missed', phase: 'draft', model: 'm' });
    assert.throws(() => usage.projectSnapshot('p'));
    rmSync(path, { recursive: true });
    renameSync(backup, path);
    usage.record('p', 'o', { attemptId: 'later', phase: 'draft', model: 'm' });
    const restarted = new AuthorOperationUsage(1000, path);
    assert.throws(() => restarted.projectSnapshot('p'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
