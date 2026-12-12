<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { apiClient, formatChapterOptimizeStageLabel, type ChapterItem } from '../../services/api';
import { useAbortableSse } from '../../composables/useAbortableSse';
import { confirmAction } from '../../composables/useAppConfirm';
import {
  applyAiTaskProgressEvent,
  cancelAiTaskProgress,
  completeAiTaskProgress,
  dismissIdleAiTaskProgress,
  failAiTaskProgress,
  tryStartAiTaskProgress,
} from '../../composables/useAiTaskProgress';
import {
  useChapterAiActivityInterrupt,
  useChapterPageAiActivity,
} from '../../composables/chapterAiActivityContext';
import { isSseAbortError } from '../../utils/sseStream';
import { presentErrorFromCaught, presentInfo, presentSuccess } from '../../utils/pageFeedback';
import { resolveChapterOptimizePrepProgress } from '../../utils/chapterOptimizePrepProgress';
import { shouldRenderOptimizeDiff } from '../../utils/chapterOptimizeDiff';
import { createThrottledTextSink } from '../../utils/throttledTextSink';
import {
  buildWorkbenchDraftModeFields,
  canConfirmWorkbenchPlan,
  canGenerateWorkbenchDraft,
  describeInvalidWorkbenchRange,
  describeSceneRangeOverflow,
  describeWorkbenchRangeBinding,
  isNearCopyWorkbenchDraft,
  isSceneRewriteMode,
  filterWorkbenchReviewItemsForMode,
  locateUniqueAnchor,
  normalizeWorkbenchReviewItems,
  applyWorkbenchSseEndText,
  resolveWorkbenchApplyOffsets,
  resolveWorkbenchCreationSteps,
  resolveWorkbenchDraftProfile,
  resolveWorkbenchReviewProfile,
  resolveWorkbenchSseEndText,
  sliceSpanNeighborhood,
  spliceChapterRange,
  type WorkbenchCreationMode,
  type WorkbenchReviewItem,
  type WorkbenchStepKey,
} from '../../utils/chapterOptimizeWorkbench';
import AiTaskProgressPanel from '../common/AiTaskProgressPanel.vue';
import SseInterruptButton from '../common/SseInterruptButton.vue';
import ChapterOptimizeComparePane from './ChapterOptimizeComparePane.vue';

type WorkbenchStep = WorkbenchStepKey;
type ReviewRowStatus = 'pending' | 'applied' | 'skipped_unlocatable' | 'failed';

interface ReviewRow extends WorkbenchReviewItem {
  status: ReviewRowStatus;
  skipReason?: string;
}

const KIND_LABEL: Record<string, string> = {
  pose: '动作',
  vocab: '用词',
  regression: '改差',
};

const INSTRUCTION_PLACEHOLDER: Record<WorkbenchCreationMode, string> = {
  sex: '例如：在划选范围内加深感官与节奏，保持时序与空间连续，不要省略中间过程。',
  prose: '例如：理顺划选范围内的节奏、对白与衔接，不要增色或堆砌特写。',
  scene: '例如：这一场删掉中间过渡拍、把冲突提前，末拍落在原定散场状态；不要越出范围。',
};

const props = defineProps<{
  visible: boolean;
  projectId: string;
  chapter: ChapterItem | null;
}>();

const emit = defineEmits<{
  close: [];
  applied: [chapter: ChapterItem];
}>();

const step = shallowRef<WorkbenchStep>('range');
const operationId = shallowRef('');
const draftOperationId = shallowRef('');
function newSceneOperation() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}
const creationMode = shallowRef<WorkbenchCreationMode>('prose');
const instruction = shallowRef('');
const planText = shallowRef('');
const planConfirmed = shallowRef(false);
const planning = shallowRef(false);
const spanInstruction = shallowRef('');
const baseText = shallowRef('');
const baseUpdatedAt = shallowRef('');
const rangeStart = shallowRef(0);
const rangeEnd = shallowRef(0);
const hasRange = shallowRef(false);
const committedStart = shallowRef(0);
const committedEnd = shallowRef(0);
const committedOriginal = shallowRef('');
const rangeDraft = shallowRef('');
const reviewItems = ref<ReviewRow[]>([]);
const reviewed = shallowRef(false);
const statusText = shallowRef('');
const errorMessage = shallowRef('');
const generating = shallowRef(false);
const reviewing = shallowRef(false);
const fixing = shallowRef(false);
const applying = shallowRef(false);
const sseStream = useAbortableSse();
const aiTaskProgress = useChapterPageAiActivity();
const activityInterruptHandler = useChapterAiActivityInterrupt();
const comparePaneRef = ref<InstanceType<typeof ChapterOptimizeComparePane> | null>(null);
const frozenTextareaRef = ref<HTMLTextAreaElement | null>(null);
const rangeDraftTextareaRef = ref<HTMLTextAreaElement | null>(null);

