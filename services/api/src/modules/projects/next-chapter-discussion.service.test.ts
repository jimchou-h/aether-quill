import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  chapterOutlineFingerprint,
  chapterSummaryFingerprint,
  type DiscussionEvidenceRef,
} from '@aether-quill/config';
import {
  NextChapterDiscussionService,
  resolveDiscussionTopicChain,
  resolveNextChapterNo,
  shouldReusePreviousTopic,
  type NextChapterDiscussionGateway,
  type NextChapterDiscussionProjectsPort,
} from './next-chapter-discussion.service';
import { assembleNextChapterDiscussionPrompt } from './next-chapter-discussion.prompt.util';

const SUMMARY_12 = [
  '情节：沈砚在旧仓库找到蓝铜钥匙，却没能打开铜门。',
  '人物：沈砚（受伤）；阿蘅（沉默）。',
  '未收线：蓝铜钥匙只能在水落时开启；门后刻痕尚未破译。',
].join('\n');
const SUMMARY_119 = [
  '情节：沈砚与阿蘅回到客栈，决定前往河埠。',
  '人物：沈砚（恢复）；阿蘅（同行）。',
  '未收线：河埠的船票仍无人认领。',
].join('\n');

function chapter(chapterNo: number, summary: string, content: string) {
  return { chapterNo, title: `第${chapterNo}章`, summary, content };
}

function makePorts(overrides: Partial<NextChapterDiscussionProjectsPort> = {}) {
  const captured: { adopted?: { chapterNo: number; payload: unknown } } = {};
  const port: NextChapterDiscussionProjectsPort = {
    checkAccess: () => undefined,
    getChapters: () => [
      chapter(1, SUMMARY_12, '第一章正文'),
      chapter(3, SUMMARY_119, '第三章正文'),
    ],
    getOutlineSummary: () => '全书规划：卷尾才揭晓铜门秘密',
    getChapterSummaryMemoryCount: () => 3,
    resolveProjectSystemPromptText: () => '项目主提示词',
    getRagOrchestratorUrl: () => 'http://orchestrator.test',
    adoptDiscussionOutline: (projectId, chapterNo, payload) => {
      captured.adopted = { chapterNo, payload };
      return true;
    },
    ...overrides,
  };
  return { port, captured };
}

function makeGateway() {
  const captured: Array<{
    prompt: string;
    context: Record<string, unknown>;
    templateKey: string;
    maxTokens?: number;
  }> = [];
  // 模拟编排器：模型调用成功结束后才在结果里回传角色卡报告。
  const confirmedReport = (context: Record<string, unknown>) => {
    const report = context.discussionPersonaCardReport;
    return Array.isArray(report) ? { personaCards: report as never } : {};
  };
  const gateway: NextChapterDiscussionGateway = {
    async generateText(input) {
      captured.push({
        prompt: input.prompt,
        context: input.context,
        templateKey: input.templateKey,
        maxTokens: input.maxTokens,
      });
      return {
        ok: true,
        text: '本章目标：回到河埠。\n关键场景：铜门夜探。',
        traceId: 'trace-1',
        ...confirmedReport(input.context),
      };
    },
    async streamGeneration(input) {
      captured.push({
        prompt: input.prompt,
        context: input.context,
        templateKey: input.templateKey,
      });
      input.callbacks.onContent?.('第二个方向更稳，但揭晓留到下一章。');
      return {
        ok: true,
        text: '第二个方向更稳，但揭晓留到下一章。',
        traceId: 'trace-2',
        completed: true,
        ...confirmedReport(input.context),
      };
    },
  };
  return { gateway, captured };
}

function fakeSse() {
  const events: Array<Record<string, unknown>> = [];
  return {
    events,
    sse: {
      writeEvent: (event: Record<string, unknown>) => events.push(event) > 0,
      isAborted: () => false,
      abortSignal: new AbortController().signal,
    },
  };
}

describe('目标章', () => {
  it('空书从第一章开始，稀疏章号取最大已保存章号加一', () => {
    assert.equal(resolveNextChapterNo([]), 1);
    assert.equal(resolveNextChapterNo([{ chapterNo: 1 }, { chapterNo: 3 }, { chapterNo: 5 }]), 6);
  });

  it('未保存的工作台材料不改变目标章', () => {
    const { port } = makePorts();
    const service = new NextChapterDiscussionService(port, makeGateway().gateway);
    assert.equal(service.getDiscussionTarget('p1', 'u1').targetChapterNo, 4);
  });

  it('目标过期与无权访问在建流前被拒绝', async () => {
    const { port } = makePorts({
      checkAccess: () => {
        throw new Error('FORBIDDEN');
      },
    });
    const service = new NextChapterDiscussionService(port, makeGateway().gateway);
    assert.throws(() => service.getDiscussionTarget('p1', 'u1'), /FORBIDDEN/);
    assert.throws(
      () =>
        service.validate({ projectId: 'p1', userId: 'u1', question: '继续', targetChapterNo: 5 }),
      /FORBIDDEN/
    );
  });
});

