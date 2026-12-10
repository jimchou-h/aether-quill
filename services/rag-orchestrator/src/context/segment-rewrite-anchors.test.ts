import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNarrativeContextText } from './narrative-context';

test('segment anchor selection preserves independent budget and trace counts', async () => {
  for (const [first, last] of [
    [true, false],
    [false, false],
    [false, true],
  ] as const) {
    const result = await buildNarrativeContextText({
      projectId: 'synthetic',
      personaProfile: '',
      outlineSummary: '',
      chapters: [
        { chapterNo: 1, title: 'one', summary: '', content: 'PREVIOUS_TAIL' },
        { chapterNo: 2, title: 'two', summary: '', content: 'CURRENT' },
        { chapterNo: 3, title: 'three', summary: '', content: 'NEXT_HEAD' },
      ],
      chapterSummaryPromptCount: 0,
      chapterSummaryMemoryCount: 0,
      priorChapterTailChars: 800,
      contextExcerptMaxChars: 400,
      currentChapterNo: 2,
      includePriorChapterTail: first,
      includeNextChapterHead: last,
      suppressNextChapterHead: !last,
    });
    assert.equal(result.text.includes('PREVIOUS_TAIL'), first);
    assert.equal(result.text.includes('NEXT_HEAD'), last);
    assert.equal(result.meta.prior_chapter_tail_injected, first);
    assert.equal(result.meta.next_chapter_head_injected, last);
    assert.equal(result.meta.prior_chapter_tail_chars > 0, first);
    assert.equal(result.meta.next_chapter_head_chars > 0, last);
  }
});
