import { computed, readonly, ref, shallowRef } from 'vue';

import type {
  DiscussionEvidenceRef,
  DiscussionHistoryMessage,
  DiscussionPersonaCardReportItem,
  DiscussionReferenceChapterReportItem,
  NextChapterDiscussionEndEvent,
  SseStreamOptions,
} from '../services/api';
import { normalizePersonaCardIds } from '../utils/discussionPersonaCards';
import {
  normalizeReferenceChapterNos,
  normalizeReferenceChapterReport,
} from '../utils/discussionReferenceChapters';

export interface NextChapterDiscussionSnapshot {
  messages: DiscussionHistoryMessage[];
  selectedDirection: string;
  selectedPersonaCardIds?: string[];
  referenceChapterNos?: number[];
  outlineReferenceChapters?: DiscussionReferenceChapterReportItem[];
  outlineDraft: string;
  editedOutline?: string;
  /** 整理接口返回的本章目标；采纳时以它为准，不回退面板里可能已过期的旧方向。 */
  outlineGoal?: string;
  evidenceRefs: DiscussionEvidenceRef[];
}

export interface NextChapterDiscussionApi {
  streamNextChapterDiscussion(
    projectId: string,
    payload: {
      question: string;
      targetChapterNo: number;
      history?: DiscussionHistoryMessage[];
      selectedDirection?: string;
      personaCardIds?: string[];
      referenceChapterNos?: number[];
    },
    callbacks: {
      onContent?: (text: string) => void;
      onThinking?: () => void;
      onEnd?: (event: NextChapterDiscussionEndEvent) => void;
      onError?: (message: string) => void;
    },
    options?: SseStreamOptions
  ): Promise<void>;
  organizeNextChapterOutline(
    projectId: string,
    payload: {
      question: string;
      targetChapterNo: number;
      history?: DiscussionHistoryMessage[];
      selectedDirection?: string;
      personaCardIds?: string[];
      referenceChapterNos?: number[];
    }
  ): Promise<{
    outlineText: string;
    goal: string;
    evidenceRefs: DiscussionEvidenceRef[];
    traceId?: string;
    /** 大纲未被输出预算截断时为 true；false 表示只拿到部分草案。 */
    completed?: boolean;
    personaCards?: DiscussionPersonaCardReportItem[];
    referenceChapters?: DiscussionReferenceChapterReportItem[];
  }>;
}

// 与 NextChapterDiscussionRequest.history 的 OpenAPI 上限保持一致。
const HISTORY_WINDOW_MESSAGES = 40;

