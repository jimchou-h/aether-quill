import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DiscussionHistoryMessage } from '../services/api';
import {
  useNextChapterDiscussion,
  type NextChapterDiscussionApi,
  type NextChapterDiscussionSnapshot,
} from './useNextChapterDiscussion';

function makeApi(options: { completed?: boolean; error?: string } = {}) {
  const calls: Array<{
    question: string;
    targetChapterNo: number;
    history?: DiscussionHistoryMessage[];
    selectedDirection?: string;
  }> = [];
  const api: NextChapterDiscussionApi = {
    async streamNextChapterDiscussion(_projectId, payload, callbacks) {
      calls.push({
        question: payload.question,
        targetChapterNo: payload.targetChapterNo,
        history: payload.history,
        selectedDirection: payload.selectedDirection,
      });
      callbacks.onContent?.('第二个方向更稳');
      if (options.error) {
        callbacks.onError?.(options.error);
      } else {
        callbacks.onEnd?.({
          traceId: 't1',
          completed: options.completed !== false,
          ...(options.completed === false ? { error: '流中断' } : {}),
        });
      }
    },
    async organizeNextChapterOutline() {
      return {
        outlineText: '本章目标：回到河埠',
        goal: '第二个方向',
        evidenceRefs: [
          {
            chapterNo: 12,
            field: 'openThreads',
            kind: 'open_thread',
            fingerprint: 'abc',
            hits: ['蓝铜钥匙'],
          },
        ],
      };
    },
  };
  return { api, calls };
}

