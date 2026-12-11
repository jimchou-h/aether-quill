import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assembleDiscussionPersonaCards } from './next-chapter-discussion.persona-cards';

const card = (id: string, title: string, content: string) => ({ id, title, content });

describe('讨论角色卡组装', () => {
  it('节选末尾的空白不计入实际带入字符数', () => {
    const result = assembleDiscussionPersonaCards({
      requestedIds: ['card'],
      cards: [{ id: 'card', title: '周鸣', content: '着装 后续描述超过单卡预算' }],
      perCardMaxChars: 14,
    });
    const actualBlock = result.blockText.trim().split('\n\n').at(-1);
    assert.equal(actualBlock, '角色卡：周鸣（节选）\n着装');
    assert.equal(result.report[0]?.chars, actualBlock?.length);
  });
  it('空选不产生角色卡块，也不产生报告', () => {
    const result = assembleDiscussionPersonaCards({
      requestedIds: [],
      cards: [card('c1', '周鸣', '周鸣：祠堂守夜人')],
    });
    assert.equal(result.blockText, '');
    assert.deepEqual(result.report, []);
  });

  it('按勾选顺序完整带入卡片，字符数按实际入模区块计', () => {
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
        ['c1', 'included', '角色卡：周鸣\n周鸣：祠堂守夜人'.length],
        ['c2', 'included', '角色卡：沈砚\n沈砚：旧仓库出身'.length],
      ]
    );
  });

  it('同一人物的两张不同卡片都按勾选带入', () => {
    const result = assembleDiscussionPersonaCards({
      requestedIds: ['c1', 'c2'],
      cards: [
        card('c1', '周鸣·小传', '周鸣：祠堂守夜人'),
        card('c2', '周鸣·旧稿', '周鸣：早期设定'),
      ],
    });
    assert.deepEqual(
      result.report.map((item) => [item.cardId, item.status]),
      [
        ['c1', 'included'],
        ['c2', 'included'],
      ]
    );
    assert.match(result.blockText, /周鸣：祠堂守夜人/);
    assert.match(result.blockText, /周鸣：早期设定/);
  });

  it('单卡超出上限时按节选带入并标记 partial，区块不超过单卡上限', () => {
    const result = assembleDiscussionPersonaCards({
      requestedIds: ['c1'],
      cards: [card('c1', '周鸣', 'x'.repeat(50))],
      perCardMaxChars: 40,
      totalMaxChars: 400,
    });
    assert.equal(result.report[0]?.status, 'partial');
    assert.equal(result.report[0]?.chars, 40);
    assert.match(result.blockText, /周鸣（节选）/);
    assert.ok(!result.blockText.includes('x'.repeat(30)));
  });

  it('标题计入预算：超长标题不得让区块超过整体上限', () => {
    const longTitle = '标'.repeat(4_000);
    const result = assembleDiscussionPersonaCards({
      requestedIds: ['c1'],
      cards: [card('c1', longTitle, '正文')],
      perCardMaxChars: 1_200,
      totalMaxChars: 500,
    });
    assert.equal(result.report[0]?.status, 'excluded');
    assert.equal(result.report[0]?.reason, 'budget');
    assert.equal(result.blockText, '');

    const fits = assembleDiscussionPersonaCards({
      requestedIds: ['c1'],
      cards: [card('c1', '标'.repeat(900), '正'.repeat(4_000))],
      perCardMaxChars: 1_200,
      totalMaxChars: 1_200,
    });
    assert.equal(fits.report[0]?.status, 'partial');
    assert.ok(fits.blockText.length <= 1_200);
    assert.equal(fits.report[0]?.chars, fits.blockText.length - 31);
  });

  it('整体预算含区块头与分隔符，用尽后剩余卡片记为未带入并给出预算原因', () => {
    const result = assembleDiscussionPersonaCards({
      requestedIds: ['c1', 'c2'],
      cards: [card('c1', '周鸣', 'a'.repeat(10)), card('c2', '沈砚', 'b'.repeat(10))],
      perCardMaxChars: 100,
      totalMaxChars: 60,
    });
    assert.equal(result.report[0]?.status, 'included');
    assert.equal(result.report[1]?.status, 'excluded');
    assert.equal(result.report[1]?.reason, 'budget');
    assert.equal(result.report[1]?.chars, 0);
    assert.ok(!result.blockText.includes('b'.repeat(10)));
    assert.ok(result.blockText.length <= 60);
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
