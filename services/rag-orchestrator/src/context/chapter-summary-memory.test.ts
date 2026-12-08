import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pickDiscussionEntryHitsFromSearchRows,
  pickMemoryChapterSummariesFromSearchRows,
} from './chapter-summary-memory';

function row(chapterNo: number, summary = `s${chapterNo}`) {
  return {
    payload: {
      chapter_no: chapterNo,
      docTitle: `第${chapterNo}章`,
      content: summary,
    },
  };
}

test('分条向量命中只接受指纹完整且早于目标章的条目', () => {
  const hits = pickDiscussionEntryHitsFromSearchRows(
    [
      {
        payload: {
          chapter_no: 12,
          entry_text: '蓝铜钥匙只能在水落时开启',
          entry_kind: 'open_thread',
          entry_field: 'openThreads',
          summary_fingerprint: 'abc123',
        },
        score: 0.91,
      },
      {
        payload: {
          chapter_no: 120,
          entry_text: '未来章节',
          entry_kind: 'open_thread',
          entry_field: 'openThreads',
          summary_fingerprint: 'abc123',
        },
        score: 0.99,
      },
      {
        payload: { chapter_no: 12, entry_text: '缺指纹', entry_kind: 'open_thread' },
        score: 0.99,
      },
      {
        payload: {
          chapter_no: 12,
          entry_text: '噪声命中',
          entry_kind: 'open_thread',
          entry_field: 'openThreads',
          summary_fingerprint: 'abc123',
        },
        score: 0.000001,
      },
    ],
    { targetChapterNo: 120, maxCount: 5 }
  );
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.chapterNo, 12);
  assert.equal(hits[0]?.fingerprint, 'abc123');
});

test('pickMemoryChapterSummariesFromSearchRows excludes recent pool chapter numbers', () => {
  const got = pickMemoryChapterSummariesFromSearchRows([row(99), row(98), row(95), row(90)], {
    currentChapterNo: 100,
    maxCount: 3,
    excludeChapterNos: [99, 98],
  });
  assert.deepEqual(
    got.map((c) => c.chapterNo),
    [95, 90]
  );
});

test('pickMemoryChapterSummariesFromSearchRows deduplicates within search rows', () => {
  const got = pickMemoryChapterSummariesFromSearchRows([row(5), row(5), row(4)], {
    currentChapterNo: 10,
    maxCount: 5,
  });
  assert.deepEqual(
    got.map((c) => c.chapterNo),
    [5, 4]
  );
});

test('pickMemoryChapterSummariesFromSearchRows skips current and future chapters', () => {
  const got = pickMemoryChapterSummariesFromSearchRows([row(10), row(9), row(8)], {
    currentChapterNo: 10,
    maxCount: 5,
  });
  assert.deepEqual(
    got.map((c) => c.chapterNo),
    [9, 8]
  );
});

test('semantic hit limit is applied per chapter, not per entry', () => {
  const rows = [
    {
      payload: {
        chapter_no: 12,
        entry_text: '钥匙线索一',
        entry_kind: 'open_thread',
        entry_field: 'openThreads',
        summary_fingerprint: 'f12',
      },
      score: 0.9,
    },
    {
      payload: {
        chapter_no: 12,
        entry_text: '钥匙线索二',
        entry_kind: 'open_thread',
        entry_field: 'openThreads',
        summary_fingerprint: 'f12',
      },
      score: 0.8,
    },
    {
      payload: {
        chapter_no: 8,
        entry_text: '水闸线索',
        entry_kind: 'open_thread',
        entry_field: 'openThreads',
        summary_fingerprint: 'f8',
      },
      score: 0.7,
    },
  ];
  const hits = pickDiscussionEntryHitsFromSearchRows(rows, {
    targetChapterNo: 20,
    maxCount: 2,
    minScore: 0.5,
  });
  assert.deepEqual([...new Set(hits.map((hit) => hit.chapterNo))], [12, 8]);
});
