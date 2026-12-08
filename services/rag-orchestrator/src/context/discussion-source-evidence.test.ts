import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chapterSummaryFingerprint } from '@aether-quill/config';
import { resolveDiscussionSourceEvidence } from './discussion-source-evidence';

const SUMMARY =
  '情节：沈砚找到蓝铜钥匙。\n人物：沈砚（受伤）。\n未收线：蓝铜钥匙只能在水落时开启。';

describe('正文生成的讨论来源复核', () => {
  it('指纹一致且大纲仍提到线索时注入第12章依据', () => {
    const result = resolveDiscussionSourceEvidence({
      refs: [
        {
          chapterNo: 12,
          field: 'openThreads',
          kind: 'open_thread',
          fingerprint: chapterSummaryFingerprint(SUMMARY),
          hits: ['蓝铜钥匙只能在水落时开启'],
        },
      ],
      chapters: [{ chapterNo: 12, title: '旧仓库', summary: SUMMARY }],
      targetChapterNo: 120,
      outlineText: '本章让蓝铜钥匙再次出现',
    });
    assert.deepEqual(result.chapterNos, [12]);
    assert.match(result.blockText, /第12章/);
    assert.equal(result.meta.discussion_sources_changed, false);
  });

  it('摘要被人工纠正或大纲改掉后剔除来源并标记变化', () => {
    const ref = {
      chapterNo: 12,
      field: 'openThreads' as const,
      kind: 'open_thread' as const,
      fingerprint: chapterSummaryFingerprint(SUMMARY),
      hits: ['蓝铜钥匙只能在水落时开启'],
    };
    const stale = resolveDiscussionSourceEvidence({
      refs: [ref],
      chapters: [{ chapterNo: 12, title: '旧仓库', summary: '情节：改了。\n人物：无\n未收线：无' }],
      targetChapterNo: 120,
      outlineText: '蓝铜钥匙',
    });
    assert.equal(stale.meta.discussion_sources_dropped, 1);
    assert.equal(stale.meta.discussion_sources_changed, true);
    assert.equal(stale.blockText, '');

    const outlineChanged = resolveDiscussionSourceEvidence({
      refs: [ref],
      chapters: [{ chapterNo: 12, title: '旧仓库', summary: SUMMARY }],
      targetChapterNo: 120,
      outlineText: '本章只写河埠船票',
    });
    assert.equal(outlineChanged.blockText, '');
  });
});