describe('讨论材料', () => {
  it('把第119章结尾与第12章伏笔一起送入实际 Prompt', async () => {
    const { port } = makePorts({
      getChapters: () => [
        chapter(12, SUMMARY_12, '旧仓库正文'),
        chapter(119, SUMMARY_119, '客栈正文结尾：河埠的雾起了。'),
      ],
    });
    const { gateway, captured } = makeGateway();
    const service = new NextChapterDiscussionService(port, gateway);
    const { sse } = fakeSse();
    await service.streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '蓝铜钥匙为什么打不开门？',
      targetChapterNo: 120,
      history: [{ role: 'user', content: '我们选第二个方向' }],
      selectedDirection: '第二个方向：让蓝铜钥匙在落潮时开启',
      sse,
    });
    const prompt = captured[0]!.prompt;
    assert.match(prompt, /【上一章结尾·已写事实】[\s\S]*河埠的雾起了/);
    assert.match(prompt, /【历史线索·已写事实】[\s\S]*第12章/);
    assert.match(prompt, /蓝铜钥匙只能在水落时开启/);
    assert.match(prompt, /【全书规划】/);
    assert.match(prompt, /【已选方向】[\s\S]*第二个方向/);
    assert.equal(captured[0]!.templateKey, 'next_chapter_discussion');
    assert.deepEqual(
      (captured[0]!.context.discussionEvidence as { recalledChapterNos: number[] })
        .recalledChapterNos,
      [12]
    );
  });

  it('未完成的回复在历史中被标记，服务端再做一轮长度裁剪', () => {
    const prompt = assembleNextChapterDiscussionPrompt({
      question: '继续',
      targetChapterNo: 4,
      history: [
        { role: 'assistant', content: '半截回复', incomplete: true },
        { role: 'user', content: 'x'.repeat(20_000) },
      ],
    });
    assert.match(prompt, /助手（未完成）：半截回复/);
    assert.ok(prompt.length < 15_000);
  });

  it('追问不带线索词时沿用相关近期消息召回，换话题后不再带入', async () => {
    const { port } = makePorts({
      getChapters: () => [
        chapter(12, SUMMARY_12, '旧仓库正文'),
        chapter(119, SUMMARY_119, '客栈正文'),
      ],
    });
    const { gateway, captured } = makeGateway();
    const service = new NextChapterDiscussionService(port, gateway);
    const history = [
      { role: 'user' as const, content: '蓝铜钥匙为什么打不开门？' },
      { role: 'assistant' as const, content: '第12章留下了钥匙的线索。' },
    ];
    const { sse } = fakeSse();
    await service.streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '那上一次为什么没打开',
      targetChapterNo: 120,
      history,
      sse,
    });
    assert.match(captured[0]!.prompt, /第12章/);

    const { captured: switched } = makeGateway();
    const service2 = new NextChapterDiscussionService(port, {
      ...gateway,
      async streamGeneration(input) {
        switched.push({
          prompt: input.prompt,
          context: input.context,
          templateKey: input.templateKey,
        });
        return { ok: true, text: '动机讨论', traceId: 't3', completed: true };
      },
    });
    await service2.streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '阿蘅这次为何沉默',
      targetChapterNo: 120,
      history,
      sse: fakeSse().sse,
    });
    assert.doesNotMatch(switched[0]!.prompt, /蓝铜钥匙只能在水落时开启/);
  });

  it('围绕钥匙追问时把上一轮话题并入材料，请求仍发往已确认目标章', async () => {
    const KEY_SUMMARY = [
      '情节：沈砚在仓底收好钥匙。',
      '人物：沈砚。',
      '未收线：蓝铜钥匙会在落潮时开启。',
    ].join('\n');
    const { port } = makePorts({
      getChapters: () => [
        chapter(12, KEY_SUMMARY, '仓底正文'),
        chapter(119, SUMMARY_119, '客栈正文'),
      ],
      // 本轮问题单独检索没有命中，必须靠上一轮话题补足钥匙依据。
      retrieveDiscussionEntryHits: async (_projectId, query) =>
        query.includes('蓝铜') || query.includes('钥匙')
          ? [
              {
                chapterNo: 12,
                kind: 'open_thread' as const,
                field: 'openThreads' as const,
                text: '蓝铜钥匙会在落潮时开启',
                fingerprint: chapterSummaryFingerprint(KEY_SUMMARY),
                score: 0.85,
              },
            ]
          : [],
    });
    const { gateway, captured } = makeGateway();
    const service = new NextChapterDiscussionService(port, gateway);
    await service.streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '那上一次为什么没打开',
      targetChapterNo: 120,
      history: [{ role: 'user', content: '我想让蓝铜钥匙派上用场' }],
      sse: fakeSse().sse,
    });

    const prompt = captured[0]!.prompt;
    // 请求确实发到了服务端确认的目标章。
    assert.match(prompt, /【目标章】第 120 章/);
    // 模型实际收到了第 12 章的钥匙依据。
    assert.match(prompt, /【历史线索·已写事实】[\s\S]*第12章[\s\S]*蓝铜钥匙/);
    assert.deepEqual(
      (captured[0]!.context.discussionEvidence as { recalledChapterNos: number[] })
        .recalledChapterNos,
      [12]
    );
  });

  it('追问遇干扰命中时，合并话题仍把原对象依据送进本轮材料', async () => {
    const KEY_SUMMARY = [
      '情节：沈砚在仓底收好钥匙。',
      '人物：沈砚。',
      '未收线：蓝铜钥匙会在落潮时开启。',
    ].join('\n');
    const DOOR_SUMMARY = [
      '情节：有人打开了客栈木门。',
      '人物：阿蘅。',
      '未收线：木门仍未上闩。',
    ].join('\n');
    const { port } = makePorts({
      getChapters: () => [
        chapter(12, KEY_SUMMARY, '仓底正文'),
        chapter(16, DOOR_SUMMARY, '客栈正文'),
        chapter(119, SUMMARY_119, '回程正文'),
      ],
      // 单独检索「没打开」只会命中第 16 章；合并上一轮话题后必须带回第 12 章钥匙。
      retrieveDiscussionEntryHits: async (_projectId, query) => {
        const hits: Array<Record<string, unknown>> = [];
        if (query.includes('打开') || query.includes('没打')) {
          hits.push({
            chapterNo: 16,
            kind: 'open_thread',
            field: 'openThreads',
            text: '木门仍未上闩',
            fingerprint: chapterSummaryFingerprint(DOOR_SUMMARY),
            score: 0.92,
          });
        }
        if (query.includes('蓝铜') || query.includes('钥匙')) {
          hits.push({
            chapterNo: 12,
            kind: 'open_thread',
            field: 'openThreads',
            text: '蓝铜钥匙会在落潮时开启',
            fingerprint: chapterSummaryFingerprint(KEY_SUMMARY),
            score: 0.8,
          });
        }
        return hits as never;
      },
    });
    const { gateway, captured } = makeGateway();
    await new NextChapterDiscussionService(port, gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '那上一次为什么没打开',
      targetChapterNo: 120,
      history: [{ role: 'user', content: '我想让蓝铜钥匙派上用场' }],
      sse: fakeSse().sse,
    });
    const prompt = captured[0]!.prompt;
    assert.match(prompt, /【历史线索·已写事实】[\s\S]*第12章[\s\S]*蓝铜钥匙/);
    assert.match(prompt, /第16章/);
  });

  it('明确换话题时，普通措辞重合不得把旧对象带回最终 Prompt', async () => {
    const KEY_SUMMARY = [
      '情节：沈砚在仓底收好钥匙。',
      '人物：沈砚。',
      '未收线：蓝铜钥匙会在落潮时开启。',
    ].join('\n');
    const ZHOU_SUMMARY = [
      '情节：周鸣在祠堂改口，承认自己撒了谎。',
      '人物：周鸣（动摇）。',
      '未收线：周鸣改口的真实原因未明。',
    ].join('\n');
    const { port } = makePorts({
      getChapters: () => [
        chapter(12, KEY_SUMMARY, '仓底正文'),
        chapter(16, ZHOU_SUMMARY, '祠堂正文'),
        chapter(119, SUMMARY_119, '回程正文'),
      ],
      retrieveDiscussionEntryHits: async (_projectId, query) => {
        const hits: Array<Record<string, unknown>> = [];
        if (query.includes('蓝铜') || query.includes('钥匙')) {
          hits.push({
            chapterNo: 12,
            kind: 'open_thread',
            field: 'openThreads',
            text: '蓝铜钥匙会在落潮时开启',
            fingerprint: chapterSummaryFingerprint(KEY_SUMMARY),
            score: 0.9,
          });
        }
        if (query.includes('周鸣')) {
          hits.push({
            chapterNo: 16,
            kind: 'open_thread',
            field: 'openThreads',
            text: '周鸣改口的真实原因未明',
            fingerprint: chapterSummaryFingerprint(ZHOU_SUMMARY),
            score: 0.85,
          });
        }
        return hits as never;
      },
    });
    const { gateway, captured } = makeGateway();
    await new NextChapterDiscussionService(port, gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '先看看周鸣为什么改口',
      targetChapterNo: 120,
      history: [{ role: 'user', content: '先看看蓝铜钥匙' }],
      sse: fakeSse().sse,
    });
    const prompt = captured[0]!.prompt;
    // 上一轮问题仍作为对话历史出现，但不能再作为历史资料/近期摘要进入本轮取证。
    assert.doesNotMatch(prompt, /【近期章节摘要·已写事实】[\s\S]*蓝铜钥匙/);
    assert.doesNotMatch(prompt, /【历史线索·已写事实】[\s\S]*蓝铜钥匙/);
    assert.match(prompt, /第16章[\s\S]*周鸣改口/);
  });

  it('换话题后，已选方向也不得按普通措辞把旧线索带回 Prompt', async () => {
    const KEY_SUMMARY = [
      '情节：沈砚在仓底收好钥匙。',
      '人物：沈砚。',
      '未收线：蓝铜钥匙会在落潮时开启。',
    ].join('\n');
    const ZHOU_SUMMARY = [
      '情节：周鸣在祠堂改口，承认自己撒了谎。',
      '人物：周鸣（动摇）。',
      '未收线：周鸣改口的真实原因未明。',
    ].join('\n');
    const { port } = makePorts({
      getChapters: () => [
        chapter(117, KEY_SUMMARY, '仓底正文'),
        chapter(118, ZHOU_SUMMARY, '祠堂正文'),
        chapter(119, SUMMARY_119, '回程正文'),
      ],
      retrieveDiscussionEntryHits: async (_projectId, query) => {
        const hits: Array<Record<string, unknown>> = [];
        if (query.includes('蓝铜') || query.includes('钥匙')) {
          hits.push({
            chapterNo: 117,
            kind: 'open_thread',
            field: 'openThreads',
            text: '蓝铜钥匙会在落潮时开启',
            fingerprint: chapterSummaryFingerprint(KEY_SUMMARY),
            score: 0.9,
          });
        }
        if (query.includes('周鸣')) {
          hits.push({
            chapterNo: 118,
            kind: 'open_thread',
            field: 'openThreads',
            text: '周鸣改口的真实原因未明',
            fingerprint: chapterSummaryFingerprint(ZHOU_SUMMARY),
            score: 0.85,
          });
        }
        return hits as never;
      },
    });
    const { gateway, captured } = makeGateway();
    await new NextChapterDiscussionService(port, gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '先看看第118章，周鸣为什么改口',
      selectedDirection: '先看看蓝铜钥匙',
      targetChapterNo: 120,
      history: [{ role: 'user', content: '先看看蓝铜钥匙' }],
      sse: fakeSse().sse,
    });
    const prompt = captured[0]!.prompt;
    assert.doesNotMatch(prompt, /【近期章节摘要·已写事实】[\s\S]*蓝铜钥匙/);
    assert.doesNotMatch(prompt, /【历史线索·已写事实】[\s\S]*蓝铜钥匙/);
    assert.doesNotMatch(prompt, /【作者点名的前文·已写事实】[\s\S]*蓝铜钥匙/);
    assert.match(prompt, /第118章[\s\S]*周鸣改口/);
  });

  it('换话题后，旧方向不得再作为当前指示进入讨论与整理大纲 Prompt', async () => {
    const KEY_SUMMARY = [
      '情节：沈砚在仓底收好钥匙。',
      '人物：沈砚。',
      '未收线：蓝铜钥匙会在落潮时开启。',
    ].join('\n');
    const ZHOU_SUMMARY = [
      '情节：周鸣在祠堂改口，承认自己撒了谎。',
      '人物：周鸣（动摇）。',
      '未收线：周鸣改口的真实原因未明。',
    ].join('\n');
    const { port } = makePorts({
      getChapters: () => [
        chapter(117, KEY_SUMMARY, '仓底正文'),
        chapter(118, ZHOU_SUMMARY, '祠堂正文'),
        chapter(119, SUMMARY_119, '回程正文'),
      ],
      retrieveDiscussionEntryHits: async (_projectId, query) => {
        const hits: Array<Record<string, unknown>> = [];
        if (query.includes('蓝铜') || query.includes('钥匙')) {
          hits.push({
            chapterNo: 117,
            kind: 'open_thread',
            field: 'openThreads',
            text: '蓝铜钥匙会在落潮时开启',
            fingerprint: chapterSummaryFingerprint(KEY_SUMMARY),
            score: 0.9,
          });
        }
        if (query.includes('周鸣')) {
          hits.push({
            chapterNo: 118,
            kind: 'open_thread',
            field: 'openThreads',
            text: '周鸣改口的真实原因未明',
            fingerprint: chapterSummaryFingerprint(ZHOU_SUMMARY),
            score: 0.85,
          });
        }
        return hits as never;
      },
    });
    const history = [{ role: 'user' as const, content: '先看看蓝铜钥匙' }];

    const discussion = makeGateway();
    await new NextChapterDiscussionService(port, discussion.gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '先看看第118章，周鸣为什么改口',
      selectedDirection: '先看看蓝铜钥匙',
      targetChapterNo: 120,
      history,
      sse: fakeSse().sse,
    });
    assert.doesNotMatch(discussion.captured[0]!.prompt, /【已选方向】/);

    const organize = makeGateway();
    const result = await new NextChapterDiscussionService(port, organize.gateway).organizeOutline({
      projectId: 'p1',
      userId: 'u1',
      question: '先看看第118章，周鸣为什么改口',
      selectedDirection: '先看看蓝铜钥匙',
      targetChapterNo: 120,
      history,
    });
    assert.doesNotMatch(organize.captured[0]!.prompt, /【选中方向】/);
    // 整理出的章节目标同样不得沿用已被判定无关的旧方向。
    assert.doesNotMatch(result.goal, /蓝铜钥匙/);
  });

  it('方向与本轮话题相关时仍作为当前指示进入 Prompt', async () => {
    const { port } = makePorts();
    const { gateway, captured } = makeGateway();
    await new NextChapterDiscussionService(port, gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '按蓝铜钥匙这个方向，周鸣会怎么反应',
      selectedDirection: '让蓝铜钥匙在落潮时开启',
      targetChapterNo: 4,
      history: [{ role: 'user', content: '我们选第二个方向' }],
      sse: fakeSse().sse,
    });
    assert.match(captured[0]!.prompt, /【已选方向】[\s\S]*蓝铜钥匙/);
  });

  it('过期旧章先过滤再按章计数，不挤掉有效候选', async () => {
    const KEY_SUMMARY = [
      '情节：沈砚在仓底收好钥匙。',
      '人物：沈砚。',
      '未收线：蓝铜钥匙会在落潮时开启。',
    ].join('\n');
    const NEEDLE_SUMMARY = [
      '情节：阿蘅在渡口拾到蓝铜针。',
      '人物：阿蘅。',
      '未收线：蓝铜针的来历未明。',
    ].join('\n');
    const { port } = makePorts({
      getChapters: () => [
        {
          ...chapter(12, KEY_SUMMARY, '沈砚只看到门后刻痕。'),
          contentHash: 'body-v2',
          summaryContentVersion: 'body-v1',
        },
        chapter(16, NEEDLE_SUMMARY, '渡口正文'),
        chapter(119, SUMMARY_119, '回程正文'),
      ],
      getChapterSummaryMemoryCount: () => 1,
      retrieveDiscussionEntryHits: async () => [
        {
          chapterNo: 12,
          kind: 'open_thread' as const,
          field: 'openThreads' as const,
          text: '蓝铜钥匙会在落潮时开启',
          fingerprint: chapterSummaryFingerprint(KEY_SUMMARY),
          score: 0.95,
        },
        {
          chapterNo: 16,
          kind: 'open_thread' as const,
          field: 'openThreads' as const,
          text: '蓝铜针的来历未明',
          fingerprint: chapterSummaryFingerprint(NEEDLE_SUMMARY),
          score: 0.8,
        },
      ],
    });
    const { gateway, captured } = makeGateway();
    await new NextChapterDiscussionService(port, gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '蓝铜的东西都去哪了',
      targetChapterNo: 120,
      sse: fakeSse().sse,
    });
    const prompt = captured[0]!.prompt;
    assert.doesNotMatch(prompt, /蓝铜钥匙会在落潮时开启/);
    assert.match(prompt, /第16章[\s\S]*蓝铜针/);
    assert.doesNotMatch(prompt, /【历史线索·已写事实】[\s\S]*第12章/);
  });

  it('只有指代式追问才沿用上一话题，点名新话题或章号不回带旧线索', () => {
    const previousUserTurns = ['蓝铜钥匙为什么打不开门？'];
    assert.equal(
      shouldReusePreviousTopic({ question: '那上一次为什么没打开', previousUserTurns }),
      true
    );
    assert.equal(shouldReusePreviousTopic({ question: '它后来怎么了', previousUserTurns }), true);
    assert.equal(
      shouldReusePreviousTopic({
        question: '那上一次为什么没打开',
        previousUserTurns: ['我想让蓝铜钥匙派上用场'],
      }),
      true
    );
    assert.equal(
      shouldReusePreviousTopic({ question: '阿蘅这次为何沉默', previousUserTurns }),
      false
    );
    assert.equal(
      shouldReusePreviousTopic({ question: '玉簪的下落如何', previousUserTurns }),
      false
    );
    assert.equal(
      shouldReusePreviousTopic({ question: '回到第12章看看', previousUserTurns }),
      false
    );
    assert.equal(shouldReusePreviousTopic({ question: '那么玉簪呢', previousUserTurns }), false);
    assert.equal(shouldReusePreviousTopic({ question: '其他的呢', previousUserTurns }), false);
    assert.equal(
      shouldReusePreviousTopic({ question: '上次提到的玉簪呢', previousUserTurns }),
      false
    );
    assert.equal(
      shouldReusePreviousTopic({ question: '上面提到的玉簪呢', previousUserTurns }),
      false
    );
    assert.equal(
      shouldReusePreviousTopic({ question: '洞口上面写了什么', previousUserTurns }),
      false
    );
    assert.equal(
      shouldReusePreviousTopic({ question: '后来玉簪去哪了', previousUserTurns }),
      false
    );
    // 姓名共用单字不构成本轮新对象，也不能反过来当成同一话题。
    assert.equal(
      shouldReusePreviousTopic({
        question: '上次提到的周家仓房呢',
        previousUserTurns: ['周鸣为什么改口'],
      }),
      false
    );
    for (const question of [
      '那上次说的地契呢',
      '上次说的后院呢',
      '上次的中庭呢',
      '那上一次船上的人为什么没反应',
    ]) {
      assert.equal(shouldReusePreviousTopic({ question, previousUserTurns }), false, question);
    }
    assert.equal(
      shouldReusePreviousTopic({ question: '它后来怎么了', previousUserTurns: [] }),
      false
    );
  });

  it('切换话题后本轮无命中时不再用上一轮问题把旧线索带回来', async () => {
    const { port } = makePorts({
      getChapters: () => [
        chapter(12, SUMMARY_12, '旧仓库正文'),
        chapter(119, SUMMARY_119, '客栈正文'),
      ],
      retrieveDiscussionEntryHits: async (_projectId, query) =>
        query.includes('钥匙')
          ? [
              {
                chapterNo: 12,
                kind: 'open_thread' as const,
                field: 'openThreads' as const,
                text: '蓝铜钥匙只能在水落时开启',
                fingerprint: chapterSummaryFingerprint(SUMMARY_12),
                score: 0.8,
              },
            ]
          : [],
    });
    const { gateway, captured } = makeGateway();
    const service = new NextChapterDiscussionService(port, gateway);
    await service.streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '玉簪的下落如何',
      targetChapterNo: 120,
      history: [{ role: 'user', content: '蓝铜钥匙为什么打不开门？' }],
      sse: fakeSse().sse,
    });

    assert.doesNotMatch(captured[0]!.prompt, /【历史线索·已写事实】/);
    assert.deepEqual(
      (captured[0]!.context.discussionEvidence as { recalledChapterNos: number[] })
        .recalledChapterNos,
      []
    );
  });

  it('正文改过而摘要未重算的章不再把旧伏笔带进讨论材料', async () => {
    const { port } = makePorts({
      getChapters: () => [
        {
          ...chapter(12, SUMMARY_12, '沈砚再次推门，门后的刻痕尚未破译。'),
          contentHash: 'content-v2',
          updatedAt: '2026-12-02T00:00:00.000Z',
        },
        chapter(119, SUMMARY_119, '客栈正文'),
      ],
      getWorkbenchDiscussionState: () => ({
        discussionEvidenceRefs: [
          {
            chapterNo: 12,
            field: 'openThreads',
            kind: 'open_thread',
            fingerprint: chapterSummaryFingerprint(SUMMARY_12),
            hits: ['蓝铜钥匙只能在水落时开启'],
            contentVersion: 'content-v1',
          },
        ],
      }),
      retrieveDiscussionEntryHits: async () => [
        {
          chapterNo: 12,
          kind: 'open_thread' as const,
          field: 'openThreads' as const,
          text: '蓝铜钥匙只能在水落时开启',
          fingerprint: chapterSummaryFingerprint(SUMMARY_12),
          score: 0.8,
        },
      ],
    });
    const { gateway, captured } = makeGateway();
    const service = new NextChapterDiscussionService(port, gateway);
    await service.streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '沈砚现在在哪里',
      targetChapterNo: 120,
      sse: fakeSse().sse,
    });

    assert.doesNotMatch(captured[0]!.prompt, /蓝铜钥匙/);
    assert.deepEqual(
      (captured[0]!.context.discussionEvidence as { recalledChapterNos: number[] })
        .recalledChapterNos,
      []
    );
  });

  it('语义记忆章节数设为0时跳过自动召回，但点名章号仍可读', async () => {
    const { port } = makePorts({
      getChapters: () => [
        chapter(12, SUMMARY_12, '旧仓库正文'),
        chapter(119, SUMMARY_119, '客栈正文'),
      ],
      getChapterSummaryMemoryCount: () => 0,
      retrieveDiscussionEntryHits: () => {
        throw new Error('memoryCount=0 不应发起向量查询');
      },
    });
    const { gateway, captured } = makeGateway();
    const service = new NextChapterDiscussionService(port, gateway);
    const { sse } = fakeSse();
    await service.streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '回到第12章看看',
      targetChapterNo: 120,
      sse,
    });
    assert.match(captured[0]!.prompt, /【作者点名的前文·已写事实】[\s\S]*第12章/);
    assert.deepEqual(
      (captured[0]!.context.discussionEvidence as { selectedCount: number }).selectedCount,
      0
    );
  });
});

