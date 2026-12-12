import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { isCompletePlotContext, extractPlotSegmentSources } from './plot-context-validation';
const prompt =
  '<chapter-original-with-segments>\n<segment index="1" paragraphs="1-1">\n甲转身。\n</segment>\n<segment index="2" paragraphs="2-2">\n乙开门。\n</segment>\n</chapter-original-with-segments>';
const output = (anchor: string) =>
  JSON.stringify({
    chapterSynopsis: '概述',
    segments: [
      {
        segmentIndex: 1,
        plotChecklist: ['甲'],
        continuityBoundaries: [{ kind: 'scene-change', anchor }],
      },
      { segmentIndex: 2, plotChecklist: ['乙'], continuityBoundaryUncertain: true },
    ],
  });
test('实际段内唯一锚点可缓存，错段和伪造锚点不得复用', () => {
  const sources = extractPlotSegmentSources(prompt, 2);
  assert.deepEqual(sources, ['甲转身。', '乙开门。']);
  assert.equal(isCompletePlotContext(output('甲转身'), 2, sources), true);
  assert.equal(isCompletePlotContext(output('乙开门'), 2, sources), false);
  assert.equal(isCompletePlotContext(output('伪造'), 2, sources), false);
});
