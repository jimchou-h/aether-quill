import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDiscussionTargetChangeNotice,
  canApplyDiscussionRestore,
  isDiscussionTargetReady,
  isDiscussionTargetResponseCurrent,
  isDiscussionWriteReady,
  nextUnsavedChapterNo,
  resolveDiscussionTarget,
  resolveProvisionalDiscussionTarget,
  resolveServerDiscussionTarget,
  shouldPersistDiscussionSnapshot,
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

  it('重开面板先沿用已确认目标，本地章节列表滞后也不临时改章', () => {
    const staleLocal = [{ chapterNo: 1 }, { chapterNo: 2 }, { chapterNo: 3 }];
    assert.equal(resolveProvisionalDiscussionTarget(5, staleLocal), 5);
    assert.equal(resolveProvisionalDiscussionTarget(null, staleLocal), 4);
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

  it('服务端确认前发送、整理、采纳保持锁定', () => {
    assert.equal(isDiscussionTargetReady('confirmed'), true);
    assert.equal(isDiscussionTargetReady('loading'), false);
    assert.equal(isDiscussionTargetReady('error'), false);
    assert.equal(isDiscussionTargetReady('idle'), false);
  });

  it('收起、换号或重新打开后晚到的目标响应被丢弃，不覆盖目标锁', () => {
    const base = {
      requestId: 2,
      activeRequestId: 2,
      openedUserId: 'u1',
      currentUserId: 'u1',
      openedProjectId: 'p1',
      currentProjectId: 'p1',
    };
    assert.equal(isDiscussionTargetResponseCurrent({ ...base, open: true }), true);
    // 面板内点「收起」：同一请求晚到也不得改写目标。
    assert.equal(isDiscussionTargetResponseCurrent({ ...base, open: false }), false);
    // 重新打开会发新请求，旧请求号作废。
    assert.equal(
      isDiscussionTargetResponseCurrent({ ...base, activeRequestId: 3, open: true }),
      false
    );
    // 切项目后旧项目的响应作废。
    assert.equal(
      isDiscussionTargetResponseCurrent({ ...base, currentProjectId: 'p2', open: true }),
      false
    );
    // 退出登录或切换账号后，旧账号的响应作废。
    assert.equal(
      isDiscussionTargetResponseCurrent({ ...base, currentUserId: 'u2', open: true }),
      false
    );
  });

  it('查无存档可按空会话继续，只有取到其它键的记录才丢弃', () => {
    assert.equal(canApplyDiscussionRestore(null, 'u1:p1:4'), true);
    assert.equal(canApplyDiscussionRestore(undefined, 'u1:p1:4'), true);
    assert.equal(canApplyDiscussionRestore('u1:p1:4', 'u1:p1:4'), true);
    assert.equal(canApplyDiscussionRestore('u1:p1:3', 'u1:p1:4'), false);
  });

  it('目标章确认后仍要等旧会话读取完成才开放写入', () => {
    assert.equal(isDiscussionWriteReady('ready', false), true);
    assert.equal(isDiscussionWriteReady('loading', false), false);
    assert.equal(isDiscussionWriteReady('idle', false), false);
    assert.equal(isDiscussionWriteReady('error', false), false);
    assert.equal(isDiscussionWriteReady('ready', true), false);
  });

  it('账号、目标章与会话恢复任一未就绪时，读取中的快照不得写存档', () => {
    const ready = {
      userId: 'u1',
      detached: false,
      targetPending: false,
      sessionStatus: 'ready' as const,
    };
    assert.equal(shouldPersistDiscussionSnapshot(ready), true);
    // 账号资料晚到：不得用空账号或旧会话未恢复的状态覆盖存档。
    assert.equal(shouldPersistDiscussionSnapshot({ ...ready, userId: '' }), false);
    assert.equal(shouldPersistDiscussionSnapshot({ ...ready, sessionStatus: 'loading' }), false);
    assert.equal(shouldPersistDiscussionSnapshot({ ...ready, targetPending: true }), false);
    assert.equal(shouldPersistDiscussionSnapshot({ ...ready, detached: true }), false);
  });

  it('重开面板目标章变化时给出提示，未变化或首次打开不提示', () => {
    assert.equal(buildDiscussionTargetChangeNotice(null, 4), null);
    assert.equal(buildDiscussionTargetChangeNotice(4, 4), null);
    assert.equal(buildDiscussionTargetChangeNotice(4, 5), '下一章目标已更新为第 5 章');
    assert.equal(buildDiscussionTargetChangeNotice(Number.NaN, 5), null);
  });
});