describe('下一章讨论会话', () => {
  it('清空讨论保存空会话并保留选材，忽略晚到的大纲和回复', async () => {
    const { api } = makeApi();
    let finishOutline!: () => void;
    let finishReply!: () => void;
    let requestSignal: AbortSignal | undefined;
    api.organizeNextChapterOutline = () =>
      new Promise((resolve) => {
        finishOutline = () => resolve({ outlineText: '晚到的草案', goal: '', evidenceRefs: [] });
      });
    api.streamNextChapterDiscussion = (_key, _input, callbacks, options) =>
      new Promise((resolve) => {
        requestSignal = options?.signal;
        finishReply = () => {
          callbacks.onContent?.('晚到的回复');
          callbacks.onEnd?.({ completed: true, traceId: 'late' });
          resolve();
        };
      });
    const chat = useNextChapterDiscussion({ projectId: 'p1', targetChapterNo: 4, api });
    chat.hydrate({
      messages: [{ role: 'user', content: '旧提问' }],
      selectedDirection: '旧方向',
      selectedPersonaCardIds: ['card-one'],
      referenceChapterNos: [],
      outlineDraft: '旧草案',
      editedOutline: '手改草案',
      evidenceRefs: [],
    });
    const organizing = chat.organize('旧提问');
    const sending = chat.send('再说一点');
    let saved: NextChapterDiscussionSnapshot | undefined;
    assert.equal(
      await chat.clearDiscussion(async (snapshot) => {
        saved = snapshot;
      }),
      true
    );
    assert.equal(requestSignal?.aborted, true);
    finishOutline();
    finishReply();
    assert.equal(await organizing, null);
    assert.equal(await sending, false);
    assert.deepEqual(chat.messages.value, []);
    assert.equal(chat.editedOutline.value, '');
    assert.equal(chat.selectedDirection.value, '');
    assert.deepEqual(saved?.messages, []);
    assert.deepEqual(saved?.referenceChapterNos, []);
    assert.deepEqual(saved?.selectedPersonaCardIds, ['card-one']);
  });

  it('清空写入失败时保留原有讨论和草案', async () => {
    const { api } = makeApi();
    const chat = useNextChapterDiscussion({ projectId: 'p1', targetChapterNo: 4, api });
    chat.hydrate({
      messages: [{ role: 'user', content: '旧提问' }],
      selectedDirection: '',
      outlineDraft: '旧草案',
      evidenceRefs: [],
    });
    await assert.rejects(
      chat.clearDiscussion(async () => {
        throw new Error('写入失败');
      }),
      /写入失败/
    );
    assert.equal(chat.messages.value[0]?.content, '旧提问');
    assert.equal(chat.outlineDraft.value, '旧草案');
  });

  it('续聊时发送恢复后的最近 40 条消息', async () => {
    const { api, calls } = makeApi();
    const chat = useNextChapterDiscussion({ projectId: 'p1', targetChapterNo: 4, api });
    chat.hydrate({
      messages: Array.from({ length: 42 }, (_, index) => ({
        role: index % 2 ? 'assistant' : 'user',
        content: `记录 ${index}。`,
      })),
      selectedDirection: '',
      outlineDraft: '',
      evidenceRefs: [],
    });
    await chat.send('继续这个走向');
    assert.equal(calls[0]?.history?.length, 40);
    assert.equal(calls[0]?.history?.[0]?.content, '记录 2。');
  });

  it('带上已选方向本轮历史，刷新后可沿用恢复的消息', async () => {
    const { api, calls } = makeApi();
    const snapshots: Array<{ messages: unknown[] }> = [];
    const chat = useNextChapterDiscussion({
      projectId: 'p1',
      targetChapterNo: 4,
      api,
      onSnapshot: (snapshot) => snapshots.push(snapshot),
    });
    chat.setDirection('第二个方向，但揭晓留到下一章');
    assert.equal(await chat.send('选第二个，但把揭晓留到下一章'), true);
    assert.equal(calls[0]?.selectedDirection, '第二个方向，但揭晓留到下一章');
    const restored = snapshots[snapshots.length - 1]!;

    const next = useNextChapterDiscussion({ projectId: 'p1', targetChapterNo: 4, api });
    next.hydrate({
      messages: restored.messages as never,
      selectedDirection: '第二个方向，但揭晓留到下一章',
      outlineDraft: '',
      evidenceRefs: [],
    });
    await next.send('那上一次为什么没打开');
    assert.equal(calls[1]?.selectedDirection, '第二个方向，但揭晓留到下一章');
    assert.deepEqual(
      (calls[1]?.history ?? []).map((m) => (m as { content: string }).content),
      ['选第二个，但把揭晓留到下一章', '第二个方向更稳']
    );
  });

  it('目标章确认变更后，后续请求发往新确认的章', async () => {
    const { api, calls } = makeApi();
    let target = 4;
    const chat = useNextChapterDiscussion({
      projectId: 'p1',
      targetChapterNo: () => target,
      api,
    });
    await chat.send('先说说第 4 章的方向');
    target = 5;
    await chat.send('确认后继续第 5 章');
    assert.deepEqual(
      calls.map((call) => call.targetChapterNo),
      [4, 5]
    );
  });

  it('流中断显示可重试错误并把回复标为未完成', async () => {
    const chat = useNextChapterDiscussion({
      projectId: 'p1',
      targetChapterNo: 4,
      api: makeApi({ completed: false }).api,
    });
    assert.equal(await chat.send('继续'), false);
    assert.match(chat.error.value, /流中断/);
    assert.equal(chat.messages.value.at(-1)?.incomplete, true);
  });

  it('整理大纲产生可交接的引用', async () => {
    const chat = useNextChapterDiscussion({
      projectId: 'p1',
      targetChapterNo: 4,
      api: makeApi().api,
    });
    const snapshot = await chat.organize('整理成章节大纲');
    assert.match(snapshot?.outlineDraft ?? '', /本章目标/);
    assert.equal(snapshot?.evidenceRefs[0]?.chapterNo, 12);
  });

  it('整理大纲将最后一问只作为本轮指示，并保留它的回复和早先记录', async () => {
    const requests: Array<Parameters<NextChapterDiscussionApi['organizeNextChapterOutline']>[1]> =
      [];
    const baseApi = makeApi().api;
    const chat = useNextChapterDiscussion({
      projectId: 'p1',
      targetChapterNo: 120,
      api: {
        ...baseApi,
        async organizeNextChapterOutline(projectId, payload) {
          requests.push(payload);
          return baseApi.organizeNextChapterOutline(projectId, payload);
        },
      },
    });
    const question = '先看看周鸣为什么改口';
    const earlier = [
      { role: 'user' as const, content: question },
      { role: 'assistant' as const, content: '他在祠堂改口。' },
      { role: 'user' as const, content: '先看看蓝铜钥匙' },
      { role: 'assistant' as const, content: '第117章有钥匙线索。' },
    ];
    const reply = { role: 'assistant' as const, content: '第118章有周鸣改口的依据。' };
    const messages = [...earlier, { role: 'user' as const, content: question }, reply];
    chat.hydrate({ messages, selectedDirection: '', outlineDraft: '', evidenceRefs: [] });

    await chat.organize(question);

    assert.equal(requests[0]?.question, question);
    assert.deepEqual(requests[0]?.history, [...earlier, reply]);
    assert.deepEqual(chat.messages.value, messages);
  });
});

