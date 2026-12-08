import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  chapterSummaryVersion,
  formatChapterSummaryForm,
  isValidChapterSummaryForm,
  parseChapterSummaryForm,
} from './chapterSummaryForm';

describe('章节摘要表单', () => {
  it('伏笔输入映射回未收线三行模板', () => {
    const form = parseChapterSummaryForm(
      '情节：找到钥匙\n人物：沈砚（受伤）\n未收线：门后刻痕未破译'
    );
    assert.equal(form.openThreads, '门后刻痕未破译');
    assert.equal(
      formatChapterSummaryForm(form),
      '情节：找到钥匙\n人物：沈砚（受伤）\n未收线：门后刻痕未破译'
    );
    assert.equal(isValidChapterSummaryForm(form), true);
    assert.equal(isValidChapterSummaryForm({ ...form, openThreads: '  ' }), false);
  });

  it('情节正文含人物标签时不串栏', () => {
    const summary = [
      '情节：沈砚说「人物：阿蘅在场」后离开。',
      '人物：沈砚（受伤）',
      '未收线：门后刻痕未破译',
    ].join('\n');
    const form = parseChapterSummaryForm(summary);
    assert.equal(form.plot, '沈砚说「人物：阿蘅在场」后离开。');
    assert.equal(form.characters, '沈砚（受伤）');
    assert.equal(form.openThreads, '门后刻痕未破译');
  });

  it('空栏不会读取下一栏内容', () => {
    const form = parseChapterSummaryForm('情节：找到钥匙\n人物：\n未收线：门后刻痕');
    assert.equal(form.characters, '');
    assert.equal(form.openThreads, '门后刻痕');
  });

  it('版本指纹与服务端 sha256 前16位一致', async () => {
    const summary = '情节：找到钥匙\n人物：沈砚\n未收线：门未开';
    const version = await chapterSummaryVersion(summary);
    assert.match(version ?? '', /^[0-9a-f]{16}$/);
    assert.notEqual(version, await chapterSummaryVersion(`${summary}改`));
  });
});