describe('整理与采纳', () => {
  it('整理大纲时生成有界来源引用并带上已确认文风指南', async () => {
    const { port } = makePorts({
      getChapters: () => [
        chapter(12, SUMMARY_12, '旧仓库正文'),
        chapter(119, SUMMARY_119, '客栈正文'),
      ],
      getWritingStyleGuide: () => ({
        version: 3,
        updatedAt: null,
        entries: [
          {
            id: 'g1',
            text: '短句推进，少用形容词',
            scope: 'book',
            source: 'manual',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
    });
    const { gateway, captured } = makeGateway();
    const service = new NextChapterDiscussionService(port, gateway);
    const result = await service.organizeOutline({
      projectId: 'p1',
      userId: 'u1',
      question: '整理成章节大纲，用蓝铜钥匙',
      targetChapterNo: 120,
    });
    assert.match(result.outlineText, /本章目标/);
    assert.ok(result.evidenceRefs.length > 0);
    assert.equal(result.evidenceRefs[0]!.chapterNo, 12);
    assert.match(result.evidenceRefs[0]!.fingerprint, /^[0-9a-f]{16}$/);
    assert.match(captured[0]!.prompt, /短句推进，少用形容词/);
  });

  it('追问省略话题实体时沿用前文召回旧章', async () => {
    const { port } = makePorts();
    const { gateway, captured } = makeGateway();
    const service = new NextChapterDiscussionService(port, gateway);
    await service.organizeOutline({
      projectId: 'p1',
      userId: 'u1',
      question: '它后来怎么了',
      targetChapterNo: 4,
      history: [{ role: 'user', content: '蓝铜钥匙为什么打不开' }],
    });
    assert.match(captured[0]!.prompt, /【相关前文依据】/);
    assert.match(captured[0]!.prompt, /蓝铜钥匙/);
  });

  it('点名近期章节时情节只进入材料一次', async () => {
    const summary119 = [
      '情节：沈砚与阿蘅回到客栈，决定前往河埠。',
      '人物：沈砚（恢复）；阿蘅（同行）。',
      '未收线：河埠的船票仍无人认领。',
    ].join('\n');
    const { port } = makePorts({
      getChapters: () => [
        chapter(117, '情节：雨夜赶路。\n人物：沈砚。\n未收线：无', '第一百一十七章正文'),
        chapter(118, '情节：客栈落脚。\n人物：阿蘅。\n未收线：无', '第一百一十八章正文'),
        chapter(119, summary119, '第一百一十九章正文'),
      ],
    });
    const { gateway, captured } = makeGateway();
    const service = new NextChapterDiscussionService(port, gateway);
    await service.organizeOutline({
      projectId: 'p1',
      userId: 'u1',
      question: '第119章结尾停在哪儿',
      targetChapterNo: 120,
    });
    const occurrences = (captured[0]!.prompt.match(/船票仍无人认领/gu) ?? []).length;
    assert.equal(occurrences, 1);
  });

  it('整理大纲使用统一的输出预算', async () => {
    const { port } = makePorts();
    const { gateway, captured } = makeGateway();
    const service = new NextChapterDiscussionService(port, gateway);
    await service.organizeOutline({
      projectId: 'p1',
      userId: 'u1',
      question: '整理成章节大纲',
      targetChapterNo: 4,
    });
    assert.equal(captured[0]!.maxTokens, 2048);
  });

  it('输出预算截断时保留已有草案并标记未完整', async () => {
    const { port } = makePorts();
    const gateway: NextChapterDiscussionGateway = {
      async generateText() {
        return {
          ok: true,
          text: '本章目标：回到河埠。\n关键场景：铜门',
          traceId: 'trace-cut',
          completed: true,
          finishReason: 'length',
        };
      },
      async streamGeneration() {
        throw new Error('unused');
      },
    };
    const service = new NextChapterDiscussionService(port, gateway);
    const result = await service.organizeOutline({
      projectId: 'p1',
      userId: 'u1',
      question: '整理成章节大纲',
      targetChapterNo: 4,
    });
    assert.equal(result.completed, false);
    assert.match(result.outlineText, /关键场景：铜门/);
  });

  it('服务端已有工作台草稿时返回可区分的覆盖冲突', async () => {
    const { port } = makePorts({
      adoptDiscussionOutline: () => 'draft_conflict',
    });
    const service = new NextChapterDiscussionService(port, makeGateway().gateway);
    await assert.rejects(
      service.adoptOutline({
        projectId: 'p1',
        userId: 'u1',
        targetChapterNo: 4,
        outlineText: '本章目标：回到河埠。',
        goal: '用钥匙',
        evidenceRefs: [],
      }),
      (error: unknown) => {
        const response = (error as { response?: { error?: string } }).response;
        return response?.error === 'WORKBENCH_DRAFT_CONFLICT';
      }
    );
  });

  it('采纳后写入工作台待确认状态，目标失效时保留草案', async () => {
    const { port, captured } = makePorts();
    const service = new NextChapterDiscussionService(port, makeGateway().gateway);
    const refs: DiscussionEvidenceRef[] = [
      {
        chapterNo: 1,
        field: 'openThreads',
        kind: 'open_thread',
        fingerprint: chapterSummaryFingerprint(SUMMARY_12),
        hits: ['蓝铜钥匙'],
      },
    ];
    const outlineText = '本章目标：用蓝铜钥匙回到河埠。';
    const adopted = await service.adoptOutline({
      projectId: 'p1',
      userId: 'u1',
      targetChapterNo: 4,
      outlineText,
      goal: '用钥匙',
      evidenceRefs: refs,
    });
    assert.equal(adopted.targetChapterNo, 4);
    assert.equal(captured.adopted?.chapterNo, 4);
    const adoptedRefs = (captured.adopted?.payload as { evidenceRefs: DiscussionEvidenceRef[] })
      .evidenceRefs;
    assert.equal(adoptedRefs.length, 1);
    assert.equal(adoptedRefs[0]?.outlineDigest, chapterOutlineFingerprint(outlineText));
    await assert.rejects(
      service.adoptOutline({
        projectId: 'p1',
        userId: 'u1',
        targetChapterNo: 5,
        outlineText: '本章目标：另开新章。',
        goal: '',
        evidenceRefs: [],
      }),
      /已不是下一待写章/
    );
  });

  it('采纳阶段不做大纲相关性裁剪，交由生成前统一复核', async () => {
    const { port, captured } = makePorts({
      retrieveDiscussionEntryHits: async (_projectId, query) =>
        query.includes('钥匙') || query.includes('落潮')
          ? [
              {
                chapterNo: 1,
                kind: 'open_thread' as const,
                field: 'openThreads' as const,
                text: '蓝铜钥匙只能在水落时开启',
                fingerprint: chapterSummaryFingerprint(SUMMARY_12),
                score: 0.8,
              },
            ]
          : [],
    });
    const service = new NextChapterDiscussionService(port, makeGateway().gateway);
    const baseRef: DiscussionEvidenceRef = {
      chapterNo: 1,
      field: 'openThreads',
      kind: 'open_thread',
      fingerprint: chapterSummaryFingerprint(SUMMARY_12),
      hits: ['蓝铜钥匙只能在水落时开启'],
      semantic: true,
    };
    await service.adoptOutline({
      projectId: 'p1',
      userId: 'u1',
      targetChapterNo: 4,
      outlineText: '本章目标：用落潮后的机关开门。',
      goal: '',
      evidenceRefs: [baseRef],
    });
    assert.equal(
      (captured.adopted?.payload as { evidenceRefs: DiscussionEvidenceRef[] }).evidenceRefs.length,
      1
    );

    await service.adoptOutline({
      projectId: 'p1',
      userId: 'u1',
      targetChapterNo: 4,
      outlineText: '本章目标：阿蘅在客栈安慰孩子。',
      goal: '',
      evidenceRefs: [baseRef],
    });
    assert.equal(
      (captured.adopted?.payload as { evidenceRefs: DiscussionEvidenceRef[] }).evidenceRefs.length,
      1
    );
  });

  it('采纳时 Date 章节时间与 ISO 引用版本按同一值比较', async () => {
    const iso = '2026-01-01T00:00:00.000Z';
    const ports = makePorts({
      getChapters: () => [
        {
          ...chapter(1, SUMMARY_12, '第一章正文'),
          updatedAt: new Date(iso),
        },
        chapter(3, SUMMARY_119, '第三章正文'),
      ],
    });
    const service = new NextChapterDiscussionService(ports.port, makeGateway().gateway);
    await service.adoptOutline({
      projectId: 'p1',
      userId: 'u1',
      targetChapterNo: 4,
      outlineText: '本章目标：用落潮后的机关开门。',
      goal: '',
      evidenceRefs: [
        {
          chapterNo: 1,
          field: 'openThreads',
          kind: 'open_thread',
          fingerprint: chapterSummaryFingerprint(SUMMARY_12),
          hits: ['蓝铜钥匙只能在水落时开启'],
          contentVersion: iso,
        },
      ],
    });
    assert.equal(
      (ports.captured.adopted?.payload as { evidenceRefs: DiscussionEvidenceRef[] }).evidenceRefs
        .length,
      1
    );
  });
  it('作者重存摘要后，采纳不再按旧引用版本丢弃来源', async () => {
    const base = {
      ...chapter(1, SUMMARY_12, '第一章正文'),
      contentHash: 'body-v2',
      summaryContentVersion: 'body-v2',
      updatedAt: '2026-12-02T00:00:00.000Z',
    };
    const ref: DiscussionEvidenceRef = {
      chapterNo: 1,
      field: 'openThreads',
      kind: 'open_thread',
      fingerprint: chapterSummaryFingerprint(SUMMARY_12),
      hits: ['蓝铜钥匙只能在水落时开启'],
      contentVersion: 'body-v1',
    };

    const confirmed = makePorts({
      getChapters: () => [base, chapter(3, SUMMARY_119, '第三章正文')],
    });
    await new NextChapterDiscussionService(confirmed.port, makeGateway().gateway).adoptOutline({
      projectId: 'p1',
      userId: 'u1',
      targetChapterNo: 4,
      outlineText: '本章目标：用落潮后的机关开门。',
      goal: '',
      evidenceRefs: [ref],
    });
    assert.equal(
      (confirmed.captured.adopted?.payload as { evidenceRefs: DiscussionEvidenceRef[] })
        .evidenceRefs.length,
      1
    );

    const unconfirmed = makePorts({
      getChapters: () => [
        { ...base, summaryContentVersion: undefined },
        chapter(3, SUMMARY_119, '第三章正文'),
      ],
    });
    await new NextChapterDiscussionService(unconfirmed.port, makeGateway().gateway).adoptOutline({
      projectId: 'p1',
      userId: 'u1',
      targetChapterNo: 4,
      outlineText: '本章目标：用落潮后的机关开门。',
      goal: '',
      evidenceRefs: [ref],
    });
    assert.equal(
      (unconfirmed.captured.adopted?.payload as { evidenceRefs: DiscussionEvidenceRef[] })
        .evidenceRefs.length,
      0
    );
  });
});

describe('正文生成前的来源复核', () => {
  const outline = '本章目标：用落潮后的机关开门。';

  function stalePorts(input: { currentContentHash: string; summary?: string }) {
    return makePorts({
      getChapters: () => [
        {
          ...chapter(1, input.summary ?? SUMMARY_12, '第一章正文'),
          contentHash: input.currentContentHash,
          updatedAt: '2026-12-02T00:00:00.000Z',
        },
        chapter(3, SUMMARY_119, '第三章正文'),
      ],
      getWorkbenchDiscussionState: () => ({
        outlineDigest: chapterOutlineFingerprint(outline),
        discussionEvidenceRefs: [
          {
            chapterNo: 1,
            field: 'openThreads',
            kind: 'open_thread',
            fingerprint: chapterSummaryFingerprint(SUMMARY_12),
            hits: ['蓝铜钥匙只能在水落时开启'],
            contentVersion: 'content-v1',
          },
        ],
      }),
    });
  }

  it('采纳依据后正文改过而摘要未重算的章标记为摘要滞后', async () => {
    const { port } = stalePorts({ currentContentHash: 'content-v2' });
    const service = new NextChapterDiscussionService(port, makeGateway().gateway);
    const result = await service.reconcileDraftSources({
      projectId: 'p1',
      userId: 'u1',
      chapterNo: 4,
      confirmedOutlineText: outline,
      evidenceRefs: [],
    });
    assert.deepEqual(result.staleChapterNos, [1]);
  });

  it('没有采纳引用且大纲未改时，仍然把摘要滞后章交给生成侧', async () => {
    const { port } = makePorts({
      getChapters: () => [
        {
          ...chapter(1, SUMMARY_12, '第一章正文'),
          contentHash: 'body-v2',
          summaryContentVersion: 'body-v1',
        },
        chapter(3, SUMMARY_119, '第三章正文'),
      ],
      getWorkbenchDiscussionState: () => ({
        outlineDigest: chapterOutlineFingerprint(outline),
        discussionEvidenceRefs: [],
      }),
    });
    const result = await new NextChapterDiscussionService(
      port,
      makeGateway().gateway
    ).reconcileDraftSources({
      projectId: 'p1',
      userId: 'u1',
      chapterNo: 4,
      confirmedOutlineText: outline,
      evidenceRefs: [],
    });
    assert.deepEqual(result.discussionSources, []);
    assert.deepEqual(result.staleChapterNos, [1]);
  });

  it('摘要已随正文重新生成时不再标记滞后', async () => {
    const { port } = stalePorts({
      currentContentHash: 'content-v2',
      summary: '情节：沈砚只看到门后刻痕。\n人物：沈砚。\n未收线：刻痕尚未破译。',
    });
    const service = new NextChapterDiscussionService(port, makeGateway().gateway);
    const result = await service.reconcileDraftSources({
      projectId: 'p1',
      userId: 'u1',
      chapterNo: 4,
      confirmedOutlineText: outline,
      evidenceRefs: [],
    });
    assert.deepEqual(result.staleChapterNos, []);
  });

  it('正文版本未变时不标记滞后', async () => {
    const { port } = stalePorts({ currentContentHash: 'content-v1' });
    const service = new NextChapterDiscussionService(port, makeGateway().gateway);
    const result = await service.reconcileDraftSources({
      projectId: 'p1',
      userId: 'u1',
      chapterNo: 4,
      confirmedOutlineText: outline,
      evidenceRefs: [],
    });
    assert.deepEqual(result.staleChapterNos, []);
  });

  const negatedBody =
    '沈砚翻旧档后明确否定旧线索：蓝铜钥匙只能在水落时开启是记错了，铜门早已焊死。';

  function negatedPorts(input: { summaryContentVersion: string; summaryUpdatedAt?: string }) {
    return makePorts({
      getChapters: () => [
        {
          ...chapter(1, SUMMARY_12, negatedBody),
          contentHash: 'content-v2',
          summaryContentVersion: input.summaryContentVersion,
          ...(input.summaryUpdatedAt ? { summaryUpdatedAt: input.summaryUpdatedAt } : {}),
          updatedAt: '2026-12-02T00:00:00.000Z',
        },
        chapter(3, SUMMARY_119, '第三章正文'),
      ],
      getWorkbenchDiscussionState: () => ({
        outlineDigest: chapterOutlineFingerprint(outline),
        discussionEvidenceRefs: [
          {
            chapterNo: 1,
            field: 'openThreads',
            kind: 'open_thread',
            fingerprint: chapterSummaryFingerprint(SUMMARY_12),
            hits: ['蓝铜钥匙只能在水落时开启'],
            contentVersion: 'content-v1',
          },
        ],
      }),
      // 新正文仍出现相同字词，检索层会把旧条目重新召回。
      retrieveDiscussionEntryHits: async () => [
        {
          chapterNo: 1,
          kind: 'open_thread' as const,
          field: 'openThreads' as const,
          text: '蓝铜钥匙只能在水落时开启',
          fingerprint: chapterSummaryFingerprint(SUMMARY_12),
          score: 0.9,
        },
      ],
    });
  }

  it('旧章否定原线索且摘要未重算时，重选大纲也不把旧线索绑回正文', async () => {
    const { port } = negatedPorts({ summaryContentVersion: 'content-v1' });
    const service = new NextChapterDiscussionService(port, makeGateway().gateway);
    const result = await service.reconcileDraftSources({
      projectId: 'p1',
      userId: 'u1',
      chapterNo: 4,
      confirmedOutlineText: '本章让蓝铜钥匙再次出现。',
      evidenceRefs: [],
    });
    assert.equal(
      result.discussionSources.some((source) => source.chapterNo === 1),
      false
    );
    assert.deepEqual(result.staleChapterNos, [1]);
  });

  it('老章缺摘要版本时，旧引用已证明正文换版，重选仍要排除该章', async () => {
    const { port } = makePorts({
      getChapters: () => [
        {
          ...chapter(1, SUMMARY_12, negatedBody),
          // 旧数据：没有 summaryContentVersion / summaryUpdatedAt / updatedAt。
          contentHash: 'content-v2',
        },
        chapter(3, SUMMARY_119, '第三章正文'),
      ],
      getWorkbenchDiscussionState: () => ({
        outlineDigest: chapterOutlineFingerprint(outline),
        discussionEvidenceRefs: [
          {
            chapterNo: 1,
            field: 'openThreads',
            kind: 'open_thread',
            fingerprint: chapterSummaryFingerprint(SUMMARY_12),
            hits: ['蓝铜钥匙只能在水落时开启'],
            contentVersion: 'content-v1',
          },
        ],
      }),
      retrieveDiscussionEntryHits: async () => [
        {
          chapterNo: 1,
          kind: 'open_thread' as const,
          field: 'openThreads' as const,
          text: '蓝铜钥匙只能在水落时开启',
          fingerprint: chapterSummaryFingerprint(SUMMARY_12),
          score: 0.9,
        },
      ],
    });
    const result = await new NextChapterDiscussionService(
      port,
      makeGateway().gateway
    ).reconcileDraftSources({
      projectId: 'p1',
      userId: 'u1',
      chapterNo: 4,
      confirmedOutlineText: '本章让蓝铜钥匙再次出现。',
      evidenceRefs: [],
    });
    assert.equal(
      result.discussionSources.some((source) => source.chapterNo === 1),
      false
    );
    assert.deepEqual(result.staleChapterNos, [1]);
  });

  const paraphraseBody = '沈砚在旧仓库摸到一枚蓝色铜钥匙，水退时门自己松动，但他没能进去。';

  function paraphraseChapters() {
    return [
      {
        ...chapter(1, SUMMARY_12, paraphraseBody),
        contentHash: 'content-v2',
        // 作者按当前正文重存的人工摘要：是准确意译，正文没有原句。
        summaryContentVersion: 'content-v2',
      },
      chapter(3, SUMMARY_119, '第三章正文'),
    ];
  }

  it('作者已确认的人工摘要按版本采信，正文无原句的意译不被字面复核剔除', async () => {
    const outlineText = '本章让蓝铜钥匙再次出现。';
    const { port } = makePorts({ getChapters: paraphraseChapters });
    const result = await new NextChapterDiscussionService(
      port,
      makeGateway().gateway
    ).reconcileDraftSources({
      projectId: 'p1',
      userId: 'u1',
      chapterNo: 4,
      confirmedOutlineText: outlineText,
      evidenceRefs: [
        {
          chapterNo: 1,
          field: 'openThreads',
          kind: 'open_thread',
          fingerprint: chapterSummaryFingerprint(SUMMARY_12),
          hits: ['蓝铜钥匙只能在水落时开启'],
          contentVersion: 'content-v1',
        },
      ],
    });
    assert.equal(
      result.discussionSources.some((source) => source.chapterNo === 1),
      true
    );
    assert.deepEqual(result.staleChapterNos, []);
  });

  it('重选大纲时同样采信已确认摘要的意译，不被正文逐字复核剔除', async () => {
    const outlineText = '本章让蓝铜钥匙再次出现。';
    const { port } = makePorts({
      getChapters: paraphraseChapters,
      getWorkbenchDiscussionState: () => ({
        outlineDigest: chapterOutlineFingerprint(outline),
        discussionEvidenceRefs: [],
      }),
      retrieveDiscussionEntryHits: async () => [
        {
          chapterNo: 1,
          kind: 'open_thread' as const,
          field: 'openThreads' as const,
          text: '蓝铜钥匙只能在水落时开启',
          fingerprint: chapterSummaryFingerprint(SUMMARY_12),
          score: 0.9,
        },
      ],
    });
    const result = await new NextChapterDiscussionService(
      port,
      makeGateway().gateway
    ).reconcileDraftSources({
      projectId: 'p1',
      userId: 'u1',
      chapterNo: 4,
      confirmedOutlineText: outlineText,
      evidenceRefs: [],
    });
    assert.equal(
      result.discussionSources.some((source) => source.chapterNo === 1),
      true
    );
  });

  it('作者重新保存摘要后，重选大纲重新确认适用于新版正文', async () => {
    const { port } = negatedPorts({ summaryContentVersion: 'content-v2' });
    const service = new NextChapterDiscussionService(port, makeGateway().gateway);
    const result = await service.reconcileDraftSources({
      projectId: 'p1',
      userId: 'u1',
      chapterNo: 4,
      confirmedOutlineText: '本章让蓝铜钥匙再次出现。',
      evidenceRefs: [],
    });
    assert.equal(
      result.discussionSources.some((source) => source.chapterNo === 1),
      true
    );
  });

  it('大纲未改走复核分支时，重存摘要同样恢复该章依据', async () => {
    const outlineText = '本章让蓝铜钥匙再次出现。';
    const { port } = makePorts({
      getChapters: () => [
        {
          ...chapter(1, SUMMARY_12, negatedBody),
          contentHash: 'content-v2',
          summaryContentVersion: 'content-v2',
          updatedAt: '2026-12-02T00:00:00.000Z',
        },
        chapter(3, SUMMARY_119, '第三章正文'),
      ],
      getWorkbenchDiscussionState: () => ({
        outlineDigest: chapterOutlineFingerprint(outlineText),
        discussionEvidenceRefs: [
          {
            chapterNo: 1,
            field: 'openThreads',
            kind: 'open_thread',
            fingerprint: chapterSummaryFingerprint(SUMMARY_12),
            hits: ['蓝铜钥匙只能在水落时开启'],
            contentVersion: 'content-v1',
          },
        ],
      }),
    });
    const service = new NextChapterDiscussionService(port, makeGateway().gateway);
    const result = await service.reconcileDraftSources({
      projectId: 'p1',
      userId: 'u1',
      chapterNo: 4,
      confirmedOutlineText: outlineText,
      evidenceRefs: [],
    });
    assert.equal(
      result.discussionSources.some((source) => source.chapterNo === 1),
      true
    );
    assert.deepEqual(result.staleChapterNos, []);
  });
});

describe('手动勾选角色卡', () => {
  const cards = [
    { id: 'c1', title: '周鸣', content: '周鸣：祠堂守夜人' },
    { id: 'c2', title: '沈砚', content: '沈砚：旧仓库出身' },
  ];

  it('讨论与整理大纲都带入勾选卡片，并各自回报实际带入结果', async () => {
    const { port } = makePorts({ getPersonaCardsByIds: () => cards });
    const discussion = makeGateway();
    const { sse, events } = fakeSse();
    await new NextChapterDiscussionService(port, discussion.gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '他们接下来会怎么做',
      targetChapterNo: 4,
      personaCardIds: ['c1', 'c2'],
      sse,
    });
    assert.match(
      discussion.captured[0]!.prompt,
      /【作者选中的角色卡·人物设定】[\s\S]*周鸣：祠堂守夜人[\s\S]*沈砚：旧仓库出身/
    );
    const end = events.find((event) => event.event === 'end');
    assert.deepEqual(
      (end?.personaCards as Array<{ cardId: string; status: string }>).map((item) => [
        item.cardId,
        item.status,
      ]),
      [
        ['c1', 'included'],
        ['c2', 'included'],
      ]
    );

    const organize = makeGateway();
    const result = await new NextChapterDiscussionService(port, organize.gateway).organizeOutline({
      projectId: 'p1',
      userId: 'u1',
      question: '整理成章节大纲',
      targetChapterNo: 4,
      personaCardIds: ['c1'],
    });
    assert.match(organize.captured[0]!.prompt, /周鸣：祠堂守夜人/);
    assert.ok(!organize.captured[0]!.prompt.includes('沈砚：旧仓库出身'));
    assert.deepEqual(
      (result.personaCards ?? []).map((item) => [item.cardId, item.status]),
      [['c1', 'included']]
    );
  });

  it('空选与清空后不带入任何角色卡，报告为空', async () => {
    const { port } = makePorts({ getPersonaCardsByIds: () => cards });
    const { gateway, captured } = makeGateway();
    const { sse, events } = fakeSse();
    await new NextChapterDiscussionService(port, gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '周鸣接下来会怎么做',
      targetChapterNo: 4,
      personaCardIds: [],
      sse,
    });
    assert.ok(!captured[0]!.prompt.includes('【作者选中的角色卡·人物设定】'));
    assert.ok(!captured[0]!.prompt.includes('祠堂守夜人'));
    const end = events.find((event) => event.event === 'end');
    assert.deepEqual(end?.personaCards, []);
  });

  it('角色卡修改后再次请求使用最新内容，语义记忆章节数为 0 也带入', async () => {
    let current = cards;
    const { port } = makePorts({
      getChapterSummaryMemoryCount: () => 0,
      getPersonaCardsByIds: () => current,
    });
    const first = makeGateway();
    await new NextChapterDiscussionService(port, first.gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '周鸣会怎么做',
      targetChapterNo: 4,
      personaCardIds: ['c1'],
      sse: fakeSse().sse,
    });
    assert.match(first.captured[0]!.prompt, /祠堂守夜人/);

    current = [{ id: 'c1', title: '周鸣', content: '周鸣：已离开祠堂' }];
    const second = makeGateway();
    await new NextChapterDiscussionService(port, second.gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '周鸣会怎么做',
      targetChapterNo: 4,
      personaCardIds: ['c1'],
      sse: fakeSse().sse,
    });
    assert.match(second.captured[0]!.prompt, /周鸣：已离开祠堂/);
    assert.ok(!second.captured[0]!.prompt.includes('祠堂守夜人'));
  });

  it('卡片不可用时报告不可用且不泄露名称，超预算时按节选带入', async () => {
    const { port } = makePorts({
      getPersonaCardsByIds: () => [{ id: 'c1', title: '周鸣', content: '周'.repeat(2_000) }],
    });
    const { gateway, captured } = makeGateway();
    const { sse, events } = fakeSse();
    await new NextChapterDiscussionService(port, gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '周鸣会怎么做',
      targetChapterNo: 4,
      personaCardIds: ['c1', 'deleted-card'],
      sse,
    });
    assert.match(captured[0]!.prompt, /周鸣（节选）/);
    const report = events.find((event) => event.event === 'end')?.personaCards as Array<{
      cardId: string;
      status: string;
      reason?: string;
      title?: string;
      chars: number;
    }>;
    assert.equal(report[0]?.status, 'partial');
    assert.equal(report[0]?.chars, 1_200);
    assert.equal(report[1]?.cardId, 'deleted-card');
    assert.equal(report[1]?.status, 'excluded');
    assert.equal(report[1]?.reason, 'unavailable');
    assert.equal(report[1]?.title, undefined);
  });

  it('同一人物的两张不同卡片都要带入，不得按人物或标题去重', async () => {
    const samePersona = [
      { id: 'c1', title: '周鸣', content: '周鸣：祠堂守夜人' },
      { id: 'c3', title: '周鸣', content: '周鸣：少年时随父迁居河埠' },
    ];
    const { port } = makePorts({ getPersonaCardsByIds: () => samePersona });
    const { gateway, captured } = makeGateway();
    const { sse, events } = fakeSse();
    await new NextChapterDiscussionService(port, gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '周鸣接下来会怎么做',
      targetChapterNo: 4,
      personaCardIds: ['c1', 'c3'],
      sse,
    });
    assert.match(captured[0]!.prompt, /祠堂守夜人[\s\S]*少年时随父迁居河埠/);
    assert.deepEqual(
      (
        events.find((event) => event.event === 'end')?.personaCards as Array<{ cardId: string }>
      ).map((item) => item.cardId),
      ['c1', 'c3']
    );
  });

  it('请求上下文携带待确认报告与当前项目的角色卡标识', async () => {
    const { port } = makePorts({
      getPersonaCardsByIds: () => cards,
      listPersonaCardOptions: () => [
        { id: 'c1', title: '周鸣' },
        { id: 'c2', title: '沈砚' },
      ],
    });
    const { gateway, captured } = makeGateway();
    await new NextChapterDiscussionService(port, gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '他们接下来会怎么做',
      targetChapterNo: 4,
      personaCardIds: ['c1'],
      sse: fakeSse().sse,
    });
    const context = captured[0]!.context;
    assert.deepEqual(
      (context.discussionPersonaCardReport as Array<{ cardId: string; status: string }>).map(
        (item) => [item.cardId, item.status]
      ),
      [['c1', 'included']]
    );
    // 编排器据此把角色卡从通用检索证据里排除，旧索引与旧上下文都不得再带入卡正文。
    assert.deepEqual(context.discussionPersonaCardDocumentIds, ['c1', 'c2']);

    const withoutOptions = makePorts({ getPersonaCardsByIds: () => cards });
    const second = makeGateway();
    await new NextChapterDiscussionService(withoutOptions.port, second.gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '他们接下来会怎么做',
      targetChapterNo: 4,
      personaCardIds: ['c1'],
      sse: fakeSse().sse,
    });
    assert.equal('discussionPersonaCardDocumentIds' in second.captured[0]!.context, false);
  });

  it('生成链路未确认时不回报任何带入结果', async () => {
    const { port } = makePorts({ getPersonaCardsByIds: () => cards });
    const failing = {
      async generateText() {
        return { ok: false, text: '', traceId: 't-fail', errorMessage: '编排器连接失败' };
      },
      async streamGeneration(input: { callbacks: { onError?: (message: string) => void } }) {
        input.callbacks.onError?.('编排器连接失败');
        return { ok: false, text: '', traceId: 't-fail', errorMessage: '编排器连接失败' };
      },
    };
    const { sse, events } = fakeSse();
    await new NextChapterDiscussionService(port, failing).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '他们接下来会怎么做',
      targetChapterNo: 4,
      personaCardIds: ['c1'],
      sse,
    });
    const end = events.find((event) => event.event === 'end');
    assert.equal(end?.completed, false);
    // 模型调用 0 次时界面必须按「暂无结果」处理，不能显示完整带入。
    assert.equal('personaCards' in (end ?? {}), false);

    await assert.rejects(
      () =>
        new NextChapterDiscussionService(port, failing).organizeOutline({
          projectId: 'p1',
          userId: 'u1',
          question: '整理成章节大纲',
          targetChapterNo: 4,
          personaCardIds: ['c1'],
        }),
      /整理章节大纲失败|编排器连接失败/
    );
  });

  it('生成成功但编排器未回传报告时同样不回报', async () => {
    const { port } = makePorts({ getPersonaCardsByIds: () => cards });
    const silent = {
      async generateText() {
        return { ok: true, text: '本章目标：回到河埠', traceId: 't-silent' };
      },
      async streamGeneration(input: { callbacks: { onContent?: (piece: string) => void } }) {
        input.callbacks.onContent?.('回答');
        return { ok: true, text: '回答', traceId: 't-silent', completed: true };
      },
    };
    const { sse, events } = fakeSse();
    await new NextChapterDiscussionService(port, silent).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '他们接下来会怎么做',
      targetChapterNo: 4,
      personaCardIds: ['c1'],
      sse,
    });
    assert.equal('personaCards' in (events.find((event) => event.event === 'end') ?? {}), false);
  });

  it('选择器数据源经项目鉴权后只返回标识与名称', () => {
    const { port } = makePorts({
      listPersonaCardOptions: () => [{ id: 'c1', title: '周鸣' }],
    });
    const service = new NextChapterDiscussionService(port, makeGateway().gateway);
    assert.deepEqual(service.listPersonaCardOptions('p1', 'u1'), [{ id: 'c1', title: '周鸣' }]);

    const denied = makePorts({
      checkAccess: () => {
        throw new Error('FORBIDDEN');
      },
      listPersonaCardOptions: () => [{ id: 'c1', title: '周鸣' }],
    });
    assert.throws(
      () =>
        new NextChapterDiscussionService(denied.port, makeGateway().gateway).listPersonaCardOptions(
          'p1',
          'u2'
        ),
      /FORBIDDEN/
    );
  });
});

