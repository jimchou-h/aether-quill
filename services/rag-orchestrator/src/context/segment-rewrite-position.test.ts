import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveSegmentRewritePosition } from './segment-rewrite-position';

test('resolves only valid ordinary multi-segment rewrites', () => {
  for (const key of ['chapter.optimize.draft', 'chapter.optimize.direct-draft']) {
    for (const [index, expected] of [
      [0, { first: true, last: false }],
      [1, { first: false, last: false }],
      [2, { first: false, last: true }],
    ] as const) {
      assert.deepEqual(
        resolveSegmentRewritePosition(key, {
          task: 'chapter.optimize.segment',
          segmentIndex: index,
          segmentTotal: 3,
        }),
        expected
      );
    }
    for (const extra of [
      {},
      { task: 'chapter.optimize.segment', segmentIndex: 0, segmentTotal: 1 },
      { task: 'chapter.optimize.segment', segmentIndex: -1, segmentTotal: 3 },
      { task: 'chapter.optimize.segment', segmentIndex: 3, segmentTotal: 3 },
      { task: 'other', segmentIndex: 0, segmentTotal: 3 },
    ]) {
      assert.equal(resolveSegmentRewritePosition(key, extra), undefined);
    }
  }
  assert.equal(
    resolveSegmentRewritePosition('other', {
      task: 'chapter.optimize.segment',
      segmentIndex: 0,
      segmentTotal: 2,
    }),
    undefined
  );
});
