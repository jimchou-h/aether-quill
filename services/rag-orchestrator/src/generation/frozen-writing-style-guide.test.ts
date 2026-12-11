import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readFrozenWritingStyleGuide,
  resolveFrozenWritingStyleGuide,
} from './frozen-writing-style-guide';

test('frozen guide accepts a versioned snapshot and trims the block', () => {
  assert.deepEqual(
    readFrozenWritingStyleGuide({
      version: 3,
      entryIds: ['a', ' ', 7, 'b'],
      block: '  【文风】短句推进。  ',
    }),
    { version: 3, entryIds: ['a', 'b'], block: '【文风】短句推进。' }
  );
});

test('frozen guide treats an empty block as an explicit freeze with no entries', () => {
  assert.deepEqual(readFrozenWritingStyleGuide({ version: 0, entryIds: ['a'], block: '   ' }), {
    version: 0,
    entryIds: [],
    block: '',
  });
});

test('frozen guide rejects malformed snapshots but keeps long blocks', () => {
  assert.equal(readFrozenWritingStyleGuide(undefined), undefined);
  assert.equal(readFrozenWritingStyleGuide(null), undefined);
  assert.equal(readFrozenWritingStyleGuide([]), undefined);
  assert.equal(readFrozenWritingStyleGuide({ entryIds: [], block: 'x' }), undefined);
  assert.equal(readFrozenWritingStyleGuide({ version: 1.5, block: 'x' }), undefined);
  assert.equal(readFrozenWritingStyleGuide({ version: -1, block: 'x' }), undefined);
  assert.equal(readFrozenWritingStyleGuide({ version: 1, block: 'x' }), undefined);
  assert.equal(readFrozenWritingStyleGuide({ version: 1 }), undefined);
  assert.equal(readFrozenWritingStyleGuide({ version: 1, entryIds: [] }), undefined);
  assert.equal(readFrozenWritingStyleGuide({ version: 1, entryIds: [], block: 7 }), undefined);
  assert.equal(
    readFrozenWritingStyleGuide({ version: 1, entryIds: ['a'], block: 'x'.repeat(10000) })?.block
      .length,
    10000
  );
  assert.equal(
    readFrozenWritingStyleGuide({ version: 1, entryIds: 'nope', block: '' })?.entryIds.length,
    0
  );
});

test('malformed frozen payload is marked provided so callers fail closed', () => {
  assert.deepEqual(resolveFrozenWritingStyleGuide(undefined), { provided: false });
  assert.deepEqual(resolveFrozenWritingStyleGuide(null), { provided: false });
  assert.deepEqual(resolveFrozenWritingStyleGuide({ version: 1, block: 'x' }), {
    provided: true,
  });
  assert.deepEqual(resolveFrozenWritingStyleGuide({ version: 1 }), { provided: true });
  assert.deepEqual(resolveFrozenWritingStyleGuide({ version: 1, block: 7 }), { provided: true });
  assert.deepEqual(resolveFrozenWritingStyleGuide({ version: 2, entryIds: [], block: '' }), {
    provided: true,
    guide: { version: 2, entryIds: [], block: '' },
  });
});