describe('下一章讨论边界回归', () => {
  it('流没有结束帧时提示重试', async () => {
    const api: NextChapterDiscussionApi = {
      ...makeApi().api,
      async streamNextChapterDiscussion(_projectId, _payload, callbacks) {
        callbacks.onContent?.('半截回答');
      },
    };
    const chat = useNextChapterDiscussion({ projectId: 'p1', targetChapterNo: 4, api });
    assert.equal(await chat.send('继续'), false);
    assert.match(chat.error.value, /未完成，请重试/);
    assert.equal(chat.messages.value.at(-1)?.incomplete, true);
  });

  it('切项目后旧项目的晚到大纲不会写入新会话', async () => {
    let resolveOrganize:
      | ((
          value: Awaited<ReturnType<NextChapterDiscussionApi['organizeNextChapterOutline']>>
        ) => void)
      | null = null;
    const api: NextChapterDiscussionApi = {
      ...makeApi().api,
      async organizeNextChapterOutline() {
        return new Promise((resolve) => {
          resolveOrganize = resolve;
        });
      },
    };
    let project = 'pA';
    const chat = useNextChapterDiscussion({
      projectId: () => project,
      targetChapterNo: 4,
      api,
    });
    const pending = chat.organize('整理成章节大纲');
    project = 'pB';
    chat.detach();
    resolveOrganize?.({
      outlineText: 'A 项目的大纲',
      goal: '',
      evidenceRefs: [],
    });
    assert.equal(await pending, null);
    assert.equal(chat.outlineDraft.value, '');
    assert.equal(chat.evidenceRefs.value.length, 0);
  });

  it('请求始终使用当前项目而不是创建时的旧值', async () => {
    const projects: string[] = [];
    const api: NextChapterDiscussionApi = {
      ...makeApi().api,
      async streamNextChapterDiscussion(projectId, _payload, callbacks) {
        projects.push(projectId);
        callbacks.onEnd?.({ traceId: 't', completed: true });
      },
    };
    let project = 'pA';
    const chat = useNextChapterDiscussion({
      projectId: () => project,
      targetChapterNo: 4,
      api,
    });
    await chat.send('第一问');
    project = 'pB';
    chat.detach();
    await chat.send('第二问');
    assert.deepEqual(projects, ['pA', 'pB']);
  });

  it('切项目后旧项目的整理失败不影响新项目的整理状态', async () => {
    let rejectA: ((error: Error) => void) | null = null;
    let resolveB:
      | ((
          value: Awaited<ReturnType<NextChapterDiscussionApi['organizeNextChapterOutline']>>
        ) => void)
      | null = null;
    const api: NextChapterDiscussionApi = {
      ...makeApi().api,
      organizeNextChapterOutline(projectId) {
        if (projectId === 'pA') {
          return new Promise((_resolve, reject) => {
            rejectA = reject;
          });
        }
        return new Promise((resolve) => {
          resolveB = resolve;
        });
      },
    };
    let project = 'pA';
    const chat = useNextChapterDiscussion({
      projectId: () => project,
      targetChapterNo: 4,
      api,
    });
    const runA = chat.organize('整理 A 的大纲');
    assert.equal(chat.organizing.value, true);

    project = 'pB';
    chat.detach();
    const runB = chat.organize('整理 B 的大纲');
    assert.equal(chat.organizing.value, true);

    rejectA?.(new Error('A 项目整理失败'));
    assert.equal(await runA, null);

    assert.equal(chat.error.value, '');
    assert.equal(chat.organizing.value, true);

    resolveB?.({
      outlineText: 'B 项目的大纲',
      goal: '',
      evidenceRefs: [],
    });
    assert.ok(await runB);
    assert.equal(chat.outlineDraft.value, 'B 项目的大纲');
    assert.equal(chat.organizing.value, false);
  });

  it('整理大纲截断时保留草案并提示未完整生成，重试重新整理', async () => {
    let calls = 0;
    const api: NextChapterDiscussionApi = {
      ...makeApi().api,
      async organizeNextChapterOutline() {
        calls += 1;
        return {
          outlineText: calls === 1 ? '半截大纲' : '完整大纲',
          goal: '',
          evidenceRefs: [],
          completed: calls > 1,
        };
      },
    };
    const chat = useNextChapterDiscussion({ projectId: 'p1', targetChapterNo: 4, api });

    await chat.organize('整理成章节大纲');
    assert.equal(chat.outlineDraft.value, '半截大纲');
    assert.equal(chat.editedOutline.value, '半截大纲');
    assert.equal(chat.errorKind.value, 'outline');
    assert.match(chat.error.value, /大纲未完整生成/);
    assert.doesNotMatch(chat.error.value, /正文/);

    await chat.organize('整理成章节大纲');
    assert.equal(calls, 2);
    assert.equal(chat.outlineDraft.value, '完整大纲');
    assert.equal(chat.error.value, '');
  });

  it('重新整理截断时保留手改草案和采纳所需的原目标与来源', async () => {
    const baseApi = makeApi().api;
    const original = await baseApi.organizeNextChapterOutline('p1', {
      question: '周鸣回到河埠',
      targetChapterNo: 4,
    });
    original.personaCards = [{ cardId: 'zhou', status: 'included', chars: 80 }];
    let result = original;
    const api: NextChapterDiscussionApi = {
      ...baseApi,
      async organizeNextChapterOutline() {
        return result;
      },
    };
    const snapshots: NextChapterDiscussionSnapshot[] = [];
    const chat = useNextChapterDiscussion({
      projectId: 'p1',
      targetChapterNo: 4,
      api,
      onSnapshot: (snapshot) => snapshots.push(snapshot),
    });
    await chat.organize('周鸣回到河埠');
    chat.setEditedOutline('周鸣先去找守船人。');
    const saved = snapshots.at(-1)!;

    result = {
      outlineText: '改去祠堂，场景一……',
      goal: '改去祠堂',
      evidenceRefs: [],
      personaCards: [],
      completed: false,
    };
    await chat.organize('改去祠堂');

    assert.equal(chat.editedOutline.value, '周鸣先去找守船人。');
    assert.equal(chat.outlineDraft.value, original.outlineText);
    assert.equal(chat.outlineGoal.value, original.goal);
    assert.deepEqual(chat.evidenceRefs.value, original.evidenceRefs);
    assert.deepEqual(chat.outlinePersonaCards.value, original.personaCards);
    assert.deepEqual(snapshots.at(-1), saved);
    assert.equal(chat.errorKind.value, 'outline');
    assert.match(chat.error.value, /大纲未完整生成.*已保留/);
  });

  it('刷新后保留作者手改的大纲', () => {
    const chat = useNextChapterDiscussion({
      projectId: 'p1',
      targetChapterNo: 4,
      api: makeApi().api,
    });
    chat.hydrate({
      messages: [],
      selectedDirection: '',
      outlineDraft: 'AI 原稿',
      editedOutline: '作者手改',
      evidenceRefs: [],
    });
    assert.equal(chat.editedOutline.value, '作者手改');
  });
});

