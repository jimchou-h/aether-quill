import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { findOpenThreads } from './foreshadowSearch';

test('仅搜索摘要的未收线字段', () => {
  const summary = '情节：钥匙\n人物：沈砚\n未收线：门后刻痕';
  assert.equal(findOpenThreads(summary, '刻痕'), '门后刻痕');
  assert.equal(findOpenThreads(summary, '钥匙'), '');
  assert.equal(findOpenThreads(summary, ''), '');
});
