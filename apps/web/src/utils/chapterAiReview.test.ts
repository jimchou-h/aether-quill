import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canUndoAiReviewFix,
  isAiReviewFindingKept,
  isAiReviewFindingLocatable,
  isAiReviewKeepValid,
  isAiReviewResultCurrent,
  checkAiReviewRulesVersion,
  shiftAiReviewKeeps,
  splitKeptAiReviewFindings,
} from './chapterAiReview';

test('isAiReviewResultCurrent rejects late results after the draft or chapter changes', () => {
  assert.equal(
    isAiReviewResultCurrent({
      requestDraft: '旧稿',
      currentDraft: '旧稿',
      requestChapterNo: 1,
      currentChapterNo: 1,
    }),
    true
  );
  assert.equal(
    isAiReviewResultCurrent({
      requestDraft: '旧稿',
      currentDraft: '新稿',
      requestChapterNo: 1,
      currentChapterNo: 1,
    }),
    false
  );
  assert.equal(
    isAiReviewResultCurrent({
      requestDraft: '旧稿',
      currentDraft: '旧稿',
      requestChapterNo: 1,
      currentChapterNo: 2,
    }),
    false
  );
});

test('isAiReviewFindingLocatable checks range bounds and verbatim quote', () => {
  const draft = '他推开门，屋里没有人。';
  assert.equal(
    isAiReviewFindingLocatable({ startOffset: 0, endOffset: 4, quote: '他推开门' }, draft),
    true
  );
  assert.equal(
    isAiReviewFindingLocatable({ startOffset: 0, endOffset: 4, quote: '他关上门' }, draft),
    false
  );
  assert.equal(
    isAiReviewFindingLocatable(
      { startOffset: draft.length - 2, endOffset: draft.length + 2, quote: '没有人。' },
      draft
    ),
    false
  );
  assert.equal(
    isAiReviewFindingLocatable({ startOffset: 3, endOffset: 3, quote: '' }, draft),
    false
  );
});

test('canUndoAiReviewFix only allows undo while the draft still equals the fixed text', () => {
  assert.equal(canUndoAiReviewFix({ fixAfterText: '修复后', currentDraft: '修复后' }), true);
  assert.equal(canUndoAiReviewFix({ fixAfterText: '修复后', currentDraft: '又改了' }), false);
  assert.equal(canUndoAiReviewFix({ fixAfterText: null, currentDraft: '修复后' }), false);
  assert.equal(canUndoAiReviewFix({ fixAfterText: undefined, currentDraft: '' }), false);
});

const KEEP_DRAFT = '他推开门。\n风很大。\n他推开门。';

function keep(overrides: Partial<Parameters<typeof isAiReviewKeepValid>[0]> = {}) {
  return {
    keepId: 'keep-1',
    ruleId: 'dash',
    ruleText: '紧张处不要连续使用破折号',
    ruleSignature: 'v1:dash',
    quote: '他推开门。',
    startOffset: 0,
    endOffset: 5,
    ...overrides,
  };
}

function finding(overrides: Partial<Parameters<typeof isAiReviewFindingKept>[0]> = {}) {
  return {
    ruleSignature: 'v1:dash',
    quote: '他推开门。',
    startOffset: 0,
    endOffset: 5,
    ...overrides,
  };
}

test('isAiReviewFindingKept requires rule signature, quote and position to agree', () => {
  assert.equal(isAiReviewFindingKept(finding(), [keep()]), true);
  assert.equal(isAiReviewFindingKept(finding({ ruleSignature: 'v2:dash' }), [keep()]), false);
  assert.equal(isAiReviewFindingKept(finding({ quote: '他关上门。' }), [keep()]), false);
  assert.equal(isAiReviewFindingKept(finding({ startOffset: 12, endOffset: 17 }), [keep()]), false);
  assert.equal(isAiReviewFindingKept(finding({ startOffset: 0, endOffset: 4 }), [keep()]), false);
});

test('splitKeptAiReviewFindings skips only the kept occurrence of a repeated sentence', () => {
  const kept = keep({ startOffset: 0, endOffset: 5 });
  const result = splitKeptAiReviewFindings(
    [
      finding({ startOffset: 0, endOffset: 5 }),
      finding({ quote: '风很大。', startOffset: 6, endOffset: 10, ruleSignature: 'v1:metaphor' }),
      finding({ startOffset: 12, endOffset: 17 }),
    ],
    [kept]
  );
  assert.equal(result.active.length, 2);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0]!.startOffset, 0);
  assert.deepEqual(
    result.active.map((item) => item.startOffset),
    [6, 12]
  );
});

test('an unselected finding is not treated as kept', () => {
  const result = splitKeptAiReviewFindings([finding({ startOffset: 12, endOffset: 17 })], []);
  assert.equal(result.active.length, 1);
  assert.equal(result.skipped.length, 0);
});

