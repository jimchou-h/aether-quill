import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isFinalIngestionAttempt } from './queue.service';

test('only the final BullMQ attempt reports terminal failure', () => {
  assert.equal(isFinalIngestionAttempt({ attemptsMade: 0, opts: { attempts: 3 } }), false);
  assert.equal(isFinalIngestionAttempt({ attemptsMade: 1, opts: { attempts: 3 } }), false);
  assert.equal(isFinalIngestionAttempt({ attemptsMade: 2, opts: { attempts: 3 } }), true);
  assert.equal(isFinalIngestionAttempt({ attemptsMade: 0, opts: {} }), true);
});
