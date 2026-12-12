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

  it('作者可以编辑最终正文，终态后的再传内容和错误保留作者编辑', async () => {
    const store = useGenerationStore();
    store.setOutlineText('本章大纲');
    store.confirmOutline();
    const stream = stubDraftStream();
    const run = store.generate('p1', {
      chapterNo: 3,
      goal: '本章目标',
      pov: '第三人称',
      mustInclude: [],
      avoid: [],
    });
    stream.callbacks().onContent?.('片段');
    store.setDraftText('请求期间的编辑');
    assert.equal(store.draftText, '片段');
    stream.callbacks().onEnd?.('trace', [], [], [], { finalText: '最终正文' });
    assert.equal(store.draftText, '最终正文');
    store.setDraftText('作者文本\n第二段');
    stream.callbacks().onStart?.('晚到', 42);
    stream.callbacks().onContentReplace?.('晚到内容');
    stream.callbacks().onError?.('晚到错误');
    stream.release();
    await run;
    assert.equal(store.draftText, '作者文本\n第二段');
    assert.equal(store.status, 'done');
    assert.equal(store.chapterNo, 3);
    assert.equal(store.draftEdited, true);
  });

  it('正文流关闭但缺少终态时保留片段供查看，并报告失败', async () => {
    const store = useGenerationStore();
    store.setOutlineText('本章大纲');
    store.confirmOutline();
    const stream = stubDraftStream();
    const run = store.generate('p1', {
      chapterNo: 3,
      goal: '本章目标',
      pov: '第三人称',
      mustInclude: [],
      avoid: [],
    });
    stream.callbacks().onContent?.('不完整的正文');
    stream.release();
    await run;
    assert.equal(store.status, 'error');
    assert.equal(store.draftText, '不完整的正文');
    assert.equal(store.isDone, false);
  });
});

it('新章大纲与正文沿用作者操作标识', async () => {
  setActivePinia(createPinia());
  const originalOutline = apiClient.generateWriteOutlineSSE;
  const originalDraft = apiClient.generateDraftSSE;
  let outlineOperation = '';
  let draftOperation = '';
  apiClient.generateWriteOutlineSSE = (async (_project, task, callbacks) => {
    outlineOperation = task.operationId || '';
    callbacks.onEnd?.({
      traceId: 'trace',
      outlineId: 'outline',
      outlineText: '大纲',
      basis: {
        usedPersonaId: null,
        outlineUsed: false,
        recentChapterCount: 0,
        usedRelationEvents: [],
      },
    });
  }) as typeof apiClient.generateWriteOutlineSSE;
  apiClient.generateDraftSSE = (async (_project, _task, outline) => {
    draftOperation = outline.operationId || '';
  }) as typeof apiClient.generateDraftSSE;
  try {
    const store = useGenerationStore();
    const task = { chapterNo: 3, goal: '目标', pov: '第三人称', mustInclude: [], avoid: [] };
    await store.generateOutline('p', task);
    store.confirmOutline();
    await store.generate('p', task);
    assert.match(outlineOperation, /^[0-9a-f-]{36}$/);
    assert.equal(draftOperation, outlineOperation);
  } finally {
    apiClient.generateWriteOutlineSSE = originalOutline;
    apiClient.generateDraftSSE = originalDraft;
  }
});
