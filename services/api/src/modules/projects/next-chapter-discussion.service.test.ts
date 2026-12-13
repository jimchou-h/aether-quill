import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  chapterOutlineFingerprint,
  chapterSummaryFingerprint,
  type DiscussionEvidenceRef,
} from '@aether-quill/config';
import {
  NextChapterDiscussionService,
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
    const chapters = context.discussionChapterReport;
    return {
      ...(Array.isArray(report) ? { personaCards: report as never } : {}),
      ...(Array.isArray(chapters) ? { referenceChapters: chapters as never } : {}),
    };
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
        text: '本章目标：回到河埠。\n关键场景：蓝铜钥匙与铜门夜探。',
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
    assert.equal(prompt.match(/x+/u)?.[0].length, 4_000);
  });

  it('历史超出总预算时优先保留最新消息，不挤掉本轮问题', () => {
    const prompt = assembleNextChapterDiscussionPrompt({
      question: '继续按新决定讨论',
      targetChapterNo: 4,
      history: Array.from({ length: 11 }, (_, index) => ({
        role: 'assistant',
        content: `记录【${index}】${'内容'.repeat(2_100)}`,
      })),
    });
    const retained = prompt.match(/^助手：(.+)$/gmu) ?? [];
    assert.equal(retained.length, 8);
    assert.match(retained[0]!, /记录【3】/u);
    assert.match(retained.at(-1)!, /记录【10】/u);
    assert.ok(retained.every((line) => line.slice('助手：'.length).length === 4_000));
    assert.match(prompt, /【本轮问题】\n继续按新决定讨论/u);
  });

  it('讨论保留显式方向，整理只以最后一问为当前指示', async () => {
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
    assert.match(
      discussion.captured[0]!.prompt,
      /【历史方向备注】（仅供参考；本轮问题优先）\n先看看蓝铜钥匙/
    );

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
      referenceChapterNos: [12, 119],
    });
    assert.match(result.outlineText, /本章目标/);
    assert.ok(result.evidenceRefs.length > 0);
    const source = result.evidenceRefs.find((ref) => ref.chapterNo === 12);
    assert.ok(source);
    assert.match(source.fingerprint, /^[0-9a-f]{16}$/);
    assert.match(captured[0]!.prompt, /短句推进，少用形容词/);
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

  it('等持久化完成后才返回采纳结果，并保留迟到的目标冲突合同', async () => {
    let finish!: (value: 'chapter_conflict') => void;
    const pending = new Promise<'chapter_conflict'>((resolve) => {
      finish = resolve;
    });
    const { port } = makePorts({ adoptDiscussionOutline: () => pending });
    const service = new NextChapterDiscussionService(port, makeGateway().gateway);
    let responded = false;
    const adopting = service.adoptOutline({
      projectId: 'p1',
      userId: 'u1',
      targetChapterNo: 4,
      outlineText: '本章目标：回到河埠。',
      goal: '用钥匙',
      evidenceRefs: [],
    });
    void adopting.then(
      () => {
        responded = true;
      },
      () => {
        responded = true;
      }
    );
    await Promise.resolve();
    const duringCommit = responded;
    finish('chapter_conflict');
    await assert.rejects(adopting, (error: unknown) => {
      assert.ok(error instanceof BadRequestException);
      assert.deepEqual(
        typeof error.getResponse() === 'object' &&
          (error.getResponse() as { error?: string }).error,
        'WORKBENCH_TARGET_CONFLICT'
      );
      return true;
    });
    assert.equal(duringCommit, false);
  });

  it('viewer 采纳在读取章节材料和证据前被拒绝', async () => {
    let chapterReads = 0;
    const { port } = makePorts({
      checkAccess: (_projectId, _userId, roles?: string[]) => {
        if (roles?.includes('owner')) throw new NotFoundException();
      },
      getChapters: () => {
        chapterReads += 1;
        return [chapter(3, SUMMARY_119, '第三章正文')];
      },
    });
    const service = new NextChapterDiscussionService(port, makeGateway().gateway);
    await assert.rejects(
      service.adoptOutline({
        projectId: 'p1',
        userId: 'viewer',
        targetChapterNo: 4,
        outlineText: '本章目标：回到河埠。',
        goal: '用钥匙',
        evidenceRefs: [],
      }),
      NotFoundException
    );
    assert.equal(chapterReads, 0);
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
  it('讨论和整理都把当前项目文档范围交给编排器，并将已删除的勾选项报告为不可用', async () => {
    const { port } = makePorts({
      listCurrentDiscussionDocumentIds: () => ['current-document'],
      listPersonaCardOptions: () => [],
      getPersonaCardsByIds: () => [],
    });
    const { gateway, captured } = makeGateway();
    const service = new NextChapterDiscussionService(port, gateway);
    const { sse, events } = fakeSse();
    const input = {
      projectId: 'p1',
      userId: 'u1',
      targetChapterNo: 4,
      question: '周鸣为什么守夜？',
      personaCardIds: ['deleted-card'],
    };
    await service.streamDiscussion({ ...input, sse });
    const outline = await service.organizeOutline(input);

    for (const request of captured) {
      assert.deepEqual(request.context.discussionCurrentDocumentIds, ['current-document']);
      assert.doesNotMatch(request.prompt, /【作者选中的角色卡·人物设定】/);
    }
    const excluded = [
      { cardId: 'deleted-card', status: 'excluded', reason: 'unavailable', chars: 0 },
    ];
    assert.deepEqual(events.find((event) => event.event === 'end')?.personaCards, excluded);
    assert.deepEqual(outline.personaCards, excluded);
  });

  const cards = [
    { id: 'c1', title: '周鸣', content: '周鸣：祠堂守夜人' },
    { id: 'c2', title: '沈砚', content: '沈砚：旧仓库出身' },
  ];

  it('整理大纲按角色卡关联或已选上一章注入当前快照', async () => {
    const updatedAt = '2026-12-10T08:00:00.000Z';
    const { port } = makePorts({
      getPersonaCardsByIds: () => [{ ...cards[0]!, personaId: 'p-zhou' }],
      getPersonas: () => [
        {
          id: 'p-zhou',
          name: '周鸣',
          chapterStates: [
            {
              chapterNo: 3,
              appeared: true,
              snapshot: { clothing: '只穿里衣', location: '门外' },
              summaryLine: '披着外套进门',
              updatedAt,
            },
            {
              chapterNo: 4,
              appeared: true,
              snapshot: { clothing: '未来的白袍' },
              summaryLine: '',
              updatedAt,
            },
          ],
        },
        {
          id: 'p-shen',
          name: '沈砚',
          chapterStates: [
            {
              chapterNo: 3,
              appeared: true,
              snapshot: { clothing: '蓝色大衣' },
              summaryLine: '',
              updatedAt,
            },
          ],
        },
      ],
    });
    const { gateway, captured } = makeGateway();
    const service = new NextChapterDiscussionService(port, gateway);
    const request = { projectId: 'p1', userId: 'u1', targetChapterNo: 4, question: '整理大纲' };
    await service.organizeOutline({ ...request, personaCardIds: ['c1'], referenceChapterNos: [] });
    assert.match(
      captured[0]!.prompt,
      /【人物章末状态·已写事实】\n周鸣：着装：只穿里衣；位置：门外（截至第3章）/
    );
    assert.doesNotMatch(captured[0]!.prompt, /披着外套进门|未来的白袍|蓝色大衣/);

    await service.organizeOutline({ ...request, referenceChapterNos: [3] });
    assert.match(captured[1]!.prompt, /着装：只穿里衣/);
    assert.match(captured[1]!.prompt, /着装：蓝色大衣/);

    await service.organizeOutline({ ...request, referenceChapterNos: [] });
    assert.doesNotMatch(captured[2]!.prompt, /【人物章末状态·已写事实】/);
  });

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
