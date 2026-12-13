import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createPinia, setActivePinia } from 'pinia';

import { apiClient, type ChapterItem, type KnowledgeItem } from '../services/api';
import { useGenerationStore } from './generation';

type DraftCallbacks = Parameters<typeof apiClient.generateDraftSSE>[4];
type OutlineCallbacks = Parameters<typeof apiClient.generateWriteOutlineSSE>[2];

const originalGenerateDraftSSE = apiClient.generateDraftSSE;
const originalGenerateOutlineSSE = apiClient.generateWriteOutlineSSE;
const originalGetKnowledge = apiClient.getKnowledge;
const originalUpsertChapter = apiClient.upsertChapter;

function knowledge(chapters: ChapterItem[] = []): KnowledgeItem {
  return { outlineSummary: '', chapters, indexVersion: 0, lastIndexedAt: null };
}

beforeEach(() => {
  setActivePinia(createPinia());
  apiClient.getKnowledge = async () => knowledge();
});

afterEach(() => {
  apiClient.generateDraftSSE = originalGenerateDraftSSE;
  apiClient.generateWriteOutlineSSE = originalGenerateOutlineSSE;
  apiClient.getKnowledge = originalGetKnowledge;
  apiClient.upsertChapter = originalUpsertChapter;
});

function seedCompletedOutline(store: ReturnType<typeof useGenerationStore>, text: string) {
  store.$patch({ outlineStatus: 'done', outlineText: text, outlineConfirmed: false });
}

function stubOutlineStream() {
  let finish!: () => void;
  let started!: (request: { callbacks: OutlineCallbacks; signal?: AbortSignal }) => void;
  const request = new Promise<{ callbacks: OutlineCallbacks; signal?: AbortSignal }>((resolve) => {
    started = resolve;
  });
  apiClient.generateWriteOutlineSSE = (_project, _task, callbacks, options) => {
    started({ callbacks, signal: options?.signal });
    return new Promise<void>((resolve) => {
      finish = resolve;
    });
  };
  return { request, release: () => finish() };
}

describe('新章大纲流式完结', () => {
  const task = { chapterNo: 3, goal: '目标', pov: '第三人称', mustInclude: [], avoid: [] };
  const result = {
    traceId: 'trace',
    outlineId: 'outline',
    outlineText: '完整大纲',
    basis: {
      usedPersonaId: null,
      outlineUsed: false,
      recentChapterCount: 0,
      usedRelationEvents: [],
    },
  };

  it('保留断流片段，只有有效终态的重试才能确认', async () => {
    const store = useGenerationStore();
    const first = stubOutlineStream();
    const pending = store.generateOutline('p', task);
    const initial = await first.request;
    initial.callbacks.onContent?.('大纲片段');
    assert.equal(store.confirmOutline(), false);
    first.release();
    await pending;
    assert.equal(store.outlineStatus, 'error');
    assert.equal(store.outlineText, '大纲片段');
    assert.match(store.outlineErrorMessage, /缺少完成回执/);
    assert.equal(store.confirmOutline(), false);

    const retry = stubOutlineStream();
    const retried = store.generateOutline('p', task);
    const current = await retry.request;
    initial.callbacks.onEnd?.({ ...result, outlineText: '旧请求返回的结果' });
    assert.equal(store.outlineStatus, 'streaming');
    current.callbacks.onEnd?.(result);
    current.callbacks.onContent?.('终态之后的片段');
    current.callbacks.onError?.('终态之后的错误');
    retry.release();
    await retried;
    assert.equal(store.outlineText, '完整大纲');
    assert.equal(store.outlineErrorMessage, '');
    assert.equal(store.confirmOutline(), true);
  });

  it('主动取消保留片段，忽略同一请求的迟到终态', async () => {
    const store = useGenerationStore();
    const stream = stubOutlineStream();
    const pending = store.generateOutline('p', task);
    const current = await stream.request;
    current.callbacks.onContent?.('取消前片段');
    store.interruptStreaming();
    assert.equal(current.signal?.aborted, true);
    current.callbacks.onEnd?.(result);
    current.callbacks.onError?.('迟到报错');
    stream.release();
    await pending;
    assert.equal(store.outlineStatus, 'idle');
    assert.equal(store.outlineText, '取消前片段');
    assert.equal(store.outlineErrorMessage, '');
    assert.equal(store.confirmOutline(), false);
  });

  it('空的大纲完成帧保留已收到的片段', async () => {
    const store = useGenerationStore();
    const stream = stubOutlineStream();
    const pending = store.generateOutline('p', task);
    const current = await stream.request;
    current.callbacks.onContent?.('可查看片段');
    current.callbacks.onEnd?.({ ...result, outlineText: ' ' });
    stream.release();
    await pending;
    assert.equal(store.outlineStatus, 'error');
    assert.equal(store.outlineText, '可查看片段');
    assert.equal(store.confirmOutline(), false);
  });
});

