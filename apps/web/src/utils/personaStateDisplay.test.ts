import assert from 'node:assert/strict';
import test from 'node:test';
import { formatPersonaStateDisplay } from './personaStateDisplay';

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
