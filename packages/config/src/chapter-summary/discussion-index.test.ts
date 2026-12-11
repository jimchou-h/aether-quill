import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDiscussionEvidenceRefs,
  chapterOutlineFingerprint,
  chapterSummaryFingerprint,
  chapterSummaryPredatesContent,
  discussionContentVersion,
  deriveChapterSummaryIndexEntries,
  findStaleSummaryChapterNos,
  findSummaryPredatingContentChapterNos,
  recallDiscussionChapterEvidence,
  verifyDiscussionEvidenceRefs,
  type DiscussionChapterInput,
  type DiscussionEvidenceRef,
} from './discussion-index';

function chapter(chapterNo: number, summary: string, title = ''): DiscussionChapterInput {
  return { chapterNo, title, summary };
}

const SUMMARY_12 = [
  '情节：沈砚在旧仓库找到蓝铜钥匙，却没能打开铜门。',
  '人物：沈砚（受伤）；阿蘅（沉默）。',
  '未收线：蓝铜钥匙只能在水落时开启；门后刻痕尚未破译。',
].join('\n');
const SUMMARY_119 = [
  '情节：沈砚与阿蘅回到客栈，决定下一章前往河埠。',
  '人物：沈砚（恢复）；阿蘅（同行）。',
  '未收线：河埠的船票仍无人认领。',
].join('\n');

describe('分条语义召回', () => {
  it('描述性指代无字面重合时也能召回对应旧章，指纹不一致的向量命中被忽略', () => {
    const result = recallDiscussionChapterEvidence({
      projectId: 'p1',
      chapters: [chapter(12, SUMMARY_12), chapter(119, SUMMARY_119)],
      targetChapterNo: 120,
      queryText: '落潮后才能打开水闸的那件东西',
      autoMemoryCount: 5,
      semanticHits: [
        {
          chapterNo: 12,
          kind: 'open_thread',
          field: 'openThreads',
          text: '蓝铜钥匙只能在水落时开启',
          fingerprint: chapterSummaryFingerprint(SUMMARY_12),
          score: 0.88,
        },
        {
          chapterNo: 12,
          kind: 'open_thread',
          field: 'openThreads',
          text: '蓝铜钥匙只能在水落时开启',
          fingerprint: 'stale-fingerprint',
          score: 0.99,
        },
        {
          chapterNo: 12,
          kind: 'open_thread',
          field: 'openThreads',
          text: '门后刻痕尚未破译',
          fingerprint: chapterSummaryFingerprint(SUMMARY_12),
          score: 0.000001,
        },
      ],
    });
    assert.deepEqual(
      result.chapters.map((item) => item.chapterNo),
      [12]
    );
    assert.equal(result.meta.semanticCount, 1);
    assert.match(result.blockText, /蓝铜钥匙/);
    assert.doesNotMatch(result.blockText, /门后刻痕尚未破译/);
  });
});

describe('章节摘要派生索引', () => {
  it('把未收线与人物拆成带指纹的隔离条目', () => {
    const entries = deriveChapterSummaryIndexEntries({
      projectId: 'p1',
      chapterNo: 12,
      summary: SUMMARY_12,
    });
    assert.equal(entries.length, 4);
    assert.equal(entries.filter((entry) => entry.kind === 'open_thread').length, 2);
    assert.equal(entries.filter((entry) => entry.kind === 'character').length, 2);
    assert.ok(
      entries.every((entry) => entry.summaryFingerprint === chapterSummaryFingerprint(SUMMARY_12))
    );
    assert.equal(entries.find((entry) => entry.kind === 'character')?.name, '沈砚');
  });

  it('无与待补全不生成索引点', () => {
    const entries = deriveChapterSummaryIndexEntries({
      projectId: 'p1',
      chapterNo: 1,
      summary: '情节：开场。\n人物：无\n未收线：待补全',
    });
    assert.deepEqual(entries, []);
  });
});

