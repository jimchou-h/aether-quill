import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalizeAuthUser } from './authUser';
import {
  nextChapterDiscussionSessionKey,
  normalizeNextChapterDiscussionRecord,
} from '../services/nextChapterDiscussionStorage';

describe('登录账号标识归一化', () => {
  it('登录响应中的 user 使用 id 时也能得到账号标识', () => {
    assert.deepEqual(normalizeAuthUser({ id: 'u-1', email: 'a@b.c', name: '甲' }), {
      userId: 'u-1',
      email: 'a@b.c',
      name: '甲',
    });
  });

  it('已带 userId 时优先保留', () => {
    assert.equal(normalizeAuthUser({ id: 'stale', userId: 'u-2' })?.userId, 'u-2');
  });

  it('缺少可用标识时返回 null', () => {
    assert.equal(normalizeAuthUser(null), null);
    assert.equal(normalizeAuthUser({}), null);
    assert.equal(normalizeAuthUser({ userId: '', id: '' }), null);
  });

  it('缺失邮箱和昵称时降级为空串', () => {
    assert.deepEqual(normalizeAuthUser({ id: 'u-3' }), {
      userId: 'u-3',
      email: '',
      name: '',
    });
  });

  it('登录响应可直接生成会话键，退出重登后按同一键恢复手改大纲', () => {
    const user = normalizeAuthUser({ id: 'u-1', email: 'a@b.c', name: '甲' });
    assert.ok(user);

    const key = nextChapterDiscussionSessionKey(user.userId, 'p-9', 106);
    assert.equal(key, 'u-1:p-9:106');

    const restored = normalizeNextChapterDiscussionRecord(
      {
        key,
        messages: [{ role: 'user', content: '选第二个' }],
        selectedDirection: '第二个',
        outlineDraft: 'AI 原稿',
        editedOutline: '作者手改',
        evidenceRefs: [],
        updatedAt: '2026-12-08T00:00:00.000Z',
      },
      key
    );
    assert.equal(restored?.editedOutline, '作者手改');
    assert.equal(restored?.messages.length, 1);
  });
});
