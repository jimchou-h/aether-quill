import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pickDiscussionEntryHitsFromSearchRows,
  pickDiscussionEntryHitsWithRefill,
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

function entryRow(input: { chapterNo: number; text: string; fingerprint: string; score: number }) {
  return {
    payload: {
      chapter_no: input.chapterNo,
      entry_text: input.text,
      entry_kind: 'open_thread',
      entry_field: 'openThreads',
      summary_fingerprint: input.fingerprint,
    },
    score: input.score,
  };
}

test('过期索引先按当前指纹过滤，再按章计数取用', () => {
  const stale = Array.from({ length: 10 }, (_, index) =>
    entryRow({
      chapterNo: 10 + index,
      text: `旧线索${index}`,
      fingerprint: 'expired',
      score: 0.9 - index * 0.01,
    })
  );
  const fresh = Array.from({ length: 5 }, (_, index) =>
    entryRow({
      chapterNo: 1 + index,
      text: `有效线索${index}`,
      fingerprint: `f${1 + index}`,
      score: 0.5,
    })
  );
  const chapterFingerprints: Record<string, string> = {};
  for (let chapterNo = 1; chapterNo <= 5; chapterNo += 1) {
    chapterFingerprints[String(chapterNo)] = `f${chapterNo}`;
  }
  for (let chapterNo = 10; chapterNo <= 19; chapterNo += 1) {
    chapterFingerprints[String(chapterNo)] = 'current-but-different';
  }

  const hits = pickDiscussionEntryHitsFromSearchRows([...stale, ...fresh], {
    targetChapterNo: 120,
    maxCount: 5,
    minScore: 0.2,
    chapterFingerprints,
  });

  assert.deepEqual(
    [...new Set(hits.map((hit) => hit.chapterNo))].sort((a, b) => a - b),
    [1, 2, 3, 4, 5]
  );
});

test('当前已无摘要的章不再计入召回名额', () => {
  const rows = [
    entryRow({ chapterNo: 30, text: '已删除摘要的旧线索', fingerprint: 'f30', score: 0.95 }),
    entryRow({ chapterNo: 12, text: '仍然有效的线索', fingerprint: 'f12', score: 0.4 }),
  ];
  const hits = pickDiscussionEntryHitsFromSearchRows(rows, {
    targetChapterNo: 40,
    maxCount: 5,
    minScore: 0.2,
    chapterFingerprints: { '12': 'f12' },
  });
  assert.deepEqual(
    hits.map((hit) => hit.chapterNo),
    [12]
  );
});

test('首屏被过期行占满时继续扩容，后面的有效旧章仍能召回', async () => {
  // 前 35 条高分结果全部过期，5 条有效章排在后面；首屏 limit=20 时看不到它们。
  const stale = Array.from({ length: 35 }, (_, index) =>
    entryRow({
      chapterNo: 40 + index,
      text: `过期线索${index}`,
      fingerprint: 'expired',
      score: 0.9,
    })
  );
  const fresh = Array.from({ length: 5 }, (_, index) =>
    entryRow({
      chapterNo: 1 + index,
      text: `有效线索${index}`,
      fingerprint: `f${1 + index}`,
      score: 0.3,
    })
  );
  const rows = [...stale, ...fresh];
  const chapterFingerprints: Record<string, string> = {};
  for (let chapterNo = 1; chapterNo <= 5; chapterNo += 1) {
    chapterFingerprints[String(chapterNo)] = `f${chapterNo}`;
  }
  for (let chapterNo = 40; chapterNo <= 74; chapterNo += 1) {
    chapterFingerprints[String(chapterNo)] = 'current-but-different';
  }

  const limits: number[] = [];
  const hits = await pickDiscussionEntryHitsWithRefill(
    async (limit) => {
      limits.push(limit);
      return rows.slice(0, limit);
    },
    { targetChapterNo: 120, maxCount: 5, minScore: 0.2, chapterFingerprints }
  );

  assert.ok(limits.length > 1, '应触发扩容重查');
  assert.deepEqual(
    [...new Set(hits.map((hit) => hit.chapterNo))].sort((a, b) => a - b),
    [1, 2, 3, 4, 5]
  );
});

test('有效章数已达标或结果不足一页时不再扩容', async () => {
  const fresh = Array.from({ length: 5 }, (_, index) =>
    entryRow({
      chapterNo: 1 + index,
      text: `有效线索${index}`,
      fingerprint: `f${1 + index}`,
      score: 0.5,
    })
  );
  const chapterFingerprints: Record<string, string> = {};
  for (let chapterNo = 1; chapterNo <= 5; chapterNo += 1) {
    chapterFingerprints[String(chapterNo)] = `f${chapterNo}`;
  }

  let calls = 0;
  const hits = await pickDiscussionEntryHitsWithRefill(
    async (limit) => {
      calls += 1;
      return fresh.slice(0, limit);
    },
    { targetChapterNo: 120, maxCount: 5, minScore: 0.2, chapterFingerprints }
  );

  assert.equal(calls, 1);
  assert.equal(new Set(hits.map((hit) => hit.chapterNo)).size, 5);
});

test('同一线索新旧索引并存时保留当前版本', () => {
  const hits = pickDiscussionEntryHitsFromSearchRows(
    [
      entryRow({
        chapterNo: 12,
        text: '蓝铜钥匙只能在水落时开启',
        fingerprint: 'old',
        score: 0.95,
      }),
      entryRow({ chapterNo: 12, text: '蓝铜钥匙只能在水落时开启', fingerprint: 'cur', score: 0.6 }),
    ],
    {
      targetChapterNo: 120,
      maxCount: 3,
      minScore: 0.2,
      chapterFingerprints: { '12': 'cur' },
    }
  );

  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.fingerprint, 'cur');
});
