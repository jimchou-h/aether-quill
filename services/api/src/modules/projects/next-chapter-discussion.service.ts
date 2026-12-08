/**
 * 下一章讨论编排：服务端决定目标章、项目材料与历史依据，模型只输出讨论文本。
 * 讨论不修改章节、大纲摘要或项目 Prompt；只有作者显式采纳时才写入工作台状态。
 */

import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import {
  DISCUSSION_OUTLINE_MAX_CHARS,
  DISCUSSION_OUTLINE_MAX_OUTPUT_TOKENS,
  buildDiscussionEvidenceRefs,
  buildDiscussionEvidenceBlock,
  chapterOutlineFingerprint,
  chapterSummaryFingerprint,
  discussionContentVersion,
  findStaleSummaryChapterNos,
  findSummaryPredatingContentChapterNos,
  recallDiscussionChapterEvidence,
  tokenizeDiscussionQuery,
  type DiscussionChapterInput,
  type DiscussionEvidenceRef,
  type DiscussionSemanticHit,
  type ProjectWritingStyleGuide,
  resolveWritingStyleGuideBlock,
  verifyDiscussionEvidenceRefs,
} from '@aether-quill/config';
import {
  streamPipelineGeneration,
  type PipelineOrchestratorStreamCallbacks,
} from './chapter-generation-stream.client';
import type { SseStreamContext } from '../../common/sse-stream.util';
import {
  NEXT_CHAPTER_DISCUSSION_TASK_INSTRUCTION,
  NEXT_CHAPTER_DISCUSSION_TEMPLATE_KEY,
  assembleNextChapterDiscussionPrompt,
  assembleOutlineOrganizePrompt,
  extractExplicitChapterNo,
  type DiscussionEvidenceBlock,
  type DiscussionHistoryMessage,
} from './next-chapter-discussion.prompt.util';
import {
  assembleDiscussionPersonaCards,
  normalizeDiscussionPersonaCardIds,
  type DiscussionPersonaCardReportItem,
  type DiscussionPersonaCardSource,
} from './next-chapter-discussion.persona-cards';

export class NextChapterDiscussionAccessDeniedError extends ForbiddenException {
  constructor() {
    super({ code: 1003, message: '无权访问该项目', error: 'FORBIDDEN' });
  }
}

export interface NextChapterDiscussionChapter extends DiscussionChapterInput {
  title: string;
  content: string;
}

export interface NextChapterDiscussionProjectsPort {
  checkAccess(projectId: string, userId: string): void;
  getChapters(projectId: string): NextChapterDiscussionChapter[];
  getOutlineSummary(projectId: string): string;
  getChapterSummaryMemoryCount(projectId: string): number;
  /** 采纳时写入的工作台讨论状态，供生成前统一复核。 */
  getWorkbenchDiscussionState?(
    projectId: string,
    chapterNo: number
  ):
    | {
        narrativeSummary?: string;
        outlineDigest?: string;
        goal?: string;
        discussionEvidenceRefs?: unknown[];
      }
    | undefined;
  getWritingStyleGuide?(projectId: string): ProjectWritingStyleGuide | undefined;
  /** 按标识读取当前项目最新可用的角色卡；已删除或不属于本项目的标识不返回。 */
  getPersonaCardsByIds?(projectId: string, cardIds: string[]): DiscussionPersonaCardSource[];
  /** 当前项目的角色卡标识与名称；仅供已鉴权的选择器与编排器排除使用。 */
  listPersonaCardOptions?(projectId: string): Array<{ id: string; title: string }>;
  resolveProjectSystemPromptText(projectId: string): string;
  /** 项目已发布的下一章讨论任务提示词；未发布时回退仓库默认。 */
  resolveTaskSystemPrompt?(projectId: string, templateKey: string): string | undefined;
  getRagOrchestratorUrl(): string;
  /** 分条向量召回；不可用时返回空数组，退回字面匹配。 */
  retrieveDiscussionEntryHits?(
    projectId: string,
    query: string,
    opts: {
      targetChapterNo: number;
      maxCount: number;
      chapterFingerprints?: Record<string, string>;
    }
  ): Promise<DiscussionSemanticHit[]>;
  /**
   * 采纳草案：记录工作台待确认状态。
   * 'chapter_conflict' = 目标章已被保存；'draft_conflict' = 服务端已有工作台草稿且未确认覆盖。
   */
  adoptDiscussionOutline(
    projectId: string,
    chapterNo: number,
    payload: {
      outlineText: string;
      goal: string;
      evidenceRefs: Array<DiscussionEvidenceRef & { outlineDigest?: string }>;
      outlineDigest?: string;
      overwrite?: boolean;
    },
    userId: string
  ): boolean | 'draft_conflict' | 'chapter_conflict';
}

export interface NextChapterDiscussionGenerationResult {
  ok: boolean;
  text: string;
  traceId: string;
  errorMessage?: string;
  completed?: boolean;
  finishReason?: string | null;
  /** 生成链路确认后的角色卡带入报告；缺省表示本轮无法确认是否入模。 */
  personaCards?: DiscussionPersonaCardReportItem[];
}

export interface NextChapterDiscussionGateway {
  generateText(input: {
    orchestratorUrl: string;
    projectId: string;
    prompt: string;
    templateKey: string;
    systemPromptOverride?: string;
    context: Record<string, unknown>;
    maxTokens?: number;
  }): Promise<NextChapterDiscussionGenerationResult>;
  streamGeneration(input: {
    orchestratorUrl: string;
    projectId: string;
    prompt: string;
    templateKey: string;
    systemPromptOverride?: string;
    context: Record<string, unknown>;
    callbacks: PipelineOrchestratorStreamCallbacks;
    signal?: AbortSignal;
  }): Promise<NextChapterDiscussionGenerationResult>;
}