const isBusy = computed(
  () => generating.value || planning.value || reviewing.value || fixing.value || applying.value
);
const isSceneMode = computed(() => isSceneRewriteMode(creationMode.value));
const stepperSteps = computed(() => resolveWorkbenchCreationSteps(creationMode.value));
const draftProfile = computed(() => resolveWorkbenchDraftProfile(creationMode.value));
const reviewProfile = computed(() => resolveWorkbenchReviewProfile(creationMode.value));
const selectedRangeText = computed(() =>
  hasRange.value ? baseText.value.slice(rangeStart.value, rangeEnd.value) : ''
);
const rangeChars = computed(() => selectedRangeText.value.length);
const rangeOverflowHint = computed(() =>
  isSceneMode.value ? describeSceneRangeOverflow(rangeChars.value) : null
);
const applyOffsets = computed(() =>
  resolveWorkbenchApplyOffsets({
    draftText: rangeDraft.value,
    committedStart: committedStart.value,
    committedEnd: committedEnd.value,
    selectedStart: rangeStart.value,
    selectedEnd: rangeEnd.value,
  })
);
const previewText = computed(() => {
  if (!rangeDraft.value) {
    return baseText.value;
  }
  return spliceChapterRange(
    baseText.value,
    applyOffsets.value.start,
    applyOffsets.value.end,
    rangeDraft.value
  );
});
const rangeMeta = computed(() =>
  describeWorkbenchRangeBinding({
    hasSelectedRange: hasRange.value,
    selectedStart: rangeStart.value,
    selectedEnd: rangeEnd.value,
    selectedChars: selectedRangeText.value.length,
    hasDraft: Boolean(rangeDraft.value),
    committedStart: committedStart.value,
    committedEnd: committedEnd.value,
    committedChars: committedOriginal.value.length,
  })
);
const instructionPlaceholder = computed(() => INSTRUCTION_PLACEHOLDER[creationMode.value]);
const canGenerate = computed(() =>
  canGenerateWorkbenchDraft({
    mode: creationMode.value,
    hasRange: hasRange.value,
    rangeChars: rangeChars.value,
    instruction: instruction.value,
    planConfirmed: planConfirmed.value,
    busy: isBusy.value,
  })
);
const canPlan = computed(
  () =>
    Boolean(instruction.value.trim()) && hasRange.value && !isBusy.value && !rangeOverflowHint.value
);
const canConfirmPlan = computed(() => canConfirmWorkbenchPlan(planText.value) && !isBusy.value);
const canReview = computed(() => Boolean(rangeDraft.value.trim()) && !isBusy.value);
const canApply = computed(() => Boolean(rangeDraft.value.trim()) && !isBusy.value);
const canFixSelection = computed(
  () => Boolean(rangeDraft.value.trim()) && Boolean(spanInstruction.value.trim()) && !isBusy.value
);

function stepperClass(key: WorkbenchStep): string {
  const order = stepperSteps.value.map((entry) => entry.key);
  const currentIndex = order.indexOf(step.value);
  const keyIndex = order.indexOf(key);
  if (keyIndex < currentIndex) {
    return 'step--done';
  }
  if (key === step.value) {
    if (
      (key === 'generate' && generating.value) ||
      (key === 'plan' && planning.value) ||
      (key === 'review' && (reviewing.value || fixing.value))
    ) {
      return 'step--running';
    }
    if (key === 'apply' && canApply.value) {
      return 'step--awaiting';
    }
    if (key === 'review' && reviewed.value) {
      return 'step--awaiting';
    }
    if (key === 'generate' && rangeDraft.value.trim()) {
      return 'step--awaiting';
    }
    if (key === 'plan' && planConfirmed.value) {
      return 'step--awaiting';
    }
    return 'active';
  }
  return '';
}

function bindInterruptHandler() {
  if (activityInterruptHandler) {
    activityInterruptHandler.value = () => interruptGeneration();
  }
}

function clearInterruptHandler() {
  if (activityInterruptHandler) {
    activityInterruptHandler.value = null;
  }
}

function resetState() {
  step.value = 'range';
  operationId.value = '';
  draftOperationId.value = '';
  creationMode.value = 'prose';
  instruction.value = '';
  planText.value = '';
  planConfirmed.value = false;
  planning.value = false;
  spanInstruction.value = '';
  baseText.value = props.chapter?.content ?? '';
  baseUpdatedAt.value = props.chapter?.updatedAt ?? '';
  rangeStart.value = 0;
  rangeEnd.value = 0;
  hasRange.value = false;
  committedStart.value = 0;
  committedEnd.value = 0;
  committedOriginal.value = '';
  rangeDraft.value = '';
  reviewItems.value = [];
  reviewed.value = false;
  statusText.value = '';
  errorMessage.value = '';
  generating.value = false;
  reviewing.value = false;
  fixing.value = false;
  applying.value = false;
  sseStream.abort();
  clearInterruptHandler();
}

watch(
  () => props.visible,
  (visible) => {
    if (visible) {
      dismissIdleAiTaskProgress(aiTaskProgress);
      resetState();
    } else {
      dismissIdleAiTaskProgress(aiTaskProgress);
    }
  },
  { immediate: true }
);

watch([() => props.projectId, () => props.chapter?.chapterNo], () => {
  if (props.visible) resetState();
});

watch(creationMode, () => {
  operationId.value = '';
  planConfirmed.value = false;
  if (step.value === 'plan') {
    step.value = 'range';
  }
});

watch(planText, () => {
  if (planConfirmed.value) {
    planConfirmed.value = false;
  }
});

function close() {
  if (generating.value || planning.value || fixing.value) {
    sseStream.abort();
  }
  if (!applying.value) {
    emit('close');
  }
}

