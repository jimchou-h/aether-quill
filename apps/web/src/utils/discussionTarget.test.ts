import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDiscussionTargetChangeNotice,
  nextUnsavedChapterNo,
  resolveDiscussionTarget,
  resolveServerDiscussionTarget,
} from './discussionTarget';

describe('下一章讨论目标章', () => {
  it('空书从第一章开始，稀疏章号取最大已保存章号加一', () => {
    assert.equal(nextUnsavedChapterNo([]), 1);
    assert.equal(nextUnsavedChapterNo([{ chapterNo: 1 }, { chapterNo: 3 }, { chapterNo: '5' }]), 6);
    assert.equal(nextUnsavedChapterNo([{ chapterNo: NaN }, { chapterNo: -2 }]), 1);
  });

  it('锁定的目标章仍是待写章时沿用，刷新不跳章', () => {
    assert.equal(
      resolveDiscussionTarget({
        lockedTargetChapterNo: 4,
        chapters: [{ chapterNo: 1 }, { chapterNo: 3 }],
      }),
      4
    );
  });

  it('讨论期间目标章被另一入口保存后，重开面板改用新的待写章', () => {
    const beforeSave = [{ chapterNo: 1 }, { chapterNo: 2 }, { chapterNo: 3 }];
    assert.equal(resolveDiscussionTarget({ lockedTargetChapterNo: 4, chapters: beforeSave }), 4);

    // 另一入口保存了第 4 章；收起会清掉锁定，重开按当前章表重算。
    const afterSave = [...beforeSave, { chapterNo: 4 }];
    assert.equal(resolveDiscussionTarget({ lockedTargetChapterNo: null, chapters: afterSave }), 5);

    // 会话里残留旧锁定也不能回退到已保存的章。
    assert.equal(resolveDiscussionTarget({ lockedTargetChapterNo: 4, chapters: afterSave }), 5);
  });

  it('章节回退到锁定章之前时重新取待写章，不沿用不存在的目标', () => {
    assert.equal(
      resolveDiscussionTarget({
        lockedTargetChapterNo: 5,
        chapters: [{ chapterNo: 1 }, { chapterNo: 2 }, { chapterNo: 3 }],
      }),
      4
    );
  });

  it('重开面板时以服务端目标为准，本地章节滞后也不会沿用已保存的章', () => {
    // 本地仍显示到第 3 章；另一入口已保存第 4 章，服务端目标为第 5 章。
    const staleLocal = [{ chapterNo: 1 }, { chapterNo: 2 }, { chapterNo: 3 }];
    assert.equal(resolveServerDiscussionTarget(5, staleLocal), 5);
    // 服务端目标与本地一致时保持不变。
    assert.equal(resolveServerDiscussionTarget(4, staleLocal), 4);
  });

  it('服务端目标不可用或无效时回退本地待写章', () => {
    const chapters = [{ chapterNo: 1 }, { chapterNo: 2 }];
    assert.equal(resolveServerDiscussionTarget(null, chapters), 3);
    assert.equal(resolveServerDiscussionTarget(undefined, chapters), 3);
    assert.equal(resolveServerDiscussionTarget(0, chapters), 3);
    assert.equal(resolveServerDiscussionTarget(Number.NaN, chapters), 3);
  });

  it('重开面板目标章变化时给出提示，未变化或首次打开不提示', () => {
    assert.equal(buildDiscussionTargetChangeNotice(null, 4), null);
    assert.equal(buildDiscussionTargetChangeNotice(4, 4), null);
    assert.equal(buildDiscussionTargetChangeNotice(4, 5), '下一章目标已更新为第 5 章');
    assert.equal(buildDiscussionTargetChangeNotice(Number.NaN, 5), null);
  });
});