@Injectable()
export class OrchestratorNextChapterDiscussionGateway implements NextChapterDiscussionGateway {
  async generateText(
    input: Parameters<NextChapterDiscussionGateway['generateText']>[0]
  ): Promise<NextChapterDiscussionGenerationResult> {
    const chunks: string[] = [];
    const result = await streamPipelineGeneration({
      orchestratorUrl: input.orchestratorUrl,
      projectId: input.projectId,
      prompt: input.prompt,
      templateKey: input.templateKey,
      systemPromptOverride: input.systemPromptOverride,
      context: input.context,
      maxTokens: input.maxTokens,
      callbacks: { onContent: (piece) => chunks.push(piece) },
    });
    return {
      ok: result.ok,
      text: result.text || chunks.join(''),
      traceId: result.traceId,
      ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
      completed: result.completed,
      finishReason: result.finishReason,
      ...(result.personaCards ? { personaCards: result.personaCards } : {}),
    };
  }

  async streamGeneration(
    input: Parameters<NextChapterDiscussionGateway['streamGeneration']>[0]
  ): Promise<NextChapterDiscussionGenerationResult> {
    return streamPipelineGeneration(input);
  }
}

/** 目标章只由已保存章节决定：空书为 1，稀疏章号取最大章号 +1。 */
export function resolveNextChapterNo(chapters: Array<{ chapterNo: number }>): number {
  const saved = chapters
    .map((chapter) => Math.trunc(Number(chapter?.chapterNo)))
    .filter((value) => Number.isFinite(value) && value > 0);
  return saved.length > 0 ? Math.max(...saved) + 1 : 1;
}

/** OpenAPI 的 maxLength 不参与运行时校验：服务端必须独立限额。 */
function clampDiscussionInput<
  T extends { question: string; selectedDirection?: string; personaCardIds?: string[] },
>(input: T): T {
  return {
    ...input,
    question: String(input.question ?? '')
      .trim()
      .slice(0, 20_000),
    selectedDirection: String(input.selectedDirection ?? '')
      .trim()
      .slice(0, 2_000),
    personaCardIds: normalizeDiscussionPersonaCardIds(input.personaCardIds),
  };
}

function normalizeTargetChapterNo(value: unknown): number | null {
  const normalized = Math.trunc(Number(value));
  return Number.isFinite(normalized) && normalized > 0 ? normalized : null;
}

