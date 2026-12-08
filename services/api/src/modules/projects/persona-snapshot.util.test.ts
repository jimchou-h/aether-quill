import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPersonaSnapshotsForPrompt,
  buildSummaryLineFromSnapshot,
  formatPersonaStateDisplay,
  normalizePersonaSnapshot,
  renumberChapterStatesAfterDelete,
  renumberChapterStatesByMap,
  resolvePersonaSnapshotAsOfChapter,
  tryParsePersonaSnapshotFromText,
  upsertPersonaChapterState,
} from './persona-snapshot.util';

test('normalizePersonaSnapshot 不截断长字段', () => {
  const long = '衣'.repeat(140);
  assert.equal(normalizePersonaSnapshot({ clothing: long }).clothing, long);
});

test('删除章节时移除并前移快照章号', () => {
  const states = [
    { chapterNo: 2, appeared: true, snapshot: { status: '二' }, summaryLine: '二', updatedAt: 't' },
    { chapterNo: 4, appeared: true, snapshot: { status: '四' }, summaryLine: '四', updatedAt: 't' },
    { chapterNo: 5, appeared: true, snapshot: { status: '五' }, summaryLine: '五', updatedAt: 't' },
  ];
  const afterDelete = renumberChapterStatesAfterDelete(states, 4);
  assert.deepEqual(
    afterDelete?.map((record) => record.chapterNo),
    [2, 4]
  );
  assert.deepEqual(
    afterDelete?.map((record) => record.summaryLine),
    ['二', '五']
  );
  assert.equal(renumberChapterStatesAfterDelete(states, 9)?.length, 3);
});

test('重编号章节时按映射迁移快照章号', () => {
  const states = [
    { chapterNo: 3, appeared: true, snapshot: { status: '三' }, summaryLine: '三', updatedAt: 't' },
    { chapterNo: 7, appeared: true, snapshot: { status: '七' }, summaryLine: '七', updatedAt: 't' },
  ];
  const renumbered = renumberChapterStatesByMap(
    states,
    new Map([
      [3, 2],
      [7, 6],
    ])
  );
  assert.deepEqual(
    renumbered?.map((record) => record.chapterNo),
    [2, 6]
  );
});

test('buildSummaryLineFromSnapshot includes clothing and status', () => {
  const line = buildSummaryLineFromSnapshot({
    clothing: '深灰西装',
    status: '轻微醉酒',
    location: '酒店大堂',
  });
  assert.ok(line.includes('着装：深灰西装'));
  assert.ok(line.includes('状态：轻微醉酒'));
  assert.ok(line.includes('位置：酒店大堂'));
});

test('buildSummaryLineFromSnapshot does not truncate long summary', () => {
  const long = '状'.repeat(80);
  const line = buildSummaryLineFromSnapshot({
    clothing: long,
    appearance: long,
    status: long,
    location: long,
    possessions: long,
  });
  assert.ok(line.length > 120);
  assert.ok(line.endsWith(`持有：${long}`));
});

test('resolvePersonaSnapshotAsOfChapter picks latest before chapter', () => {
  const states = [
    {
      chapterNo: 1,
      appeared: true,
      snapshot: { clothing: '便装' },
      summaryLine: '着装：便装',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      chapterNo: 2,
      appeared: true,
      snapshot: { clothing: '深灰西装' },
      summaryLine: '着装：深灰西装',
      updatedAt: '2026-01-02T00:00:00.000Z',
    },
  ];
  const resolved = resolvePersonaSnapshotAsOfChapter(states, 3);
  assert.equal(resolved?.chapterNo, 2);
  assert.equal(resolved?.snapshot.clothing, '深灰西装');
});

test('upsertPersonaChapterState replaces same chapter', () => {
  const first = upsertPersonaChapterState(undefined, {
    chapterNo: 2,
    appeared: true,
    snapshot: { clothing: '旧' },
    summaryLine: '着装：旧',
  });
  const second = upsertPersonaChapterState(first, {
    chapterNo: 2,
    appeared: true,
    snapshot: { clothing: '新西装', status: '冷静' },
    summaryLine: '着装：新西装；状态：冷静',
  });
  assert.equal(second.length, 1);
  assert.equal(second[0]?.snapshot.clothing, '新西装');
});

test('tryParsePersonaSnapshotFromText parses broken json prefix', () => {
  const raw =
    '{"clothing":"穿着休闲装（长裤和T恤）","appearance":"顶级神颜，180cm，肌肉发达，8块腹';
  const snapshot = tryParsePersonaSnapshotFromText(raw);
  assert.equal(snapshot?.clothing, '穿着休闲装（长裤和T恤）');
  assert.ok(snapshot?.appearance?.includes('顶级神颜'));
});

test('formatPersonaStateDisplay renders summary line instead of raw json', () => {
  const raw = '{"clothing":"深灰西装","status":"冷静"}';
  assert.equal(formatPersonaStateDisplay(raw), '着装：深灰西装；状态：冷静');
});

test('buildPersonaSnapshotsForPrompt uses as-of chapter snapshots', () => {
  const lines = buildPersonaSnapshotsForPrompt({
    currentChapterNo: 3,
    personas: [
      {
        name: '张三',
        state: '待更新',
        status: 'published',
        chapterStates: [
          {
            chapterNo: 2,
            appeared: true,
            snapshot: { clothing: '深灰西装', status: '冷静' },
            summaryLine: '着装：深灰西装；状态：冷静',
            updatedAt: '2026-01-02T00:00:00.000Z',
          },
        ],
      },
    ],
  });
  assert.equal(lines.length, 1);
  assert.ok(lines[0]?.line.includes('深灰西装'));
  assert.ok(lines[0]?.line.includes('截至第2章'));
});
