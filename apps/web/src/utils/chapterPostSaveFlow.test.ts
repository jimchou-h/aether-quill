import assert from 'node:assert/strict';
import test from 'node:test';
import { runChapterPostSaveFlow } from './chapterPostSaveFlow';
import type { ChapterPendingAction } from '../services/api';

const ACTIONS: ChapterPendingAction[] = [
  { type: 'persona', label: '更新人物出场与状态', estimatedTokens: 800 },
  { type: 'structuredInfo', label: '解析结构化信息', estimatedTokens: 600 },
];

function makeDeps(overrides: Partial<Parameters<typeof runChapterPostSaveFlow>[2]> = {}) {
  const calls: {
    confirm: ChapterPendingAction[][];
    run: Array<{ actions: string[] }>;
    progress: string[];
    complete: string[];
    error: string[];
  } = { confirm: [], run: [], progress: [], complete: [], error: [] };

  const deps = {
    confirm: (actions: ChapterPendingAction[]) => {
      calls.confirm.push(actions);
      return true;
    },
    run: async (input: {
      actions: ChapterPendingAction['type'][];
      onProgress: (event: { action: string; status: string }) => void;
    }) => {
      calls.run.push({ actions: input.actions });
      input.onProgress({ action: 'persona', status: 'completed' });
      return { completed: true };
    },
    onProgress: (message: string) => calls.progress.push(message),
    onComplete: (message: string) => calls.complete.push(message),
    onError: (message: string) => calls.error.push(message),
    ...overrides,
  };
  return { deps, calls };
}

test('无后处理动作时直接跳过，不弹确认', async () => {
  const { deps, calls } = makeDeps();
  assert.equal(await runChapterPostSaveFlow(4, [], deps), 'skipped');
  assert.equal(calls.confirm.length, 0);
  assert.equal(calls.run.length, 0);
});

test('作者拒绝后处理时不执行', async () => {
  const { deps, calls } = makeDeps({ confirm: () => false });
  assert.equal(await runChapterPostSaveFlow(4, ACTIONS, deps), 'declined');
  assert.equal(calls.run.length, 0);
});

test('执行后按动作类型调用并输出中文进度', async () => {
  const { deps, calls } = makeDeps();
  assert.equal(await runChapterPostSaveFlow(4, ACTIONS, deps), 'ran');
  assert.deepEqual(calls.run[0]?.actions, ['persona', 'structuredInfo']);
  assert.deepEqual(calls.progress, ['第 4 章已完成：更新人物出场与状态']);
  assert.deepEqual(calls.complete, ['第 4 章后处理已完成']);
  assert.deepEqual(calls.error, []);
});

test('后处理抛错时标记失败并回报', async () => {
  const { deps, calls } = makeDeps({
    run: async () => {
      throw new Error('stream failed');
    },
  });
  assert.equal(await runChapterPostSaveFlow(4, ACTIONS, deps), 'failed');
  assert.deepEqual(calls.complete, []);
  assert.deepEqual(calls.error, ['第 4 章后处理失败']);
});

test('后处理有子项失败时不报完成', async () => {
  const { deps, calls } = makeDeps({
    run: async () => ({ completed: false }),
  });
  assert.equal(await runChapterPostSaveFlow(4, ACTIONS, deps), 'failed');
  assert.deepEqual(calls.complete, []);
  assert.deepEqual(calls.error, ['第 4 章后处理未全部完成']);
});
