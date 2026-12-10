import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { captureChapterHistory } from './chapter-history.util';

describe('captureChapterHistory', () => {
  const chapter = {
    title: '旧标题',
    content: '旧正文',
    updatedAt: new Date('2024-01-01T00:00:00Z'),
  };
  it('does not record unchanged text', () => {
    assert.equal(captureChapterHistory(chapter, chapter, 'save').savedVersions, undefined);
  });
  it('seeds the previous version when title or content changes', () => {
    for (const next of [
      { ...chapter, title: '新标题' },
      { ...chapter, content: '新正文' },
    ]) {
      const result = captureChapterHistory(chapter, next, 'save');
      assert.deepEqual(
        result.savedVersions?.map(({ title, content }) => ({ title, content })),
        [
          { title: '旧标题', content: '旧正文' },
          { title: next.title, content: next.content },
        ]
      );
      assert.notEqual(result.chapterHistoryId, result.savedVersions?.[0].id);
    }
  });
  it('appends a restored version without losing prior versions', () => {
    const first = captureChapterHistory(chapter, { title: '新标题', content: '新正文' }, 'save');
    const restored = captureChapterHistory(
      { ...chapter, ...first, title: '新标题', content: '新正文' },
      chapter,
      'restore'
    );
    assert.equal(restored.chapterHistoryId, first.chapterHistoryId);
    assert.deepEqual(
      restored.savedVersions?.map((version) => version.content),
      ['旧正文', '新正文', '旧正文']
    );
  });
});