function interruptGeneration() {
  sseStream.abort();
  generating.value = false;
  planning.value = false;
  fixing.value = false;
  cancelAiTaskProgress(aiTaskProgress, '已中断按场成稿生成');
  statusText.value = presentInfo('已中断按场成稿生成');
  clearInterruptHandler();
}

function dismissProgress() {
  dismissIdleAiTaskProgress(aiTaskProgress);
}

function captureFrozenRange() {
  const el = frozenTextareaRef.value;
  if (!el) {
    return;
  }
  const start = el.selectionStart;
  const end = el.selectionEnd;
  if (start >= end) {
    return;
  }
  const invalid = describeInvalidWorkbenchRange(start, end, baseText.value);
  if (invalid) {
    errorMessage.value = invalid;
    return;
  }
  const changed = start !== rangeStart.value || end !== rangeEnd.value;
  rangeStart.value = start;
  rangeEnd.value = end;
  hasRange.value = true;
  errorMessage.value = '';
  if (changed) operationId.value = '';
  if (changed && planConfirmed.value) {
    planConfirmed.value = false;
  }
  if (!rangeDraft.value) {
    step.value = 'range';
  }
}

async function adjustRange() {
  await comparePaneRef.value?.showEditor('original');
  frozenTextareaRef.value?.focus({ preventScroll: true });
}

function currentDraftSelection(): { start: number; end: number } | null {
  const el = rangeDraftTextareaRef.value;
  if (!el) {
    return null;
  }
  const start = el.selectionStart;
  const end = el.selectionEnd;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start >= end) {
    return null;
  }
  return { start, end };
}

async function generateScenePlan() {
  const chapter = props.chapter;
  if (!chapter) {
    return;
  }
  const rangeError = describeInvalidWorkbenchRange(
    rangeStart.value,
    rangeEnd.value,
    baseText.value
  );
  if (!hasRange.value || rangeError) {
    errorMessage.value = rangeError ?? '请在冻结正文中划选连续范围';
    return;
  }
  if (!instruction.value.trim()) {
    errorMessage.value = '请填写创编要求';
    return;
  }
  const overflow = rangeOverflowHint.value;
  if (overflow) {
    errorMessage.value = overflow;
    return;
  }

  const started = tryStartAiTaskProgress(aiTaskProgress, {
    taskKey: 'chapter.optimize.workbench-plan',
    message: '正在生成创编方案…',
    source: 'dialog:scene-workbench',
    chapterNo: chapter.chapterNo,
    interruptible: true,
  });
  if (!started.ok) {
    errorMessage.value = '当前有其他 AI 任务进行中，请先等待或中断';
    return;
  }

  operationId.value = newSceneOperation();
  planning.value = true;
  errorMessage.value = '';
  statusText.value = '正在生成创编方案…';
  planConfirmed.value = false;
  planText.value = '';
  step.value = 'plan';
  const signal = sseStream.begin();
  bindInterruptHandler();
  const planSink = createThrottledTextSink(planText);

  try {
    await apiClient.optimizeWorkbenchPlanSSE(
      props.projectId,
      chapter.chapterNo,
      {
        operationId: operationId.value,
        instruction: instruction.value.trim(),
        profile: draftProfile.value,
        startOffset: rangeStart.value,
        endOffset: rangeEnd.value,
        baseUpdatedAt: baseUpdatedAt.value,
        sourceText: baseText.value,
      },
      {
        onStart: () => {
          applyAiTaskProgressEvent(aiTaskProgress, {
            taskKey: 'chapter.optimize.workbench-plan',
            stage: 'running',
            message: '正在生成创编方案…',
          });
        },
        onStage: ({ stage, segmentIndex, segmentTotal }) => {
          const label = formatChapterOptimizeStageLabel(stage, segmentIndex, segmentTotal);
          statusText.value = label;
          applyAiTaskProgressEvent(aiTaskProgress, {
            taskKey: 'chapter.optimize.workbench-plan',
            stage,
            message: label,
          });
        },
        onContent: (text) => {
          planSink.append(text);
        },
        onEnd: (event) => {
          planSink.flush();
          planText.value = applyWorkbenchSseEndText(planText.value, event.planText);
          if (!planText.value.trim()) {
            errorMessage.value = '未收到有效创编方案';
            failAiTaskProgress(aiTaskProgress, errorMessage.value);
            return;
          }
          statusText.value = '方案已生成，请确认或编辑后确认';
          completeAiTaskProgress(aiTaskProgress, statusText.value);
        },
        onError: (messageText) => {
          errorMessage.value = messageText;
          failAiTaskProgress(aiTaskProgress, messageText);
        },
      },
      { signal }
    );
  } catch (error) {
    if (isSseAbortError(error)) {
      cancelAiTaskProgress(aiTaskProgress, '已中断创编方案生成');
    } else {
      errorMessage.value = presentErrorFromCaught(error, '创编方案生成失败');
      failAiTaskProgress(aiTaskProgress, errorMessage.value);
    }
  } finally {
    planSink.flush();
    planSink.dispose();
    planning.value = false;
    sseStream.abort();
    clearInterruptHandler();
  }
}

