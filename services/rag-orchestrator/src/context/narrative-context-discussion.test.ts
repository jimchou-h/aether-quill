import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildNarrativeContextText } from './narrative-context';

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