describe('话题召回', () => {
  it('第120章提到蓝铜钥匙时召回第12章伏笔', () => {
    const result = recallDiscussionChapterEvidence({
      projectId: 'p1',
      chapters: [chapter(12, SUMMARY_12, '旧仓库'), chapter(119, SUMMARY_119, '客栈')],
      targetChapterNo: 120,
      queryText: '蓝铜钥匙为什么打不开门？',
      autoMemoryCount: 3,
      maxChars: 4000,
    });
    const found = result.chapters.find((item) => item.chapterNo === 12);
    assert.ok(found);
    assert.match(found.hits.map((hit) => hit.text).join(' '), /蓝铜钥匙/);
    assert.match(result.blockText, /第12章/);
    assert.match(result.blockText, /来源：第12章当前摘要/);
  });

  it('同等相关时伏笔优先，并按章节归并去重', () => {
    const summary = '情节：女子离开。\n人物：蓝衣女子（出现）。\n未收线：蓝衣女子留下钥匙。';
    const result = recallDiscussionChapterEvidence({
      projectId: 'p1',
      chapters: [chapter(12, summary)],
      targetChapterNo: 120,
      queryText: '蓝衣',
      autoMemoryCount: 3,
    });
    const chapter12 = result.chapters.find((item) => item.chapterNo === 12);
    assert.ok(chapter12);
    assert.equal(chapter12.hits.length, new Set(chapter12.hits.map((hit) => hit.text)).size);
    assert.equal(chapter12.hits[0]?.kind, 'open_thread');
  });

  it('自动上限生效但显式章号在设为0时仍可读', () => {
    const chapters = [8, 9, 10, 11, 12].map((no) =>
      chapter(no, `情节：事件${no}。\n人物：无\n未收线：线索${no}。`)
    );
    const limited = recallDiscussionChapterEvidence({
      projectId: 'p1',
      chapters,
      targetChapterNo: 20,
      queryText: '线索',
      autoMemoryCount: 2,
    });
    assert.equal(limited.chapters.length, 2);
    const explicit = recallDiscussionChapterEvidence({
      projectId: 'p1',
      chapters,
      targetChapterNo: 20,
      queryText: '线索',
      autoMemoryCount: 0,
      explicitChapterNos: [9],
    });
    assert.deepEqual(
      explicit.chapters.map((item) => item.chapterNo),
      [9]
    );
  });

  it('话题切换后不再带入无关旧线索', () => {
    const input = {
      projectId: 'p1',
      chapters: [
        chapter(12, SUMMARY_12),
        chapter(30, '情节：阿蘅独自离队。\n人物：阿蘅（离队）。\n未收线：无'),
      ],
      targetChapterNo: 120,
      autoMemoryCount: 3,
    };
    assert.ok(
      recallDiscussionChapterEvidence({ ...input, queryText: '蓝铜钥匙' }).chapters.some(
        (c) => c.chapterNo === 12
      )
    );
    assert.ok(
      !recallDiscussionChapterEvidence({ ...input, queryText: '阿蘅为何离队' }).chapters.some(
        (c) => c.chapterNo === 12
      )
    );
  });
});

describe('正文复核', () => {
  it('摘要未同步正文时，正文里找不到的旧线索不作为已写事实', () => {
    const input = {
      projectId: 'p1',
      chapters: [
        {
          ...chapter(12, SUMMARY_12),
          content: '沈砚把蓝铜钥匙折断后丢进河里，铜门仍关着。',
        },
      ],
      targetChapterNo: 13,
      queryText: '退潮时用钥匙开门',
      autoMemoryCount: 3,
      verifyAgainstContent: true,
    };
    const result = recallDiscussionChapterEvidence(input);
    assert.equal(
      result.chapters.some((c) => c.hits.some((hit) => hit.text.includes('水落时开启'))),
      false
    );
    assert.doesNotMatch(result.blockText, /水落时开启/);
  });

  it('正文整体替换后，摘要里的旧线索不再作为依据', () => {
    const result = recallDiscussionChapterEvidence({
      projectId: 'p1',
      chapters: [
        {
          ...chapter(12, SUMMARY_12),
          content: '沈砚离开河埠北上，沿途只见到荒野与商队。',
        },
      ],
      targetChapterNo: 13,
      queryText: '蓝铜钥匙',
      autoMemoryCount: 3,
      verifyAgainstContent: true,
    });
    assert.equal(result.chapters.length, 0);
  });

  it('正文仍写着的线索保留', () => {
    const result = recallDiscussionChapterEvidence({
      projectId: 'p1',
      chapters: [
        {
          ...chapter(12, SUMMARY_12),
          content: '沈砚发现蓝铜钥匙只能在水落时开启，他记下了这件事。',
        },
      ],
      targetChapterNo: 13,
      queryText: '蓝铜钥匙',
      autoMemoryCount: 3,
      verifyAgainstContent: true,
    });
    assert.match(result.blockText, /水落时开启/);
  });
});