describe('采纳大纲的本章目标', () => {
  it('整理返回的目标随会话保存，刷新后恢复，切会话后清空', async () => {
    const api: NextChapterDiscussionApi = {
      ...makeApi().api,
      async organizeNextChapterOutline() {
        return { outlineText: '大纲', goal: '让周鸣当众改口', evidenceRefs: [] };
      },
    };
    const snapshots: Array<{ outlineGoal?: string }> = [];
    const chat = useNextChapterDiscussion({
      projectId: 'p1',
      targetChapterNo: 4,
      api,
      onSnapshot: (snapshot) => snapshots.push(snapshot),
    });
    await chat.organize('整理成章节大纲');
    assert.equal(chat.outlineGoal.value, '让周鸣当众改口');
    assert.equal(snapshots[snapshots.length - 1]?.outlineGoal, '让周鸣当众改口');

    const restored = useNextChapterDiscussion({ projectId: 'p1', targetChapterNo: 4, api });
    restored.hydrate({
      messages: [],
      selectedDirection: '先看看蓝铜钥匙',
      outlineDraft: '大纲',
      outlineGoal: '让周鸣当众改口',
      evidenceRefs: [],
    });
    // 采纳时以服务端整理出的目标为准，不回退面板里的旧方向。
    assert.equal(restored.outlineGoal.value, '让周鸣当众改口');
    restored.detach();
    assert.equal(restored.outlineGoal.value, '');
  });

  it('整理失败时保留上一版目标', async () => {
    let shouldFail = false;
    const api: NextChapterDiscussionApi = {
      ...makeApi().api,
      async organizeNextChapterOutline() {
        if (shouldFail) {
          throw new Error('整理失败');
        }
        return { outlineText: '第一版大纲', goal: '第一版目标', evidenceRefs: [] };
      },
    };
    const chat = useNextChapterDiscussion({ projectId: 'p1', targetChapterNo: 4, api });
    await chat.organize('整理成章节大纲');
    assert.equal(chat.outlineGoal.value, '第一版目标');

    shouldFail = true;
    assert.equal(await chat.organize('整理成章节大纲'), null);
    assert.equal(chat.outlineGoal.value, '第一版目标');
  });

  it('旧存档没有目标时保持为空，由采纳侧退回当前话题的最后一问', () => {
    const chat = useNextChapterDiscussion({
      projectId: 'p1',
      targetChapterNo: 4,
      api: makeApi().api,
    });
    chat.hydrate({
      messages: [{ role: 'user', content: '先看看第118章，周鸣为什么改口' }],
      selectedDirection: '先看看蓝铜钥匙',
      outlineDraft: '大纲',
      evidenceRefs: [],
    });
    assert.equal(chat.outlineGoal.value, '');
  });
});

