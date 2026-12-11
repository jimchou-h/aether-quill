import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { removeLegacyEventCardsFromJson } from './remove-legacy-event-cards';

test('旧 JSON 清理保留超出 JavaScript 精度的原始数字文本', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-json-number-'));
  const file = join(dir, 'workspace.json');
  try {
    for (const value of ['9007199254740993', '1e400', '1.0000000000000001', '1e-324']) {
      const original = `{"eventCards":{},"futureData":${value}}`;
      writeFileSync(file, original);
      removeLegacyEventCardsFromJson(file);
      assert.equal(readFileSync(file, 'utf8'), `{"futureData":${value}}`);
    }
  } finally {
    unlinkSync(file);
    rmdirSync(dir);
  }
});

test('按对象位置清理连续、间隔及转义键，保留重复键与无关文本', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-json-positions-'));
  const file = join(dir, 'workspace.json');
  try {
    const original =
      '{"eventCards":{"x":1},"settings":{"p":{' +
      '"eventCardMemoryEnabled":true,"keep":1,"generateEventCardsOnSave":true,' +
      '"keep":9007199254740993},"q":{"eventCardMemoryEnabled":false,' +
      '"generateEventCardsOnSave":true}},"event\\u0043ards":[],"future":1e400}';
    writeFileSync(file, original);
    removeLegacyEventCardsFromJson(file);
    assert.equal(
      readFileSync(file, 'utf8'),
      '{"settings":{"p":{"keep":1,"keep":9007199254740993},"q":{}},"future":1e400}'
    );
  } finally {
    unlinkSync(file);
    rmdirSync(dir);
  }
});

test('可无损表示的数值与字符串中的数字不阻止旧数据清理', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-json-safe-'));
  const file = join(dir, 'workspace.json');
  try {
    writeFileSync(file, '{"eventCards":{},"values":[0.1,1e-7,42],"text":"9007199254740993"}');
    removeLegacyEventCardsFromJson(file);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      values: [0.1, 1e-7, 42],
      text: '9007199254740993',
    });
  } finally {
    unlinkSync(file);
    rmdirSync(dir);
  }
});

test('未知字段深层嵌套仍可清理事件卡且原样保留', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aq-json-deep-'));
  const file = join(dir, 'workspace.json');
  try {
    const deep = '['.repeat(10000) + '1' + ']'.repeat(10000);
    writeFileSync(file, `{"eventCards":{},"future":${deep}}`);
    removeLegacyEventCardsFromJson(file);
    assert.equal(readFileSync(file, 'utf8'), `{"future":${deep}}`);
  } finally {
    unlinkSync(file);
    rmdirSync(dir);
  }
});