test('isAiReviewKeepValid drops keeps whose quote no longer matches the current draft', () => {
  assert.equal(isAiReviewKeepValid(keep(), KEEP_DRAFT), true);
  assert.equal(isAiReviewKeepValid(keep({ quote: '他关上门。' }), KEEP_DRAFT), false);
  assert.equal(isAiReviewKeepValid(keep({ startOffset: 6, endOffset: 11 }), KEEP_DRAFT), false);
  assert.equal(isAiReviewKeepValid(keep({ endOffset: KEEP_DRAFT.length + 1 }), KEEP_DRAFT), false);
});

test('shiftAiReviewKeeps follows preceding length changes in both directions', () => {
  const keeps = [
    keep({ keepId: 'before', quote: '开头。', startOffset: 0, endOffset: 3 }),
    keep({ keepId: 'after', quote: '他推开门。', startOffset: 20, endOffset: 25 }),
  ];
  const applied = [
    { startOffset: 5, endOffset: 9, replacement: '甲乙' },
    { startOffset: 12, endOffset: 13, replacement: '' },
  ];
  const forward = shiftAiReviewKeeps(keeps, applied, 1);
  assert.equal(forward[0]!.startOffset, 0);
  assert.equal(forward[1]!.startOffset, 17);
  assert.equal(forward[1]!.endOffset, 22);

  const backward = shiftAiReviewKeeps(forward, applied, -1);
  assert.equal(backward[0]!.startOffset, 0);
  assert.equal(backward[1]!.startOffset, 20);
  assert.equal(backward[1]!.endOffset, 25);
});

test('shiftAiReviewKeeps drops a keep that overlaps a replaced range', () => {
  const keeps = [keep({ startOffset: 10, endOffset: 15 })];
  const shifted = shiftAiReviewKeeps(
    keeps,
    [{ startOffset: 12, endOffset: 18, replacement: '改' }],
    1
  );
  assert.deepEqual(shifted, []);
});

test('shiftAiReviewKeeps reverses a shortened replacement without dropping the following keep', () => {
  const keeps = [keep({ keepId: 'ccc', quote: 'CCCCC', startOffset: 8, endOffset: 13 })];
  const applied = [{ startOffset: 5, endOffset: 9, replacement: 'ab' }];
  const restored = shiftAiReviewKeeps(keeps, applied, -1);
  assert.equal(restored.length, 1);
  assert.equal(restored[0]!.startOffset, 10);
  assert.equal(restored[0]!.endOffset, 15);
});

test('keep survives a fix before it and still skips only the kept duplicate on re-review', () => {
  const draft = '甲——乙。\n他推开门。\n他推开门。';
  const keptStart = draft.lastIndexOf('他推开门。');
  const kept = keep({ startOffset: keptStart, endOffset: keptStart + 5 });

  const applied = [{ startOffset: 1, endOffset: 3, replacement: '丙' }];
  const fixedDraft = `${draft.slice(0, 1)}丙${draft.slice(3)}`;
  const shifted = shiftAiReviewKeeps([kept], applied, 1);
  assert.equal(shifted[0]!.startOffset, keptStart - 1);
  assert.equal(isAiReviewKeepValid(shifted[0]!, fixedDraft), true);

  const reReviewed = splitKeptAiReviewFindings(
    [
      finding({ startOffset: 5, endOffset: 10 }),
      finding({ startOffset: keptStart - 1, endOffset: keptStart + 4 }),
    ],
    shifted
  );
  assert.equal(reReviewed.skipped.length, 1);
  assert.equal(reReviewed.active.length, 1);
  assert.equal(reReviewed.active[0]!.startOffset, 5);
});

test('changed rule content invalidates the keep so the finding is reported again', () => {
  const result = splitKeptAiReviewFindings(
    [finding({ ruleSignature: 'v2:dash' })],
    [keep({ ruleSignature: 'v1:dash' })]
  );
  assert.equal(result.active.length, 1);
  assert.equal(result.skipped.length, 0);
});

test('checkAiReviewRulesVersion rejects a list produced under old rules', () => {
  assert.equal(
    checkAiReviewRulesVersion({ resultVersion: 'r1:abc', currentVersion: 'r1:abc' }),
    'current'
  );
  assert.equal(
    checkAiReviewRulesVersion({ resultVersion: 'r1:abc', currentVersion: 'r1:def' }),
    'changed'
  );
  assert.equal(
    checkAiReviewRulesVersion({ resultVersion: 'r1:abc', currentVersion: '' }),
    'unknown'
  );
  assert.equal(
    checkAiReviewRulesVersion({ resultVersion: 'r1:abc', currentVersion: null }),
    'unknown'
  );
});
