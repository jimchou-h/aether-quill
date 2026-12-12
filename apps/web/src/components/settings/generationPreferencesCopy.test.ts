import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CHAPTER_OPTIMIZE_SEGMENT_CHAR_SIZE_HINT } from './generationPreferencesCopy';

describe('CHAPTER_OPTIMIZE_SEGMENT_CHAR_SIZE_HINT', () => {
  it('names all three rewrite modes that use the project segment size', () => {
    assert.match(CHAPTER_OPTIMIZE_SEGMENT_CHAR_SIZE_HINT, /方案改写/);
    assert.match(CHAPTER_OPTIMIZE_SEGMENT_CHAR_SIZE_HINT, /直接改写/);
    assert.match(CHAPTER_OPTIMIZE_SEGMENT_CHAR_SIZE_HINT, /自动优化循环/);
  });
});