function confirmPlan() {
  if (!canConfirmWorkbenchPlan(planText.value)) {
    errorMessage.value = '方案为空，请先生成或手动填写';
    return;
  }
  planConfirmed.value = true;
  errorMessage.value = '';
  statusText.value = '方案已确认，可以生成范围成稿';
}

async function generateRangeDraft() {
  const chapter = props.chapter;
  if (!chapter) {
    return;
  }
  const rangeError = describeInvalidWorkbenchRange(
    rangeStart.value,
    rangeEnd.value,
    baseText.value
  );
  if (!hasRange.value || rangeError) {
    errorMessage.value = rangeError ?? '请在冻结正文中划选连续范围';
    return;
  }
  if (!instruction.value.trim()) {
    errorMessage.value = '请填写优化要求';
    return;
  }
  if (isSceneMode.value) {
    if (rangeOverflowHint.value) {
      errorMessage.value = rangeOverflowHint.value;
      return;
    }
    if (!planConfirmed.value || !planText.value.trim()) {
      errorMessage.value = '请先生成并确认创编方案';
      return;
    }
  }

  const started = tryStartAiTaskProgress(aiTaskProgress, {
    taskKey: 'chapter.optimize.workbench-draft',
    message: '正在生成范围内成稿…',
    source: 'dialog:scene-workbench',
    chapterNo: chapter.chapterNo,
    interruptible: true,
  });
  if (!started.ok) {
    errorMessage.value = '当前有其他 AI 任务进行中，请先等待或中断';
    return;
  }

  if (!isSceneMode.value || !operationId.value) operationId.value = newSceneOperation();
  draftOperationId.value = operationId.value;
  generating.value = true;
  errorMessage.value = '';
  statusText.value = '正在生成范围内成稿…';
  committedStart.value = rangeStart.value;
  committedEnd.value = rangeEnd.value;
  committedOriginal.value = baseText.value.slice(rangeStart.value, rangeEnd.value);
  rangeDraft.value = '';
  reviewItems.value = [];
  reviewed.value = false;
  step.value = 'generate';
  const signal = sseStream.begin();
  bindInterruptHandler();
  const draftSink = createThrottledTextSink(rangeDraft);

  try {
    await apiClient.optimizeWorkbenchDraftSSE(
      props.projectId,
      chapter.chapterNo,
      {
        instruction: instruction.value.trim(),
        profile: draftProfile.value,
        operationId: operationId.value,
        ...buildWorkbenchDraftModeFields(creationMode.value, planText.value),
        startOffset: rangeStart.value,
        endOffset: rangeEnd.value,
        baseUpdatedAt: baseUpdatedAt.value,
        sourceText: baseText.value,
      },
      {
        onStart: (event) => {
          statusText.value = event.strategyLabel
            ? `正在生成范围内成稿… · ${event.strategyLabel}`
            : '正在生成范围内成稿…';
          applyAiTaskProgressEvent(aiTaskProgress, {
            taskKey: 'chapter.optimize.workbench-draft',
            stage: 'running',
            message: statusText.value,
          });
        },
        onStage: ({ stage, segmentIndex, segmentTotal }) => {
          const base = formatChapterOptimizeStageLabel(stage, segmentIndex, segmentTotal);
          const label =
            segmentTotal && segmentTotal > 1 && segmentIndex
              ? `${base} · 同场续写 ${segmentIndex}/${segmentTotal}`
              : base;
          statusText.value = label;
          const prep = resolveChapterOptimizePrepProgress(stage);
          applyAiTaskProgressEvent(aiTaskProgress, {
            taskKey: 'chapter.optimize.workbench-draft',
            stage,
            message: label,
            currentStep: segmentIndex ?? prep.currentStep,
            totalSteps: segmentTotal ?? prep.totalSteps,
            percent: prep.percent,
          });
        },
        onProgress: (event) => {
          statusText.value = event.message;
          applyAiTaskProgressEvent(aiTaskProgress, {
            taskKey: 'chapter.optimize.workbench-draft',
            stage: event.stage ?? 'running',
            message: event.message,
          });
        },
        onContent: (text) => {
          draftSink.append(text);
        },
        onContentReplace: (text) => {
          draftSink.replace(text);
        },
        onEnd: (event) => {
          draftSink.flush();
          rangeDraft.value = applyWorkbenchSseEndText(
            rangeDraft.value,
            resolveWorkbenchSseEndText(event)
          );
          if (!rangeDraft.value.trim()) {
            errorMessage.value = '未收到有效范围内成稿';
            failAiTaskProgress(aiTaskProgress, errorMessage.value);
            return;
          }
          if (isNearCopyWorkbenchDraft(committedOriginal.value, rangeDraft.value)) {
            statusText.value =
              '范围内成稿几乎是原文原样交回。请改一下优化要求后再生成，或把范围划小一点。';
          } else {
            statusText.value = '范围内成稿已生成，可检查或应用';
          }
          completeAiTaskProgress(aiTaskProgress, statusText.value);
        },
        onError: (messageText) => {
          errorMessage.value = messageText;
          failAiTaskProgress(aiTaskProgress, messageText);
        },
      },
      { signal }
    );
  } catch (error) {
    if (isSseAbortError(error)) {
      cancelAiTaskProgress(aiTaskProgress, '已中断按场成稿生成');
    } else {
      errorMessage.value = presentErrorFromCaught(error, '按场成稿生成失败');
      failAiTaskProgress(aiTaskProgress, errorMessage.value);
    }
  } finally {
    draftSink.flush();
    draftSink.dispose();
    generating.value = false;
    sseStream.abort();
    clearInterruptHandler();
  }
}

