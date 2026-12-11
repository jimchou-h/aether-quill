import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  readDiscussionPersonaCardDocumentIds,
  readDiscussionPersonaCardReport,
  resolveDiscussionPersonaCardConfirmation,
} from './discussion-persona-card-report';

describe('角色卡带入报告的读取', () => {
  it('字段缺失或不是数组时无法确认是否入模', () => {
    assert.equal(readDiscussionPersonaCardReport(undefined), null);
    assert.equal(readDiscussionPersonaCardReport({}), null);
    assert.equal(
      readDiscussionPersonaCardReport({ discussionPersonaCardReport: 'included' }),
      null
    );
  });

  it('逐项白名单，丢弃畸形条目', () => {
    const report = readDiscussionPersonaCardReport({
      discussionPersonaCardReport: [
        { cardId: 'c1', title: '周鸣', status: 'included', chars: 800 },
        { cardId: 'c2', status: 'partial', chars: 1200 },
        { cardId: 'c3', status: 'excluded', reason: 'budget', chars: 0 },
        { cardId: 'c4', status: 'excluded', reason: 'unavailable', chars: 0 },
        { cardId: '', status: 'included', chars: 10 },
        { cardId: 'c5', status: 'unknown', chars: 3 },
        { status: 'included', chars: 1 },
        'not-an-object',
      ],
    });
    assert.deepEqual(report, [
      { cardId: 'c1', title: '周鸣', status: 'included', chars: 800 },
      { cardId: 'c2', status: 'partial', chars: 1200 },
      { cardId: 'c3', status: 'excluded', reason: 'budget', chars: 0 },
      { cardId: 'c4', status: 'excluded', reason: 'unavailable', chars: 0 },
    ]);
  });

  it('空数组是有效报告：确认本轮未带入任何角色卡', () => {
    assert.deepEqual(readDiscussionPersonaCardReport({ discussionPersonaCardReport: [] }), []);
  });

  it('负数与非法字符数按 0 处理', () => {
    const report = readDiscussionPersonaCardReport({
      discussionPersonaCardReport: [{ cardId: 'c1', status: 'included', chars: -5 }],
    });
    assert.equal(report?.[0]?.chars, 0);
  });
});

describe('权威角色卡文档标识', () => {
  it('去空白、去重并忽略非字符串', () => {
    assert.deepEqual(
      readDiscussionPersonaCardDocumentIds({
        discussionPersonaCardDocumentIds: [' d1 ', 'd2', 'd1', '', 3, null],
      }),
      ['d1', 'd2']
    );
  });

  it('字段缺失时返回空数组', () => {
    assert.deepEqual(readDiscussionPersonaCardDocumentIds(undefined), []);
    assert.deepEqual(readDiscussionPersonaCardDocumentIds({}), []);
  });
});

describe('带回时机', () => {
  const report = [{ cardId: 'c1', title: '周鸣', status: 'included' as const, chars: 800 }];

  it('模型调用成功才回传报告', () => {
    assert.deepEqual(
      resolveDiscussionPersonaCardConfirmation({ report, modelCallSucceeded: true }),
      { personaCards: report }
    );
  });

  it('模型未调用或调用失败时不回传任何带入结果', () => {
    assert.deepEqual(
      resolveDiscussionPersonaCardConfirmation({ report, modelCallSucceeded: false }),
      {}
    );
    assert.deepEqual(
      resolveDiscussionPersonaCardConfirmation({ report: null, modelCallSucceeded: true }),
      {}
    );
    assert.deepEqual(
      resolveDiscussionPersonaCardConfirmation({ report: [], modelCallSucceeded: false }),
      {}
    );
  });

  it('空报告在成功后仍要回传：界面据此显示「本次未带入角色卡」', () => {
    assert.deepEqual(
      resolveDiscussionPersonaCardConfirmation({ report: [], modelCallSucceeded: true }),
      {
        personaCards: [],
      }
    );
  });
});
