import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assembleDiscussionPersonaCards } from './next-chapter-discussion.persona-cards';

const card = (id: string, title: string, content: string, personaId: string | null = null) => ({
  id,
  title,
  content,
  personaId,
});

describe('讨论角色卡组装', () => {
  it('空选不产生角色卡块，也不产生报告', () => {
    const result = assembleDiscussionPersonaCards({
      requestedIds: [],
      cards: [card('c1', '周鸣', '周鸣：祠堂守夜人')],
    });
    assert.equal(result.blockText, '');
    assert.deepEqual(result.report, []);
  });

  it('按勾选顺序完整带入卡片并记录实际字符数', () => {
    const result = assembleDiscussionPersonaCards({
      requestedIds: ['c1', 'c2'],
      cards: [card('c1', '周鸣', '周鸣：祠堂守夜人'), card('c2', '沈砚', '沈砚：旧仓库出身')],
    });
    assert.match(result.blockText, /【作者选中的角色卡·人物设定】/);
    assert.match(result.blockText, /周鸣：祠堂守夜人/);
    assert.match(result.blockText, /沈砚：旧仓库出身/);
    assert.deepEqual(
      result.report.map((item) => [item.cardId, item.status, item.chars]),
      [
        ['c1', 'included', 8],
        ['c2', 'included', 8],
      ]
    );
  });

  it('单卡超出上限时按节选带入并标记 partial', () => {
    const result = assembleDiscussionPersonaCards({
      requestedIds: ['c1'],
      cards: [card('c1', '周鸣', 'x'.repeat(50))],
      perCardMaxChars: 10,
      totalMaxChars: 100,
    });
    assert.equal(result.report[0]?.status, 'partial');
    assert.equal(result.report[0]?.chars, 10);
    assert.match(result.blockText, /周鸣（节选）/);
    assert.ok(!result.blockText.includes('x'.repeat(11)));
  });

  it('整体预算用尽后剩余卡片记为未带入并给出预算原因', () => {
    const result = assembleDiscussionPersonaCards({
      requestedIds: ['c1', 'c2'],
      cards: [card('c1', '周鸣', 'a'.repeat(10)), card('c2', '沈砚', 'b'.repeat(10))],
      perCardMaxChars: 100,
      totalMaxChars: 10,
    });
    assert.equal(result.report[0]?.status, 'included');
    assert.equal(result.report[1]?.status, 'excluded');
    assert.equal(result.report[1]?.reason, 'budget');
    assert.equal(result.report[1]?.chars, 0);
    assert.ok(!result.blockText.includes('b'.repeat(10)));
  });

  it('重复勾选同一张卡只计一次', () => {
    const result = assembleDiscussionPersonaCards({
      requestedIds: ['c1', 'c1'],
      cards: [card('c1', '周鸣', '周鸣：祠堂守夜人')],
    });
    assert.equal(result.report.length, 1);
    assert.equal(result.report[0]?.status, 'included');
    assert.equal((result.blockText.match(/祠堂守夜人/gu) ?? []).length, 1);
  });

  it('同一人物的两张卡只带入先勾选的一张', () => {
    const result = assembleDiscussionPersonaCards({
      requestedIds: ['c1', 'c2'],
      cards: [
        card('c1', '周鸣·小传', '周鸣：祠堂守夜人', 'p1'),
        card('c2', '周鸣·旧稿', '周鸣：早期设定', 'p1'),
      ],
    });
    assert.equal(result.report[0]?.status, 'included');
    assert.equal(result.report[1]?.status, 'excluded');
    assert.equal(result.report[1]?.reason, 'duplicate');
    assert.ok(!result.blockText.includes('早期设定'));
  });

  it('卡片已删除或不可读时记为不可用且不泄露名称与内容', () => {
    const result = assembleDiscussionPersonaCards({
      requestedIds: ['c1', 'missing'],
      cards: [card('c1', '周鸣', '周鸣：祠堂守夜人')],
    });
    assert.equal(result.report[1]?.cardId, 'missing');
    assert.equal(result.report[1]?.status, 'excluded');
    assert.equal(result.report[1]?.reason, 'unavailable');
    assert.equal(result.report[1]?.title, undefined);
    assert.ok(!result.blockText.includes('missing'));
  });

  it('内容为空的卡片同样记为不可用', () => {
    const result = assembleDiscussionPersonaCards({
      requestedIds: ['c1'],
      cards: [card('c1', '周鸣', '   ')],
    });
    assert.equal(result.report[0]?.status, 'excluded');
    assert.equal(result.report[0]?.reason, 'unavailable');
    assert.equal(result.blockText, '');
  });
});
