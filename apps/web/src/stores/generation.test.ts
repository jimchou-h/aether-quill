import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createPinia, setActivePinia } from 'pinia';

import { apiClient } from '../services/api';
import { useGenerationStore } from './generation';

type DraftCallbacks = Parameters<typeof apiClient.generateDraftSSE>[4];

const originalGenerateDraftSSE = apiClient.generateDraftSSE;

function stubDraftStream(): {
  callbacks: () => DraftCallbacks;
  release: () => void;
  releaseError: (error: Error) => void;
} {
  let captured: DraftCallbacks | null = null;
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  apiClient.generateDraftSSE = ((...args: unknown[]) => {
    captured = args[4] as DraftCallbacks;
    return new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
  }) as typeof apiClient.generateDraftSSE;
  return {
    callbacks: () => {
      assert.ok(captured, '正文流尚未启动');
      return captured;
    },
    release: () => resolve(),
    releaseError: (error) => reject(error),
  };
}

describe('正文生成流归属', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    apiClient.generateDraftSSE = originalGenerateDraftSSE;
  });

  it('采纳新章大纲后，旧章在途正文事件不得改动工作台', async () => {
    const store = useGenerationStore();
    store.setOutlineText('第3章大纲');
    assert.equal(store.confirmOutline(), true);

    const stream = stubDraftStream();
    const pending = store.generate('p1', {
      chapterNo: 3,
      goal: '第三章目标',
      pov: '第三人称',
      mustInclude: [],
      avoid: [],
    });

    stream.callbacks().onStart?.('trace-3', 3);
    assert.equal(store.chapterNo, 3);

    store.adoptDiscussionOutline({
      chapterNo: 4,
      outlineText: '第4章大纲',
      goal: '第四章目标',
      evidenceRefs: [],
    });
    assert.equal(store.chapterNo, 4);

    stream.callbacks().onContent?.('旧第3章正文');
    stream.callbacks().onEnd?.('trace-3', [], [], [], { finalText: '旧第3章终稿' } as never);
    stream.callbacks().onError?.('旧流报错');

    assert.equal(store.chapterNo, 4);
    assert.equal(store.draftText, '');
    assert.equal(store.status, 'idle');

    stream.release();
    await pending;
  });

  it('旧流中断的收尾不得覆盖新流的进行中状态', async () => {
    const store = useGenerationStore();
    store.setOutlineText('第3章大纲');
    store.confirmOutline();

    const first = stubDraftStream();
    const firstRun = store.generate('p1', {
      chapterNo: 3,
      goal: '第三章目标',
      pov: '第三人称',
      mustInclude: [],
      avoid: [],
    });
    first.callbacks().onStart?.('trace-3', 3);

    // 作者改为生成第 4 章正文
    const second = stubDraftStream();
    store.setOutlineText('第4章大纲');
    store.confirmOutline();
    const secondRun = store.generate('p1', {
      chapterNo: 4,
      goal: '第四章目标',
      pov: '第三人称',
      mustInclude: [],
      avoid: [],
    });
    second.callbacks().onStart?.('trace-4', 4);

    first.releaseError(new Error('aborted'));
    await firstRun;

    assert.equal(store.status, 'streaming');
    assert.equal(store.chapterNo, 4);

    second.release();
    await secondRun;
  });
});