async function runReview() {
  const chapter = props.chapter;
  if (!chapter || !rangeDraft.value.trim()) {
    return;
  }

  const started = tryStartAiTaskProgress(aiTaskProgress, {
    taskKey: 'chapter.optimize.workbench-review',
    message: '正在检查范围内成稿…',
    source: 'dialog:scene-workbench',
    chapterNo: chapter.chapterNo,
    interruptible: false,
  });
  if (!started.ok) {
    errorMessage.value = '当前有其他 AI 任务进行中，请先等待或中断';
    return;
  }

  reviewing.value = true;
  errorMessage.value = '';
  statusText.value = '正在检查范围内成稿…';
  step.value = 'review';

  try {
    const result = await apiClient.reviewWorkbenchRange(props.projectId, chapter.chapterNo, {
      operationId: draftOperationId.value,
      profile: reviewProfile.value,
      rangeText: rangeDraft.value,
      ...(instruction.value.trim() ? { instruction: instruction.value.trim() } : {}),
    });
    const filtered = filterWorkbenchReviewItemsForMode(
      normalizeWorkbenchReviewItems(result.items),
      creationMode.value
    );
    reviewItems.value = filtered.map((item) => ({ ...item, status: 'pending' as const }));
    reviewed.value = true;
    statusText.value =
      reviewItems.value.length === 0
        ? '检查通过，没有需要修复的条目'
        : `检查完成，共 ${reviewItems.value.length} 条`;
    completeAiTaskProgress(aiTaskProgress, statusText.value);
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '按场成稿检查失败');
    failAiTaskProgress(aiTaskProgress, errorMessage.value);
  } finally {
    reviewing.value = false;
  }
}

async function rewriteSpan(input: {
  start: number;
  end: number;
  instructionText: string;
  itemId?: string;
}) {
  const chapter = props.chapter;
  if (!chapter) {
    return;
  }
  const spanText = rangeDraft.value.slice(input.start, input.end);
  if (!spanText) {
    errorMessage.value = '选区为空，请重新划选';
    return;
  }
  if (!input.instructionText.trim()) {
    errorMessage.value = '请填写改写指令';
    return;
  }

  const started = tryStartAiTaskProgress(aiTaskProgress, {
    taskKey: 'chapter.optimize.workbench-fix-span',
    message: '正在修复选区…',
    source: 'dialog:scene-workbench',
    chapterNo: chapter.chapterNo,
    interruptible: true,
  });
  if (!started.ok) {
    errorMessage.value = '当前有其他 AI 任务进行中，请先等待或中断';
    return;
  }

  fixing.value = true;
  errorMessage.value = '';
  statusText.value = '正在修复选区…';
  step.value = 'review';
  const neighborhood = sliceSpanNeighborhood(rangeDraft.value, input.start, input.end);
  const signal = sseStream.begin();
  bindInterruptHandler();
  let streamed = '';

  try {
    await apiClient.optimizeWorkbenchFixSpanSSE(
      props.projectId,
      chapter.chapterNo,
      {
        operationId: draftOperationId.value,
        spanText,
        instruction: input.instructionText.trim(),
        profile: draftProfile.value,
        ...(neighborhood.beforeContext ? { beforeContext: neighborhood.beforeContext } : {}),
        ...(neighborhood.afterContext ? { afterContext: neighborhood.afterContext } : {}),
      },
      {
        onStart: () => {
          applyAiTaskProgressEvent(aiTaskProgress, {
            taskKey: 'chapter.optimize.workbench-fix-span',
            stage: 'running',
            message: '正在修复选区…',
          });
        },
        onStage: ({ stage, segmentIndex, segmentTotal }) => {
          const label = formatChapterOptimizeStageLabel(stage, segmentIndex, segmentTotal);
          statusText.value = label;
          applyAiTaskProgressEvent(aiTaskProgress, {
            taskKey: 'chapter.optimize.workbench-fix-span',
            stage,
            message: label,
          });
        },
        onContent: (text) => {
          streamed += text;
        },
        onContentReplace: (text) => {
          streamed = text;
        },
        onEnd: (event) => {
          streamed = applyWorkbenchSseEndText(streamed, resolveWorkbenchSseEndText(event));
        },
        onError: (messageText) => {
          errorMessage.value = messageText;
          failAiTaskProgress(aiTaskProgress, messageText);
        },
      },
      { signal }
    );

    if (errorMessage.value) {
      markItem(input.itemId, 'failed');
      return;
    }
    if (!streamed.trim()) {
      errorMessage.value = '未收到有效选区替换';
      failAiTaskProgress(aiTaskProgress, errorMessage.value);
      markItem(input.itemId, 'failed');
      return;
    }

    rangeDraft.value = spliceChapterRange(rangeDraft.value, input.start, input.end, streamed);
    markItem(input.itemId, 'applied');
    statusText.value = '选区已替换';
    completeAiTaskProgress(aiTaskProgress, statusText.value);
  } catch (error) {
    if (isSseAbortError(error)) {
      cancelAiTaskProgress(aiTaskProgress, '已中断按场成稿生成');
    } else {
      errorMessage.value = presentErrorFromCaught(error, '点句修复失败');
      failAiTaskProgress(aiTaskProgress, errorMessage.value);
      markItem(input.itemId, 'failed');
    }
  } finally {
    fixing.value = false;
    sseStream.abort();
    clearInterruptHandler();
  }
}

