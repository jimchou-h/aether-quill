import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatPersonaSnapshotPreview,
  formatPersonaStateDisplay,
  personaStateEditPayload,
} from './personaStateDisplay';

test('多行截断快照完整降级，不泄露后续行，也保留其他人物', () => {
  const preview =
    '【人物状态】\n沈砚：状态：{\n  "clothing": "斗篷",\n  "appearance": "梳着高马尾\n周鸣：状态：平静';
  assert.equal(
    formatPersonaSnapshotPreview(preview),
    '【人物状态】\n沈砚：状态内容不完整，建议重新生成人物状态\n周鸣：状态：平静'
  );
  assert.equal(
    formatPersonaSnapshotPreview(
      '沈砚：状态：{\n  "clothing": "斗篷",\n  "appearance": "梳着高马尾'
    ),
    '沈砚：状态内容不完整，建议重新生成人物状态'
  );
});

test('编辑其他字段不提交旧状态，状态修改时才提交', () => {
  assert.deepEqual(personaStateEditPayload('', '', true), {});
  assert.deepEqual(personaStateEditPayload('新状态', '', true), { state: '新状态' });
});

test('empty snapshots and preview preserve labels without leaking JSON', () => {
  assert.equal(formatPersonaStateDisplay('{"clothing":"","status":""}'), '待更新');
  assert.equal(
    formatPersonaSnapshotPreview('【人物当前快照】\n周鸣：{"clothing":"斗篷",'),
    '【人物当前快照】\n周鸣：状态内容不完整，建议重新生成人物状态'
  );
  assert.equal(
    formatPersonaSnapshotPreview('周鸣：{"clothing":"斗篷"}（截至第2章）'),
    '周鸣：着装：斗篷（截至第2章）'
  );
});

test('formatPersonaStateDisplay converts snapshot json', () => {
  const raw = '{"clothing":"穿着休闲装","appearance":"顶级神颜","status":"冷静"}';
  const display = formatPersonaStateDisplay(raw);
  assert.ok(display.includes('着装：穿着休闲装'));
  assert.ok(display.includes('外貌：顶级神颜'));
  assert.equal(display.startsWith('{'), false);
});

test('带文字前缀的 JSON 也能解析', () => {
  const display = formatPersonaStateDisplay('状态：{"clothing":"斗篷","status":"镇定"}');
  assert.equal(display, '着装：斗篷；状态：镇定');
});

test('Markdown 围栏包裹的 JSON 也能解析', () => {
  const display = formatPersonaStateDisplay(
    '```json\n{\n  "clothing": "斗篷",\n  "location": "城门"\n}\n```'
  );
  assert.equal(display, '着装：斗篷；位置：城门');
});

test('未闭合围栏包裹的完整 JSON 也能解析', () => {
  const display = formatPersonaStateDisplay('```json\n{"clothing":"斗篷","status":"镇定"}');
  assert.equal(display, '着装：斗篷；状态：镇定');
});

test('截断的 JSON 显示可读提示而不是原始片段', () => {
  const display = formatPersonaStateDisplay('状态：{"clothing":"斗篷",');
  assert.ok(display.includes('不完整'));
  assert.ok(display.includes('重新生成'));
  assert.equal(display.includes('{"clothing"'), false);
});

test('未闭合围栏且截断的输出显示可读提示', () => {
  const display = formatPersonaStateDisplay('```json\n{"clothing":"斗篷",');
  assert.ok(display.includes('不完整'));
  assert.equal(display.includes('```'), false);
});

test('文字与 JSON 混合的截断输出不漏出片段', () => {
  const display = formatPersonaStateDisplay('着装：斗篷；{"clothing":"斗篷",');
  assert.ok(display.includes('不完整'));
  assert.equal(display.includes('{"clothing"'), false);
});

test('普通文字状态保持原样', () => {
  assert.equal(formatPersonaStateDisplay('最新状态：已突破金丹'), '最新状态：已突破金丹');
  assert.equal(formatPersonaStateDisplay(''), '待更新');
  assert.equal(formatPersonaStateDisplay('待更新'), '待更新');
});
