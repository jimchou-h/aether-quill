import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CHAPTER_REVIEW_RULES_MAX,
  computeChapterReviewRuleSignature,
  computeChapterReviewRulesVersion,
  sanitizeProjectChapterReviewRules,
  selectEnabledChapterReviewRules,
  validateProjectChapterReviewRulesInput,
} from './project-rules';

test('sanitizeProjectChapterReviewRules trims and drops invalid rows', () => {
  const rules = sanitizeProjectChapterReviewRules([
    { id: ' a ', text: '  不要在紧张场面堆叠破折号  ', example: ' 例：他——走了 ', enabled: true },
    { id: '', text: '缺少 id', enabled: true },
    { id: 'b', text: '   ', enabled: true },
    { id: 'a', text: '重复 id', enabled: true },
    { id: 'c', text: '停用规则', enabled: false },
  ]);
  assert.deepEqual(rules, [
    { id: 'a', text: '不要在紧张场面堆叠破折号', example: '例：他——走了', enabled: true },
    { id: 'c', text: '停用规则', enabled: false },
  ]);
});

test('validateProjectChapterReviewRulesInput rejects missing text and duplicate ids', () => {
  const missing = validateProjectChapterReviewRulesInput([{ id: 'a', text: '' }]);
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.match(missing.message, /第 1 条审稿规则正文不能为空/);
  }

  const duplicated = validateProjectChapterReviewRulesInput([
    { id: 'a', text: '规则一' },
    { id: 'a', text: '规则二' },
  ]);
  assert.equal(duplicated.ok, false);
  if (!duplicated.ok) {
    assert.match(duplicated.message, /id 重复/);
  }
});

test('validateProjectChapterReviewRulesInput caps rule count', () => {
  const tooMany = Array.from({ length: CHAPTER_REVIEW_RULES_MAX + 1 }, (_, index) => ({
    id: `r${index}`,
    text: `规则 ${index}`,
  }));
  const outcome = validateProjectChapterReviewRulesInput(tooMany);
  assert.equal(outcome.ok, false);
});

test('selectEnabledChapterReviewRules keeps only enabled non-empty rules', () => {
  const selected = selectEnabledChapterReviewRules([
    { id: 'a', text: '规则 A', enabled: true },
    { id: 'b', text: '规则 B', enabled: false },
    { id: 'c', text: '   ', enabled: true },
  ]);
  assert.deepEqual(
    selected.map((rule) => rule.id),
    ['a']
  );
});

test('rule signature changes when text or example changes', () => {
  const base = computeChapterReviewRuleSignature({ text: '不要堆叠破折号' });
  assert.equal(base, computeChapterReviewRuleSignature({ text: ' 不要堆叠破折号 ' }));
  assert.notEqual(base, computeChapterReviewRuleSignature({ text: '不要堆叠破折号。' }));
  assert.notEqual(
    base,
    computeChapterReviewRuleSignature({ text: '不要堆叠破折号', example: '反例' })
  );
});

test('rules version is stable, order independent, and ignores disabled rules', () => {
  const a = { id: 'a', text: '规则 A', enabled: true };
  const b = { id: 'b', text: '规则 B', enabled: true };
  const disabled = { id: 'c', text: '规则 C', enabled: false };

  const version = computeChapterReviewRulesVersion([a, b, disabled]);
  assert.equal(version, computeChapterReviewRulesVersion([b, a]));
  assert.equal(version, computeChapterReviewRulesVersion([a, b]));
  assert.notEqual(version, computeChapterReviewRulesVersion([a]));
  assert.notEqual(
    version,
    computeChapterReviewRulesVersion([a, { ...b, example: '补充示例' }])
  );
  assert.match(version, /^r1:[0-9a-f]{16}$/);
});