function markItem(itemId: string | undefined, status: ReviewRowStatus, skipReason?: string) {
  if (!itemId) {
    return;
  }
  reviewItems.value = reviewItems.value.map((item) =>
    item.id === itemId ? { ...item, status, skipReason } : item
  );
}

async function fixReviewItem(item: ReviewRow) {
  if (isBusy.value || item.status === 'applied') {
    return;
  }
  const located = locateUniqueAnchor(rangeDraft.value, item.anchorQuote);
  if (!located) {
    const skipReason = '锚点无法唯一定位（出现 0 次或超过 1 次），已跳过';
    markItem(item.id, 'skipped_unlocatable', skipReason);
    statusText.value = presentInfo(skipReason);
    return;
  }
  await rewriteSpan({
    start: located.start,
    end: located.end,
    instructionText: item.instruction,
    itemId: item.id,
  });
}

async function fixCurrentSelection() {
  const selection = currentDraftSelection();
  if (!selection) {
    errorMessage.value = '请在范围成稿中划选要改的句子';
    return;
  }
  await rewriteSpan({
    start: selection.start,
    end: selection.end,
    instructionText: spanInstruction.value,
  });
}

async function applyDraft() {
  const chapter = props.chapter;
  if (!chapter || !rangeDraft.value.trim()) {
    return;
  }
  const confirmed = await confirmAction({
    title: '应用按场成稿',
    content: `将替换第 ${chapter.chapterNo} 章生成时锁定的选区（位置 ${committedStart.value}–${committedEnd.value}，${committedOriginal.value.length} 字），范围外原文和现有摘要保持不变。是否继续？`,
    okText: '确认应用',
  });
  if (!confirmed) {
    return;
  }

  applying.value = true;
  errorMessage.value = '';
  step.value = 'apply';
  try {
    const result = await apiClient.applyChapterOptimization(props.projectId, chapter.chapterNo, {
      draftText: previewText.value,
      expectedChapterUpdatedAt: baseUpdatedAt.value,
      preserveSummary: true,
    });
    presentSuccess('按场成稿已应用');
    emit('applied', result.chapter);
    emit('close');
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '应用按场成稿失败');
  } finally {
    applying.value = false;
  }
}
</script>