describe('手动勾选角色卡', () => {
  const includedReport = [{ cardId: 'c1', title: '周鸣', status: 'included' as const, chars: 800 }];

  it('两个入口都带当前勾选，清空后不再带入', async () => {
    const streamPayloads: Array<{ personaCardIds?: string[] }> = [];
    const organizePayloads: Array<{ personaCardIds?: string[] }> = [];
    const api: NextChapterDiscussionApi = {
      async streamNextChapterDiscussion(_projectId, payload, callbacks) {
        streamPayloads.push(payload);
        callbacks.onContent?.('回答');
        callbacks.onEnd?.({ traceId: 't', completed: true, personaCards: includedReport });
      },
      async organizeNextChapterOutline(_projectId, payload) {
        organizePayloads.push(payload);
        return { outlineText: '大纲', goal: '', evidenceRefs: [], personaCards: includedReport };
      },
    };
    const chat = useNextChapterDiscussion({ projectId: 'p1', targetChapterNo: 4, api });

    await chat.send('他们接下来会怎么做');
    assert.deepEqual(streamPayloads[0]?.personaCardIds, []);

    chat.setSelectedPersonaCardIds([' c1 ', 'c2', 'c1']);
    await chat.send('再问一次');
    assert.deepEqual(streamPayloads[1]?.personaCardIds, ['c1', 'c2']);

    await chat.organize('整理成章节大纲');
    assert.deepEqual(organizePayloads[0]?.personaCardIds, ['c1', 'c2']);

    chat.setSelectedPersonaCardIds([]);
    await chat.send('清空后再问');
    assert.deepEqual(streamPayloads[2]?.personaCardIds, []);
  });

  it('报告随回复保存，且不进入发给模型的消息历史', async () => {
    const histories: Array<Array<Record<string, unknown>>> = [];
    let round = 0;
    const api: NextChapterDiscussionApi = {
      async streamNextChapterDiscussion(_projectId, payload, callbacks) {
        histories.push((payload.history ?? []) as Array<Record<string, unknown>>);
        round += 1;
        callbacks.onContent?.('回答');
        callbacks.onEnd?.({
          traceId: 't',
          completed: true,
          ...(round === 1 ? { personaCards: includedReport } : {}),
        });
      },
      async organizeNextChapterOutline() {
        return { outlineText: '大纲', goal: '', evidenceRefs: [] };
      },
    };
    const chat = useNextChapterDiscussion({ projectId: 'p1', targetChapterNo: 4, api });

    await chat.send('第一问');
    assert.deepEqual(chat.messages.value[1]?.personaCards, includedReport);

    await chat.send('第二问');
    assert.equal(chat.messages.value[3]?.personaCards, undefined);
    for (const message of histories[1] ?? []) {
      assert.equal('personaCards' in message, false);
    }
  });

  it('整理报告归属本次请求，失败时保留旧草案的来源', async () => {
    let shouldFail = false;
    const api: NextChapterDiscussionApi = {
      ...makeApi().api,
      async organizeNextChapterOutline() {
        if (shouldFail) {
          throw new Error('整理失败');
        }
        return {
          outlineText: '第一版大纲',
          goal: '',
          evidenceRefs: [],
          personaCards: includedReport,
        };
      },
    };
    const chat = useNextChapterDiscussion({ projectId: 'p1', targetChapterNo: 4, api });

    await chat.organize('整理成章节大纲');
    assert.deepEqual(chat.outlinePersonaCards.value, includedReport);

    shouldFail = true;
    assert.equal(await chat.organize('整理成章节大纲'), null);
    assert.equal(chat.outlineDraft.value, '第一版大纲');
    assert.deepEqual(chat.outlinePersonaCards.value, includedReport);
  });

  it('作废的讨论响应不得把报告写入当前会话', async () => {
    let lateEnd:
      | ((event: { traceId: string; completed: boolean; personaCards: unknown[] }) => void)
      | null = null;
    let releaseStream: (() => void) | null = null;
    const api: NextChapterDiscussionApi = {
      async streamNextChapterDiscussion(_projectId, _payload, callbacks) {
        lateEnd = callbacks.onEnd as never;
        await new Promise<void>((resolve) => {
          releaseStream = resolve;
        });
      },
      async organizeNextChapterOutline() {
        return { outlineText: '大纲', goal: '', evidenceRefs: [] };
      },
    };
    let project = 'pA';
    const chat = useNextChapterDiscussion({
      projectId: () => project,
      targetChapterNo: 4,
      api,
    });

    const pendingSend = chat.send('第一问');
    project = 'pB';
    chat.detach();
    lateEnd?.({ traceId: 't', completed: true, personaCards: includedReport });
    releaseStream?.();

    assert.equal(await pendingSend, false);
    assert.equal(chat.messages.value.length, 0);
  });

  it('作废的整理响应不得把报告写入当前会话', async () => {
    let resolveOrganize:
      | ((
          value: Awaited<ReturnType<NextChapterDiscussionApi['organizeNextChapterOutline']>>
        ) => void)
      | null = null;
    const api: NextChapterDiscussionApi = {
      ...makeApi().api,
      organizeNextChapterOutline() {
        return new Promise((resolve) => {
          resolveOrganize = resolve;
        });
      },
    };
    let project = 'pA';
    const chat = useNextChapterDiscussion({
      projectId: () => project,
      targetChapterNo: 4,
      api,
    });

    const pending = chat.organize('整理成章节大纲');
    project = 'pB';
    chat.detach();
    resolveOrganize?.({
      outlineText: 'A 项目的大纲',
      goal: '',
      evidenceRefs: [],
      personaCards: includedReport,
    });

    assert.equal(await pending, null);
    assert.equal(chat.outlineDraft.value, '');
    assert.equal(chat.outlinePersonaCards.value, null);
  });

  it('勾选按会话保存恢复，切换会话后回到空选', () => {
    const snapshots: Array<{ selectedPersonaCardIds?: string[] }> = [];
    const chat = useNextChapterDiscussion({
      projectId: 'p1',
      targetChapterNo: 4,
      api: makeApi().api,
      onSnapshot: (snapshot) => snapshots.push(snapshot),
    });
    chat.setSelectedPersonaCardIds(['c1', 'c2']);
    const saved = snapshots[snapshots.length - 1]?.selectedPersonaCardIds;
    assert.deepEqual(saved, ['c1', 'c2']);

    const restored = useNextChapterDiscussion({
      projectId: 'p1',
      targetChapterNo: 4,
      api: makeApi().api,
    });
    restored.hydrate({
      messages: [],
      selectedDirection: '',
      selectedPersonaCardIds: saved,
      outlineDraft: '',
      evidenceRefs: [],
    });
    assert.deepEqual([...restored.selectedPersonaCardIds.value], ['c1', 'c2']);

    restored.detach();
    assert.deepEqual([...restored.selectedPersonaCardIds.value], []);
  });
});
