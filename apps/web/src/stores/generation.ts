import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import type { ChapterEditBasis } from '@aether-quill/shared-types';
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

type DraftSaveCondition = { createOnly: true } | { expectedEditBasis: ChapterEditBasis };

async function readDraftSaveCondition(
  projectId: string,
  chapterNo: number,
  signal: AbortSignal
): Promise<DraftSaveCondition> {
  const knowledge = await apiClient.getKnowledge(projectId, signal);
  if (!Array.isArray(knowledge?.chapters)) throw new Error('无法读取已保存章节');
  const chapter = knowledge.chapters.find((item) => item.chapterNo === chapterNo);
  if (!chapter) return { createOnly: true };
  const { title, content } = chapter;
  if (typeof title !== 'string' || typeof content !== 'string') {
    throw new Error('无法读取已保存的标题和正文');
  }
  let contentHash = chapter.contentHash;
  if (!contentHash || !/^[0-9a-f]{64}$/.test(contentHash)) {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) throw new Error('无法计算正文版本，请保留草稿后重试');
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(content));
    contentHash = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0')
    ).join('');
  }
  const expectedEditBasis: ChapterEditBasis = { title, contentHash };
  if (chapter.chapterId) expectedEditBasis.chapterId = chapter.chapterId;
  return { expectedEditBasis };
}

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
  let workbenchScope: string | undefined;
  let draftTarget: { projectId: string; chapterNo: number; condition: DraftSaveCondition } | null =
    null;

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

  function clearDraft() {
    draftEvidenceSelection.value = undefined;
    draftTarget = null;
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

  function cancelDraftRequest() {
    draftAbortController?.abort();
    draftAbortController = null;
  }

  function cancelOutlineRequest() {
    outlineAbortController?.abort();
    outlineAbortController = null;
  }

  function resetDraft() {
    cancelDraftRequest();
    clearDraft();
  }

  function resetOutline() {
    cancelOutlineRequest();
    authorOperationId.value = '';
    outlineEvidenceSelection.value = undefined;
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
    if (workbenchScope !== undefined && workbenchScope !== scope) reset();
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
    if (!hasOutline.value) return false;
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
    cancelOutlineRequest();
    cancelDraftRequest();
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
    chapterNo.value = task.chapterNo;
    const request = new AbortController();
    outlineAbortController = request;
    const isCurrentStream = () =>
      outlineAbortController === request &&
      !request.signal.aborted &&
      outlineStatus.value === 'streaming';

    try {
      await apiClient.generateWriteOutlineSSE(
        projectId,
        { ...task, operationId: authorOperationId.value },
        {
          onStart: (event) => {
            if (!isCurrentStream()) return;
            outlineId.value = event.outlineId;
            outlineTraceId.value = event.traceId;
            chapterNo.value = event.chapterNo;
          },
          onContent: (text) => {
            if (!isCurrentStream()) return;
            outlineText.value += text;
          },
          onEnd: (result: WriteChapterOutlineResult) => {
            if (!isCurrentStream()) return;
            if (!result.outlineText.trim()) {
              outlineErrorMessage.value = presentError('大纲生成没有返回完整内容，请重试');
              outlineStatus.value = 'error';
              return;
            }
            outlineEvidenceSelection.value = result.evidenceSelection;
            outlineText.value = result.outlineText;
            outlineId.value = result.outlineId;
            outlineTraceId.value = result.traceId;
            outlineStatus.value = 'done';
            invalidateOutlineConfirmation();
          },
          onError: (msg) => {
            if (!isCurrentStream()) return;
            outlineErrorMessage.value = presentError(msg);
            outlineStatus.value = 'error';
          },
        },
        { signal: request.signal }
      );
      if (isCurrentStream()) {
        outlineErrorMessage.value = presentError('大纲生成中断，缺少完成回执，请重试');
        outlineStatus.value = 'error';
      }
    } catch (error) {
      if (!isCurrentStream()) {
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
      if (outlineAbortController === request) {
        outlineAbortController = null;
      }
    }
  }

  async function generate(projectId: string, task: WriteTask) {
    if (accepting.value) return false;
    const confirmedOutlineText = outlineText.value.trim();
    if (!outlineConfirmed.value || !confirmedOutlineText) {
      errorMessage.value = presentError('请先确认章节大纲后再生成正文');
      return false;
    }
    const targetChapterNo = task.chapterNo;
    const discussion = fromDiscussion.value;
    if (discussion && targetChapterNo !== chapterNo.value) return false;

    cancelDraftRequest();
    if (status.value === 'streaming') {
      status.value = 'idle';
      cancelAiTaskProgress(aiTaskProgress, '正文生成已中断');
    }
    const request = new AbortController();
    draftAbortController = request;
    const isCurrent = () => draftAbortController === request && !request.signal.aborted;
    const sourceChanges: ConsistencyNote[] = [];
    let generating = false;

    try {
      const condition: DraftSaveCondition = discussion
        ? { createOnly: true }
        : await readDraftSaveCondition(projectId, targetChapterNo, request.signal);
      if (
        !isCurrent() ||
        !outlineConfirmed.value ||
        outlineText.value.trim() !== confirmedOutlineText
      ) {
        return false;
      }

      clearDraft();
      draftTarget = { projectId, chapterNo: targetChapterNo, condition };
      if (!authorOperationId.value || chapterNo.value !== targetChapterNo)
        authorOperationId.value = newAuthorOperationId();
      chapterNo.value = targetChapterNo;
      status.value = 'streaming';
      generating = true;
      startAiTaskProgress(aiTaskProgress, {
        taskKey: 'write.chapter.draft',
        message: '正在生成章节正文…',
      });
      await apiClient.generateDraftSSE(
        projectId,
        { ...task, chapterNo: targetChapterNo },
        {
          operationId: authorOperationId.value,
          confirmedOutlineText,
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
        { signal: request.signal },
        outlineConfirmed.value ? discussionEvidenceRefs.value : [],
        discussion
      );
      if (isCurrent() && status.value === 'streaming') {
        const message = '正文生成中断，缺少完成回执，请重试';
        errorMessage.value = presentError(message);
        status.value = 'error';
        failAiTaskProgress(aiTaskProgress, message, traceId.value || undefined);
      }
      return isCurrent() && isDone.value;
    } catch (error) {
      if (!isCurrent() || (generating && status.value !== 'streaming')) {
        return false;
      }
      if (isSseAbortError(error)) {
        if (generating) {
          cancelAiTaskProgress(aiTaskProgress, '正文生成已中断');
          status.value = 'idle';
        }
        return false;
      }
      errorMessage.value = presentErrorFromCaught(
        error,
        generating ? '生成请求失败' : '读取章节版本失败'
      );
      if (status.value !== 'done') status.value = 'error';
      return false;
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

    const target = draftTarget;
    if (!target || target.projectId !== projectId || target.chapterNo !== chapterNoVal) return null;

    cancelDraftRequest();
    accepting.value = true;
    try {
      const saved = await apiClient.upsertChapter(projectId, {
        writeSource: 'accepted-draft',
        chapterNo: chapterNoVal,
        title: `第${chapterNoVal}章`,
        content: draftText.value,
        ...target.condition,
      });
      return draftTarget === target ? saved : null;
    } catch (error) {
      if (draftTarget === target) {
        errorMessage.value = presentErrorFromCaught(error, '接受草稿失败');
      }
      return null;
    } finally {
      if (draftTarget === target) accepting.value = false;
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