function stubDraftStream(): {
  callbacks: Promise<DraftCallbacks>;
  release: () => void;
  releaseError: (error: Error) => void;
} {
  let markStarted!: (value: DraftCallbacks) => void;
  const callbacks = new Promise<DraftCallbacks>((started) => {
    markStarted = started;
  });
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  apiClient.generateDraftSSE = ((...args: unknown[]) => {
    markStarted(args[4] as DraftCallbacks);
    return new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
  }) as typeof apiClient.generateDraftSSE;
  return {
    callbacks,
    release: () => resolve(),
    releaseError: (error) => reject(error),
  };
}

describe('正文生成流归属', () => {
  it('采纳新章大纲后，旧章在途正文事件不得改动工作台', async () => {
    const store = useGenerationStore();
    seedCompletedOutline(store, '第3章大纲');
    assert.equal(store.confirmOutline(), true);

    const stream = stubDraftStream();
    const pending = store.generate('p1', {
      chapterNo: 3,
      goal: '第三章目标',
      pov: '第三人称',
      mustInclude: [],
      avoid: [],
    });

    const callbacks = await stream.callbacks;
    callbacks.onStart?.('trace-3', 3);
    assert.equal(store.chapterNo, 3);

    store.adoptDiscussionOutline({
      chapterNo: 4,
      outlineText: '第4章大纲',
      goal: '第四章目标',
      evidenceRefs: [],
    });
    assert.equal(store.chapterNo, 4);

    callbacks.onContent?.('旧第3章正文');
    callbacks.onEnd?.('trace-3', [], [], [], { finalText: '旧第3章终稿' } as never);
    callbacks.onError?.('旧流报错');

    assert.equal(store.chapterNo, 4);
    assert.equal(store.draftText, '');
    assert.equal(store.status, 'idle');

    stream.release();
    await pending;
  });

  it('旧流中断的收尾不得覆盖新流的进行中状态', async () => {
    const store = useGenerationStore();
    seedCompletedOutline(store, '第3章大纲');
    store.confirmOutline();

    const first = stubDraftStream();
    const firstRun = store.generate('p1', {
      chapterNo: 3,
      goal: '第三章目标',
      pov: '第三人称',
      mustInclude: [],
      avoid: [],
    });
    (await first.callbacks).onStart?.('trace-3', 3);

    // 作者改为生成第 4 章正文
    const second = stubDraftStream();
    seedCompletedOutline(store, '第4章大纲');
    store.confirmOutline();
    const secondRun = store.generate('p1', {
      chapterNo: 4,
      goal: '第四章目标',
      pov: '第三人称',
      mustInclude: [],
      avoid: [],
    });
    (await second.callbacks).onStart?.('trace-4', 4);

    first.releaseError(new Error('aborted'));
    await firstRun;

    assert.equal(store.status, 'streaming');
    assert.equal(store.chapterNo, 4);

    second.release();
    await secondRun;
  });

  it('作者可以编辑最终正文，终态后的再传内容和错误保留作者编辑', async () => {
    const store = useGenerationStore();
    seedCompletedOutline(store, '本章大纲');
    store.confirmOutline();
    const stream = stubDraftStream();
    const run = store.generate('p1', {
      chapterNo: 3,
      goal: '本章目标',
      pov: '第三人称',
      mustInclude: [],
      avoid: [],
    });
    const callbacks = await stream.callbacks;
    callbacks.onContent?.('片段');
    store.setDraftText('请求期间的编辑');
    assert.equal(store.draftText, '片段');
    callbacks.onEnd?.('trace', [], [], [], { finalText: '最终正文' });
    assert.equal(store.draftText, '最终正文');
    store.setDraftText('作者文本\n第二段');
    callbacks.onStart?.('晚到', 42);
    callbacks.onContentReplace?.('晚到内容');
    callbacks.onError?.('晚到错误');
    stream.release();
    await run;
    assert.equal(store.draftText, '作者文本\n第二段');
    assert.equal(store.status, 'done');
    assert.equal(store.chapterNo, 3);
    assert.equal(store.draftEdited, true);
  });

  it('正文流关闭但缺少终态时保留片段供查看，并报告失败', async () => {
    const store = useGenerationStore();
    seedCompletedOutline(store, '本章大纲');
    store.confirmOutline();
    const stream = stubDraftStream();
    const run = store.generate('p1', {
      chapterNo: 3,
      goal: '本章目标',
      pov: '第三人称',
      mustInclude: [],
      avoid: [],
    });
    (await stream.callbacks).onContent?.('不完整的正文');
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

describe('保存工作台草稿的章节基准', () => {
  const task = { chapterNo: 3, goal: '目标', pov: '第三人称', mustInclude: [], avoid: [] };
  const original = {
    chapterNo: 3,
    title: '原有标题',
    content: '  原文\r\n第二段  \n',
    summary: '',
    updatedAt: '2026-01-01T00:00:00Z',
  };

  function completeDraft() {
    let calls = 0;
    apiClient.generateDraftSSE = async (_project, _task, _outline, _citations, callbacks) => {
      calls++;
      callbacks.onEnd?.('trace', [], [], [], { finalText: '生成正文' });
    };
    return () => calls;
  }

  function workbench() {
    const store = useGenerationStore();
    store.bindWorkbenchScope('作者:项目');
    seedCompletedOutline(store, '本章大纲');
    store.confirmOutline();
    return store;
  }

  it('已有章保持生成时的原始标题及正文哈希，冲突后再次保存仍沿用该基准', async () => {
    const store = workbench();
    const requests: Parameters<typeof apiClient.upsertChapter>[1][] = [];
    const reads: string[] = [];
    apiClient.getKnowledge = async (projectId) => {
      reads.push(projectId);
      return knowledge([original]);
    };
    completeDraft();
    apiClient.upsertChapter = async (projectId, payload) => {
      assert.equal(projectId, 'p');
      requests.push(payload);
      throw Object.assign(new Error('章节已被其他操作更新'), { code: 1307 });
    };

    await store.generate('p', task);
    store.setDraftText('作者保留的草稿');
    store.bindWorkbenchScope('作者:项目');
    assert.equal(await store.acceptDraft('p', 3), null);
    assert.equal(await store.acceptDraft('p', 3), null);

    const expected = {
      writeSource: 'accepted-draft',
      chapterNo: 3,
      title: '第3章',
      content: '作者保留的草稿',
      expectedEditBasis: {
        title: original.title,
        contentHash: createHash('sha256').update(original.content).digest('hex'),
      },
    };
    assert.deepEqual(requests, [expected, expected]);
    assert.deepEqual(reads, ['p']);
    assert.equal(store.draftText, '作者保留的草稿');
    assert.equal(store.status, 'done');
  });

  it('待写新章和讨论生成均只在目标不存在时保存，并拒绝错误的目标', async () => {
    const store = workbench();
    const requests: Parameters<typeof apiClient.upsertChapter>[1][] = [];
    apiClient.upsertChapter = async (_project, payload) => {
      requests.push(payload);
      return { ...original, content: payload.content, contentChanged: true, pendingActions: [] };
    };
    completeDraft();
    await store.generate('p', task);
    assert.equal(await store.acceptDraft('other-project', 3), null);
    assert.equal(await store.acceptDraft('p', 4), null);
    await store.acceptDraft('p', 3);

    apiClient.getKnowledge = async () => assert.fail('讨论稿保存基准由讨论目标确定');
    store.adoptDiscussionOutline({ chapterNo: 4, outlineText: '大纲', goal: '', evidenceRefs: [] });
    store.confirmOutline();
    await store.generate('p', { ...task, chapterNo: 4 });
    await store.acceptDraft('p', 4);

    assert.deepEqual(
      requests.map((request) => request.chapterNo),
      [3, 4]
    );
    assert.ok(
      requests.every((request) => request.createOnly === true && !request.expectedEditBasis)
    );
  });

  it('基准读取失败时不启动生成，保留可以继续编辑和保存的原草稿', async () => {
    const store = workbench();
    const calls = completeDraft();
    await store.generate('p', task);
    store.setDraftText('编辑后等待保存');

    apiClient.getKnowledge = async () => {
      throw new Error('读取失败');
    };
    await store.generate('p', task);

    assert.equal(calls(), 1);
    assert.equal(store.status, 'done');
    assert.equal(store.draftText, '编辑后等待保存');
    assert.equal(store.draftEdited, true);
    assert.match(store.errorMessage, /读取失败/);
  });

  it('跨项目或账号切换会作废在途基准读取和保存回执', async () => {
    const store = workbench();
    const calls = completeDraft();
    let finishRead!: (value: KnowledgeItem) => void;
    apiClient.getKnowledge = () =>
      new Promise((resolve) => {
        finishRead = resolve;
      });
    const pendingGeneration = store.generate('p', task);
    store.bindWorkbenchScope('另一作者:项目');
    finishRead(knowledge([original]));
    await pendingGeneration;
    assert.equal(calls(), 0);

    apiClient.getKnowledge = async () => knowledge();
    seedCompletedOutline(store, '新会话的大纲');
    store.confirmOutline();
    await store.generate('p', task);
    let finishSave!: (value: Awaited<ReturnType<typeof apiClient.upsertChapter>>) => void;
    apiClient.upsertChapter = () =>
      new Promise((resolve) => {
        finishSave = resolve;
      });
    const pendingSave = store.acceptDraft('p', 3);
    store.bindWorkbenchScope('另一作者:另一项目');
    finishSave({ ...original, contentChanged: true, pendingActions: [] });
    assert.equal(await pendingSave, null);
    assert.equal(store.status, 'idle');
    assert.equal(store.errorMessage, '');
  });
});
