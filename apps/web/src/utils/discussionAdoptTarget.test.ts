import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isAdoptTargetProjectStale, lockDiscussionAdoptTarget } from './discussionAdoptTarget';

describe('讨论大纲采纳目标', () => {
  it('锁定发起时的项目与章号', () => {
    const target = lockDiscussionAdoptTarget('project-a', 12.9);
    assert.deepEqual(target, { projectId: 'project-a', chapterNo: 12 });
  });

  it('确认框期间切换项目后重试仍指向原项目与原章号', () => {
    const target = lockDiscussionAdoptTarget('project-a', 12);
    assert.equal(isAdoptTargetProjectStale(target, 'project-b'), true);
    // 冲突重试只传回锁定目标，不重新读取当前页面项目或目标章。
    const retryTarget = target;
    assert.deepEqual(retryTarget, { projectId: 'project-a', chapterNo: 12 });
    assert.equal(isAdoptTargetProjectStale(retryTarget, 'project-b'), true);
  });
});
