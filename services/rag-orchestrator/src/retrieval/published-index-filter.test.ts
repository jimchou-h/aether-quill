import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPublishedIndexFilter } from './published-index-filter';

test('limits search to published document/attempt pairs and explicitly legacy documents', () => {
  assert.deepEqual(
    buildPublishedIndexFilter([
      { id: 'a', publishedIndexAttemptId: 'v2' },
      { id: 'legacy', publishedIndexAttemptId: null },
      { id: 'missing' },
    ]),
    [
      {
        must: [
          { key: 'document_id', match: { value: 'a' } },
          { key: 'index_attempt_id', match: { value: 'v2' } },
        ],
      },
      {
        must: [
          { key: 'document_id', match: { value: 'legacy' } },
          { is_empty: { key: 'index_attempt_id' } },
        ],
      },
    ]
  );
  assert.deepEqual(
    buildPublishedIndexFilter([{ id: 'missing' }, { id: 'staging', publishedIndexAttemptId: '' }]),
    []
  );
});
