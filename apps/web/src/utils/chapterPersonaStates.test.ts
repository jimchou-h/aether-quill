import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { chapterPersonaStates } from './chapterPersonaStates';

test('章末状态区分当前、过期、旧章沿用和缺失，并只显示有出场依据的人物', () => {
  const record = (chapterNo: number, hash?: string) => ({
    chapterNo,
    appeared: true,
    snapshot: {},
    summaryLine: `第${chapterNo}章状态`,
    sourceContentHash: hash,
    updatedAt: '',
  });
  const persona = (name: string, states: ReturnType<typeof record>[]) => ({
    id: name,
    name,
    profile: '',
    state: '最新状态',
    status: 'draft' as const,
    relationEventIds: [],
    appearedChapterNos: [3],
    lastAppearedChapterNo: 3,
    chapterStates: states,
    createdAt: '',
    updatedAt: '',
  });
  const rows = chapterPersonaStates(
    [
      persona('当前', [record(3, 'now')]),
      persona('过期', [record(3, 'old')]),
      persona('旧章', [record(2)]),
      persona('缺失', []),
      { ...persona('未出场', []), appearedChapterNos: [] },
    ],
    3,
    'now'
  );
  assert.deepEqual(
    rows.map((row) => row.label),
    ['本章状态', '状态已过期', '沿用第2章状态', '本章状态缺失']
  );
  assert.equal(rows[2]?.text, '第2章状态');
  assert.equal(rows[3]?.text, '暂无状态');
});
