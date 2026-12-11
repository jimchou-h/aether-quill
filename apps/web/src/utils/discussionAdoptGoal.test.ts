import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveAdoptGoal } from './discussionAdoptGoal';

describe('采纳大纲的本章目标', () => {
  const messages = [
    { role: 'user' as const, content: '先看看蓝铜钥匙' },
    { role: 'assistant' as const, content: '第117章留下了钥匙的线索。' },
    { role: 'user' as const, content: '先看看第118章，周鸣为什么改口' },
    { role: 'assistant' as const, content: '周鸣在祠堂承认自己撒了谎。' },
  ];

  it('整理接口返回的目标优先于面板里的旧方向', () => {
    assert.equal(resolveAdoptGoal({ outlineGoal: '让周鸣当众改口', messages }), '让周鸣当众改口');
  });

  it('旧存档没有目标时退回当前话题的最后一问，不回退旧方向', () => {
    assert.equal(resolveAdoptGoal({ outlineGoal: '', messages }), '先看看第118章，周鸣为什么改口');
    assert.equal(
      resolveAdoptGoal({ outlineGoal: '   ', messages }),
      '先看看第118章，周鸣为什么改口'
    );
  });

  it('没有目标也没有提问时返回空串', () => {
    assert.equal(resolveAdoptGoal({ outlineGoal: undefined, messages: [] }), '');
    assert.equal(
      resolveAdoptGoal({
        outlineGoal: null,
        messages: [{ role: 'assistant', content: '只有回复' }],
      }),
      ''
    );
  });

  it('超长目标按服务端同一上限截断', () => {
    assert.equal(resolveAdoptGoal({ outlineGoal: '目'.repeat(600), messages: [] }).length, 500);
  });
});
