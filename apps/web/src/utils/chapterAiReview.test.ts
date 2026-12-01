import assert from 'node:assert/strict';
import test from 'node:test';
import { isAiReviewFindingLocatable, isAiReviewResultCurrent } from './chapterAiReview';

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