<template>
  <a-modal
    :open="props.visible"
    width="100%"
    wrap-class-name="scene-workbench-fullscreen"
    transition-name=""
    :style="{ top: 0, paddingBottom: 0, maxWidth: '100vw', margin: 0 }"
    :title="`按场成稿${props.chapter ? ` · 第${props.chapter.chapterNo}章` : ''}`"
    :footer="null"
    destroy-on-close
    :mask-closable="!isBusy"
    :closable="!applying"
    @cancel="close"
  >
    <div class="wb-shell">
      <header class="wb-chrome">
        <p class="modal-subtitle">在左栏划选一场。应用时只替换生成时的选区。</p>
        <ol class="stepper">
          <li
            v-for="(entry, index) in stepperSteps"
            :key="entry.key"
            :class="[stepperClass(entry.key), { active: step === entry.key }]"
          >
            {{ index + 1 }}. {{ entry.label }}
          </li>
        </ol>
        <AiTaskProgressPanel
          :progress="aiTaskProgress"
          show-trace-on-error
          @interrupt="interruptGeneration"
          @dismiss="dismissProgress"
        />
        <div
          v-if="
            (generating || planning || fixing) &&
            !(aiTaskProgress.active && aiTaskProgress.interruptible)
          "
          class="stream-actions"
        >
          <SseInterruptButton @interrupt="interruptGeneration" />
        </div>
        <p
          v-if="statusText && !aiTaskProgress.active && statusText !== aiTaskProgress.message"
          class="message message-info"
        >
          {{ statusText }}
        </p>
        <p v-if="errorMessage" class="message message-error">{{ errorMessage }}</p>
      </header>

      <div class="wb-body">
        <section class="step-section">
          <div class="profile-row" role="radiogroup" aria-label="成稿档位">
            <label class="profile-option">
              <input v-model="creationMode" type="radio" value="sex" :disabled="isBusy" />
              感官加料
            </label>
            <label class="profile-option">
              <input v-model="creationMode" type="radio" value="prose" :disabled="isBusy" />
              日常文笔
            </label>
            <label class="profile-option">
              <input v-model="creationMode" type="radio" value="scene" :disabled="isBusy" />
              按场创编
            </label>
          </div>
          <p v-if="rangeOverflowHint" class="message message-error">{{ rangeOverflowHint }}</p>
          <details class="scene-instruction" :open="!rangeDraft">
            <summary>优化要求</summary>
            <textarea
              id="scene-workbench-instruction"
              v-model="instruction"
              class="instruction-input"
              aria-label="优化要求"
              rows="2"
              :disabled="isBusy"
              :placeholder="instructionPlaceholder"
            />
          </details>
        </section>

        <section class="workspace-section">
          <ChapterOptimizeComparePane
            ref="comparePaneRef"
            v-model="rangeDraft"
            workspace
            initial-pane="original"
            :scope-label="rangeMeta"
            :original="committedOriginal || undefined"
            original-title="冻结正文（划选范围）"
            draft-title="范围成稿"
            :show-diff="
              Boolean(rangeDraft.trim()) && shouldRenderOptimizeDiff(generating || fixing)
            "
            :draft-disabled="isBusy"
          >
            <template #tools>
              <button
                v-if="rangeDraft"
                class="workspace-range-button"
                type="button"
                :disabled="isBusy"
                @click="adjustRange"
              >
                调整选区
              </button>
            </template>
            <template #original-editor>
              <textarea
                id="scene-workbench-frozen"
                ref="frozenTextareaRef"
                class="chapter-input workspace-input"
                aria-label="冻结正文（划选范围）"
                readonly
                :value="baseText"
                :disabled="isBusy"
                @mouseup="captureFrozenRange"
                @keyup="captureFrozenRange"
                @select="captureFrozenRange"
              />
            </template>
            <template #draft-editor>
              <textarea
                id="scene-workbench-draft"
                ref="rangeDraftTextareaRef"
                v-model="rangeDraft"
                class="chapter-input workspace-input"
                aria-label="范围成稿"
                :disabled="isBusy || !rangeDraft"
                placeholder="生成后显示范围内成稿"
              />
            </template>
          </ChapterOptimizeComparePane>
          <div class="span-fix">
            <input
              v-model="spanInstruction"
              class="span-input"
              type="text"
              :disabled="isBusy || !rangeDraft"
              placeholder="在成稿中划选句子，例如：把拍打改成拍桌沿"
            />
            <button
              class="secondary-button"
              type="button"
              :disabled="!canFixSelection"
              @click="fixCurrentSelection"
            >
              只改选区
            </button>
          </div>
        </section>

        <section v-if="isSceneMode" class="step-section">
          <p class="field-label" for="scene-workbench-plan">创编方案（可编辑）</p>
          <p class="field-hint">
            方案只覆盖划选范围：可在场内删拍、加戏、重排、扩写；范围边界与散场状态锁死。生成、编辑后点「确认方案」，未确认不会成稿。
          </p>
          <textarea
            id="scene-workbench-plan"
            v-model="planText"
            class="chapter-input plan-input"
            :disabled="isBusy"
            placeholder="生成后显示可编辑的创编方案，也可自行填写"
          />
          <div class="plan-actions">
            <button
              class="secondary-button"
              type="button"
              :disabled="!canPlan"
              @click="generateScenePlan"
            >
              {{ planning ? '生成中…' : planText.trim() ? '重新生成方案' : '生成创编方案' }}
            </button>
            <button
              class="secondary-button"
              type="button"
              :disabled="!canConfirmPlan"
              @click="confirmPlan"
            >
              确认方案
            </button>
            <span v-if="planConfirmed" class="field-hint">方案已确认</span>
          </div>
        </section>

        <section v-if="reviewed" class="step-section">
          <p class="field-label">检查条目</p>
          <p v-if="reviewItems.length === 0" class="field-hint">没有需要修复的条目。</p>
          <ul v-else class="review-list">
            <li v-for="item in reviewItems" :key="item.id" class="review-item">
              <div class="review-head">
                <span class="kind-chip">{{ KIND_LABEL[item.kind] ?? item.kind }}</span>
                <span class="review-status">{{
                  item.status === 'applied'
                    ? '已修复'
                    : item.status === 'skipped_unlocatable'
                      ? '无法定位'
                      : item.status === 'failed'
                        ? '失败'
                        : '待处理'
                }}</span>
              </div>
              <p class="review-issue">{{ item.issue }}</p>
              <p class="review-quote">「{{ item.anchorQuote }}」</p>
              <p class="field-hint">{{ item.instruction }}</p>
              <p v-if="item.skipReason" class="message message-info">{{ item.skipReason }}</p>
              <button
                class="secondary-button"
                type="button"
                :disabled="
                  isBusy || item.status === 'applied' || item.status === 'skipped_unlocatable'
                "
                @click="fixReviewItem(item)"
              >
                修复
              </button>
            </li>
          </ul>
        </section>

        <details v-if="rangeDraft.trim()" class="preview-details">
          <summary>整章预览（范围外为冻结原文）</summary>
          <pre class="preview-text">{{ previewText }}</pre>
        </details>
      </div>

      <footer class="wb-footer">
        <button class="secondary-button" type="button" :disabled="applying" @click="close">
          取消
        </button>
        <button
          :class="canApply ? 'secondary-button' : 'primary-button'"
          type="button"
          :disabled="!canGenerate"
          @click="generateRangeDraft"
        >
          {{ generating ? '生成中…' : '生成范围成稿' }}
        </button>
        <button class="secondary-button" type="button" :disabled="!canReview" @click="runReview">
          {{ reviewing ? '检查中…' : '检查' }}
        </button>
        <button
          :class="canApply ? 'primary-button' : 'secondary-button'"
          type="button"
          :disabled="!canApply"
          @click="applyDraft"
        >
          {{ applying ? '应用中…' : '替换本场正文' }}
        </button>
      </footer>
    </div>
  </a-modal>