describe('引用复核', () => {
  it('大纲仍提到线索且摘要指纹一致时保留依据', () => {
    const recalled = recallDiscussionChapterEvidence({
      projectId: 'p1',
      chapters: [chapter(12, SUMMARY_12)],
      targetChapterNo: 120,
      queryText: '蓝铜钥匙',
      autoMemoryCount: 3,
    });
    const refs = buildDiscussionEvidenceRefs(recalled.chapters);
    const verified = verifyDiscussionEvidenceRefs({
      refs,
      chapters: [chapter(12, SUMMARY_12)],
      targetChapterNo: 120,
      outlineText: '本章让蓝铜钥匙重新出现。',
      maxChapters: 3,
    });
    assert.equal(verified.chapters.length, 1);
    assert.match(verified.blockText, /第12章/);
  });

  it('摘要被人工纠正或大纲删除安排后引用失效', () => {
    const refs = buildDiscussionEvidenceRefs([
      {
        chapterNo: 12,
        field: 'openThreads',
        kind: 'open_thread',
        fingerprint: chapterSummaryFingerprint(SUMMARY_12),
        hits: [
          {
            kind: 'open_thread' as const,
            field: 'openThreads' as const,
            text: '蓝铜钥匙',
            score: 1,
          },
        ],
      },
    ]);
    const stale = verifyDiscussionEvidenceRefs({
      refs,
      chapters: [chapter(12, '情节：改了。\n人物：无\n未收线：无')],
      targetChapterNo: 120,
      outlineText: '蓝铜钥匙',
      maxChapters: 3,
    });
    assert.equal(stale.chapters.length, 0);
    const outlineChanged = verifyDiscussionEvidenceRefs({
      refs,
      chapters: [chapter(12, SUMMARY_12)],
      targetChapterNo: 120,
      outlineText: '本章只写河埠船票。',
      maxChapters: 3,
    });
    assert.equal(outlineChanged.chapters.length, 0);

    const outlineText = '本章让落潮后的机关重新启动。';
    const semanticRef = {
      ...refs[0]!,
      semantic: true,
      outlineDigest: chapterOutlineFingerprint(outlineText),
    };
    const semanticOutline = verifyDiscussionEvidenceRefs({
      refs: [semanticRef],
      chapters: [chapter(12, SUMMARY_12)],
      targetChapterNo: 120,
      outlineText,
      maxChapters: 3,
    });
    assert.equal(semanticOutline.chapters.length, 1);
    const semanticOutlineChanged = verifyDiscussionEvidenceRefs({
      refs: [semanticRef],
      chapters: [chapter(12, SUMMARY_12)],
      targetChapterNo: 120,
      outlineText: '本章只写河埠船票。',
      maxChapters: 3,
    });
    assert.equal(semanticOutlineChanged.chapters.length, 0);

    const punctuationOnly = verifyDiscussionEvidenceRefs({
      refs: [semanticRef],
      chapters: [chapter(12, SUMMARY_12)],
      targetChapterNo: 120,
      outlineText: `${outlineText}！`,
      maxChapters: 3,
    });
    assert.equal(punctuationOnly.chapters.length, 1);
  });

  it('摘要未改但正文已改时，旧条件引用同样失效', () => {
    const refs = [
      {
        chapterNo: 12,
        field: 'openThreads' as const,
        kind: 'open_thread' as const,
        fingerprint: chapterSummaryFingerprint(SUMMARY_12),
        hits: ['蓝铜钥匙只能在水落时开启'],
        contentVersion: 'body-v1',
      },
    ];
    const stale = verifyDiscussionEvidenceRefs({
      refs,
      chapters: [{ ...chapter(12, SUMMARY_12), contentHash: 'body-v2' }],
      targetChapterNo: 120,
      outlineText: '本章让蓝铜钥匙重新出现。',
      maxChapters: 3,
    });
    assert.equal(stale.chapters.length, 0);
    const current = verifyDiscussionEvidenceRefs({
      refs,
      chapters: [{ ...chapter(12, SUMMARY_12), contentHash: 'body-v1' }],
      targetChapterNo: 120,
      outlineText: '本章让蓝铜钥匙重新出现。',
      maxChapters: 3,
    });
    assert.equal(current.chapters.length, 1);
  });
});

