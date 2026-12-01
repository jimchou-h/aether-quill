import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isAiReviewKeepValid,
  shiftAiReviewKeeps,
  splitKeptAiReviewFindings,
  type AiReviewKeepRecord,
  type AiReviewAppliedRange,
} from './chapterAiReview';

interface SimulatedFinding {
  ruleSignature: string;
  quote: string;
  startOffset: number;
  endOffset: number;
}

function scanDashHits(draftText: string, ruleSignature = 'v1:dash'): SimulatedFinding[] {
  const findings: SimulatedFinding[] = [];
  let index = draftText.indexOf('——');
  while (index >= 0) {
    const startOffset = Math.max(0, index - 2);
    const endOffset = Math.min(draftText.length, index + 2);
    findings.push({
      ruleSignature,
      quote: draftText.slice(startOffset, endOffset),
      startOffset,
      endOffset,
    });
    index = draftText.indexOf('——', index + 2);
  }
  return findings;
}

function scanMetaphorHits(draftText: string): SimulatedFinding[] {
  const quote = '像雨一样';
  const startOffset = draftText.indexOf(quote);
  return startOffset < 0
    ? []
    : [{ ruleSignature: 'v1:metaphor', quote, startOffset, endOffset: startOffset + quote.length }];
}

function applyFixes(
  draftText: string,
  items: SimulatedFinding[]
): { draftText: string; applied: AiReviewAppliedRange[] } {
  const ordered = [...items].sort((left, right) => right.startOffset - left.startOffset);
  let next = draftText;
  const applied: AiReviewAppliedRange[] = [];
  const replacement = '丙丁';
  for (const item of ordered) {
    next = `${next.slice(0, item.startOffset)}${replacement}${next.slice(item.endOffset)}`;
    applied.push({
      startOffset: item.startOffset,
      endOffset: item.endOffset,
      replacement,
    });
  }
  return { draftText: next, applied: applied.reverse() };
}

function keepOf(finding: SimulatedFinding, keepId = 'keep-1'): AiReviewKeepRecord {
  return {
    keepId,
    ruleId: finding.ruleSignature.split(':')[1] ?? '',
    ruleText: '模拟规则',
    ...finding,
  };
}

const ORIGINAL = '甲——乙。\n丙——丁。\n丙——丁。\n像雨一样。';

test('keep -> fix others -> re-review skips only the kept duplicate and reports the rest', () => {
  const firstReview = scanDashHits(ORIGINAL);
  assert.equal(firstReview.length, 3);
  const kept = firstReview[2]!;
  const selected = [firstReview[0]!];
  const keeps = [keepOf(kept)];

  const fixed = applyFixes(ORIGINAL, selected);
  const shifted = shiftAiReviewKeeps(keeps, fixed.applied, 1);
  assert.equal(isAiReviewKeepValid(shifted[0]!, fixed.draftText), true);

  const reReviewed = splitKeptAiReviewFindings(
    [...scanDashHits(fixed.draftText), ...scanMetaphorHits(fixed.draftText)],
    shifted
  );
  assert.equal(reReviewed.skipped.length, 1);
  assert.equal(reReviewed.active.length, 2);
  assert.equal(reReviewed.active.filter((item) => item.ruleSignature === 'v1:dash').length, 1);
  assert.equal(
    reReviewed.active.some((item) => item.ruleSignature === 'v1:metaphor'),
    true
  );
});

test('unselected duplicate stays reportable while the kept one is skipped', () => {
  const firstReview = scanDashHits(ORIGINAL);
  const kept = firstReview[2]!;
  const fixed = applyFixes(ORIGINAL, [firstReview[0]!]);
  const shifted = shiftAiReviewKeeps([keepOf(kept)], fixed.applied, 1);

  const reReviewed = splitKeptAiReviewFindings(scanDashHits(fixed.draftText), shifted);
  assert.equal(reReviewed.skipped.length, 1);
  assert.equal(reReviewed.active.length, 1);
  assert.notEqual(reReviewed.active[0]!.startOffset, reReviewed.skipped[0]!.startOffset);
});

test('rule content change makes the once-kept hit reportable again', () => {
  const fixed = applyFixes(ORIGINAL, [scanDashHits(ORIGINAL)[0]!]);
  const shifted = shiftAiReviewKeeps([keepOf(scanDashHits(ORIGINAL)[2]!)], fixed.applied, 1);
  const reReviewed = splitKeptAiReviewFindings(scanDashHits(fixed.draftText, 'v2:dash'), shifted);
  assert.equal(reReviewed.skipped.length, 0);
  assert.equal(reReviewed.active.length, 2);
});

test('regenerated draft no longer satisfies the keep location', () => {
  const kept = keepOf(scanDashHits(ORIGINAL)[2]!);
  const regenerated = '全新的一章，没有原来的句子。';
  assert.equal(isAiReviewKeepValid(kept, regenerated), false);
});

test('undo restores offsets and keeps remain valid for the next review', () => {
  const firstReview = scanDashHits(ORIGINAL);
  const kept = keepOf(firstReview[2]!);
  const fixed = applyFixes(ORIGINAL, [firstReview[0]!]);
  const forward = shiftAiReviewKeeps([kept], fixed.applied, 1);
  const backward = shiftAiReviewKeeps(forward, fixed.applied, -1);
  assert.deepEqual(backward, [kept]);
  assert.equal(isAiReviewKeepValid(backward[0]!, ORIGINAL), true);
});

test('review is only run when explicitly requested', () => {
  let scans = 0;
  function review(draftText: string) {
    scans += 1;
    return scanDashHits(draftText);
  }
  const keeps = [keepOf(review(ORIGINAL)[2]!)];
  const fixed = applyFixes(ORIGINAL, [scanDashHits(ORIGINAL)[0]!]);
  shiftAiReviewKeeps(keeps, fixed.applied, 1);
  assert.equal(scans, 1);
  review(fixed.draftText);
  assert.equal(scans, 2);
});