export function useNextChapterDiscussion(input: {
  projectId: string | (() => string);
  targetChapterNo: number | (() => number);
  api: NextChapterDiscussionApi;
  onSnapshot?: (snapshot: NextChapterDiscussionSnapshot) => void;
}) {
  const resolveProjectId = () =>
    typeof input.projectId === 'function' ? input.projectId() : input.projectId;
  const resolveTargetChapterNo = () =>
    typeof input.targetChapterNo === 'function' ? input.targetChapterNo() : input.targetChapterNo;
  const messages = shallowRef<DiscussionHistoryMessage[]>([]);
  const streaming = ref(false);
  const replyStage = ref<'waiting' | 'thinking' | 'replying' | null>(null);
  const latestReplyIndex = ref(-1);
  const organizing = ref(false);
  const error = ref('');
  /** 错误来源：讨论回复 or 整理大纲；面板据此决定「重试」走哪条路径。 */
  const errorKind = ref<'discussion' | 'outline' | null>(null);
  const selectedDirection = ref('');
  const selectedPersonaCardIds = ref<string[]>([]);
  const referenceChapterNos = shallowRef<number[]>();
  const outlineReferenceChapters = shallowRef<DiscussionReferenceChapterReportItem[]>();
  /** 当前草案的角色卡带入报告；null 表示无法确认是否入模。 */
  const outlinePersonaCards = shallowRef<DiscussionPersonaCardReportItem[] | null>(null);
  const outlineDraft = ref('');
  const editedOutline = ref('');
  /** 整理接口返回的本章目标；空串表示未知（老存档），采纳侧退回当前话题的最后一问。 */
  const outlineGoal = ref('');
  const evidenceRefs = shallowRef<DiscussionEvidenceRef[]>([]);

  let generation = 0;
  let inflight: AbortController | null = null;

  function snapshot(): NextChapterDiscussionSnapshot {
    return {
      messages: messages.value,
      selectedDirection: selectedDirection.value,
      selectedPersonaCardIds: selectedPersonaCardIds.value,
      referenceChapterNos: referenceChapterNos.value,
      outlineReferenceChapters: outlineReferenceChapters.value,
      outlineDraft: outlineDraft.value,
      editedOutline: editedOutline.value,
      outlineGoal: outlineGoal.value,
      evidenceRefs: evidenceRefs.value,
    };
  }

  function emitSnapshot() {
    input.onSnapshot?.(snapshot());
  }

  function buildHistory(currentQuestion?: string): DiscussionHistoryMessage[] {
    const history = messages.value.slice(-(HISTORY_WINDOW_MESSAGES + 1));
    if (currentQuestion !== undefined) {
      const lastUser = history.filter((message) => message.role === 'user').at(-1);
      // 整理从最后一问取本轮指示，只移除该条提问，保留助手回复和更早的记录。
      if (lastUser?.content.trim() === currentQuestion) {
        history.splice(history.lastIndexOf(lastUser), 1);
      }
    }
    // 报告是展示数据：发给模型的消息历史只保留角色、内容与未完成标记。
    return history.slice(-HISTORY_WINDOW_MESSAGES).map((message) => ({
      role: message.role,
      content: message.content,
      ...(message.incomplete ? { incomplete: true } : {}),
    }));
  }

  function hydrate(restored: NextChapterDiscussionSnapshot) {
    if (streaming.value || messages.value.length > 0) {
      return;
    }
    messages.value = restored.messages.map((message) => ({
      role: message.role === 'user' ? 'user' : 'assistant',
      content: message.content,
      ...(message.incomplete ? { incomplete: true } : {}),
      ...(Array.isArray(message.personaCards) ? { personaCards: message.personaCards } : {}),
      ...(Array.isArray(message.referenceChapters)
        ? { referenceChapters: message.referenceChapters }
        : {}),
    }));
    selectedDirection.value = restored.selectedDirection ?? '';
    selectedPersonaCardIds.value = normalizePersonaCardIds(restored.selectedPersonaCardIds);
    referenceChapterNos.value = Array.isArray(restored.referenceChapterNos)
      ? normalizeReferenceChapterNos(restored.referenceChapterNos)
      : undefined;
    outlineReferenceChapters.value = normalizeReferenceChapterReport(
      restored.outlineReferenceChapters
    );
    outlineDraft.value = restored.outlineDraft ?? '';
    // 作者手改优先于 AI 原稿，否则刷新会把编辑内容冲掉。
    editedOutline.value = restored.editedOutline ?? restored.outlineDraft ?? '';
    outlineGoal.value = String(restored.outlineGoal ?? '').trim();
    evidenceRefs.value = restored.evidenceRefs ?? [];
    emitSnapshot();
  }

  function resetConversation() {
    generation += 1;
    inflight?.abort();
    inflight = null;
    messages.value = [];
    error.value = '';
    errorKind.value = null;
    selectedDirection.value = '';
    outlineReferenceChapters.value = undefined;
    outlinePersonaCards.value = null;
    outlineDraft.value = '';
    editedOutline.value = '';
    outlineGoal.value = '';
    evidenceRefs.value = [];
    streaming.value = false;
    replyStage.value = null;
    latestReplyIndex.value = -1;
    organizing.value = false;
  }

  function detach() {
    resetConversation();
    selectedPersonaCardIds.value = [];
    referenceChapterNos.value = undefined;
  }

  async function clearDiscussion(
    persist: (snapshot: NextChapterDiscussionSnapshot) => Promise<void>
  ): Promise<boolean> {
    const ownGeneration = generation;
    await persist({
      messages: [],
      selectedDirection: '',
      selectedPersonaCardIds: [...selectedPersonaCardIds.value],
      referenceChapterNos: referenceChapterNos.value,
      outlineDraft: '',
      evidenceRefs: [],
    });
    if (ownGeneration !== generation) return false;
    resetConversation();
    return true;
  }

  function setDirection(value: string) {
    selectedDirection.value = String(value ?? '').slice(0, 2000);
    emitSnapshot();
  }

  function setSelectedPersonaCardIds(ids: unknown) {
    selectedPersonaCardIds.value = normalizePersonaCardIds(ids);
    emitSnapshot();
  }

  function setReferenceChapterNos(chapterNos: number[]) {
    referenceChapterNos.value = normalizeReferenceChapterNos(chapterNos);
    emitSnapshot();
  }

  function setEditedOutline(value: string) {
    editedOutline.value = String(value ?? '');
    emitSnapshot();
  }

  async function send(question: string): Promise<boolean> {
    const trimmed = String(question ?? '').trim();
    if (!trimmed || streaming.value) {
      return false;
    }
    const history = buildHistory();
    messages.value = [...messages.value, { role: 'user', content: trimmed }];
    emitSnapshot();

    streaming.value = true;
    replyStage.value = 'waiting';
    latestReplyIndex.value = messages.value.length;
    error.value = '';
    errorKind.value = null;
    const ownGeneration = generation;
    const controller = new AbortController();
    inflight = controller;
    let answer = '';
    let assistantStarted = false;
    let failed = false;
    let completed = false;
    let report: DiscussionPersonaCardReportItem[] | undefined;
    let referenceReport: DiscussionReferenceChapterReportItem[] | undefined;

    const writeAssistant = (incomplete: boolean) => {
      if (ownGeneration !== generation) {
        return;
      }
      const base = assistantStarted ? messages.value.slice(0, -1) : messages.value;
      assistantStarted = true;
      messages.value = [
        ...base,
        {
          role: 'assistant' as const,
          content: answer,
          ...(incomplete ? { incomplete: true } : {}),
          ...(report ? { personaCards: report } : {}),
          ...(referenceReport ? { referenceChapters: referenceReport } : {}),
        },
      ];
    };

    try {
      await input.api.streamNextChapterDiscussion(
        resolveProjectId(),
        {
          question: trimmed,
          targetChapterNo: resolveTargetChapterNo(),
          history: history.length > 0 ? history : undefined,
          selectedDirection: selectedDirection.value || undefined,
          personaCardIds: [...selectedPersonaCardIds.value],
          referenceChapterNos: referenceChapterNos.value,
        },
        {
          onThinking: () => {
            if (ownGeneration === generation && replyStage.value === 'waiting') {
              replyStage.value = 'thinking';
            }
          },
          onContent: (piece) => {
            if (ownGeneration !== generation || !piece) return;
            replyStage.value = 'replying';
            answer += piece;
            writeAssistant(true);
          },
          onEnd: (event) => {
            if (ownGeneration !== generation) {
              return;
            }
            completed = event.completed === true;
            // 报告归属本次回复：结束帧缺失报告时保持未知，界面显示暂无结果。
            if (Array.isArray(event.personaCards)) {
              report = event.personaCards;
            }
            referenceReport = normalizeReferenceChapterReport(event.referenceChapters);
            if (!event.completed) {
              failed = true;
              errorKind.value = 'discussion';
              error.value = event.error || '讨论回答未完成，请重试';
            }
            writeAssistant(!completed);
          },
          onError: (message) => {
            if (ownGeneration !== generation) {
              return;
            }
            failed = true;
            errorKind.value = 'discussion';
            error.value = message;
            writeAssistant(true);
          },
        },
        { signal: controller.signal }
      );
    } catch (err) {
      if (ownGeneration === generation) {
        failed = true;
        errorKind.value = 'discussion';
        error.value = err instanceof Error ? err.message : '讨论请求失败';
        writeAssistant(true);
      }
    } finally {
      if (ownGeneration === generation) {
        // 流在结束帧前断开时，请求库可能既不报错也不给终态，必须显式提示重试。
        if (!completed && !failed) {
          failed = true;
          errorKind.value = 'discussion';
          error.value = '讨论回答未完成，请重试';
          writeAssistant(true);
        }
        streaming.value = false;
        replyStage.value = null;
        if (inflight === controller) {
          inflight = null;
        }
        emitSnapshot();
      } else {
        failed = true;
      }
    }
    return !failed;
  }

  async function organize(question: string): Promise<NextChapterDiscussionSnapshot | null> {
    const trimmed = String(question ?? '').trim();
    if (!trimmed || organizing.value || streaming.value) {
      return null;
    }
    organizing.value = true;
    error.value = '';
    errorKind.value = null;
    const ownGeneration = generation;
    const projectId = resolveProjectId();
    const targetChapterNo = resolveTargetChapterNo();
    const stillOwned = () =>
      ownGeneration === generation &&
      projectId === resolveProjectId() &&
      targetChapterNo === resolveTargetChapterNo();
    try {
      const result = await input.api.organizeNextChapterOutline(projectId, {
        question: trimmed,
        targetChapterNo,
        history: buildHistory(trimmed),
        selectedDirection: selectedDirection.value || undefined,
        personaCardIds: [...selectedPersonaCardIds.value],
        referenceChapterNos: referenceChapterNos.value,
      });
      // 切换项目/目标章或关闭面板后，旧请求的晚到结果不得写入新会话。
      if (!stillOwned()) {
        return null;
      }
      if (result.completed === false) {
        errorKind.value = 'outline';
        if (outlineDraft.value || editedOutline.value) {
          error.value = '大纲未完整生成，原草案已保留，可重试。';
          return null;
        }
        error.value = '大纲未完整生成，已保留本次生成的片段，可重试。';
      }
      outlineDraft.value = result.outlineText;
      editedOutline.value = result.outlineText;
      outlineGoal.value = String(result.goal ?? '').trim();
      evidenceRefs.value = result.evidenceRefs ?? [];
      outlinePersonaCards.value = Array.isArray(result.personaCards) ? result.personaCards : null;
      outlineReferenceChapters.value = normalizeReferenceChapterReport(result.referenceChapters);
      emitSnapshot();
      return snapshot();
    } catch (err) {
      // 旧项目或旧目标章的整理失败不得改写当前会话。
      if (!stillOwned()) {
        return null;
      }
      errorKind.value = 'outline';
      error.value = err instanceof Error ? err.message : '整理章节大纲失败';
      return null;
    } finally {
      if (stillOwned()) {
        organizing.value = false;
      }
    }
  }

  return {
    messages: readonly(messages),
    streaming: readonly(streaming),
    replyStage: readonly(replyStage),
    latestReplyIndex: readonly(latestReplyIndex),
    organizing: readonly(organizing),
    error: readonly(error),
    errorKind: readonly(errorKind),
    selectedDirection: readonly(selectedDirection),
    selectedPersonaCardIds: readonly(selectedPersonaCardIds),
    referenceChapterNos: readonly(referenceChapterNos),
    outlineReferenceChapters: readonly(outlineReferenceChapters),
    outlinePersonaCards: readonly(outlinePersonaCards),
    outlineDraft: readonly(outlineDraft),
    editedOutline: readonly(editedOutline),
    outlineGoal: readonly(outlineGoal),
    evidenceRefs: readonly(evidenceRefs),
    hasMessages: computed(() => messages.value.length > 0),
    hydrate,
    detach,
    clearDiscussion,
    setDirection,
    setSelectedPersonaCardIds,
    setReferenceChapterNos,
    setEditedOutline,
    send,
    organize,
  };
}