describe('摘要是否基于当前正文', () => {
  const base = {
    chapterNo: 12,
    title: '旧仓库',
    summary: SUMMARY_12,
  };

  it('摘要早于正文修改时视为基于旧正文', () => {
    assert.equal(
      chapterSummaryPredatesContent({
        ...base,
        summaryUpdatedAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
      }),
      true
    );
  });

  it('记录摘要依据版本时按版本判断，标题修改等正文未变不误判', () => {
    // 仅标题/结构化解析 bump updatedAt，正文版本（contentHash）未变。
    assert.equal(
      chapterSummaryPredatesContent({
        ...base,
        contentHash: 'body-v1',
        summaryContentVersion: 'body-v1',
        summaryUpdatedAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
      }),
      false
    );
    assert.equal(
      chapterSummaryPredatesContent({
        ...base,
        contentHash: 'body-v2',
        summaryContentVersion: 'body-v1',
        updatedAt: '2026-12-02T00:00:00.000Z',
      }),
      true
    );
  });

  it('作者重新保存摘要后（含原样重存）重新确认用于新版正文', () => {
    assert.equal(
      chapterSummaryPredatesContent({
        ...base,
        summaryUpdatedAt: '2026-12-02T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
      }),
      false
    );
    assert.equal(
      chapterSummaryPredatesContent({
        ...base,
        summaryUpdatedAt: new Date('2026-12-03T00:00:00.000Z'),
        updatedAt: '2026-12-02T00:00:00.000Z',
      }),
      false
    );
  });

  it('无摘要或缺时间戳时不判定为过期，只返回可比较章号', () => {
    assert.equal(chapterSummaryPredatesContent({ ...base, summary: '' }), false);
    assert.equal(
      chapterSummaryPredatesContent({ ...base, updatedAt: '2026-12-02T00:00:00.000Z' }),
      false
    );
    assert.deepEqual(
      findSummaryPredatingContentChapterNos([
        {
          ...base,
          summaryUpdatedAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-02T00:00:00.000Z',
        },
        {
          ...base,
          chapterNo: 13,
          summaryUpdatedAt: '2026-12-02T00:00:00.000Z',
          updatedAt: '2026-12-02T00:00:00.000Z',
        },
      ]),
      [12]
    );
  });
});

describe('引用滞后的确认版本', () => {
  const ref: DiscussionEvidenceRef = {
    chapterNo: 12,
    field: 'openThreads',
    kind: 'open_thread',
    fingerprint: chapterSummaryFingerprint(SUMMARY_12),
    hits: ['蓝铜钥匙只能在水落时开启'],
    contentVersion: 'body-v1',
  };

  it('作者按当前正文重存摘要后不再标记滞后', () => {
    const confirmed = [
      {
        ...chapter(12, SUMMARY_12),
        contentHash: 'body-v2',
        summaryContentVersion: 'body-v2',
      },
    ];
    assert.deepEqual(findStaleSummaryChapterNos([ref], confirmed), []);
  });

  it('未记录确认版本且摘要未重算时仍标记滞后', () => {
    const unconfirmed = [{ ...chapter(12, SUMMARY_12), contentHash: 'body-v2' }];
    assert.deepEqual(findStaleSummaryChapterNos([ref], unconfirmed), [12]);
  });
});

it('discussionContentVersion normalizes Date and ISO string', () => {
  const iso = '2026-01-01T00:00:00.000Z';
  assert.equal(discussionContentVersion({ updatedAt: new Date(iso) }), iso);
  assert.equal(discussionContentVersion({ updatedAt: iso }), iso);
  assert.equal(discussionContentVersion({ contentHash: 'v2', updatedAt: iso }), 'v2');
});

it('verifyDiscussionEvidenceRefs drops hits rewritten by current chapter body', () => {
  const summary = [
    '情节：沈砚在旧仓库找到蓝铜钥匙。',
    '人物：沈砚',
    '未收线：蓝铜钥匙只能在水落时开启；门后刻痕未破译。',
  ].join('\n');
  const ref: DiscussionEvidenceRef = {
    chapterNo: 1,
    field: 'openThreads',
    kind: 'open_thread',
    fingerprint: chapterSummaryFingerprint(summary),
    hits: ['蓝铜钥匙只能在水落时开启'],
  };
  const result = verifyDiscussionEvidenceRefs({
    refs: [ref],
    chapters: [
      {
        chapterNo: 1,
        summary,
        content: '沈砚把蓝铜钥匙折断后丢进河里，铜门仍关着。',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    targetChapterNo: 2,
    outlineText: '本章用蓝铜钥匙打开铜门。',
    requireOutlineMatch: false,
    verifyAgainstContent: true,
  });
  assert.equal(result.chapters.length, 0);
});
