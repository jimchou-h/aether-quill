import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createNextChapterDiscussionIdbStorage,
  nextChapterDiscussionSessionKey,
  normalizeNextChapterDiscussionRecord,
  trimDiscussionMessages,
} from './nextChapterDiscussionStorage';

describe('下一章讨论本地会话', () => {
  it('按账号、项目与目标章隔离', () => {
    assert.equal(nextChapterDiscussionSessionKey('u1', 'p1', 4), 'u1:p1:4');
    assert.notEqual(
      nextChapterDiscussionSessionKey('u1', 'p1', 4),
      nextChapterDiscussionSessionKey('u1', 'p1', 5)
    );
    assert.notEqual(
      nextChapterDiscussionSessionKey('u1', 'p1', 4),
      nextChapterDiscussionSessionKey('u2', 'p1', 4)
    );
  });

  it('恢复时保留未完成标记与大纲草案，剔除畸形引用', () => {
    const record = normalizeNextChapterDiscussionRecord(
      {
        key: 'u1:p1:4',
        messages: [
          { role: 'user', content: '选第二个' },
          { role: 'assistant', content: '半截', incomplete: true },
          { role: 'system', content: '伪造' },
        ],
        selectedDirection: '第二个',
        outlineDraft: '本章目标',
        evidenceRefs: [
          {
            chapterNo: 12,
            field: 'openThreads',
            kind: 'open_thread',
            fingerprint: 'abc',
            hits: ['钥匙'],
          },
          { chapterNo: NaN, field: 'openThreads', kind: 'open_thread', fingerprint: 'x', hits: [] },
        ],
        updatedAt: '2026-12-07T00:00:00.000Z',
      },
      'u1:p1:4'
    );
    assert.ok(record);
    assert.equal(record.messages.length, 2);
    assert.equal(record.messages[1]?.incomplete, true);
    assert.equal(record.outlineDraft, '本章目标');
    assert.equal(record.evidenceRefs.length, 1);
  });

  it('查无记录返回 null，读取失败向上抛出以便界面重试', async () => {
    const noop = async () => undefined;
    const empty = createNextChapterDiscussionIdbStorage(async () => ({
      get: async () => undefined,
      put: noop,
      delete: noop,
    }));
    assert.equal(await empty.load('u1:p1:4'), null);

    const broken = createNextChapterDiscussionIdbStorage(async () => ({
      get: async () => {
        throw new Error('INDEXEDDB_DENIED');
      },
      put: noop,
      delete: noop,
    }));
    await assert.rejects(() => broken.load('u1:p1:4'), /INDEXEDDB_DENIED/);
  });

  it('首次打开失败后重试必须重新发起打开，不能复用失败的连接', async () => {
    const noop = async () => undefined;
    let attempts = 0;
    const storage = createNextChapterDiscussionIdbStorage(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('INDEXEDDB_BLOCKED');
      }
      return {
        get: async () => ({ key: 'u1:p1:4', messages: [], updatedAt: '' }),
        put: noop,
        delete: noop,
      };
    });

    await assert.rejects(() => storage.load('u1:p1:4'), /INDEXEDDB_BLOCKED/);
    const restored = await storage.load('u1:p1:4');
    assert.equal(attempts, 2);
    assert.equal(restored?.key, 'u1:p1:4');
  });

  it('只保留最近有限条消息', () => {
    const messages = Array.from({ length: 300 }, (_, index) => ({
      role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `m${index}`,
    }));
    assert.equal(trimDiscussionMessages(messages).length, 200);
  });
});

it('normalizeNextChapterDiscussionRecord keeps author edited outline', () => {
  const record = normalizeNextChapterDiscussionRecord(
    {
      messages: [],
      selectedDirection: '',
      outlineDraft: 'AI 原稿',
      editedOutline: '作者手改',
      evidenceRefs: [],
      updatedAt: '2026-12-08T00:00:00.000Z',
    },
    'u:p:2'
  );
  assert.equal(record?.editedOutline, '作者手改');
  assert.equal(record?.outlineDraft, 'AI 原稿');
});