describe('换话题后的指代追问', () => {
  const KEY_SUMMARY = [
    '情节：沈砚在仓底收好钥匙。',
    '人物：沈砚。',
    '未收线：蓝铜钥匙会在落潮时开启。',
  ].join('\n');
  const ZHOU_SUMMARY = [
    '情节：周鸣在祠堂改口，承认自己撒了谎。',
    '人物：周鸣（动摇）。',
    '未收线：周鸣改口的真实原因未明。',
  ].join('\n');

  function makeSwitchedPorts() {
    return makePorts({
      getChapters: () => [
        chapter(117, KEY_SUMMARY, '仓底正文'),
        chapter(118, ZHOU_SUMMARY, '祠堂正文'),
        chapter(119, SUMMARY_119, '回程正文'),
      ],
      retrieveDiscussionEntryHits: async (_projectId, query) => {
        const hits: Array<Record<string, unknown>> = [];
        if (query.includes('蓝铜') || query.includes('钥匙')) {
          hits.push({
            chapterNo: 117,
            kind: 'open_thread',
            field: 'openThreads',
            text: '蓝铜钥匙会在落潮时开启',
            fingerprint: chapterSummaryFingerprint(KEY_SUMMARY),
            score: 0.9,
          });
        }
        if (query.includes('周鸣')) {
          hits.push({
            chapterNo: 118,
            kind: 'open_thread',
            field: 'openThreads',
            text: '周鸣改口的真实原因未明',
            fingerprint: chapterSummaryFingerprint(ZHOU_SUMMARY),
            score: 0.85,
          });
        }
        return hits as never;
      },
    });
  }

  const history = [
    { role: 'user' as const, content: '先看看蓝铜钥匙' },
    { role: 'assistant' as const, content: '第117章留下了钥匙的线索。' },
    { role: 'user' as const, content: '先看看第118章，周鸣为什么改口' },
    { role: 'assistant' as const, content: '周鸣在祠堂承认自己撒了谎。' },
  ];

  it('话题链只回溯到换话题之前，旧话题的提问落在链外', () => {
    assert.deepEqual(
      resolveDiscussionTopicChain({
        question: '他后来怎么了',
        previousUserTurns: ['先看看蓝铜钥匙', '先看看第118章，周鸣为什么改口'],
      }),
      ['先看看第118章，周鸣为什么改口']
    );
    assert.deepEqual(
      resolveDiscussionTopicChain({
        question: '他后来怎么了',
        previousUserTurns: ['先看看第118章，周鸣为什么改口', '那他为什么改口'],
      }),
      ['先看看第118章，周鸣为什么改口', '那他为什么改口']
    );
    assert.deepEqual(
      resolveDiscussionTopicChain({ question: '他后来怎么了', previousUserTurns: [] }),
      []
    );
  });

  it('再追问「他后来怎么了」时，旧方向与旧线索都不得复现', async () => {
    const { port } = makeSwitchedPorts();
    const discussion = makeGateway();
    await new NextChapterDiscussionService(port, discussion.gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '他后来怎么了',
      selectedDirection: '先看看蓝铜钥匙',
      targetChapterNo: 120,
      history,
      sse: fakeSse().sse,
    });
    const prompt = discussion.captured[0]!.prompt;
    assert.doesNotMatch(prompt, /【已选方向】/);
    assert.doesNotMatch(prompt, /【近期章节摘要·已写事实】[\s\S]*蓝铜钥匙/);
    assert.doesNotMatch(prompt, /【历史线索·已写事实】[\s\S]*蓝铜钥匙/);
    // 追问仍要围绕当前话题对象（周鸣）取证。
    assert.match(prompt, /第118章[\s\S]*周鸣改口/);

    const organize = makeGateway();
    const result = await new NextChapterDiscussionService(port, organize.gateway).organizeOutline({
      projectId: 'p1',
      userId: 'u1',
      question: '他后来怎么了',
      selectedDirection: '先看看蓝铜钥匙',
      targetChapterNo: 120,
      history,
    });
    assert.doesNotMatch(organize.captured[0]!.prompt, /【选中方向】/);
    // 整理大纲 Prompt 的对话历史排在材料之后：按第117章的证据原文判断旧线索未回流。
    assert.doesNotMatch(organize.captured[0]!.prompt, /蓝铜钥匙会在落潮时开启/);
    assert.doesNotMatch(result.goal, /蓝铜钥匙/);
  });

  it('话题链内的追问仍可沿用上一轮对象与方向', async () => {
    const { port } = makeSwitchedPorts();
    const { gateway, captured } = makeGateway();
    await new NextChapterDiscussionService(port, gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '他后来怎么了',
      selectedDirection: '让周鸣在祠堂当众改口',
      targetChapterNo: 120,
      history,
      sse: fakeSse().sse,
    });
    const prompt = captured[0]!.prompt;
    assert.match(prompt, /【已选方向】[\s\S]*周鸣/);
    assert.match(prompt, /第118章[\s\S]*周鸣改口/);
  });

  it('连续多轮指代追问仍回到话题引入轮，当前方向与该章线索不被丢掉', () => {
    assert.deepEqual(
      resolveDiscussionTopicChain({
        question: '他后来怎么了',
        previousUserTurns: ['先看看第118章，周鸣为什么改口', '那他为什么改口', '后来呢'],
      }),
      ['先看看第118章，周鸣为什么改口', '那他为什么改口', '后来呢']
    );
  });

  it('多轮追问时，当前方向与话题引入轮的线索仍然带入', async () => {
    const { port } = makeSwitchedPorts();
    const { gateway, captured } = makeGateway();
    await new NextChapterDiscussionService(port, gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '他后来怎么了',
      selectedDirection: '让周鸣在祠堂当众改口',
      targetChapterNo: 120,
      history: [
        ...history,
        { role: 'user' as const, content: '那他为什么改口' },
        { role: 'assistant' as const, content: '他在祠堂里被问住了。' },
        { role: 'user' as const, content: '后来呢' },
        { role: 'assistant' as const, content: '他答应第二天给出说法。' },
      ],
      sse: fakeSse().sse,
    });
    const prompt = captured[0]!.prompt;
    assert.match(prompt, /【已选方向】[\s\S]*周鸣/);
    assert.match(prompt, /第118章[\s\S]*周鸣改口/);
  });

  it('多轮追问也不能把换话题之前的旧方向与旧线索带回来', async () => {
    const { port } = makeSwitchedPorts();
    const { gateway, captured } = makeGateway();
    await new NextChapterDiscussionService(port, gateway).streamDiscussion({
      projectId: 'p1',
      userId: 'u1',
      question: '他后来怎么了',
      selectedDirection: '先看看蓝铜钥匙',
      targetChapterNo: 120,
      history: [
        ...history,
        { role: 'user' as const, content: '那他为什么改口' },
        { role: 'assistant' as const, content: '他在祠堂里被问住了。' },
        { role: 'user' as const, content: '后来呢' },
        { role: 'assistant' as const, content: '他答应第二天给出说法。' },
      ],
      sse: fakeSse().sse,
    });
    const prompt = captured[0]!.prompt;
    assert.doesNotMatch(prompt, /【已选方向】/);
    assert.doesNotMatch(prompt, /【近期章节摘要·已写事实】[\s\S]*蓝铜钥匙/);
    assert.doesNotMatch(prompt, /【历史线索·已写事实】[\s\S]*蓝铜钥匙/);
    assert.match(prompt, /第118章[\s\S]*周鸣改口/);
  });
});
