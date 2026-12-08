import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildNarrativeContextText, filterStaleOpenThreadsFromSummary } from './narrative-context';

function baseInput() {
  return {
    projectId: 'p1',
    personaProfile: '',
    outlineSummary: '',
    chapters: [
      {
        chapterNo: 12,
        title: '旧仓库',
        summary: '情节：找到蓝铜钥匙。\n人物：沈砚。\n未收线：门未打开。',
      },
    ],
    chapterSummaryPromptCount: 3,
    chapterSummaryMemoryCount: 0,
    priorChapterTailChars: 200,
    contextExcerptMaxChars: 400,
    currentChapterNo: 120,
  };
}

describe('讨论来源注入', () => {
  it('注入已复核依据且与近期摘要按章去重', async () => {
    const result = await buildNarrativeContextText({
      ...baseInput(),
      discussionEvidenceText: '【历史线索·第12章】\n未收线：门未打开',
      discussionEvidenceChapterNos: [12],
    });
    assert.match(result.text, /【讨论来源·已写事实】/);
    assert.match(result.text, /第12章/);
    assert.equal((result.text.match(/第12章/g) ?? []).length, 1);
    assert.equal(result.meta.discussion_source_injected, true);
    assert.deepEqual(result.meta.discussion_source_chapter_nos, [12]);
  });

  it('无讨论来源时不改变既有叙事上下文', async () => {
    const result = await buildNarrativeContextText(baseInput());
    assert.doesNotMatch(result.text, /讨论来源/);
    assert.equal(result.meta.discussion_source_injected, false);
  });
});

describe('近期摘要剔除失效旧伏笔', () => {
  const summary = [
    '情节：沈砚在旧仓库翻找，发现门后的刻痕。',
    '人物：沈砚。',
    '未收线：蓝铜钥匙只能在水落时开启；门后刻痕尚未破译。',
  ].join('\n');

  function inputWith(content?: string) {
    return {
      ...baseInput(),
      chapters: [
        {
          chapterNo: 12,
          title: '旧仓库',
          summary,
          ...(content ? { content } : {}),
        },
      ],
      chapterSummaryPromptCount: 3,
      chapterSummaryMemoryCount: 0,
      currentChapterNo: 13,
    };
  }

  it('摘要里无法用当前正文核实的伏笔不再进入近期摘要', async () => {
    // 第 12 章被整章替换：新正文只剩刻痕，钥匙线索已不存在。
    const result = await buildNarrativeContextText(
      inputWith('沈砚再次推门，门后的刻痕尚未破译，风吹了进来。')
    );
    assert.match(result.text, /【近期章节摘要】/);
    assert.doesNotMatch(result.text, /蓝铜钥匙/);
    assert.match(result.text, /门后刻痕尚未破译/);
  });

  it('没有正文可核实时保留原摘要，避免误删有效伏笔', async () => {
    const result = await buildNarrativeContextText(inputWith());
    assert.match(result.text, /蓝铜钥匙只能在水落时开启/);
  });

  it('所有未收线都无法核实时写「无」而不是漏出旧线索', () => {
    const filtered = filterStaleOpenThreadsFromSummary(
      '情节：到此为止。\n人物：沈砚。\n未收线：蓝铜钥匙只能在水落时开启。',
      '沈砚转身离开，雨停了。'
    );
    assert.equal(filtered, '情节：到此为止。\n人物：沈砚。\n未收线：无');
  });

  it('仍能核实的伏笔原样保留，不改写摘要其它行', () => {
    const filtered = filterStaleOpenThreadsFromSummary(summary, '门后的刻痕尚未破译。');
    assert.equal(filtered, summary.replace('未收线：蓝铜钥匙只能在水落时开启；', '未收线：'));
  });
});