</template>

<style scoped>
.workspace-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.chapter-input.workspace-input {
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
  padding: 14px 16px;
  resize: none;
  border: 0;
  border-radius: 0;
  color: inherit;
  background: transparent;
  font:
    16px/1.85 'Noto Serif CJK SC',
    'Songti SC',
    'Microsoft YaHei',
    serif;
}
.workspace-input:focus-visible {
  outline: 2px solid var(--aq-primary);
  outline-offset: -2px;
}
.workspace-range-button {
  padding: 4px 7px;
  border: 0;
  border-radius: var(--aq-radius-xs);
  background: transparent;
  color: var(--aq-text);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.workspace-range-button:disabled {
  opacity: 0.5;
  cursor: default;
}
.scene-instruction summary {
  width: fit-content;
  margin-bottom: 5px;
  color: var(--aq-text);
  font-size: 13px;
  cursor: pointer;
}
.preview-details {
  color: #53645d;
}
.preview-details summary {
  cursor: pointer;
  font-weight: 600;
  padding: 8px 0;
}
.wb-shell {
  display: flex;
  flex-direction: column;
  min-height: 100%;
}
.wb-chrome {
  flex: 0 0 auto;
}
.wb-body {
  display: flex;
  flex: 1 0 auto;
  flex-direction: column;
  gap: 12px;
}
.wb-footer {
  position: sticky;
  bottom: 0;
  z-index: 2;
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 0 8px;
  padding-inline-end: 6rem;
  border-top: 1px solid #e5e7eb;
  background: #fff;
}
.modal-subtitle {
  margin: 0 0 8px;
  color: #4b5563;
  font-size: 0.9rem;
}
.stepper {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0 0 8px;
  padding: 0;
  list-style: none;
}
.stepper li {
  padding: 4px 9px;
  border-radius: 6px;
  color: #6b7280;
  text-align: center;
  font-size: 13px;
}
.stepper li.active {
  background: #e4f0eb;
  color: #356f63;
  font-weight: 600;
}
.stepper li.step--running {
  background: #eff6ff;
  color: #1d4ed8;
  box-shadow: inset 0 0 0 1px #93c5fd;
}
.stepper li.step--awaiting,
.stepper li.step--done {
  background: #ecfdf5;
  color: #047857;
}
.step-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.profile-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}
.profile-option {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: #111827;
  font-weight: 600;
}
.field-label {
  margin: 0;
  color: #111827;
  font-weight: 600;
}
.field-hint {
  margin: 0;
  color: #6b7280;
  font-size: 0.82rem;
}
.instruction-input,
.chapter-input,
.span-input {
  width: 100%;
  padding: 0.7rem;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  font: inherit;
  line-height: 1.65;
}
.chapter-input {
  min-height: 280px;
  resize: vertical;
}
.span-fix {
  display: flex;
  gap: 8px;
}
.span-input {
  flex: 1;
}
.plan-input {
  min-height: 180px;
}
.plan-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.review-list {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.review-item {
  display: grid;
  gap: 6px;
  padding: 10px;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  background: #fafafa;
}
.review-head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
}
.kind-chip,
.review-status {
  font-size: 0.78rem;
  font-weight: 600;
}
.kind-chip {
  color: #1d4ed8;
}
.review-issue,
.review-quote {
  margin: 0;
}
.review-quote {
  color: #4b5563;
}
.preview-text {
  max-height: 240px;
  margin: 0;
  padding: 0.9rem;
  overflow: auto;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  background: #fafafa;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: inherit;
}
.stream-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.6rem;
}
.primary-button,
.secondary-button {
  padding: 0.48rem 0.9rem;
  border-radius: 6px;
  cursor: pointer;
}
.primary-button {
  border: none;
  background: #356f63;
  color: #fff;
}
.primary-button:hover:not(:disabled) {
  background: #28594f;
}
.secondary-button {
  border: 1px solid #d1d5db;
  background: #fff;
  color: #374151;
}
.secondary-button:hover:not(:disabled) {
  border-color: #93c5fd;
  color: #1d4ed8;
}
.primary-button:disabled,
.secondary-button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.message {
  margin: 0 0 8px;
  font-size: 0.86rem;
}
.message-info {
  color: #2563eb;
}
.message-error {
  color: #dc2626;
}
</style>

<style>
.scene-workbench-fullscreen.ant-modal-wrap {
  overflow: hidden;
}
.scene-workbench-fullscreen.ant-modal-wrap .ant-modal {
  max-width: 100%;
  top: 0;
  padding-bottom: 0;
  margin: 0;
}
.scene-workbench-fullscreen.ant-modal-wrap .ant-modal-content {
  display: flex;
  flex-direction: column;
  height: 100vh;
  border-radius: 0;
  box-shadow: none;
}
.scene-workbench-fullscreen.ant-modal-wrap .ant-modal-header {
  flex: 0 0 auto;
  padding: 12px 16px;
  margin-bottom: 0;
  border-bottom: 1px solid #e5e7eb;
}
.scene-workbench-fullscreen.ant-modal-wrap .ant-modal-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 8px 16px 0;
  display: flex;
  flex-direction: column;
}
</style>
