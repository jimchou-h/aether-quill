import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DISCUSSION_PERSONA_CARD_MAX_COUNT,
  formatPersonaCardReport,
  listPersonaCardOptions,
  normalizePersonaCardIds,
  normalizePersonaCardReport,
} from './discussionPersonaCards';

describe('角色卡勾选归一化', () => {
  it('去空白、去重并按上限截断，保持勾选顺序', () => {
    assert.deepEqual(normalizePersonaCardIds([' a ', 'b', 'a', '', null, 'c']), ['a', 'b', 'c']);
    const many = Array.from({ length: 20 }, (_, index) => `card-${index}`);
    assert.equal(normalizePersonaCardIds(many).length, DISCUSSION_PERSONA_CARD_MAX_COUNT);
  });

  it('空选与非数组输入归一化为空列表', () => {
    assert.deepEqual(normalizePersonaCardIds(undefined), []);
    assert.deepEqual(normalizePersonaCardIds([]), []);
  });
});

describe('角色卡带入报告', () => {
  it('非数组表示无法确认是否入模', () => {
    assert.equal(normalizePersonaCardReport(undefined), null);
    assert.equal(normalizePersonaCardReport('included'), null);
    assert.equal(formatPersonaCardReport(null), '暂无结果');
  });

  it('按状态与原因逐项白名单，丢弃畸形条目', () => {
    const report = normalizePersonaCardReport([
      { cardId: 'c1', title: '周鸣', status: 'included', chars: 800 },
      { cardId: 'c2', title: '沈砚', status: 'partial', chars: 1200 },
      { cardId: 'c3', status: 'excluded', reason: 'unavailable', chars: 0 },
      { cardId: 'c4', status: 'excluded', reason: 'budget', title: '路人甲', chars: 0 },
      { cardId: '', status: 'included', chars: 10 },
      { cardId: 'c5', status: 'unknown', chars: 3 },
    ]);
    assert.deepEqual(report, [
      { cardId: 'c1', title: '周鸣', status: 'included', chars: 800 },
      { cardId: 'c2', title: '沈砚', status: 'partial', chars: 1200 },
      { cardId: 'c3', status: 'excluded', reason: 'unavailable', chars: 0 },
      { cardId: 'c4', title: '路人甲', status: 'excluded', reason: 'budget', chars: 0 },
    ]);
  });

  it('服务端已废弃的 duplicate 原因不再被接受', () => {
    const report = normalizePersonaCardReport([
      { cardId: 'c1', status: 'excluded', reason: 'duplicate', chars: 0 },
    ]);
    assert.equal(report?.[0]?.reason, undefined);
  });

  it('空报告与未知报告文案不同', () => {
    assert.equal(formatPersonaCardReport([]), '本次未带入角色卡');
    assert.equal(formatPersonaCardReport(undefined), '暂无结果');
  });

  it('未带入项显示原因，不可用的卡片不显示名称', () => {
    const text = formatPersonaCardReport([
      { cardId: 'c1', title: '周鸣', status: 'included', chars: 800 },
      { cardId: 'c2', status: 'excluded', reason: 'unavailable', chars: 0 },
    ]);
    assert.match(text, /周鸣：完整带入（800 字）/);
    assert.match(text, /未知卡片：未带入（卡片不可用）/);
  });
});

describe('角色卡选项', () => {
  it('只取已鉴权接口返回的标识与名称', () => {
    const options = listPersonaCardOptions({
      cards: [
        { id: 'c1', title: '周鸣', content: '正文内容' },
        { id: 'c2', title: '世界观', docType: 'world_setting' },
        { id: '', title: '空标识' },
      ],
    });
    assert.deepEqual(options, [
      { id: 'c1', title: '周鸣' },
      { id: 'c2', title: '世界观' },
    ]);
  });

  it('名称缺失时使用占位名称', () => {
    assert.deepEqual(listPersonaCardOptions({ cards: [{ id: 'c1' }] }), [
      { id: 'c1', title: '未命名角色卡' },
    ]);
  });

  it('响应不是对象或没有 cards 时返回空列表', () => {
    assert.deepEqual(listPersonaCardOptions(undefined), []);
    assert.deepEqual(listPersonaCardOptions({}), []);
    assert.deepEqual(listPersonaCardOptions({ cards: 'nope' }), []);
  });
});