function tailOf(content: string, maxChars: number): string {
  const text = String(content ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length <= maxChars ? text : text.slice(-maxChars);
}

function summaryText(chapter: NextChapterDiscussionChapter): string {
  return (
    (chapter.summary || '').trim() ||
    `情节：${chapter.content.slice(0, 120)}\n人物：无\n未收线：待补全`
  );
}

const RECENT_SUMMARY_COUNT = 3;
const PRIOR_TAIL_CHARS = 600;
const DISCUSSION_MAX_CHARS = 5_000;
/** 话题链回溯的提问轮数：足以跨过多轮追问回到引入该话题的那一轮。 */
const TOPIC_CHAIN_MAX_TURNS = 6;

/** 省略式追问的指代标记（「那上一次…」「它后来…」）；「其他」「那么」等词不算。 */
const ANAPHORA_RE = /(?<!其)(?:它|他|她)|(?:这事|此事|上述|上面|刚才|上一次|上次|后来)/u;

/**
 * 剥掉追问里的指代/话语连接词后，仍点名了别的话题就不算「沿用上一轮」。
 * 例：「上次提到的玉簪呢」是指向新话题，不能借旧问题把上一话题的线索带回来。
 */
const ANAPHORA_SCAFFOLD_TERMS = [
  '上一次',
  '上次',
  '上面',
  '上述',
  '刚才',
  '之前',
  '前面',
  '后来',
  '然后',
  '那么',
  '当时',
  '那时',
  '现在',
  '这次',
  '那次',
  '这事',
  '此事',
  '提到过',
  '提到',
  '说过',
  '说到过',
  '说到',
  '讲过',
  '讲到',
  '那个',
  '这个',
  '那件',
  '这件',
  '它们',
  '他们',
  '她们',
  '其他',
  '它',
  '他',
  '她',
  '为什么',
  '为何',
  '怎么',
  '怎样',
  '如何',
  '什么',
  '是不是',
  '有没有',
  '是否',
  '到底',
  '究竟',
  '还能',
  '一下',
  '呢',
  '吗',
  '吧',
  '啊',
  '了',
  '的',
  '那',
  '这',
].sort((a, b) => b.length - a.length);

/**
 * 追问里的谓语/否定词不构成「新对象」：例如「为什么没打开」只是接着问，
 * 不能因此拒绝复用当前讨论对象。
 */
const PREDICATE_BIGRAMS = new Set([
  '打开',
  '没打',
  '打不',
  '不开',
  '没用',
  '管用',
  '有用',
  '失败',
  '成功',
  '发生',
  '出现',
  '知道',
  '发现',
  '看到',
  '听到',
  '找到',
  '失去',
  '离开',
  '回来',
  '进入',
  '拒绝',
  '答应',
  '变成',
  '成为',
  '反应',
  '原因',
  '结果',
  '一样',
  '不同',
  '容易',
  '困难',
  '可能',
  '应该',
  '需要',
  '希望',
  '打算',
  '决定',
  '告诉',
  '认为',
  '觉得',
  '担心',
  '害怕',
  '生气',
  '难过',
  '高兴',
  '沉默',
  '回答',
  '解释',
  '说起',
  '问到',
  '想去',
  '来到',
  '回去',
  '出去',
  '上来',
  '下来',
  '过去',
  '过来',
  '起来',
  '下去',
]);

/**
 * 虚词/否定/指代字符：含有它们的二字片段不足以判定为新话题对象。
 * 方位字（上/后/中/地等）不在此列：「后院」「地契」等是对象名的一部分。
 */
const FUNCTION_CHARS = new Set(
  '没不未别再又还也都就才已正在要会能可想让把被给对向从到和与及或而但却只更最很太越过着得为何什么怎这那有是的了呢吗吧啊'.split(
    ''
  )
);

/** 连接词/口头语不算话题对象：「先看看」不能把上一轮的对象带回来。 */
const DISCOURSE_BIGRAMS = new Set([
  '看看',
  '先看',
  '再说',
  '说说',
  '聊聊',
  '讨论',
  '想问',
  '请问',
  '继续',
  '接着',
  '然后',
  '关于',
  '这个',
  '那个',
]);

function isSubstantiveTopicToken(token: string): boolean {
  if (token.length < 2) {
    return false;
  }
  if (ANAPHORA_SCAFFOLD_TERMS.includes(token) || PREDICATE_BIGRAMS.has(token)) {
    return false;
  }
  return !DISCOURSE_BIGRAMS.has(token) && ![...token].some((char) => FUNCTION_CHARS.has(char));
}

function mentionsUnseenTopic(question: string, previousUserTurns: string[]): boolean {
  const history = previousUserTurns.join('\n').toLowerCase();
  let rest = question;
  for (const term of ANAPHORA_SCAFFOLD_TERMS) {
    rest = rest.split(term).join(' ');
  }
  for (const run of rest.match(/[\u4e00-\u9fff]+/gu) ?? []) {
    for (let index = 0; index + 1 < run.length; index += 1) {
      const pair = run.slice(index, index + 2);
      if (PREDICATE_BIGRAMS.has(pair)) {
        continue;
      }
      // 含虚词/否定字的片段不是对象名；上一轮原样出现过才算同一对象。
      if (!FUNCTION_CHARS.has(pair[0]) && !FUNCTION_CHARS.has(pair[1]) && !history.includes(pair)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 本轮无召回时是否用上一轮问题补足检索：
 * 只有指代式追问才沿用上一话题；点名新话题或点名章号后不再回带旧线索。
 */
export function shouldReusePreviousTopic(input: {
  question: string;
  previousUserTurns: string[];
}): boolean {
  if (input.previousUserTurns.length === 0) {
    return false;
  }
  const question = String(input.question ?? '').trim();
  if (!question) {
    return false;
  }
  if (extractExplicitChapterNo(question) !== null) {
    return false;
  }
  if (!ANAPHORA_RE.test(question)) {
    return false;
  }
  return !mentionsUnseenTopic(question, input.previousUserTurns);
}

function substantiveTopicTokens(turns: string[]): Set<string> {
  return new Set(
    turns.flatMap((turn) => tokenizeDiscussionQuery(turn)).filter(isSubstantiveTopicToken)
  );
}

/**
 * 当前话题链：从本轮问题往回追溯，只保留「指代式承接上一轮」的提问。
 * 中途换过话题后，旧话题的提问落在链外，旧方向与旧线索不得再被当成当前讨论对象。
 * 不按「共享话题词」并链：两轮都提到「伏笔」这类通用词就会被误判成同一话题，
 * 反而把已换掉的旧话题重新接回当前方向。
 */
export function resolveDiscussionTopicChain(input: {
  question: string;
  previousUserTurns: string[];
}): string[] {
  const chain: string[] = [];
  let current = String(input.question ?? '').trim();
  for (let index = input.previousUserTurns.length - 1; index >= 0; index -= 1) {
    const turn = String(input.previousUserTurns[index] ?? '').trim();
    if (!turn || !shouldReusePreviousTopic({ question: current, previousUserTurns: [turn] })) {
      break;
    }
    chain.unshift(turn);
    current = turn;
  }
  return chain;
}

@Injectable()
export class NextChapterDiscussionService {
  constructor(
    private readonly projects: NextChapterDiscussionProjectsPort,
    private readonly gateway: NextChapterDiscussionGateway
  ) {}

  /** SSE 头写出前调用：越权、目标章失效必须在建流前抛错。 */
  validate(input: {
    projectId: string;
    userId: string;
    question: string;
    targetChapterNo?: number;
  }): void {
    this.projects.checkAccess(input.projectId, input.userId);
    if (!String(input.question ?? '').trim()) {
      throw new BadRequestException({ code: 1503, message: '问题不能为空' });
    }
    const target = normalizeTargetChapterNo(input.targetChapterNo);
    if (target === null) {
      throw new BadRequestException({ code: 1503, message: '目标章号无效' });
    }
    const chapters = this.projects.getChapters(input.projectId);
    const expected = resolveNextChapterNo(chapters);
    if (target !== expected || chapters.some((chapter) => chapter.chapterNo === target)) {
      throw new BadRequestException({
        code: 1307,
        message: `目标第 ${target} 章已不是下一待写章，请另开讨论`,
        error: 'TARGET_CHAPTER_STALE',
      });
    }
  }

  private resolveStyleGuideBlock(projectId: string): string | undefined {
    return resolveWritingStyleGuideBlock({
      guide: this.projects.getWritingStyleGuide?.(projectId),
      templateKey: NEXT_CHAPTER_DISCUSSION_TEMPLATE_KEY,
    });
  }

  private async buildMaterials(input: {
    projectId: string;
    question: string;
    history?: DiscussionHistoryMessage[];
    selectedDirection?: string;
    targetChapterNo: number;
    personaCardIds?: string[];
  }) {
    const chapters = this.projects.getChapters(input.projectId);
    // 采纳依据后正文又被改动的章：摘要滞后，不能再借讨论材料把旧线索当成已写事实。
    const adoptedRefs = (this.projects.getWorkbenchDiscussionState?.(
      input.projectId,
      input.targetChapterNo
    )?.discussionEvidenceRefs ?? []) as DiscussionEvidenceRef[];
    const refStaleNos = new Set(findStaleSummaryChapterNos(adoptedRefs, chapters));
    // 派生条目比正文旧（摘要没基于当前正文重算）时同样不参与召回；
    // 作者重新保存摘要后记录当前正文版本，该章自动恢复可用。
    const recallStaleNos = new Set([
      ...refStaleNos,
      ...findSummaryPredatingContentChapterNos(chapters),
    ]);
    // 只有共享实质话题词才并入近期问题；普通措辞重合（「先看看」）不得把旧对象带回来。
    const questionTokens = new Set(tokenizeDiscussionQuery(input.question));
    const relatedHistory = (input.history ?? [])
      .filter((message) => message.role === 'user')
      .slice(-3)
      .map((message) => message.content)
      .filter((content) =>
        tokenizeDiscussionQuery(content).some(
          (token) => questionTokens.has(token) && isSubstantiveTopicToken(token)
        )
      );
    const direction = String(input.selectedDirection ?? '').trim();
    const previousUserTurns = (input.history ?? [])
      .filter((message) => message.role === 'user')
      .map((message) => message.content)
      // 话题链要能一路回溯到引入该话题的那一轮：窗口太短会把锚点轮挤出链外。
      .slice(-TOPIC_CHAIN_MAX_TURNS);
    // 当前话题链之外的提问属于已被换掉的话题：旧方向与旧线索不再参与本轮。
    const topicChainTurns = resolveDiscussionTopicChain({
      question: input.question,
      previousUserTurns,
    });
    const olderUserTurns = previousUserTurns.slice(
      0,
      previousUserTurns.length - topicChainTurns.length
    );
    const questionTopicTokens = substantiveTopicTokens([input.question]);
    const currentTopicTokens = substantiveTopicTokens([input.question, ...topicChainTurns]);
    const olderTopicTokens = substantiveTopicTokens(olderUserTurns);
    // 已选方向只按实质话题词参与检索：普通措辞重合不能把上轮方向带回本轮。
    const directionTopicTokens = substantiveTopicTokens(direction ? [direction] : []);
    const directionRelevant = [...currentTopicTokens].some((token) =>
      directionTopicTokens.has(token)
    );
    // 换话题发生在链的起点：链首（或本轮问题）与更早的提问没有共同话题词即为换话题。
    const chainAnchorTokens =
      topicChainTurns.length > 0 ? substantiveTopicTokens(topicChainTurns) : questionTopicTokens;
    const explicitTopicSwitch =
      olderUserTurns.length > 0 &&
      ![...chainAnchorTokens].some((token) => olderTopicTokens.has(token));
    const queryText = [
      input.question,
      ...relatedHistory,
      ...(directionRelevant ? [direction] : []),
      ...topicChainTurns,
    ]
      .filter(Boolean)
      .join('\n');
    const explicitNo = extractExplicitChapterNo(input.question);
    const explicitChapter =
      explicitNo && explicitNo < input.targetChapterNo
        ? chapters.find((chapter) => chapter.chapterNo === explicitNo)
        : undefined;

    const memoryCount = this.projects.getChapterSummaryMemoryCount(input.projectId);
    // 把当前摘要指纹带给检索层：过期索引先被剔除，再按章计数。
    const chapterFingerprints: Record<string, string> = {};
    for (const chapter of chapters) {
      if (
        chapter.chapterNo < input.targetChapterNo &&
        chapter.summary?.trim() &&
        !recallStaleNos.has(chapter.chapterNo)
      ) {
        chapterFingerprints[String(chapter.chapterNo)] = chapterSummaryFingerprint(chapter.summary);
      }
    }
    const recallWith = async (query: string) => {
      // 语义记忆章节数为 0 时完全不发向量查询（显式章号仍走字面召回）。
      const semanticHits =
        memoryCount > 0 && this.projects.retrieveDiscussionEntryHits
          ? (
              await this.projects.retrieveDiscussionEntryHits(input.projectId, query, {
                targetChapterNo: input.targetChapterNo,
                maxCount: Math.max(3, memoryCount * 2),
                chapterFingerprints,
              })
            ).filter((hit) => !recallStaleNos.has(hit.chapterNo))
          : [];
      return recallDiscussionChapterEvidence({
        projectId: input.projectId,
        // 过期摘要先剔除再按章计数，避免失效旧章挤掉有效候选。
        chapters: chapters
          .filter((chapter) => !recallStaleNos.has(chapter.chapterNo))
          .map((chapter) => ({
            chapterNo: chapter.chapterNo,
            title: chapter.title,
            summary: summaryText(chapter),
            ...(chapter.summaryUpdatedAt ? { summaryUpdatedAt: chapter.summaryUpdatedAt } : {}),
            ...(chapter.summaryContentVersion
              ? { summaryContentVersion: chapter.summaryContentVersion }
              : {}),
            ...(chapter.summarySource ? { summarySource: chapter.summarySource } : {}),
            ...(chapter.contentHash ? { contentHash: chapter.contentHash } : {}),
            ...(chapter.updatedAt ? { updatedAt: chapter.updatedAt } : {}),
          })),
        targetChapterNo: input.targetChapterNo,
        queryText: query,
        selectedDirection: directionRelevant ? direction : '',
        autoMemoryCount: memoryCount,
        maxChars: DISCUSSION_MAX_CHARS,
        semanticHits,
      });
    };

    const recall = await recallWith(queryText);

    const priorChapter = chapters.find(
      (chapter) => chapter.chapterNo === input.targetChapterNo - 1
    );
    const priorTail = priorChapter ? tailOf(priorChapter.content, PRIOR_TAIL_CHARS) : '';
    const explicitChapterNo = explicitChapter?.chapterNo;
    // 点名章的历史命中并入点名材料，避免同章情节进入两份材料。
    const historyChapters = recall.chapters.filter(
      (chapter) => chapter.chapterNo !== explicitChapterNo
    );
    const recalledNos = new Set(recall.chapters.map((chapter) => chapter.chapterNo));
    const recentSummaries = chapters
      .filter((chapter) => chapter.chapterNo < input.targetChapterNo)
      .filter(
        (chapter) => !recalledNos.has(chapter.chapterNo) && chapter.chapterNo !== explicitChapterNo
      )
      // 明确换话题时，只在近期摘要里保留与新话题相关或中性的章；
      // 仍属于旧话题的摘要不得借「近期」身份把旧线索带回 Prompt。
      .filter((chapter) => {
        if (!explicitTopicSwitch) {
          return true;
        }
        const tokens = tokenizeDiscussionQuery(chapter.summary);
        const relatedToNewTopic = tokens.some((token) => currentTopicTokens.has(token));
        const relatedToOldTopic = tokens.some((token) => olderTopicTokens.has(token));
        return relatedToNewTopic || !relatedToOldTopic;
      })
      .flatMap((chapter) => {
        if (!recallStaleNos.has(chapter.chapterNo)) {
          return [
            { chapterNo: chapter.chapterNo, title: chapter.title, text: summaryText(chapter) },
          ];
        }
        // 摘要滞后于正文：只给当前正文摘录，旧伏笔不随摘要回流。
        const excerpt = tailOf(chapter.content, 400);
        return excerpt
          ? [{ chapterNo: chapter.chapterNo, title: chapter.title, text: `正文摘录：${excerpt}` }]
          : [];
      })
      .slice(-RECENT_SUMMARY_COUNT);

    const historyBlock =
      historyChapters.length > 0
        ? buildDiscussionEvidenceBlock(historyChapters, DISCUSSION_MAX_CHARS)
        : { text: '', truncated: false };
    const historicalEvidence: DiscussionEvidenceBlock[] = historyBlock.text
      ? [{ chapterNo: historyChapters[0]?.chapterNo ?? 0, blockText: historyBlock.text }]
      : [];
    const explicitChapterMaterials =
      explicitChapter && recallStaleNos.has(explicitChapter.chapterNo)
        ? (() => {
            // 点名章摘要已滞后：只给当前正文摘录，不给旧摘要。
            const excerpt = tailOf(explicitChapter.content, 400);
            return excerpt
              ? [
                  {
                    chapterNo: explicitChapter.chapterNo,
                    title: explicitChapter.title,
                    text: `正文摘录：${excerpt}`,
                  },
                ]
              : [];
          })()
        : explicitChapter
          ? [
              {
                chapterNo: explicitChapter.chapterNo,
                title: explicitChapter.title,
                text: `${summaryText(explicitChapter)}\n正文摘录：${tailOf(explicitChapter.content, 400)}`,
              },
            ]
          : [];

    const requestedCardIds = normalizeDiscussionPersonaCardIds(input.personaCardIds);
    const personaCards = assembleDiscussionPersonaCards({
      requestedIds: requestedCardIds,
      cards:
        requestedCardIds.length > 0
          ? (this.projects.getPersonaCardsByIds?.(input.projectId, requestedCardIds) ?? [])
          : [],
    });
    // 编排器据此把当前项目的角色卡从通用检索证据中排除；旧索引与旧上下文都不得再带入卡正文。
    const personaCardDocumentIds = (this.projects.listPersonaCardOptions?.(input.projectId) ?? [])
      .map((option) => option.id.trim())
      .filter(Boolean);

    return {
      chapters,
      recall,
      historicalTruncated: historyBlock.truncated,
      priorTail,
      recentSummaries,
      historicalEvidence,
      explicitChapterMaterials,
      // Prompt 组装沿用检索的同一判断：被判为无关的旧方向不得再作为本轮当前指示。
      relevantDirection: directionRelevant ? direction : '',
      personaCards,
      personaCardDocumentIds,
    };
  }

  /** 已鉴权的角色卡选择器数据源：只返回标识与名称，不返回卡片内容。 */
  listPersonaCardOptions(projectId: string, userId: string): Array<{ id: string; title: string }> {
    this.projects.checkAccess(projectId, userId);
    return (this.projects.listPersonaCardOptions?.(projectId) ?? []).map((option) => ({
      id: option.id,
      title: option.title,
    }));
  }

  async streamDiscussion(input: {
    projectId: string;
    userId: string;
    question: string;
    targetChapterNo: number;
    history?: DiscussionHistoryMessage[];
    selectedDirection?: string;
    personaCardIds?: string[];
    sse: Pick<SseStreamContext, 'writeEvent' | 'isAborted' | 'abortSignal'>;
  }): Promise<void> {
    input = clampDiscussionInput(input);
    this.validate(input);
    this.projects.checkAccess(input.projectId, input.userId);
    const taskInstruction =
      this.projects.resolveTaskSystemPrompt?.(
        input.projectId,
        NEXT_CHAPTER_DISCUSSION_TEMPLATE_KEY
      ) || NEXT_CHAPTER_DISCUSSION_TASK_INSTRUCTION;
    const materials = await this.buildMaterials(input);
    const prompt = assembleNextChapterDiscussionPrompt({
      question: input.question.trim(),
      targetChapterNo: input.targetChapterNo,
      history: input.history,
      selectedDirection: materials.relevantDirection,
      priorTail: materials.priorTail,
      recentSummaries: materials.recentSummaries,
      historicalEvidence: materials.historicalEvidence,
      outlineSummary: this.projects.getOutlineSummary(input.projectId),
      explicitChapterMaterials: materials.explicitChapterMaterials,
      styleGuideBlock: this.resolveStyleGuideBlock(input.projectId),
      personaCardsBlock: materials.personaCards.blockText,
      ...(materials.historicalTruncated
        ? { contextNote: '历史依据已超出本轮预算并做了裁剪，未展示的旧线索不要当成已核实事实。' }
        : {}),
    });

    input.sse.writeEvent({
      event: 'start',
      chapterNo: input.targetChapterNo,
      stage: NEXT_CHAPTER_DISCUSSION_TEMPLATE_KEY,
    });

    let streamTraceId = '';
    const result = await this.gateway.streamGeneration({
      orchestratorUrl: this.projects.getRagOrchestratorUrl(),
      projectId: input.projectId,
      prompt,
      templateKey: NEXT_CHAPTER_DISCUSSION_TEMPLATE_KEY,
      systemPromptOverride: taskInstruction,
      context: {
        chapterNo: input.targetChapterNo,
        projectSystemPromptOverride: this.projects.resolveProjectSystemPromptText(input.projectId),
        nextChapterDiscussionInstructionVersion: 'next-chapter-discussion-v1',
        omitNextChapterHead: true,
        // 讨论材料已由服务端组装，关闭编排器侧重复的前章尾部/近期摘要注入。
        priorChapterTailChars: 0,
        discussionEvidence: {
          recalledChapterNos: materials.recall.chapters.map((chapter) => chapter.chapterNo),
          autoLimit: materials.recall.meta.autoLimit,
          selectedCount: materials.recall.meta.selectedCount,
          budgetTruncated: materials.historicalTruncated,
        },
        // 报告由生成链路确认后才回报：编排器在模型调用成功结束的事件里原样回传。
        discussionPersonaCardReport: materials.personaCards.report,
        ...(materials.personaCardDocumentIds.length > 0
          ? { discussionPersonaCardDocumentIds: materials.personaCardDocumentIds }
          : {}),
      },
      callbacks: {
        onStart: (traceId) => {
          streamTraceId = traceId;
        },
        onContent: (piece) => input.sse.writeEvent({ event: 'content', data: piece }),
        onError: (message) => input.sse.writeEvent({ event: 'error', data: message }),
      },
      signal: input.sse.abortSignal,
    });

    if (input.sse.isAborted()) {
      return;
    }
    if (result.errorMessage) {
      input.sse.writeEvent({
        event: 'end',
        traceId: result.traceId || streamTraceId,
        chapterNo: input.targetChapterNo,
        completed: false,
        error: result.errorMessage,
        // 生成链路未确认：不得回报任何带入结果，界面按暂无结果处理。
      });
      return;
    }
    input.sse.writeEvent({
      event: 'end',
      traceId: result.traceId || streamTraceId,
      chapterNo: input.targetChapterNo,
      completed: result.completed === true,
      finishReason: result.finishReason ?? null,
      ...(result.personaCards ? { personaCards: result.personaCards } : {}),
    });
  }

  /** 整理成可编辑大纲草案：返回草案与随大纲交接的、有界来源引用。 */
  async organizeOutline(input: {
    projectId: string;
    userId: string;
    question: string;
    targetChapterNo: number;
    history?: DiscussionHistoryMessage[];
    selectedDirection?: string;
    personaCardIds?: string[];
  }): Promise<{
    outlineText: string;
    goal: string;
    evidenceRefs: DiscussionEvidenceRef[];
    /** 生成链路确认后的带入报告；缺省表示无法确认是否入模。 */
    personaCards?: DiscussionPersonaCardReportItem[];
    traceId: string;
    completed: boolean;
  }> {
    input = clampDiscussionInput(input);
    this.validate(input);
    this.projects.checkAccess(input.projectId, input.userId);
    const taskInstruction =
      this.projects.resolveTaskSystemPrompt?.(
        input.projectId,
        NEXT_CHAPTER_DISCUSSION_TEMPLATE_KEY
      ) || NEXT_CHAPTER_DISCUSSION_TASK_INSTRUCTION;
    const materials = await this.buildMaterials(input);
    const prompt = assembleOutlineOrganizePrompt({
      question: input.question.trim(),
      history: input.history,
      selectedDirection: materials.relevantDirection,
      targetChapterNo: input.targetChapterNo,
      outlineSummary: this.projects.getOutlineSummary(input.projectId),
      historicalEvidence: materials.historicalEvidence,
      priorTail: materials.priorTail,
      recentSummaries: materials.recentSummaries,
      explicitChapterMaterials: materials.explicitChapterMaterials,
      styleGuideBlock: this.resolveStyleGuideBlock(input.projectId),
      personaCardsBlock: materials.personaCards.blockText,
      ...(materials.historicalTruncated
        ? { contextNote: '历史依据已超出本轮预算并做了裁剪，未展示的旧线索不要当成已核实事实。' }
        : {}),
    });
    const result = await this.gateway.generateText({
      orchestratorUrl: this.projects.getRagOrchestratorUrl(),
      projectId: input.projectId,
      prompt,
      templateKey: NEXT_CHAPTER_DISCUSSION_TEMPLATE_KEY,
      systemPromptOverride: taskInstruction,
      context: {
        chapterNo: input.targetChapterNo,
        organizeOutline: true,
        omitNextChapterHead: true,
        discussionPersonaCardReport: materials.personaCards.report,
        ...(materials.personaCardDocumentIds.length > 0
          ? { discussionPersonaCardDocumentIds: materials.personaCardDocumentIds }
          : {}),
      },
      maxTokens: DISCUSSION_OUTLINE_MAX_OUTPUT_TOKENS,
    });
    if (!result.ok || !result.text.trim()) {
      throw new BadRequestException({
        code: 1300,
        message: result.errorMessage || '整理章节大纲失败',
      });
    }
    const outlineText = result.text.trim().slice(0, DISCUSSION_OUTLINE_MAX_CHARS);
    const evidenceRefs = buildDiscussionEvidenceRefs(materials.recall.chapters);
    return {
      outlineText,
      goal: (materials.relevantDirection || input.question).trim().slice(0, 500),
      evidenceRefs,
      ...(result.personaCards ? { personaCards: result.personaCards } : {}),
      traceId: result.traceId,
      // 达到输出上限时保留已生成草案，由前端提示「大纲未完整生成」并允许重试。
      completed: result.completed !== false && result.finishReason !== 'length',
    };
  }

  getRagOrchestratorUrl(): string {
    return this.projects.getRagOrchestratorUrl();
  }

  /**
   * 正文生成前的唯一复核点：按作者锁定的章号、最终确认的大纲与当前来源，
   * 决定复用已核实依据还是按新大纲重新选取。前端和采纳阶段都不再单独裁剪引用。
   */
  async reconcileDraftSources(input: {
    projectId: string;
    userId: string;
    chapterNo: number;
    confirmedOutlineText: string;
    evidenceRefs: DiscussionEvidenceRef[];
  }): Promise<{
    chapterNo: number;
    outlineDigest: string;
    discussionSources: DiscussionEvidenceRef[];
    /** 采纳依据所在章正文已变、摘要未重算：这些章的摘要不能再随正文生成注入。 */
    staleChapterNos: number[];
    reselected: boolean;
  }> {
    this.projects.checkAccess(input.projectId, input.userId);
    const chapterNo = Math.trunc(Number(input.chapterNo));
    const outlineText = String(input.confirmedOutlineText ?? '').trim();
    if (!Number.isFinite(chapterNo) || chapterNo <= 0 || !outlineText) {
      throw new BadRequestException({
        code: 1503,
        message: '生成目标章与已确认大纲不能为空',
      });
    }
    const chapters = this.projects.getChapters(input.projectId);
    // 目标章必须是尚未创建的新章；另一标签页保存同章后这里会变成冲突。
    if (
      chapters.some((chapter) => chapter.chapterNo === chapterNo) ||
      chapterNo !== Math.max(0, ...chapters.map((chapter) => chapter.chapterNo)) + 1
    ) {
      throw new BadRequestException({
        code: 1309,
        message: `第 ${chapterNo} 章已被保存或不再是待写章`,
        error: 'WORKBENCH_TARGET_CONFLICT',
      });
    }

    const draftState = this.projects.getWorkbenchDiscussionState?.(input.projectId, chapterNo);
    const outlineDigest = chapterOutlineFingerprint(outlineText);
    const adoptedDigest =
      draftState?.outlineDigest ??
      (draftState?.narrativeSummary?.trim()
        ? chapterOutlineFingerprint(draftState.narrativeSummary)
        : undefined);
    const sourceRefs =
      input.evidenceRefs?.length > 0
        ? input.evidenceRefs
        : ((draftState?.discussionEvidenceRefs as DiscussionEvidenceRef[] | undefined) ?? []);
    const outlineChanged = Boolean(adoptedDigest && adoptedDigest !== outlineDigest);

    const chapterInputs: DiscussionChapterInput[] = chapters.map((chapter) => ({
      chapterNo: chapter.chapterNo,
      title: chapter.title,
      summary: chapter.summary,
      // 摘要可能滞后于正文，两条复核路径都要用当前正文核对旧线索。
      ...(chapter.content ? { content: chapter.content } : {}),
      ...(chapter.contentHash ? { contentHash: chapter.contentHash } : {}),
      ...(chapter.summaryUpdatedAt
        ? {
            summaryUpdatedAt:
              chapter.summaryUpdatedAt instanceof Date
                ? chapter.summaryUpdatedAt.toISOString()
                : chapter.summaryUpdatedAt,
          }
        : {}),
      ...(chapter.summaryContentVersion
        ? { summaryContentVersion: chapter.summaryContentVersion }
        : {}),
      ...(chapter.updatedAt
        ? {
            updatedAt:
              chapter.updatedAt instanceof Date
                ? chapter.updatedAt.toISOString()
                : chapter.updatedAt,
          }
        : {}),
    }));
    // 采纳后正文变了（ref 版本不一致）或摘要比正文旧，都不再作为本次取材来源。
    const refStaleNos = new Set(findStaleSummaryChapterNos(sourceRefs, chapterInputs));
    const recallStaleNos = new Set(findSummaryPredatingContentChapterNos(chapterInputs));
    const excludedNos = new Set([...refStaleNos, ...recallStaleNos]);

    // 即使没有引用且大纲未改，也要把已知过期章交给生成侧降级，
    // 防止它们从近期摘要或语义记忆回流到正文 Prompt。
    if (sourceRefs.length === 0 && !outlineChanged) {
      return {
        chapterNo,
        outlineDigest,
        discussionSources: [],
        staleChapterNos: [...excludedNos].sort((a, b) => a - b),
        reselected: false,
      };
    }

    // 大纲语义变了：按最终大纲重新召回；即使草案没有旧引用也要召回新线索。
    // 重选同样先排除失效章：旧引用已证明正文换版、摘要又未按新版重存时，
    // 不能仅因缺少 summaryContentVersion/时间戳就放行；作者重存摘要后该章自动恢复。
    if (outlineChanged) {
      const recalledChapterInputs = chapterInputs.filter(
        (chapter) => !excludedNos.has(chapter.chapterNo)
      );
      const memoryCount = this.projects.getChapterSummaryMemoryCount(input.projectId);
      const chapterFingerprints: Record<string, string> = {};
      for (const chapter of recalledChapterInputs) {
        if (chapter.chapterNo < chapterNo && chapter.summary?.trim()) {
          chapterFingerprints[String(chapter.chapterNo)] = chapterSummaryFingerprint(
            chapter.summary
          );
        }
      }
      const semanticHits: DiscussionSemanticHit[] =
        memoryCount > 0 && this.projects.retrieveDiscussionEntryHits
          ? (
              await this.projects.retrieveDiscussionEntryHits(input.projectId, outlineText, {
                targetChapterNo: chapterNo,
                maxCount: Math.max(3, memoryCount * 2),
                chapterFingerprints,
              })
            ).filter((hit) => !excludedNos.has(hit.chapterNo))
          : [];
      const recall = recallDiscussionChapterEvidence({
        projectId: input.projectId,
        chapters: recalledChapterInputs,
        targetChapterNo: chapterNo,
        queryText: outlineText,
        // 大纲已换线索时不能再被采纳时的旧方向带偏。
        autoMemoryCount: memoryCount,
        semanticHits,
        // 正文已改而摘要未同步时，摘要派生的旧线索不再当成已写事实。
        verifyAgainstContent: true,
      });
      const discussionSources = buildDiscussionEvidenceRefs(recall.chapters).map((ref) => ({
        ...ref,
        outlineDigest,
      }));
      return {
        chapterNo,
        outlineDigest,
        discussionSources,
        staleChapterNos: [...excludedNos].sort((a, b) => a - b),
        reselected: true,
      };
    }

    const verified = verifyDiscussionEvidenceRefs({
      refs: sourceRefs,
      chapters: chapterInputs,
      targetChapterNo: chapterNo,
      outlineText,
      requireOutlineMatch: false,
      verifyAgainstContent: true,
      maxChapters: 12,
    });
    const discussionSources = buildDiscussionEvidenceRefs(
      verified.chapters.filter((chapter) => !excludedNos.has(chapter.chapterNo))
    ).map((ref) => ({
      ...ref,
      outlineDigest,
    }));
    return {
      chapterNo,
      outlineDigest,
      discussionSources,
      staleChapterNos: [...excludedNos].sort((a, b) => a - b),
      reselected: discussionSources.length !== sourceRefs.length,
    };
  }

  /** 采纳草案：先复核目标章仍是下一章，再写入工作台状态。 */
  async adoptOutline(input: {
    projectId: string;
    userId: string;
    targetChapterNo: number;
    outlineText: string;
    goal: string;
    evidenceRefs: DiscussionEvidenceRef[];
    overwrite?: boolean;
  }): Promise<{
    targetChapterNo: number;
    outlineId: string;
    evidenceRefs: DiscussionEvidenceRef[];
  }> {
    this.projects.checkAccess(input.projectId, input.userId);
    const outlineText = String(input.outlineText ?? '').trim();
    if (!outlineText) {
      throw new BadRequestException({ code: 1503, message: '大纲草案不能为空' });
    }
    this.validate({ ...input, question: outlineText });
    const chapters = this.projects.getChapters(input.projectId);
    const outlineFingerprint = chapterOutlineFingerprint(outlineText);
    // 采纳只确认来源记录仍可核对；最终是否仍相关由生成前的统一复核决定。
    const validRefs = (input.evidenceRefs ?? []).filter((ref) => {
      if (
        !ref ||
        !Number.isFinite(ref.chapterNo) ||
        ref.chapterNo >= input.targetChapterNo ||
        typeof ref.fingerprint !== 'string'
      ) {
        return false;
      }
      const chapter = chapters.find((item) => item.chapterNo === ref.chapterNo);
      if (!chapter) {
        return false;
      }
      const summary = summaryText(chapter);
      const contentVersion = discussionContentVersion(chapter);
      // 作者按原内容重存摘要后，该章以当前正文版本确认，旧引用版本不再作为失效依据。
      const confirmedForCurrent =
        Boolean(chapter.summaryContentVersion) && chapter.summaryContentVersion === contentVersion;
      return (
        (ref.hits ?? []).some((hit) => summary.includes(hit)) &&
        ref.fingerprint === chapterSummaryFingerprint(summary) &&
        (confirmedForCurrent ||
          !ref.contentVersion ||
          !contentVersion ||
          ref.contentVersion === contentVersion)
      );
    });
    // 语义引用绑定采纳时的大纲版本；标点变化不改变绑定。
    const refsWithDigest = validRefs.map((ref) => ({ ...ref, outlineDigest: outlineFingerprint }));
    const adopted = this.projects.adoptDiscussionOutline(
      input.projectId,
      input.targetChapterNo,
      {
        outlineText,
        goal: String(input.goal ?? '')
          .trim()
          .slice(0, 500),
        evidenceRefs: refsWithDigest,
        outlineDigest: outlineFingerprint,
        overwrite: input.overwrite === true,
      },
      input.userId
    );
    if (adopted === 'draft_conflict') {
      throw new BadRequestException({
        code: 1307,
        message: `第 ${input.targetChapterNo} 章在工作台已有草稿，请确认是否替换`,
        error: 'WORKBENCH_DRAFT_CONFLICT',
      });
    }
    if (adopted === 'chapter_conflict') {
      throw new BadRequestException({
        code: 1309,
        message: `第 ${input.targetChapterNo} 章已被另一操作保存，请保留草案后处理冲突`,
        error: 'WORKBENCH_TARGET_CONFLICT',
      });
    }
    if (!adopted) {
      throw new BadRequestException({
        code: 1309,
        message: `第 ${input.targetChapterNo} 章已被保存，请另开讨论`,
        error: 'TARGET_CHAPTER_STALE',
      });
    }
    return {
      targetChapterNo: input.targetChapterNo,
      outlineId: `discussion-${input.targetChapterNo}-${chapterSummaryFingerprint(outlineText)}`,
      evidenceRefs: refsWithDigest,
    };
  }

  /** 讨论目标与材料摘要，供工作台初始化面板。 */
  getDiscussionTarget(
    projectId: string,
    userId: string
  ): {
    targetChapterNo: number;
    outlineSummary: string;
    memoryCount: number;
  } {
    this.projects.checkAccess(projectId, userId);
    const chapters = this.projects.getChapters(projectId);
    const targetChapterNo = resolveNextChapterNo(chapters);
    return {
      targetChapterNo,
      outlineSummary: this.projects.getOutlineSummary(projectId),
      memoryCount: this.projects.getChapterSummaryMemoryCount(projectId),
    };
  }
}
