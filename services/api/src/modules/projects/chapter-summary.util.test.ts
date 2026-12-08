import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildFallbackChapterSummary,
  mergeRefinedChapterSummaryFields,
  normalizeLlmChapterSummary,
  resolveChapterSummaryOnContentWrite,
  resolveChapterSummaryOnOptimizeApply,
} from './chapter-summary.util';

const pendingFallbackTail = ['人物：待补全', '未收线：待补全'].join('\n');

test('buildFallbackChapterSummary returns template placeholder for empty content', () => {
  assert.equal(
    buildFallbackChapterSummary('   \n\t'),
    ['情节：暂无摘要（章节内容为空）', pendingFallbackTail].join('\n')
  );
});

test('buildFallbackChapterSummary wraps short content in template', () => {
  assert.equal(
    buildFallbackChapterSummary('短摘要'),
    ['情节：短摘要', pendingFallbackTail].join('\n')
  );
});

test('buildFallbackChapterSummary truncates long plot excerpt', () => {
  const content = '章'.repeat(200);
  const summary = buildFallbackChapterSummary(content);
  assert.ok(summary.startsWith('情节：'));
  assert.ok(summary.endsWith(pendingFallbackTail));
  assert.ok(summary.includes('...'));
});

test('normalizeLlmChapterSummary accepts valid template', () => {
  assert.equal(
    normalizeLlmChapterSummary('情节：冲突收束\n人物：甲\n未收线：无'),
    ['情节：冲突收束', '人物：甲', '未收线：无'].join('\n')
  );
});

test('normalizeLlmChapterSummary rejects free-form prose', () => {
  assert.equal(normalizeLlmChapterSummary('这是一段没有标签的散文摘要。'), null);
});

test('resolveChapterSummaryOnContentWrite preserves non-empty llm summary', () => {
  const updatedAt = new Date('2026-05-01T00:00:00.000Z');
  const content = '新的正文'.repeat(50);
  const result = resolveChapterSummaryOnContentWrite({
    content,
    existing: {
      summary: '旧语义摘要',
      summarySource: 'llm',
      summaryUpdatedAt: updatedAt,
    },
  });
  assert.equal(result.summary, '旧语义摘要');
  assert.equal(result.summarySource, 'llm');
  assert.equal(result.summaryUpdatedAt, updatedAt);
});

test('resolveChapterSummaryOnContentWrite refreshes fallback summary when not llm', () => {
  const result = resolveChapterSummaryOnContentWrite({
    content: '新的短正文',
    existing: {
      summary: '旧规则摘要',
      summarySource: 'fallback',
    },
  });
  assert.equal(result.summary, ['情节：新的短正文', pendingFallbackTail].join('\n'));
  assert.equal(result.summarySource, 'fallback');
});

test('resolveChapterSummaryOnOptimizeApply preserves llm summary by default', () => {
  const updatedAt = new Date('2026-05-01T00:00:00.000Z');
  const content = '新的正文'.repeat(50);
  const result = resolveChapterSummaryOnOptimizeApply({
    content,
    existing: {
      summary: '旧语义摘要',
      summarySource: 'llm',
      summaryUpdatedAt: updatedAt,
    },
  });
  assert.equal(result.summary, '旧语义摘要');
  assert.equal(result.summarySource, 'llm');
  assert.equal(result.summaryUpdatedAt, updatedAt);
  assert.equal(result.reindexSummaryVector, false);
});

test('resolveChapterSummaryOnOptimizeApply preserves fallback summary by default', () => {
  const updatedAt = new Date('2026-06-01T00:00:00.000Z');
  const result = resolveChapterSummaryOnOptimizeApply({
    content: '完全不同的新正文内容',
    existing: {
      summary: '旧规则摘要',
      summarySource: 'fallback',
      summaryUpdatedAt: updatedAt,
    },
  });
  assert.equal(result.summary, '旧规则摘要');
  assert.equal(result.summarySource, 'fallback');
  assert.equal(result.summaryUpdatedAt, updatedAt);
  assert.equal(result.reindexSummaryVector, false);
});

test('resolveChapterSummaryOnOptimizeApply refreshes fallback when preserveSummary is false', () => {
  const content = '新的短正文';
  const result = resolveChapterSummaryOnOptimizeApply({
    preserveSummary: false,
    content,
    existing: {
      summary: '旧语义摘要',
      summarySource: 'llm',
      summaryUpdatedAt: new Date('2026-05-01T00:00:00.000Z'),
    },
  });
  assert.equal(result.summary, ['情节：新的短正文', pendingFallbackTail].join('\n'));
  assert.equal(result.summarySource, 'fallback');
  assert.equal(result.reindexSummaryVector, true);
});

test('resolveChapterSummaryOnContentWrite preserves manual summary', () => {
  const updatedAt = new Date('2026-12-07T00:00:00.000Z');
  const result = resolveChapterSummaryOnContentWrite({
    content: '新的正文'.repeat(50),
    existing: {
      summary: '情节：人工纠正\n人物：甲\n未收线：钥匙',
      summarySource: 'manual',
      summaryUpdatedAt: updatedAt,
    },
  });
  assert.equal(result.summary, '情节：人工纠正\n人物：甲\n未收线：钥匙');
  assert.equal(result.summarySource, 'manual');
  assert.equal(result.summaryUpdatedAt, updatedAt);
});

test('resolveChapterSummaryOnOptimizeApply preserves manual summary by default', () => {
  const updatedAt = new Date('2026-12-07T00:00:00.000Z');
  const result = resolveChapterSummaryOnOptimizeApply({
    content: '改写后的正文',
    existing: {
      summary: '情节：人工纠正\n人物：甲\n未收线：钥匙',
      summarySource: 'manual',
      summaryUpdatedAt: updatedAt,
    },
  });
  assert.equal(result.summarySource, 'manual');
  assert.equal(result.summaryUpdatedAt, updatedAt);
  assert.equal(result.reindexSummaryVector, false);
});

test('resolveChapterSummaryOnContentWrite uses fallback for new chapter', () => {
  const result = resolveChapterSummaryOnContentWrite({
    content: '首章正文',
    existing: null,
  });
  assert.equal(result.summary, ['情节：首章正文', pendingFallbackTail].join('\n'));
  assert.equal(result.summarySource, 'fallback');
});

test('mergeRefinedChapterSummaryFields only replaces over-limit fields', () => {
  const first = [
    `情节：${'甲'.repeat(201)}`,
    '人物：沈砚（受伤）',
    '未收线：蓝铜钥匙在涨潮时试开失败',
  ].join('\n');
  const refined = [
    `情节：${'乙'.repeat(180)}`,
    '人物：沈砚（获救）',
    '未收线：蓝铜钥匙在涨潮时试开失败',
  ].join('\n');
  const merged = mergeRefinedChapterSummaryFields(first, refined);
  assert.ok(merged);
  assert.ok(merged!.includes(`情节：${'乙'.repeat(180)}`));
  assert.ok(merged!.includes('人物：沈砚（受伤）'));
  assert.ok(merged!.includes('未收线：蓝铜钥匙在涨潮时试开失败'));
});
