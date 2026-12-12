import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import {
  apiClient,
  type ChapterUpsertResult,
  type EvidenceSelectionReceipt,
  type CitationItem,
  type ConsistencyNote,
  type DiscussionEvidenceRef,
  type GenerationPhase,
  type UsedRelationEventItem,
  type WriteChapterOutlineResult,
} from '../services/api';
import {
  applyAiTaskProgressEvent,
  cancelAiTaskProgress,
  completeAiTaskProgress,
  createAiTaskProgressState,
  failAiTaskProgress,
  resetAiTaskProgress,
  startAiTaskProgress,
} from '../composables/useAiTaskProgress';
import { isSseAbortError } from '../utils/sseStream';
import { presentError, presentErrorFromCaught } from '../utils/pageFeedback';

function newAuthorOperationId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export type GenerationStatus = 'idle' | 'streaming' | 'done' | 'error';
export type OutlineStatus = 'idle' | 'streaming' | 'done' | 'error';

export const useGenerationStore = defineStore('generation', () => {
  const status = ref<GenerationStatus>('idle');
  const traceId = ref('');
  const authorOperationId = ref('');
  const chapterNo = ref(1);
  const draftText = ref('');
  const originalDraftText = ref('');
  const draftEdited = computed(
    () => status.value === 'done' && draftText.value !== originalDraftText.value
  );
  const citations = ref<CitationItem[]>([]);
  const consistencyNotes = ref<ConsistencyNote[]>([]);
  const usedRelationEvents = ref<UsedRelationEventItem[]>([]);
  const errorMessage = ref('');
  const accepting = ref(false);
  const generationPhase = ref<GenerationPhase | null>(null);
  const phasePanelCollapsed = ref(false);
  const aiTaskProgress = createAiTaskProgressState();
  let outlineAbortController: AbortController | null = null;
  let draftAbortController: AbortController | null = null;
  /** 每次重置或重新发起时递增；旧流的迟到事件按来源令牌丢弃。 */
  let outlineStreamToken = 0;
  let draftStreamToken = 0;
  let workbenchScope: string | undefined;

  const outlineStatus = ref<OutlineStatus>('idle');
  const outlineEvidenceSelection = ref<EvidenceSelectionReceipt>();
  const draftEvidenceSelection = ref<EvidenceSelectionReceipt>();
  const outlineText = ref('');
  const outlineId = ref('');
  const outlineTraceId = ref('');
  const outlineConfirmed = ref(false);
  const outlineErrorMessage = ref('');
  /** 讨论采纳的大纲来源；正文生成时按当前大纲复核后带入。 */
  const discussionEvidenceRefs = ref<DiscussionEvidenceRef[]>([]);
  /** 由讨论生成的新章草稿：保存时要求目标章尚未被占用。 */
  const fromDiscussion = ref(false);

  const isStreaming = computed(() => status.value === 'streaming');
  const isDone = computed(() => status.value === 'done');
  const isError = computed(() => status.value === 'error');
  const isIdle = computed(() => status.value === 'idle');
  const isAccepting = computed(() => accepting.value);

  const isOutlineStreaming = computed(() => outlineStatus.value === 'streaming');
  const hasOutline = computed(
    () => outlineStatus.value === 'done' && Boolean(outlineText.value.trim())
  );

  function resetDraft() {
    draftEvidenceSelection.value = undefined;
    draftStreamToken += 1;
    status.value = 'idle';
    traceId.value = '';
    draftText.value = '';
    originalDraftText.value = '';
    citations.value = [];
    consistencyNotes.value = [];
    usedRelationEvents.value = [];
    errorMessage.value = '';
    accepting.value = false;
    generationPhase.value = null;
    phasePanelCollapsed.value = false;
    resetAiTaskProgress(aiTaskProgress);
  }

  function resetOutline() {
    authorOperationId.value = '';
    outlineEvidenceSelection.value = undefined;
    outlineStreamToken += 1;
    outlineStatus.value = 'idle';
    outlineText.value = '';
    outlineId.value = '';
    outlineTraceId.value = '';
    outlineConfirmed.value = false;
    outlineErrorMessage.value = '';
    discussionEvidenceRefs.value = [];
    fromDiscussion.value = false;
  }

  function reset() {
    resetDraft();
    resetOutline();
    chapterNo.value = 1;
  }

  function bindWorkbenchScope(scope: string) {
    if (workbenchScope !== undefined && workbenchScope !== scope) {
      draftAbortController?.abort();
      outlineAbortController?.abort();
      reset();
    }
    workbenchScope = scope;
  }

  function invalidateOutlineConfirmation() {
    outlineConfirmed.value = false;
  }

  function setOutlineText(value: string) {
    if (outlineText.value !== value) {
      outlineText.value = value;
      invalidateOutlineConfirmation();
      // 是否仍相关由项目后端在生成前按最终大纲统一复核，前端不提前丢弃引用。
    }
  }

  function setDraftText(value: string) {
    if (status.value === 'done' && !accepting.value) draftText.value = value;
  }

  /** 采纳讨论草案：建立本章待确认大纲，不调用模型、不创建正文。 */
  function adoptDiscussionOutline(input: {
    chapterNo: number;
    outlineText: string;
    goal: string;
    evidenceRefs: DiscussionEvidenceRef[];
    outlineId?: string;
  }) {
    interruptStreaming();
    resetDraft();
    outlineStreamToken += 1;
    authorOperationId.value = newAuthorOperationId();
    outlineStatus.value = 'done';
    outlineText.value = input.outlineText.trim();
    outlineId.value = input.outlineId || `discussion-${input.chapterNo}`;
    outlineTraceId.value = '';
    outlineConfirmed.value = false;
    outlineErrorMessage.value = '';
    chapterNo.value = input.chapterNo;
    discussionEvidenceRefs.value = input.evidenceRefs ?? [];
    fromDiscussion.value = true;
  }

  function confirmOutline() {
    if (!outlineText.value.trim()) {
      outlineErrorMessage.value = presentError('大纲内容为空，无法确认');
      return false;
    }
    outlineConfirmed.value = true;
    outlineErrorMessage.value = '';
    return true;
  }

  type WriteTask = {
    chapterNo: number;
    goal: string;
    pov: string;
    mustInclude: string[];
    avoid: string[];
    targetWords?: number;
    appearingCharacters?: string[];
    selectedEventIds?: string[];
    selectedEvidenceIds?: string[];
  };

  function interruptStreaming() {
    outlineAbortController?.abort();
    draftAbortController?.abort();
    outlineAbortController = null;
    draftAbortController = null;
    if (outlineStatus.value === 'streaming') {
      outlineStatus.value = 'idle';
      cancelAiTaskProgress(aiTaskProgress, '大纲生成已中断');
    }
    if (status.value === 'streaming') {
      status.value = 'idle';
      cancelAiTaskProgress(aiTaskProgress, '正文生成已中断');
    }
  }

  async function generateOutline(projectId: string, task: WriteTask) {
    resetOutline();
    resetDraft();
    authorOperationId.value = newAuthorOperationId();
    outlineStatus.value = 'streaming';
    outlineText.value = '';
    chapterNo.value = task.chapterNo;
    outlineAbortController?.abort();
    outlineAbortController = new AbortController();
    const token = ++outlineStreamToken;
    const isCurrent = () => token === outlineStreamToken;

    try {
      await apiClient.generateWriteOutlineSSE(
        projectId,
        { ...task, operationId: authorOperationId.value },
        {
          onStart: (event) => {
            if (!isCurrent()) return;
            outlineId.value = event.outlineId;
            outlineTraceId.value = event.traceId;
            chapterNo.value = event.chapterNo;
          },
          onContent: (text) => {
            if (!isCurrent()) return;
            outlineText.value += text;
          },
          onEnd: (result: WriteChapterOutlineResult) => {
            if (!isCurrent()) return;
            outlineEvidenceSelection.value = result.evidenceSelection;
            outlineText.value = result.outlineText;
            outlineId.value = result.outlineId;
            outlineTraceId.value = result.traceId;
            outlineStatus.value = 'done';
            invalidateOutlineConfirmation();
          },
          onError: (msg) => {
            if (!isCurrent()) return;
            outlineErrorMessage.value = presentError(msg);
            outlineStatus.value = 'error';
          },
        },
        { signal: outlineAbortController.signal }
      );
    } catch (error) {
      if (!isCurrent()) {
        return;
      }
      if (isSseAbortError(error)) {
        cancelAiTaskProgress(aiTaskProgress, '大纲生成已中断');
        outlineStatus.value = 'idle';
        return;
      }
      outlineErrorMessage.value = presentErrorFromCaught(error, '生成章节大纲失败');
      outlineStatus.value = 'error';
    } finally {
      if (isCurrent()) {
        outlineAbortController = null;
      }
    }
  }

  async function generate(projectId: string, task: WriteTask) {
    if (!outlineConfirmed.value || !outlineText.value.trim()) {
      errorMessage.value = presentError('请先确认章节大纲后再生成正文');
      return;
    }

    resetDraft();
    if (!authorOperationId.value || chapterNo.value !== task.chapterNo)
      authorOperationId.value = newAuthorOperationId();
    chapterNo.value = task.chapterNo;
    status.value = 'streaming';
    draftText.value = '';
    resetAiTaskProgress(aiTaskProgress);
    startAiTaskProgress(aiTaskProgress, {
      taskKey: 'write.chapter.draft',
      message: '正在生成章节正文…',
    });
    draftAbortController?.abort();
    draftAbortController = new AbortController();
    const token = ++draftStreamToken;
    const isCurrent = () => token === draftStreamToken;
    const sourceChanges: ConsistencyNote[] = [];

    try {
      await apiClient.generateDraftSSE(
        projectId,
        task,
        {
          operationId: authorOperationId.value,
          confirmedOutlineText: outlineText.value.trim(),
          outlineId: outlineId.value || undefined,
          outlineTraceId: outlineTraceId.value || undefined,
        },
        [],
        {
          onPhase: (phase) => {
            if (!isCurrent()) return;
            generationPhase.value = phase;
            phasePanelCollapsed.value = false;
            if (phase === 'content_safety_scan') {
              applyAiTaskProgressEvent(aiTaskProgress, {
                traceId: traceId.value || undefined,
                taskKey: 'write.chapter.draft',
                stage: phase,
                message: '正在执行内容安全扫描…',
              });
            }
          },
          onProgress: (event) => {
            if (!isCurrent() || status.value !== 'streaming') return;
            applyAiTaskProgressEvent(aiTaskProgress, event);
          },
          onStart: (id) => {
            if (!isCurrent() || status.value !== 'streaming') return;
            traceId.value = id;
            applyAiTaskProgressEvent(aiTaskProgress, {
              traceId: id,
              taskKey: 'write.chapter.draft',
              stage: 'start',
              message: '正在整理叙事上下文…',
            });
          },
          onContent: (text) => {
            if (!isCurrent() || status.value !== 'streaming') return;
            draftText.value += text;
          },
          onContentReplace: (text) => {
            if (!isCurrent() || status.value !== 'streaming') return;
            draftText.value = text;
          },
          onEnd: (id, cites, notes, usedEvents, meta) => {
            if (!isCurrent() || status.value !== 'streaming') return;
            draftEvidenceSelection.value = meta?.evidenceSelection;
            traceId.value = id;
            if (meta?.finalText !== undefined) {
              draftText.value = meta.finalText;
            }
            if (meta?.completed === false || !draftText.value.trim()) {
              const message = '正文生成没有返回完整草稿，请重试';
              errorMessage.value = presentError(message);
              status.value = 'error';
              failAiTaskProgress(aiTaskProgress, message, traceId.value || undefined);
              return;
            }
            originalDraftText.value = draftText.value;
            citations.value = cites;
            // 生成前的来源变化提示必须活到收尾，不能被编排器终态告警覆盖。
            consistencyNotes.value = [...sourceChanges, ...notes];
            usedRelationEvents.value = usedEvents;
            status.value = 'done';
            phasePanelCollapsed.value = true;
            completeAiTaskProgress(aiTaskProgress, '章节正文生成完成');
          },
          onSourcesChanged: (msg) => {
            if (!isCurrent() || status.value !== 'streaming') return;
            if (!sourceChanges.some((note) => note.message === msg)) {
              sourceChanges.push({ level: 'warning', message: msg });
              consistencyNotes.value = [...sourceChanges, ...consistencyNotes.value];
            }
          },
          onError: (msg) => {
            if (!isCurrent() || status.value !== 'streaming') return;
            errorMessage.value = presentError(msg);
            status.value = 'error';
            failAiTaskProgress(aiTaskProgress, msg, traceId.value || undefined);
          },
        },
        { signal: draftAbortController.signal },
        outlineConfirmed.value ? discussionEvidenceRefs.value : [],
        fromDiscussion.value
      );
      if (isCurrent() && status.value === 'streaming') {
        const message = '正文生成中断，缺少完成回执，请重试';
        errorMessage.value = presentError(message);
        status.value = 'error';
        failAiTaskProgress(aiTaskProgress, message, traceId.value || undefined);
      }
    } catch (error) {
      if (!isCurrent() || status.value !== 'streaming') {
        return;
      }
      if (isSseAbortError(error)) {
        cancelAiTaskProgress(aiTaskProgress, '正文生成已中断');
        status.value = 'idle';
        return;
      }
      errorMessage.value = presentErrorFromCaught(error, '生成请求失败');
      status.value = 'error';
    } finally {
      if (isCurrent()) {
        draftAbortController = null;
      }
    }
  }

  async function acceptDraft(
    projectId: string,
    chapterNoVal: number
  ): Promise<ChapterUpsertResult | null> {
    if (status.value !== 'done' || accepting.value || !draftText.value.trim()) {
      errorMessage.value = presentError('草稿内容为空，无法接受');
      return null;
    }

    accepting.value = true;
    try {
      return await apiClient.upsertChapter(projectId, {
        writeSource: 'accepted-draft',
        chapterNo: chapterNoVal,
        title: `第${chapterNoVal}章`,
        content: draftText.value,
        ...(fromDiscussion.value ? { createOnly: true } : {}),
      });
    } catch (error) {
      errorMessage.value = presentErrorFromCaught(error, '接受草稿失败');
      return null;
    } finally {
      accepting.value = false;
    }
  }

  return {
    outlineEvidenceSelection,
    draftEvidenceSelection,
    status,
    traceId,
    authorOperationId,
    chapterNo,
    draftText,
    draftEdited,
    citations,
    consistencyNotes,
    usedRelationEvents,
    errorMessage,
    accepting,
    generationPhase,
    phasePanelCollapsed,
    aiTaskProgress,
    outlineStatus,
    outlineText,
    outlineId,
    outlineTraceId,
    outlineConfirmed,
    outlineErrorMessage,
    discussionEvidenceRefs,
    fromDiscussion,
    isStreaming,
    isDone,
    isError,
    isIdle,
    isAccepting,
    isOutlineStreaming,
    hasOutline,
    reset,
    bindWorkbenchScope,
    resetDraft,
    resetOutline,
    invalidateOutlineConfirmation,
    setOutlineText,
    setDraftText,
    confirmOutline,
    adoptDiscussionOutline,
    generateOutline,
    generate,
    interruptStreaming,
    acceptDraft,
  };
});
