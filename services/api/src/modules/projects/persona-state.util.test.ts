import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizePersonaStateOutput,
  parseChapterPersonaStatesFromModelContent,
  parsePersonaStateModelOutput,
  parseExtractedPersonaState,
  resolvePersonaStateText,
} from './persona-state.util';

test('automatic extraction rejects unstructured or empty output', () => {
  assert.equal(parseExtractedPersonaState('抱歉，我无法从提供的信息中提取有效状态'), null);
  assert.equal(parseExtractedPersonaState('{"status":""}'), null);
  assert.equal(parseExtractedPersonaState('{"status":"抱歉，无法提取"}'), null);
  assert.equal(parseExtractedPersonaState('{"status":"冷静"}')?.summaryLine, '状态：冷静');
});

test('normalizePersonaStateOutput strips label and blank lines', () => {
  assert.equal(normalizePersonaStateOutput('人物状态：已饮酒，情绪失控'), '已饮酒，情绪失控');
  assert.equal(normalizePersonaStateOutput('状态：已饮酒'), '已饮酒');
  assert.equal(normalizePersonaStateOutput('\n\n  清醒，尚未饮酒  \n'), '清醒，尚未饮酒');
  assert.equal(normalizePersonaStateOutput('   '), null);
});

test('normalizePersonaStateOutput keeps multi-line json whole', () => {
  const raw = '人物状态：\n```json\n{\n  "clothing": "斗篷",\n  "status": "冷静"\n}\n```';
  assert.equal(normalizePersonaStateOutput(raw), '{\n  "clothing": "斗篷",\n  "status": "冷静"\n}');
});

test('resolvePersonaStateText converts snapshot json to summary line', () => {
  const raw =
    '{"clothing":"穿着休闲装（长裤和T恤）","appearance":"顶级神颜，180cm，肌肉发达","status":"冷静"}';
  const resolved = resolvePersonaStateText(raw);
  assert.ok(resolved.includes('着装：穿着休闲装'));
  assert.ok(resolved.includes('外貌：顶级神颜'));
  assert.ok(resolved.includes('状态：冷静'));
});

test('resolvePersonaStateText parses labelled or fenced json', () => {
  assert.equal(
    resolvePersonaStateText('状态：{"clothing":"斗篷","status":"镇定"}'),
    '着装：斗篷；状态：镇定'
  );
  assert.equal(
    resolvePersonaStateText('```json\n{\n  "clothing": "斗篷",\n  "location": "城门"\n}\n```'),
    '着装：斗篷；位置：城门'
  );
});

test('resolvePersonaStateText returns empty for broken json instead of raw fragment', () => {
  assert.equal(resolvePersonaStateText('状态：{"clothing":"斗篷",'), '');
  assert.equal(resolvePersonaStateText('{"status":"重伤"'), '');
  assert.equal(resolvePersonaStateText('```json\n{"clothing":"斗篷",'), '');
});

test('resolvePersonaStateText parses complete json inside unclosed fence', () => {
  assert.equal(
    resolvePersonaStateText('```json\n{"clothing":"斗篷","status":"镇定"}'),
    '着装：斗篷；状态：镇定'
  );
});

test('resolvePersonaStateText keeps plain text and drops placeholder', () => {
  assert.equal(resolvePersonaStateText('已突破金丹'), '已突破金丹');
  assert.equal(resolvePersonaStateText('待更新'), '');
  assert.equal(resolvePersonaStateText(''), '');
});

test('resolvePersonaStateText does not truncate long plain state', () => {
  const longState = '状'.repeat(140);
  assert.equal(resolvePersonaStateText(longState).length, 140);
});

test('parsePersonaStateModelOutput returns snapshot and summary for json', () => {
  const parsed = parsePersonaStateModelOutput('{"clothing":"斗篷","status":"冷静"}');
  assert.deepEqual(parsed, {
    snapshot: { clothing: '斗篷', status: '冷静' },
    summaryLine: '着装：斗篷；状态：冷静',
  });
});

test('parsePersonaStateModelOutput wraps plain text as status snapshot', () => {
  assert.deepEqual(parsePersonaStateModelOutput('人物状态：已突破金丹'), {
    snapshot: { status: '已突破金丹' },
    summaryLine: '已突破金丹',
  });
});

test('parsePersonaStateModelOutput returns null for broken json or empty output', () => {
  assert.equal(parsePersonaStateModelOutput('状态：{"clothing":"斗篷",'), null);
  assert.equal(parsePersonaStateModelOutput(''), null);
  assert.equal(parsePersonaStateModelOutput('待更新'), null);
});

test('parseChapterPersonaStatesFromModelContent parses fenced json array', () => {
  const raw =
    '```json\n[{"name":"叶辰","appeared":true,"state":"重伤昏迷"},{"name":"清歌","appeared":false,"state":"未出场"}]\n```';
  const items = parseChapterPersonaStatesFromModelContent(raw);
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], {
    name: '叶辰',
    appeared: true,
    state: '重伤昏迷',
    summaryLine: '重伤昏迷',
  });
  assert.deepEqual(items[1], {
    name: '清歌',
    appeared: false,
    state: '未出场',
    summaryLine: '未出场',
  });
});

test('parseChapterPersonaStatesFromModelContent keeps long summary line intact', () => {
  const longLine = '状'.repeat(140);
  const items = parseChapterPersonaStatesFromModelContent([
    { name: '叶辰', appeared: true, summaryLine: longLine },
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.summaryLine, longLine);
  assert.equal(items[0]?.state, longLine);
});

test('parseChapterPersonaStatesFromModelContent parses structured snapshot', () => {
  const raw =
    '{"personas":[{"name":"叶辰","appeared":true,"snapshot":{"clothing":"深灰西装","status":"冷静"},"summaryLine":"着装：深灰西装；状态：冷静"}]}';
  const items = parseChapterPersonaStatesFromModelContent(raw);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.snapshot?.clothing, '深灰西装');
  assert.equal(items[0]?.summaryLine, '着装：深灰西装；状态：冷静');
});

test('parseChapterPersonaStatesFromModelContent parses personas wrapper', () => {
  const items = parseChapterPersonaStatesFromModelContent({
    personas: [{ name: '林月', appeared: true, state: '已离开宗门' }],
  });
  assert.deepEqual(items, [
    { name: '林月', appeared: true, state: '已离开宗门', summaryLine: '已离开宗门' },
  ]);
});

test('parseChapterPersonaStatesFromModelContent skips invalid entries', () => {
  const items = parseChapterPersonaStatesFromModelContent([
    { name: '', appeared: true, state: '无效' },
    { name: '有效', appeared: false, state: '' },
    { name: '有效', appeared: true, state: '有效状态' },
  ]);
  assert.deepEqual(items, [
    { name: '有效', appeared: true, state: '有效状态', summaryLine: '有效状态' },
  ]);
});
