<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, toRaw, watch } from 'vue';
import {
  apiClient,
  segmentReviewApi,
  formatChapterOptimizeStageLabel,
  type ChapterAiReviewFinding,
  type ChapterAiReviewFixApplied,
  type ChapterAiReviewUnverifiedItem,
  type ChapterItem,
  type ChapterOptimizationPlanResult,
  type PersonaItem,
} from '../../services/api';
import { useAbortableSse } from '../../composables/useAbortableSse';
import { confirmAction } from '../../composables/useAppConfirm';
import {
  applyAiTaskProgressEvent,
  cancelAiTaskProgress,
  completeAiTaskProgress,
  dismissIdleAiTaskProgress,
  emptyAiTaskProgressState,
  failAiTaskProgress,
  tryStartAiTaskProgress,
} from '../../composables/useAiTaskProgress';
import {
  useChapterAiActivityInterrupt,
  useChapterPageAiActivity,
} from '../../composables/chapterAiActivityContext';
import { isSseAbortError } from '../../utils/sseStream';
import { presentErrorFromCaught, presentInfo, presentSuccess } from '../../utils/pageFeedback';
import {
  resolveWritingOptimizeStepperSteps,
  resolveWritingOptimizeStepVisual,
  type WritingOptimizeRewriteMode,
  type WritingOptimizeStep,
} from '../../utils/writingOptimizeStepVisual';
import { resolveChapterOptimizePrepProgress } from '../../utils/chapterOptimizePrepProgress';
import { shouldRenderOptimizeDiff } from '../../utils/chapterOptimizeDiff';
import {
  canUndoAiReviewFix,
  checkAiReviewRulesVersion,
  isAiReviewFindingLocatable,
  isAiReviewKeepValid,
  isAiReviewResultCurrent,
  shiftAiReviewKeeps,
  splitKeptAiReviewFindings,
  type AiReviewKeepRecord,
} from '../../utils/chapterAiReview';
import { createThrottledTextSink } from '../../utils/throttledTextSink';
import { formatWritingOptimizePassLabel } from '../../utils/writingOptimizeMultiPass';
import {
  canRefineFromPlanReview,
  formatContinuitySelfCheckSummary,
  formatFromPlanClosedRunStatus,
} from '../../utils/fromPlanClosedRun';
import { useChapterAutoLoop } from '../../composables/useChapterAutoLoop';
import { useChapterAutoLoopPrefs } from '../../composables/useChapterAutoLoopPrefs';
import { canOpenPromptLabKind } from '../../utils/autoLoopPromptLab';
import {
  suggestAutoLoopPersonaNames,
  toggleAutoLoopPersonaName,
} from '../../utils/autoLoopPersonas';
import {
  AUTO_LOOP_ROUND_BUDGET_MAX,
  AUTO_LOOP_ROUND_BUDGET_MIN,
} from '../../utils/chapterAutoLoopPrefs';
import AiTaskProgressPanel from '../common/AiTaskProgressPanel.vue';
import AutoLoopRoundsPanel from './AutoLoopRoundsPanel.vue';
import AutoLoopPromptLabDrawer from './AutoLoopPromptLabDrawer.vue';
import ChapterOptimizeComparePane from './ChapterOptimizeComparePane.vue';
import ChapterAiReviewPanel from './ChapterAiReviewPanel.vue';
import ChapterRefinementPanel from './ChapterRefinementPanel.vue';
import SseInterruptButton from '../common/SseInterruptButton.vue';
import type { AutoLoopPromptLabCall } from '../../services/api';
import type {
  SegmentReviewPreview,
  SegmentReviewSession,
  SegmentReviewRequest,
} from '../../services/segmentReviewApi';
import { isChapterRefinementEntryEnabled } from '../../utils/chapterRefinement';
import { useAuthStore } from '../../stores/auth';

type OptimizeStep = WritingOptimizeStep;

const props = defineProps<{
  visible: boolean;
  projectId: string;
  chapter: ChapterItem | null;
}>();

const emit = defineEmits<{
  close: [];
  applied: [chapter: ChapterItem];
}>();

const step = shallowRef<OptimizeStep>('instruction');
const rewriteMode = shallowRef<WritingOptimizeRewriteMode>('from-plan');
const rewriteModeOptions: Array<{
  mode: WritingOptimizeRewriteMode;
  label: string;
  purpose: string;
}> = [
  {
    mode: 'from-plan',
    label: '方案改写',
    purpose: '先审方案，再按确认的方案改写整章。',
  },
  {
    mode: 'direct',
    label: '直接改写',
    purpose: '按要求直接改写整章，支持连续生成或逐段核对。',
  },
  {
    mode: 'auto-loop',
    label: '自动循环',
    purpose: '反复检查并改写有缺口的段落，可随时停下。',
  },
];
const directExecution = shallowRef<'continuous' | 'review'>('continuous');
const directExecutionOptions = [
  { value: 'continuous', label: '连续生成', description: '整章生成后一起核对' },
  { value: 'review', label: '逐段确认', description: '每段确认后再继续' },
] as const;
const segmentReview = shallowRef<SegmentReviewSession | null>(null);
const segmentComparePane = shallowRef<{
  enterDraftEditor: (caret?: number) => Promise<void>;
} | null>(null);
const segmentRequestAction = shallowRef<SegmentReviewRequest['action'] | null>(null);
const segmentStream = useAbortableSse();
const segmentPreview = shallowRef<Partial<SegmentReviewPreview> | null>(null);
const segmentPreviewText = shallowRef('');
const segmentStreamStage = shallowRef<'draft' | 'continuity' | null>(null);
const segmentCompletionDismissed = shallowRef(false);
interface PendingSegmentStart {
  requestId: string;
  cancellation?: Promise<void>;
}
const pendingSegmentStart = shallowRef<PendingSegmentStart | null>(null);
const cancellingSegmentStart = shallowRef(false);
const pendingSegmentText = shallowRef('');
const segmentProgressMessage = computed(() => {
  const session = segmentReview.value;
  const segmentNo = (session?.confirmed.length ?? 0) + 1;
  if (cancellingSegmentStart.value || segmentRequestAction.value === 'cancel')
    return '正在取消逐段改写…';
  if (segmentStreamStage.value === 'continuity') return '正在核对本段衔接状态…';
  switch (segmentRequestAction.value) {
    case 'start':
      return segmentStreamStage.value === 'draft'
        ? '正在生成第 1 段…'
        : '正在准备上下文并生成第一段…';
    case 'continue':
      return session && segmentNo < session.segmentTotal
        ? `正在生成第 ${segmentNo + 1} 段…`
        : '正在确认最后一段…';
    case 'rewrite':
      return `正在重写第 ${segmentNo} 段…`;
    case 'retry':
      return '正在恢复上次检查点…';
    case 'apply':
      return '正在应用优化正文…';
  }
  switch (session?.status) {
    case 'complete':
      return '全部段落已确认，请核对后应用';
    case 'generating':
      return session.segmentTotal ? '正在生成段落…' : '正在准备上下文并生成第一段…';
    case 'failed':
      return session.canRetry && session.pending
        ? '上次生成未完成，可恢复保留的稿件并继续编辑'
        : '上次生成未完成，检查点已保留';
    default:
      return `第 ${segmentNo} 段待确认`;
  }
});
const segmentProgressActive = computed(
  () => Boolean(segmentRequestAction.value) || segmentReview.value?.status === 'generating'
);
const segmentDraftStreaming = computed(
  () =>
    Boolean(segmentPreview.value) ||
    (segmentReview.value?.status === 'generating' && !segmentReview.value.pending)
);
const segmentTimelineOptions = computed(() => {
  const options = segmentReview.value?.timelineOptions;
  if (!Array.isArray(options)) return [];
  return options.filter(
    (option) =>
      typeof option.id === 'string' &&
      option.id.trim() &&
      typeof option.label === 'string' &&
      option.label.trim()
  );
});
let segmentRead = 0;
let segmentRequest: { signature: string; id: string } | null = null;
function requestId(payload: object) {
  const signature = JSON.stringify(payload);
  if (!segmentRequest || segmentRequest.signature !== signature)
    segmentRequest = { signature, id: crypto.randomUUID() };
  return segmentRequest.id;
}
class StaleSegmentRequest extends Error {}

function clearSegmentPreview() {
  segmentStream.abort();
  segmentPreview.value = null;
  segmentPreviewText.value = '';
  segmentStreamStage.value = null;
}

type WithoutRequestId<T> = T extends { clientRequestId: string }
  ? Omit<T, 'clientRequestId'>
  : never;

async function sendSegmentRequest(payload: WithoutRequestId<SegmentReviewRequest>) {
  const chapter = props.chapter;
  if (!chapter) throw new Error('章节不存在');
  const epoch = ++segmentRead;
  const project = props.projectId;
  const clientRequestId = requestId(payload);
  const start: PendingSegmentStart | null =
    payload.action === 'start' ? { requestId: clientRequestId } : null;
  if (start) pendingSegmentStart.value = start;
  const isStale = () =>
    epoch !== segmentRead ||
    !props.visible ||
    project !== props.projectId ||
    chapter.chapterNo !== props.chapter?.chapterNo ||
    chapter.chapterId !== props.chapter?.chapterId;
  segmentRequestAction.value = payload.action;
  const session = segmentReview.value;
  const generatingSegment =
    payload.action === 'start' ||
    payload.action === 'rewrite' ||
    (payload.action === 'continue' &&
      session &&
      session.confirmed.length + 1 < session.segmentTotal);
  const streamRequest =
    payload.action === 'start' || payload.action === 'continue' || payload.action === 'rewrite';
  const sink = generatingSegment ? createThrottledTextSink(segmentPreviewText) : null;
  if (sink) {
    segmentPreview.value =
      payload.action === 'rewrite' ? { pendingOriginal: session?.pendingOriginal } : {};
    segmentPreviewText.value = '';
  }
  try {
    const response = streamRequest
      ? segmentReviewApi.streamSegmentReview(
          project,
          chapter.chapterNo,
          { ...payload, clientRequestId },
          {
            onSegmentStart: (preview) => {
              if (!sink || isStale()) return;
              segmentPreview.value = preview;
              lastOperationId.value = preview.operationId;
            },
            onContent: (text) => {
              if (!isStale()) sink?.append(text);
            },
            onStage: (stage) => {
              if (!isStale()) segmentStreamStage.value = stage;
            },
          },
          segmentStream.begin(),
          chapter.chapterId
        )
      : segmentReviewApi.segmentReview(
          project,
          chapter.chapterNo,
          { ...payload, clientRequestId },
          { expectedChapterId: chapter.chapterId }
        );
    const result = await response.finally(async () => {
      // 等取消回执后再消费先返回的首段，避免短暂打开已经取消的会话。
      if (start?.cancellation) await start.cancellation;
    });
    if (isStale()) throw new StaleSegmentRequest();
    segmentRequest = null;
    return result;
  } catch (error) {
    if (isStale()) throw new StaleSegmentRequest();
    if (streamRequest) clearSegmentPreview();
    throw error;
  } finally {
    sink?.dispose();
    if (!isStale()) {
      segmentRequestAction.value = null;
      if (start) pendingSegmentStart.value = null;
    }
  }
}

function cancelStartingSegmentReview() {
  const start = pendingSegmentStart.value;
  const chapterNo = props.chapter?.chapterNo;
  const chapterId = props.chapter?.chapterId;
  const project = props.projectId;
  if (!start || chapterNo === undefined || start.cancellation) return;
  const isCurrent = () =>
    pendingSegmentStart.value === start &&
    props.visible &&
    props.projectId === project &&
    props.chapter?.chapterNo === chapterNo &&
    props.chapter?.chapterId === chapterId;
  cancellingSegmentStart.value = true;
  errorMessage.value = '';
  start.cancellation = segmentReviewApi
    .segmentReview(
      project,
      chapterNo,
      {
        action: 'cancel-start',
        startRequestId: start.requestId,
      },
      { timeout: 15_000, expectedChapterId: chapterId }
    )
    .then((result) => {
      if (!isCurrent()) return;
      if ('single' in result || result.status !== 'cancelled') throw new Error('未能确认取消结果');
      segmentRead++;
      segmentRequest = null;
      segmentRequestAction.value = null;
      pendingSegmentStart.value = null;
      cancellingSegmentStart.value = false;
      generatingDraft.value = false;
      clearSegmentPreview();
      step.value = 'instruction';
      statusText.value = '已取消逐段改写';
    })
    .catch((error) => {
      if (isCurrent()) errorMessage.value = presentErrorFromCaught(error, '取消逐段改写失败');
    })
    .finally(() => {
      if (isCurrent()) {
        cancellingSegmentStart.value = false;
        start.cancellation = undefined;
      }
    });
}

function completedSegmentDraft(session: SegmentReviewSession) {
  return session.completedDraft ?? session.confirmed.map((text) => text.trim()).join('\n\n');
}

function displaySegmentSession(session: SegmentReviewSession) {
  segmentReview.value = session;
  segmentCompletionDismissed.value = false;
  pendingSegmentText.value = session.pending ?? '';
  pendingChanges.value = structuredClone(session.changes ?? []);
  rewriteMode.value = 'direct';
  directExecution.value = 'review';
  step.value = 'draft';
  if (session.baseUpdatedAt) expectedChapterUpdatedAt.value = session.baseUpdatedAt;
  if (session.operationId) lastOperationId.value = session.operationId;
  if (session.status === 'complete') {
    draftText.value = completedSegmentDraft(session);
    resetAiReview();
  }
  clearSegmentPreview();
  statusText.value = session.status === 'complete' ? segmentProgressMessage.value : '';
}

async function restoreSegmentSession(polling = false) {
  const chapter = props.chapter;
  if (!chapter) return;
  const read = ++segmentRead;
  const project = props.projectId;
  const chapterNo = chapter.chapterNo;
  try {
    const session = await segmentReviewApi.getSegmentReview(project, chapterNo, chapter.chapterId);
    if (
      read !== segmentRead ||
      !props.visible ||
      props.projectId !== project ||
      props.chapter?.chapterNo !== chapterNo ||
      props.chapter?.chapterId !== chapter.chapterId
    )
      return;
    if (session && !['cancelled', 'applied'].includes(session.status)) {
      displaySegmentSession(session);
    } else if (polling) {
      segmentReview.value = null;
      step.value = 'instruction';
      statusText.value = session?.status === 'applied' ? '逐段改写已应用' : '已取消逐段改写';
    }
  } catch (error) {
    if (!polling && read === segmentRead && props.visible)
      errorMessage.value = presentErrorFromCaught(error, '读取逐段改写失败');
  }
}

watch(
  () =>
    props.visible && !segmentRequestAction.value && segmentReview.value?.status === 'generating',
  (polling, _, onCleanup) => {
    if (!polling) return;
    let reading = false;
    const timer = window.setInterval(async () => {
      if (reading) return;
      reading = true;
      try {
        await restoreSegmentSession(true);
      } finally {
        reading = false;
      }
    }, 1500);
    onCleanup(() => window.clearInterval(timer));
  }
);
const pendingChanges = ref<
  Array<{ subject: string; field: string; value: string; evidence: string; timeline?: string }>
>([]);
const manualSegmentStates = new WeakSet<object>();
const segmentTextEdited = computed(
  () => pendingSegmentText.value !== (segmentReview.value?.pending ?? '')
);
const segmentChangeIssues = computed(() => {
  const timelines = segmentTimelineOptions.value;
  const text = pendingSegmentText.value;
  return pendingChanges.value.map((change) => {
    if (!change.subject.trim() || !change.value.trim()) return '请填写状态对象和状态值。';
    if (timelines.length && !timelines.some((option) => option.id === change.timeline))
      return '请选择状态所属的时间线。';
    if (!change.evidence.trim() || change.evidence.length > 120)
      return '请引用本段正文中的原句，最多 120 字。';
    if (!text.includes(change.evidence)) return '原句已不在正文中，请更新依据。';
    return '';
  });
});
const segmentIssueCount = computed(() => segmentChangeIssues.value.filter(Boolean).length);
const incompleteManualStateIndex = computed(() =>
  pendingChanges.value.findIndex(
    (change, index) =>
      manualSegmentStates.has(toRaw(change)) && Boolean(segmentChangeIssues.value[index])
  )
);
const segmentConfirmNote = computed(() => {
  if (segmentIssueCount.value)
    return `${segmentIssueCount.value} 条衔接状态待核对。可在状态列表修正，或略过后继续。`;
  if (segmentTextEdited.value && pendingChanges.value.length)
    return '确认时将沿用所列状态，请核对它们与修改后的正文是否一致。';
  return '';
});
const selectedSegmentState = shallowRef<number | null>(null);

function addOrResumeSegmentState() {
  let index = incompleteManualStateIndex.value;
  if (index === -1) {
    const change = {
      subject: '',
      field: 'holder',
      value: '',
      evidence: '',
      ...(segmentTimelineOptions.value.length ? { timeline: '' } : {}),
    };
    manualSegmentStates.add(change);
    index = pendingChanges.value.length;
    pendingChanges.value.push(change);
  }
  selectedSegmentState.value = index;
  void nextTick(() => {
    document.getElementById(`segment-state-editor-${index}`)?.querySelector('input')?.focus();
  });
}

const segmentStateGroups = computed(() => {
  const groups = new Map<string, Map<string, number[]>>();
  pendingChanges.value.forEach((change, index) => {
    const subject = change.subject.trim() || '未命名对象';
    const timeline = segmentTimelineOptions.value.length
      ? (segmentTimelineOptions.value.find((option) => option.id === change.timeline)?.label ??
        '待选择时间线')
      : '';
    const timelines = groups.get(subject) ?? new Map<string, number[]>();
    const entries = timelines.get(timeline) ?? [];
    entries.push(index);
    timelines.set(timeline, entries);
    groups.set(subject, timelines);
  });
  return Array.from(groups, ([subject, timelines]) => ({
    subject,
    timelines: Array.from(timelines, ([label, entries]) => ({ label, entries })),
  }));
});
const segmentFieldLabels: Record<string, string> = {
  presence: '在场',
  location: '位置',
  posture: '姿态',
  body: '身体',
  clothing: '衣着',
  holder: '持有人',
  object_location: '物品位置',
  object_state: '物品状态',
  unfinished_action: '未完成动作',
};
watch(segmentReview, () => {
  selectedSegmentState.value = null;
});
const instruction = shallowRef('');
const plan = shallowRef<ChapterOptimizationPlanResult | null>(null);
const editablePlanText = shallowRef('');
const planRevisionFeedback = shallowRef('');
const planRevisionRound = shallowRef(0);
const streamedPlanText = shallowRef('');
const draftText = shallowRef('');
const originalText = shallowRef('');
const expectedChapterUpdatedAt = shallowRef('');
const statusText = shallowRef('');
const auth = useAuthStore();
const usageKey = computed(() =>
  auth.user?.userId && props.projectId && props.chapter
    ? `author-operation:${JSON.stringify([auth.user.userId, props.projectId, props.chapter.chapterNo])}`
    : ''
);
const lastOperationId = shallowRef('');
const usageLoading = shallowRef(false);
const lastUsageResult = shallowRef<string[] | string | null>(null);
watch(lastOperationId, () => {
  lastUsageResult.value = null;
});
watch(
  usageKey,
  (key) => {
    lastUsageResult.value = null;
    try {
      lastOperationId.value = key ? localStorage.getItem(key) || '' : '';
    } catch {
      lastOperationId.value = '';
    }
  },
  { immediate: true }
);

function operationUsageEntries(
  usage: NonNullable<Awaited<ReturnType<typeof apiClient.getAuthorOperationUsage>>>
) {
  const dimension = ({ tokens, covered }: typeof usage.input) =>
    `${tokens?.toLocaleString() ?? '未知'}（${covered}/${usage.attempts}）`;
  return [
    `调用 ${usage.attempts} 次`,
    `输入 ${dimension(usage.input)}`,
    `输出 ${dimension(usage.output)}`,
    `缓存命中 ${dimension(usage.cache)}`,
  ];
}

async function queryLastUsage() {
  const key = usageKey.value;
  const id = lastOperationId.value;
  if (!key || !id || usageLoading.value) return;
  usageLoading.value = true;
  try {
    const usage = await apiClient.getAuthorOperationUsage(props.projectId, id);
    if (key !== usageKey.value || id !== lastOperationId.value) return;
    lastUsageResult.value = usage ? operationUsageEntries(usage) : '上次改写暂无用量报告';
  } catch {
    if (key === usageKey.value && id === lastOperationId.value)
      lastUsageResult.value = '上次改写用量暂不可用';
  } finally {
    usageLoading.value = false;
  }
}
const errorMessage = shallowRef('');
const generatingPlan = shallowRef(false);
const generatingDraft = shallowRef(false);
const applying = shallowRef(false);
const planStream = useAbortableSse();
const draftStream = useAbortableSse();
const aiTaskProgress = useChapterPageAiActivity();
const dialogProgress = computed(() => {
  const session = segmentReview.value;
  if ((!session || segmentCompletionDismissed.value) && !segmentProgressActive.value)
    return aiTaskProgress.value;

  const action = segmentRequestAction.value;
  const canInterrupt =
    action === 'start'
      ? Boolean(pendingSegmentStart.value) && !cancellingSegmentStart.value
      : action === 'continue' ||
        action === 'rewrite' ||
        (!action && session?.status === 'generating');
  return {
    ...emptyAiTaskProgressState(),
    active: segmentProgressActive.value,
    stage: segmentProgressActive.value
      ? 'running'
      : session?.status === 'complete'
        ? 'completed'
        : 'awaiting-user',
    message: segmentProgressMessage.value,
    chapterNo: props.chapter?.chapterNo ?? null,
    currentStep: segmentPreview.value?.segmentIndex
      ? segmentPreview.value.segmentIndex - 1
      : session?.segmentTotal
        ? session.confirmed.length
        : null,
    totalSteps: segmentPreview.value?.segmentTotal ?? (session?.segmentTotal || null),
    interruptible: canInterrupt,
  };
});
const standaloneStatusText = computed(() =>
  statusText.value === dialogProgress.value.message ? '' : statusText.value
);

function interruptDialogProgress() {
  if (!segmentProgressActive.value) {
    interruptGeneration();
  } else if (dialogProgress.value.interruptible) {
    if (pendingSegmentStart.value) cancelStartingSegmentReview();
    else void cancelSegmentSession();
  }
}

function dismissDialogProgress() {
  if (segmentReview.value?.status === 'complete') segmentCompletionDismissed.value = true;
  dismissIdleAiTaskProgress(aiTaskProgress);
}
const activityInterruptHandler = useChapterAiActivityInterrupt();
const { roundBudget } = useChapterAutoLoopPrefs();
const personaOptions = ref<PersonaItem[]>([]);
const selectedPersonaNames = ref<string[]>([]);
const personasLoading = shallowRef(false);
const passLoopAborted = shallowRef(false);
const closedRunStatus = shallowRef('');
const draftBeforeRefine = shallowRef('');
const continuitySummary = shallowRef('');
const markFixNotes = shallowRef('');
const repairingMarked = shallowRef(false);
const reviewGapsText = shallowRef('');
const reviewedDraft = shallowRef('');
const reviewedPlan = shallowRef('');
const refiningFromReview = shallowRef(false);
const aiReviewRunning = shallowRef(false);
const aiReviewRan = shallowRef(false);
const aiReviewStale = shallowRef(false);
const aiReviewError = shallowRef('');
const aiReviewFindings = shallowRef<ChapterAiReviewFinding[]>([]);
const aiReviewSkipped = shallowRef<ChapterAiReviewFinding[]>([]);
const aiReviewUnverified = shallowRef<ChapterAiReviewUnverifiedItem[]>([]);
const aiReviewDraftSnapshot = shallowRef('');
const aiReviewRulesVersion = shallowRef('');
const aiReviewKeeps = shallowRef<AiReviewKeepRecord[]>([]);
const aiReviewFixing = shallowRef(false);
const aiReviewFixError = shallowRef('');
const aiReviewFixInfo = shallowRef('');
const aiReviewFixRecord = shallowRef<{
  beforeText: string;
  afterText: string;
  applied: ChapterAiReviewFixApplied[];
} | null>(null);
let aiReviewSeq = 0;
let aiReviewFixSeq = 0;
let aiReviewKeepSeq = 0;
let aiReviewFixTransition = false;
const draftComparePaneRef = shallowRef<{
  selectRange: (start: number, end: number) => boolean;
} | null>(null);
const roundBudgetOptions = Array.from(
  { length: AUTO_LOOP_ROUND_BUDGET_MAX - AUTO_LOOP_ROUND_BUDGET_MIN + 1 },
  (_, index) => AUTO_LOOP_ROUND_BUDGET_MIN + index
);

const {
  running: autoLoopRunning,
  rounds: autoLoopRounds,
  liveItems: autoLoopItems,
  activeRoundIndex: autoLoopRoundIndex,
  activeRoundBudget: autoLoopActiveBudget,
  paragraphCount: autoLoopParagraphCount,
  stoppedReasonText: autoLoopStoppedText,
  baseUpdatedAt: autoLoopBaseUpdatedAt,
  statusText: autoLoopStatusText,
  errorMessage: autoLoopError,
  restoredFromSession: autoLoopRestored,
  canResume: autoLoopCanResume,
  resumeActionText: autoLoopResumeActionText,
  liveWindowIndex: autoLoopWindowIndex,
  liveWindowTotal: autoLoopWindowTotal,
  promptLabCalls: autoLoopPromptLabCalls,
  start: runAutoLoop,
  stopAndAccept: autoLoopStopAndAccept,
  restoreSession: autoLoopRestoreSession,
  reset: autoLoopReset,
} = useChapterAutoLoop({
  projectId: () => props.projectId,
  chapter: () => props.chapter,
  aiTaskProgress,
  // 每轮成稿即时回填到可编辑草稿，用户随时停下就能直接应用
  onDraftAvailable: (draft) => {
    draftText.value = draft;
  },
});

const promptLabOpen = shallowRef(false);
const promptLabCall = shallowRef<AutoLoopPromptLabCall | null>(null);

/**
 * 智能精修草稿入口默认不公开：仅当 URL 显式带 `?refinement=1` 时渲染。
 * 与旧 mode 完全隔离，点击后在独立弹层里编排，不影响现有流程。
 */
const refinementEntryEnabled = isChapterRefinementEntryEnabled(window.location.search);
const refinementOpen = shallowRef(false);

function openRefinement() {
  if (!refinementEntryEnabled) {
    return;
  }
  refinementOpen.value = true;
}

function closeRefinement() {
  refinementOpen.value = false;
}

/** 智能精修应用成功：关闭精修弹层，并把刷新后的章节回传给父级刷新编辑器。 */
function onRefinementApplied(chapter: ChapterItem) {
  refinementOpen.value = false;
  emit('applied', chapter);
  emit('close');
}

function openPromptLab(call: AutoLoopPromptLabCall) {
  if (!canOpenPromptLabKind(call.kind)) {
    return;
  }
  promptLabCall.value = call;
  promptLabOpen.value = true;
}

function closePromptLab() {
  promptLabOpen.value = false;
}

const isBusy = computed(
  () =>
    generatingPlan.value ||
    generatingDraft.value ||
    applying.value ||
    autoLoopRunning.value ||
    repairingMarked.value ||
    refiningFromReview.value
);
const segmentReviewLocked = computed(
  () => isBusy.value || ['generating', 'failed'].includes(segmentReview.value?.status ?? '')
);
const canRetrySegment = computed(
  () => segmentReview.value?.status === 'failed' && segmentReview.value.canRetry === true
);
const canGeneratePlan = computed(() => Boolean(instruction.value.trim()) && !isBusy.value);
const canRevisePlan = computed(
  () =>
    Boolean(editablePlanText.value.trim()) &&
    Boolean(planRevisionFeedback.value.trim()) &&
    !isBusy.value
);
const canGenerateDraft = computed(() => {
  if (isBusy.value) {
    return false;
  }
  if (rewriteMode.value === 'direct') {
    return Boolean(instruction.value.trim());
  }
  return Boolean(editablePlanText.value.trim());
});
const canApply = computed(
  () =>
    Boolean(draftText.value.trim()) &&
    !isBusy.value &&
    (!segmentReview.value || segmentReview.value.status === 'complete')
);
const canUndoFixNow = computed(() =>
  canUndoAiReviewFix({
    fixAfterText: aiReviewFixRecord.value?.afterText,
    currentDraft: draftText.value,
  })
);
const canRefineFromReview = computed(() =>
  canRefineFromPlanReview({
    reviewGaps: reviewGapsText.value,
    reviewedDraft: reviewedDraft.value,
    reviewedPlan: reviewedPlan.value,
    currentDraft: draftText.value.trim(),
    currentPlan: editablePlanText.value.trim(),
  })
);

const isDirectMode = computed(() => rewriteMode.value === 'direct');
const isAutoLoopMode = computed(() => rewriteMode.value === 'auto-loop');
const isSegmentReviewPath = computed(
  () =>
    isDirectMode.value &&
    directExecution.value === 'review' &&
    (step.value === 'instruction' ||
      segmentPreview.value !== null ||
      (segmentReview.value !== null && segmentReview.value.status !== 'complete'))
);
const stepperSteps = computed(() => resolveWritingOptimizeStepperSteps(rewriteMode.value));
const stepperLabels = computed<Record<WritingOptimizeStep, string>>(() => ({
  instruction: '优化要求',
  plan: '优化方案',
  draft: isSegmentReviewPath.value ? '逐段确认' : '正文对比',
  loop: '自动循环',
}));

const stepVisualInput = computed(() => ({
  currentStep: step.value,
  generatingPlan: generatingPlan.value,
  // 循环跑在后端一条流上，对步骤条而言与"正在改写正文"同义
  generatingDraft: generatingDraft.value || autoLoopRunning.value,
  hasPlan: Boolean(editablePlanText.value.trim() || plan.value),
  hasDraft: Boolean(draftText.value.trim()),
  hasError: Boolean(errorMessage.value || autoLoopError.value),
  rewriteMode: rewriteMode.value,
}));

const canStartAutoLoop = computed(() => Boolean(instruction.value.trim()) && !isBusy.value);
const canContinueAutoLoop = computed(
  () => canStartAutoLoop.value && autoLoopCanResume.value && !autoLoopRunning.value
);
const personaChipOptions = computed(() => {
  const content = props.chapter?.content ?? '';
  return personaOptions.value.filter(
    (persona) => persona.status === 'published' || content.includes(persona.name)
  );
});

async function loadAutoLoopPersonas() {
  if (!props.visible || !props.projectId || rewriteMode.value !== 'auto-loop') {
    return;
  }
  personasLoading.value = true;
  try {
    const list = await apiClient.getPersonas(props.projectId);
    personaOptions.value = list;
    selectedPersonaNames.value = suggestAutoLoopPersonaNames(list, props.chapter?.content ?? '');
  } catch {
    personaOptions.value = [];
    selectedPersonaNames.value = [];
  } finally {
    personasLoading.value = false;
  }
}

function togglePersonaChip(name: string) {
  selectedPersonaNames.value = toggleAutoLoopPersonaName(selectedPersonaNames.value, name);
}

const modeSubtitle = computed(() => {
  if (isAutoLoopMode.value) {
    return '只补「要求没落地」或「上轮改坏」的段落；复诊和改写会带上勾选角色的角色卡。未命中段落逐字节保留。随时可以停下并收下当前成稿。';
  }
  if (isDirectMode.value) {
    return '应用优化稿后更新章节正文。';
  }
  return '先生成可编辑的方案，确认后再改写。首稿会检查改写拍点、保留内容和连续性；发现缺口时，你可以选择再改一刀或标记问题修复。确认应用后才会覆盖原文。';
});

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

// 与 shared-types GenerationErrorCodes 的章节 AI 验收错误码对齐
const AI_REVIEW_INVALID_CODE = 1341;
const AI_REVIEW_FIX_STALE_CODE = 1343;

function errorCodeOf(error: unknown): number | undefined {
  return error && typeof error === 'object' && 'code' in error
    ? ((error as { code?: number }).code ?? undefined)
    : undefined;
}

/** 规则变化后上一轮清单不再可用，连同上轮的展示状态一起清除；保留决定由下次验收按签名过滤。 */
function invalidateAiReviewList(message: string) {
  aiReviewFindings.value = [];
  aiReviewSkipped.value = [];
  aiReviewUnverified.value = [];
  aiReviewRan.value = false;
  aiReviewStale.value = false;
  aiReviewDraftSnapshot.value = '';
  aiReviewRulesVersion.value = '';
  aiReviewError.value = message;
}

function resetAiReview() {
  aiReviewSeq += 1;
  aiReviewFixSeq += 1;
  aiReviewKeepSeq = 0;
  aiReviewFixTransition = false;
  aiReviewRunning.value = false;
  aiReviewRan.value = false;
  aiReviewStale.value = false;
  aiReviewError.value = '';
  aiReviewFindings.value = [];
  aiReviewSkipped.value = [];
  aiReviewUnverified.value = [];
  aiReviewDraftSnapshot.value = '';
  aiReviewRulesVersion.value = '';
  aiReviewKeeps.value = [];
  aiReviewFixing.value = false;
  aiReviewFixError.value = '';
  aiReviewFixInfo.value = '';
  aiReviewFixRecord.value = null;
}

/** 读取当前项目规则版本；返回 undefined 表示本轮已被更新的请求取代。 */
async function readCurrentRulesVersion(seq: number): Promise<string | null | undefined> {
  try {
    const settings = await apiClient.getSettings(props.projectId);
    if (seq !== aiReviewSeq) {
      return undefined;
    }
    return settings.chapterReviewRulesVersion ?? null;
  } catch {
    if (seq !== aiReviewSeq) {
      return undefined;
    }
    return null;
  }
}

async function runAiReview() {
  if (
    !props.chapter ||
    !draftText.value.trim() ||
    generatingDraft.value ||
    aiReviewRunning.value ||
    aiReviewFixing.value
  ) {
    return;
  }
  const requestText = draftText.value;
  const requestChapterNo = props.chapter.chapterNo;
  const seq = ++aiReviewSeq;
  aiReviewRunning.value = true;
  aiReviewError.value = '';
  try {
    const result = await apiClient.reviewChapterAiReview(props.projectId, requestChapterNo, {
      draftText: requestText,
      ...(selectedPersonaNames.value.length
        ? { appearingCharacters: [...selectedPersonaNames.value] }
        : {}),
    });
    if (seq !== aiReviewSeq) {
      return;
    }
    const draftStillCurrent = () =>
      isAiReviewResultCurrent({
        requestDraft: requestText,
        currentDraft: draftText.value,
        requestChapterNo,
        currentChapterNo: props.chapter?.chapterNo,
      });
    if (!draftStillCurrent()) {
      aiReviewError.value = '工作稿在验收期间已变化，本轮结果已丢弃，请重新验收。';
      return;
    }
    const currentRulesVersion = await readCurrentRulesVersion(seq);
    if (currentRulesVersion === undefined) {
      return;
    }
    if (!draftStillCurrent()) {
      aiReviewError.value = '工作稿在验收期间已变化，本轮结果已丢弃，请重新验收。';
      return;
    }
    const rulesVersionState = checkAiReviewRulesVersion({
      resultVersion: result.rulesVersion,
      currentVersion: currentRulesVersion,
    });
    if (rulesVersionState !== 'current') {
      invalidateAiReviewList(
        rulesVersionState === 'changed'
          ? '验收期间项目验收规则已更新，上一轮清单已失效，请重新验收。'
          : '无法核对最新验收规则，上一轮清单已失效，请重新验收。'
      );
      return;
    }
    const keeps = aiReviewKeeps.value.filter((keep) => isAiReviewKeepValid(keep, requestText));
    const kept = splitKeptAiReviewFindings(result.findings, keeps);
    aiReviewKeeps.value = keeps;
    aiReviewFindings.value = kept.active;
    aiReviewSkipped.value = kept.skipped;
    aiReviewUnverified.value = result.unverified;
    aiReviewDraftSnapshot.value = requestText;
    aiReviewRulesVersion.value = result.rulesVersion;
    aiReviewStale.value = false;
    aiReviewRan.value = true;
  } catch (error) {
    if (seq !== aiReviewSeq) {
      return;
    }
    const message = presentErrorFromCaught(error, 'AI 验收失败');
    if (errorCodeOf(error) === AI_REVIEW_INVALID_CODE) {
      invalidateAiReviewList(message);
      return;
    }
    if (aiReviewRulesVersion.value) {
      const currentRulesVersion = await readCurrentRulesVersion(seq);
      if (currentRulesVersion === undefined) {
        return;
      }
      if (
        checkAiReviewRulesVersion({
          resultVersion: aiReviewRulesVersion.value,
          currentVersion: currentRulesVersion,
        }) !== 'current'
      ) {
        invalidateAiReviewList(`${message} 上一轮清单已失效，请重新验收。`);
        return;
      }
    }
    aiReviewError.value = message;
  } finally {
    if (seq === aiReviewSeq) {
      aiReviewRunning.value = false;
    }
  }
}

async function runAiReviewFix(findingIds: string[]) {
  if (
    !props.chapter ||
    !draftText.value.trim() ||
    generatingDraft.value ||
    aiReviewRunning.value ||
    aiReviewFixing.value ||
    aiReviewStale.value ||
    !aiReviewRulesVersion.value
  ) {
    return;
  }
  const selected = aiReviewFindings.value.filter((finding) =>
    findingIds.includes(finding.findingId)
  );
  if (!selected.length) {
    return;
  }

  const requestText = draftText.value;
  const requestChapterNo = props.chapter.chapterNo;
  const seq = ++aiReviewFixSeq;
  aiReviewFixing.value = true;
  aiReviewFixError.value = '';
  aiReviewFixInfo.value = '';
  try {
    const result = await apiClient.fixChapterAiReview(props.projectId, requestChapterNo, {
      draftText: requestText,
      rulesVersion: aiReviewRulesVersion.value,
      items: selected.map((finding) => ({
        findingId: finding.findingId,
        ruleId: finding.ruleId,
        quote: finding.quote,
        startOffset: finding.startOffset,
        endOffset: finding.endOffset,
        ...(finding.reason ? { reason: finding.reason } : {}),
        ...(finding.instruction ? { instruction: finding.instruction } : {}),
      })),
    });
    if (seq !== aiReviewFixSeq) {
      return;
    }
    if (
      !isAiReviewResultCurrent({
        requestDraft: requestText,
        currentDraft: draftText.value,
        requestChapterNo,
        currentChapterNo: props.chapter?.chapterNo,
      })
    ) {
      aiReviewFixError.value = '工作稿在修复期间已变化，本轮修复已丢弃，请重新验收。';
      return;
    }

    aiReviewFindings.value = [];
    aiReviewSkipped.value = [];
    aiReviewUnverified.value = [];
    aiReviewRan.value = false;
    aiReviewStale.value = false;
    aiReviewDraftSnapshot.value = '';
    aiReviewKeeps.value = shiftAiReviewKeeps(aiReviewKeeps.value, result.applied, 1).filter(
      (keep) => isAiReviewKeepValid(keep, result.draftText)
    );
    aiReviewFixRecord.value = {
      beforeText: requestText,
      afterText: result.draftText,
      applied: result.applied,
    };
    aiReviewFixInfo.value = `已修复 ${result.applied.length} 处；可查看本轮差异或继续修改，保存请点「应用」。`;
    aiReviewFixTransition = true;
    draftText.value = result.draftText;
    void nextTick(() => {
      aiReviewFixTransition = false;
    });
  } catch (error) {
    if (seq !== aiReviewFixSeq) {
      return;
    }
    const message = presentErrorFromCaught(error, 'AI 修复失败');
    if (errorCodeOf(error) === AI_REVIEW_FIX_STALE_CODE) {
      invalidateAiReviewList('项目验收规则已更新或所选范围已失效，旧清单已失效，请重新验收。');
      aiReviewFixError.value = '';
      return;
    }
    aiReviewFixError.value = message;
  } finally {
    if (seq === aiReviewFixSeq) {
      aiReviewFixing.value = false;
    }
  }
}

function undoAiReviewFix() {
  const record = aiReviewFixRecord.value;
  if (!record) {
    return;
  }
  if (!canUndoAiReviewFix({ fixAfterText: record.afterText, currentDraft: draftText.value })) {
    aiReviewFixError.value = '工作稿已变化，无法撤销本轮修复；不会覆盖当前稿。';
    return;
  }
  const keeps = shiftAiReviewKeeps(aiReviewKeeps.value, record.applied, -1).filter((keep) =>
    isAiReviewKeepValid(keep, record.beforeText)
  );
  resetAiReview();
  aiReviewKeeps.value = keeps;
  aiReviewFixTransition = true;
  draftText.value = record.beforeText;
  void nextTick(() => {
    aiReviewFixTransition = false;
  });
  aiReviewFixInfo.value = '已撤销本轮修复，当前稿已恢复；保留决定仍有效，请重新验收再继续。';
}

function keepAiReviewFinding(finding: ChapterAiReviewFinding) {
  if (aiReviewFixing.value || aiReviewStale.value) {
    return;
  }
  aiReviewKeeps.value = [
    ...aiReviewKeeps.value,
    {
      keepId: `keep-${++aiReviewKeepSeq}`,
      ruleId: finding.ruleId,
      ruleText: finding.ruleText,
      ruleSignature: finding.ruleSignature,
      quote: finding.quote,
      startOffset: finding.startOffset,
      endOffset: finding.endOffset,
    },
  ];
  aiReviewFindings.value = aiReviewFindings.value.filter(
    (item) => item.findingId !== finding.findingId
  );
  aiReviewSkipped.value = [...aiReviewSkipped.value, finding];
}

function unkeepAiReviewFinding(keepId: string) {
  const target = aiReviewKeeps.value.find((keep) => keep.keepId === keepId);
  if (!target) {
    return;
  }
  aiReviewKeeps.value = aiReviewKeeps.value.filter((keep) => keep.keepId !== keepId);
  const restored = aiReviewSkipped.value.find(
    (finding) =>
      finding.ruleSignature === target.ruleSignature &&
      finding.quote === target.quote &&
      finding.startOffset === target.startOffset &&
      finding.endOffset === target.endOffset
  );
  if (!restored) {
    return;
  }
  aiReviewSkipped.value = aiReviewSkipped.value.filter(
    (finding) => finding.findingId !== restored.findingId
  );
  aiReviewFindings.value = [...aiReviewFindings.value, restored].sort(
    (left, right) => left.startOffset - right.startOffset
  );
}

function locateAiReviewFinding(finding: ChapterAiReviewFinding) {
  if (!isAiReviewFindingLocatable(finding, draftText.value)) {
    aiReviewStale.value = true;
    return;
  }
  draftComparePaneRef.value?.selectRange(finding.startOffset, finding.endOffset);
}

async function setRewriteMode(mode: WritingOptimizeRewriteMode) {
  if (isBusy.value || rewriteMode.value === mode) {
    return;
  }
  const session = segmentReview.value;
  const dirty =
    session &&
    (session.status === 'complete'
      ? draftText.value !== completedSegmentDraft(session)
      : pendingSegmentText.value !== (session.pending ?? '') ||
        JSON.stringify(pendingChanges.value) !== JSON.stringify(session.changes ?? []));
  if (dirty) {
    const confirmed = await confirmAction({
      title: '未确认的修改',
      content: '切换模式将丢弃本段尚未确认的正文和状态修改。是否继续？',
      okText: '放弃修改并切换',
      cancelText: '继续编辑',
    });
    if (!confirmed || !props.visible || segmentReview.value !== session || isBusy.value) return;
  }
  segmentRead++;
  rewriteMode.value = mode;
  segmentReview.value = null;
  step.value = 'instruction';
  plan.value = null;
  editablePlanText.value = '';
  planRevisionFeedback.value = '';
  planRevisionRound.value = 0;
  streamedPlanText.value = '';
  draftText.value = '';
  errorMessage.value = '';
  statusText.value = '';
  closedRunStatus.value = '';
  resetAiReview();
  autoLoopReset();
  if (mode === 'auto-loop') {
    void resumeAutoLoopSession();
  }
}

/** 循环单章要跑几分钟，误关弹窗不该等于白跑一遍。 */
async function resumeAutoLoopSession() {
  const view = await autoLoopRestoreSession();
  if (!view || rewriteMode.value !== 'auto-loop') {
    return;
  }
  if (view.instruction.trim()) {
    instruction.value = view.instruction;
  }
  if (view.roundBudget > 0) {
    roundBudget.value = view.roundBudget;
  }
  if (view.storedContent.trim()) {
    originalText.value = view.storedContent;
  }
  if (view.baseUpdatedAt) {
    expectedChapterUpdatedAt.value = view.baseUpdatedAt;
  }
  step.value = 'loop';
}

function stepVisualFor(stepKey: WritingOptimizeStep) {
  return resolveWritingOptimizeStepVisual({ ...stepVisualInput.value, stepKey });
}

function resetState() {
  step.value = 'instruction';
  rewriteMode.value = 'from-plan';
  directExecution.value = 'continuous';
  segmentRead++;
  segmentRequest = null;
  segmentRequestAction.value = null;
  pendingSegmentStart.value = null;
  cancellingSegmentStart.value = false;
  clearSegmentPreview();
  segmentCompletionDismissed.value = false;
  segmentReview.value = null;
  pendingSegmentText.value = '';
  pendingChanges.value = [];
  refinementOpen.value = false;
  instruction.value = '';
  plan.value = null;
  editablePlanText.value = '';
  planRevisionFeedback.value = '';
  planRevisionRound.value = 0;
  streamedPlanText.value = '';
  draftText.value = '';
  originalText.value = props.chapter?.content ?? '';
  expectedChapterUpdatedAt.value = props.chapter?.updatedAt ?? '';
  statusText.value = '';
  errorMessage.value = '';
  closedRunStatus.value = '';
  draftBeforeRefine.value = '';
  continuitySummary.value = '';
  markFixNotes.value = '';
  repairingMarked.value = false;
  reviewGapsText.value = '';
  reviewedDraft.value = '';
  reviewedPlan.value = '';
  refiningFromReview.value = false;
  generatingPlan.value = false;
  generatingDraft.value = false;
  applying.value = false;
  planStream.abort();
  draftStream.abort();
  resetAiReview();
  autoLoopReset();
  personaOptions.value = [];
  selectedPersonaNames.value = [];
  personasLoading.value = false;
  clearInterruptHandler();
}

watch(
  () => props.visible,
  (visible) => {
    closePromptLab();
    if (visible) {
      // Drop completed banners from prior page/dialog work so they don't sit under this modal.
      dismissIdleAiTaskProgress(aiTaskProgress);
      resetState();
      void restoreSegmentSession();
    } else {
      segmentRead++;
      segmentRequestAction.value = null;
      pendingSegmentStart.value = null;
      cancellingSegmentStart.value = false;
      clearSegmentPreview();
      dismissIdleAiTaskProgress(aiTaskProgress);
    }
  },
  { immediate: true }
);

watch(
  [() => props.projectId, () => props.chapter?.chapterNo, () => props.chapter?.chapterId],
  () => {
    if (props.visible) {
      resetState();
      void restoreSegmentSession();
    }
  }
);

watch(
  () => [props.visible, rewriteMode.value, props.projectId, props.chapter?.chapterNo] as const,
  ([visible, mode]) => {
    if (!visible || mode !== 'auto-loop') {
      return;
    }
    void loadAutoLoopPersonas();
  }
);
watch(
  () => autoLoopBaseUpdatedAt.value,
  (baseUpdatedAt) => {
    if (baseUpdatedAt) {
      expectedChapterUpdatedAt.value = baseUpdatedAt;
    }
  }
);

watch(draftText, (value) => {
  if (aiReviewRan.value && value !== aiReviewDraftSnapshot.value) {
    aiReviewStale.value = true;
  }
  if (!aiReviewFixTransition && aiReviewKeeps.value.length) {
    aiReviewKeeps.value = [];
    aiReviewSkipped.value = [];
  }
});

function close() {
  if (generatingPlan.value) {
    planStream.abort();
  }
  if (generatingDraft.value) {
    draftStream.abort();
  }
  if (autoLoopRunning.value) {
    // 后端会话保留各轮成稿，关掉弹窗不会丢；恢复入口在切回 auto-loop 模式时
    autoLoopStopAndAccept();
  }
  if (!applying.value) {
    emit('close');
  }
}

function interruptGeneration() {
  if (autoLoopRunning.value) {
    autoLoopStopAndAccept();
    statusText.value = presentInfo(autoLoopStatusText.value);
    clearInterruptHandler();
    return;
  }
  passLoopAborted.value = true;
  planStream.abort();
  draftStream.abort();
  generatingPlan.value = false;
  generatingDraft.value = false;
  cancelAiTaskProgress(aiTaskProgress, '已中断文笔优化生成');
  statusText.value = presentInfo('已中断文笔优化生成');
  clearInterruptHandler();
}

async function startAutoLoop() {
  if (!props.chapter || !canStartAutoLoop.value) {
    return;
  }
  errorMessage.value = '';
  statusText.value = '';
  draftText.value = '';
  originalText.value = props.chapter.content ?? '';
  expectedChapterUpdatedAt.value = props.chapter.updatedAt ?? '';
  step.value = 'loop';
  bindInterruptHandler();
  try {
    const outcome = await runAutoLoop({
      instruction: instruction.value.trim(),
      roundBudget: roundBudget.value,
      ...(selectedPersonaNames.value.length
        ? { appearingCharacters: [...selectedPersonaNames.value] }
        : {}),
    });
    if (outcome === 'busy') {
      step.value = 'instruction';
    }
  } finally {
    clearInterruptHandler();
  }
}

async function continueAutoLoop() {
  if (!props.chapter || !canStartAutoLoop.value || autoLoopRunning.value) {
    return;
  }
  errorMessage.value = '';
  statusText.value = '';
  step.value = 'loop';
  const view = await autoLoopRestoreSession({ onlyIfResumable: true });
  if (!view) {
    return;
  }
  bindInterruptHandler();
  try {
    const outcome = await runAutoLoop({
      instruction: instruction.value.trim(),
      roundBudget: roundBudget.value,
      resume: true,
      ...(selectedPersonaNames.value.length
        ? { appearingCharacters: [...selectedPersonaNames.value] }
        : {}),
    });
    if (outcome === 'busy') {
      step.value = 'instruction';
    }
  } finally {
    clearInterruptHandler();
  }
}

function stopAutoLoopAndAccept() {
  autoLoopStopAndAccept();
  clearInterruptHandler();
}

type PassOutcome = 'ok' | 'error' | 'aborted';

async function runSinglePlanPass(input: {
  chapter: ChapterItem;
  revision: boolean;
  revisionFeedback: string;
  passIndex: number;
  passTotal: number;
  completeOnEnd: boolean;
}): Promise<PassOutcome> {
  const normalizedInstruction = instruction.value.trim();
  const currentPlanText = editablePlanText.value.trim();
  if (input.revision && !currentPlanText) {
    errorMessage.value = '请保留当前方案后再继续';
    return 'error';
  }

  const passLabel = formatWritingOptimizePassLabel('plan', input.passIndex, input.passTotal);
  statusText.value = passLabel;
  streamedPlanText.value = '';
  if (!input.revision) {
    plan.value = null;
    editablePlanText.value = '';
    planRevisionRound.value = 0;
  }

  const signal = planStream.begin();
  bindInterruptHandler();
  let outcome: PassOutcome = 'error';
  const planSink = createThrottledTextSink(streamedPlanText);

  try {
    await apiClient.optimizeChapterPlanSSE(
      props.projectId,
      input.chapter.chapterNo,
      {
        instruction: normalizedInstruction,
        ...(input.revision ? { currentPlanText, revisionFeedback: input.revisionFeedback } : {}),
      },
      {
        onStart: (event) => {
          if (event.strategyLabel) {
            statusText.value = `${passLabel} · ${event.strategyLabel}`;
            applyAiTaskProgressEvent(aiTaskProgress, {
              taskKey: 'chapter.optimize.plan',
              stage: 'running',
              message: statusText.value,
            });
          }
        },
        onStage: ({ stage, segmentIndex, segmentTotal, retryCount }) => {
          const label = `${passLabel} · ${formatChapterOptimizeStageLabel(
            stage,
            segmentIndex,
            segmentTotal,
            retryCount
          )}`;
          statusText.value = label;
          const prep = resolveChapterOptimizePrepProgress(stage);
          applyAiTaskProgressEvent(aiTaskProgress, {
            taskKey: 'chapter.optimize.plan',
            stage,
            message: label,
            currentStep: segmentIndex ?? prep.currentStep,
            totalSteps: segmentTotal ?? prep.totalSteps,
            percent: prep.percent,
          });
        },
        onContent: (text) => {
          planSink.append(text);
        },
        onEnd: (result) => {
          planSink.dispose();
          plan.value = result;
          editablePlanText.value = result.planText;
          if (input.revision) {
            planRevisionRound.value += 1;
            if (input.revisionFeedback === planRevisionFeedback.value.trim()) {
              planRevisionFeedback.value = '';
            }
          }
          step.value = 'plan';
          statusText.value =
            input.passTotal > 1
              ? `${passLabel}已完成`
              : input.revision
                ? `方案第 ${planRevisionRound.value} 轮调整已完成`
                : '优化方案已生成，可直接编辑或继续让 AI 调整';
          outcome = 'ok';
          if (input.completeOnEnd) {
            completeAiTaskProgress(aiTaskProgress, statusText.value);
          }
        },
        onError: (messageText) => {
          errorMessage.value = messageText;
          outcome = 'error';
          failAiTaskProgress(aiTaskProgress, messageText);
        },
      },
      { signal }
    );
  } catch (error) {
    if (isSseAbortError(error) || passLoopAborted.value) {
      outcome = 'aborted';
      cancelAiTaskProgress(aiTaskProgress, '已中断文笔优化生成');
    } else {
      errorMessage.value = presentErrorFromCaught(error, '生成文笔优化方案失败');
      outcome = 'error';
      failAiTaskProgress(aiTaskProgress, errorMessage.value);
    }
  } finally {
    planSink.dispose();
    planStream.abort();
    streamedPlanText.value = '';
    clearInterruptHandler();
  }

  return outcome;
}

async function runPlanGeneration(revision: boolean) {
  const chapter = props.chapter;
  const normalizedInstruction = instruction.value.trim();
  if (!chapter || !normalizedInstruction) {
    errorMessage.value = '请填写文笔优化要求';
    return;
  }
  const revisionFeedback = planRevisionFeedback.value.trim();
  if (revision && (!editablePlanText.value.trim() || !revisionFeedback)) {
    errorMessage.value = '请保留当前方案并填写本轮修改意见';
    return;
  }

  const message = revision ? '正在按意见调整当前方案…' : '正在分析原文并生成优化方案…';
  const started = tryStartAiTaskProgress(aiTaskProgress, {
    taskKey: 'chapter.optimize.plan',
    message,
    source: 'dialog:writing-optimize',
    chapterNo: chapter.chapterNo,
    interruptible: true,
    force: false,
  });
  if (!started.ok) {
    errorMessage.value = '当前有其他 AI 任务进行中，请先等待或中断';
    return;
  }

  passLoopAborted.value = false;
  generatingPlan.value = true;
  errorMessage.value = '';
  try {
    await runSinglePlanPass({
      chapter,
      revision,
      revisionFeedback,
      passIndex: 1,
      passTotal: 1,
      completeOnEnd: true,
    });
  } finally {
    generatingPlan.value = false;
  }
}

async function generatePlan() {
  const chapter = props.chapter;
  const normalizedInstruction = instruction.value.trim();
  if (!chapter || !normalizedInstruction) {
    errorMessage.value = '请填写文笔优化要求';
    return;
  }

  const started = tryStartAiTaskProgress(aiTaskProgress, {
    taskKey: 'chapter.optimize.plan',
    message: formatWritingOptimizePassLabel('plan', 1, 1),
    source: 'dialog:writing-optimize',
    chapterNo: chapter.chapterNo,
    interruptible: true,
    force: false,
  });
  if (!started.ok) {
    errorMessage.value = '当前有其他 AI 任务进行中，请先等待或中断';
    return;
  }

  passLoopAborted.value = false;
  generatingPlan.value = true;
  errorMessage.value = '';
  closedRunStatus.value = '';
  try {
    await runSinglePlanPass({
      chapter,
      revision: false,
      revisionFeedback: '',
      passIndex: 1,
      passTotal: 1,
      completeOnEnd: true,
    });
  } finally {
    generatingPlan.value = false;
  }
}

async function revisePlan() {
  await runPlanGeneration(true);
}

async function runSingleDraftPass(input: {
  chapter: ChapterItem;
  isDirect: boolean;
  passIndex: number;
  passTotal: number;
  sourceText?: string;
  reviewGaps?: string;
  completeOnEnd: boolean;
}): Promise<PassOutcome> {
  const currentPlan = plan.value;
  const generationScope = usageKey.value;
  const taskKey = input.isDirect ? 'chapter.optimize.direct-draft' : 'chapter.optimize.draft';
  const passLabel = input.isDirect
    ? '正在按要求改写正文…'
    : formatFromPlanClosedRunStatus({
        phase: input.passIndex > 1 ? 'draft2' : 'draft1',
      });
  statusText.value = passLabel;
  draftText.value = '';
  step.value = 'draft';

  const signal = draftStream.begin();
  bindInterruptHandler();
  let outcome: PassOutcome = 'error';
  let actualSegmentTotal = 1;
  let currentSegment = 0;
  const draftSink = createThrottledTextSink(draftText);

  try {
    await apiClient.optimizeChapterDraftSSE(
      props.projectId,
      input.chapter.chapterNo,
      input.isDirect
        ? {
            instruction: instruction.value.trim(),
            rewriteMode: 'direct',
            ...(selectedPersonaNames.value.length
              ? { appearingCharacters: [...selectedPersonaNames.value] }
              : {}),
          }
        : {
            instruction: instruction.value.trim(),
            planText: editablePlanText.value.trim(),
            planId: currentPlan?.planId,
            segmentDiagnoses: currentPlan?.segmentDiagnoses,
            rewriteMode: 'from-plan',
            ...(input.sourceText ? { sourceText: input.sourceText } : {}),
            ...(input.reviewGaps ? { reviewGaps: input.reviewGaps } : {}),
            ...(selectedPersonaNames.value.length
              ? { appearingCharacters: [...selectedPersonaNames.value] }
              : {}),
          },
      {
        onStart: (event) => {
          actualSegmentTotal = event.segmentTotal ?? 1;
          if (event.traceId && generationScope && usageKey.value === generationScope) {
            lastOperationId.value = event.traceId;
            try {
              localStorage.setItem(generationScope, event.traceId);
            } catch {
              /* storage unavailable */
            }
          }
          statusText.value = event.strategyLabel
            ? `${passLabel} · ${event.strategyLabel}`
            : passLabel;
          applyAiTaskProgressEvent(aiTaskProgress, {
            taskKey,
            stage: 'running',
            message: statusText.value,
            ...(actualSegmentTotal > 1
              ? { currentStep: 0, totalSteps: actualSegmentTotal, percent: 0 }
              : {}),
          });
        },
        onStage: ({ stage, segmentIndex, segmentTotal }) => {
          const label = `${passLabel} · ${formatChapterOptimizeStageLabel(stage, segmentIndex, segmentTotal)}`;
          statusText.value = label;
          const prep = resolveChapterOptimizePrepProgress(stage);
          if (stage === 'draft_segment' && segmentIndex && segmentTotal) {
            currentSegment = segmentIndex;
            actualSegmentTotal = segmentTotal;
          }
          const progress =
            actualSegmentTotal > 1
              ? {
                  currentStep: currentSegment,
                  totalSteps: actualSegmentTotal,
                  percent: Math.min(95, Math.round((currentSegment / actualSegmentTotal) * 100)),
                }
              : prep;
          applyAiTaskProgressEvent(aiTaskProgress, {
            taskKey,
            stage,
            message: label,
            ...progress,
          });
        },
        onProgress: (event) => {
          statusText.value = event.message;
          applyAiTaskProgressEvent(aiTaskProgress, {
            taskKey,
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
          if (event.finalDraftText?.trim()) {
            draftSink.replace(event.finalDraftText);
          }
          outcome = draftText.value.trim() ? 'ok' : 'error';
          const completedMessage =
            actualSegmentTotal > 1
              ? `已生成 ${actualSegmentTotal} 段优化正文，请对比确认`
              : '优化正文已生成，请对比确认';
          statusText.value = input.passTotal > 1 ? `${passLabel}已完成` : completedMessage;
          if (event.operationUsage) {
            statusText.value += `；${operationUsageEntries(event.operationUsage).join('，')}`;
          }
          if (outcome === 'error') {
            errorMessage.value = '未收到有效响应';
            failAiTaskProgress(aiTaskProgress, errorMessage.value);
          } else if (input.completeOnEnd) {
            completeAiTaskProgress(aiTaskProgress, completedMessage);
          }
        },
        onError: (messageText, usage) => {
          errorMessage.value = messageText;
          if (usage) {
            statusText.value = operationUsageEntries(usage).join('，');
          }
          outcome = 'error';
          failAiTaskProgress(aiTaskProgress, messageText);
        },
      },
      { signal }
    );
  } catch (error) {
    if (isSseAbortError(error) || passLoopAborted.value) {
      outcome = 'aborted';
      cancelAiTaskProgress(aiTaskProgress, '已中断文笔优化生成');
    } else {
      errorMessage.value = presentErrorFromCaught(error, '生成文笔优化正文失败');
      outcome = 'error';
      failAiTaskProgress(aiTaskProgress, errorMessage.value);
    }
  } finally {
    draftSink.flush();
    draftSink.dispose();
    draftStream.abort();
    clearInterruptHandler();
  }

  return outcome;
}

async function generateDraft() {
  const chapter = props.chapter;
  const currentPlan = plan.value;
  const isDirect = rewriteMode.value === 'direct';
  if (!chapter) {
    return;
  }
  if (isDirect && !instruction.value.trim()) {
    errorMessage.value = '请填写文笔优化要求';
    return;
  }
  if (!isDirect && !currentPlan) {
    return;
  }

  if (isDirect && directExecution.value === 'review') {
    const requestEpoch = segmentRead + 1;
    generatingDraft.value = true;
    step.value = 'draft';
    errorMessage.value = '';
    statusText.value = '';
    try {
      const result = await sendSegmentRequest({
        action: 'start',
        instruction: instruction.value.trim(),
        appearingCharacters: [...selectedPersonaNames.value],
      });
      if (!('single' in result)) {
        if (result.status === 'cancelled') {
          clearSegmentPreview();
          step.value = 'instruction';
          statusText.value = '已取消逐段改写';
          return;
        }
        displaySegmentSession(result);
        step.value = 'draft';
        return;
      }
      clearSegmentPreview();
    } catch (error) {
      if (!(error instanceof StaleSegmentRequest))
        errorMessage.value = presentErrorFromCaught(error, '逐段改写失败');
      return;
    } finally {
      if (segmentRead === requestEpoch) generatingDraft.value = false;
    }
  }

  if (segmentReview.value) {
    segmentReview.value = null;
    expectedChapterUpdatedAt.value = chapter.updatedAt ?? '';
  }

  const progressMessage = isDirect
    ? '正在按要求改写正文…'
    : formatFromPlanClosedRunStatus({ phase: 'draft1' });
  const started = tryStartAiTaskProgress(aiTaskProgress, {
    taskKey: isDirect ? 'chapter.optimize.direct-draft' : 'chapter.optimize.draft',
    message: progressMessage,
    source: 'dialog:writing-optimize',
    chapterNo: chapter.chapterNo,
    interruptible: true,
    force: false,
  });
  if (!started.ok) {
    errorMessage.value = '当前有其他 AI 任务进行中，请先等待或中断';
    return;
  }

  passLoopAborted.value = false;
  generatingDraft.value = true;
  errorMessage.value = '';
  closedRunStatus.value = '';
  let lastSuccessful = draftText.value.trim();
  try {
    const firstOutcome = await runSingleDraftPass({
      chapter,
      isDirect,
      passIndex: 1,
      passTotal: isDirect ? 1 : 2,
      completeOnEnd: isDirect,
    });
    if (firstOutcome !== 'ok' || isDirect) {
      if (firstOutcome !== 'ok') {
        draftText.value = lastSuccessful;
      }
      return;
    }

    lastSuccessful = draftText.value.trim();
    draftBeforeRefine.value = lastSuccessful;
    continuitySummary.value = '';
    const review = await runContinuityReview(chapter);
    if (review === 'aborted') {
      draftText.value = lastSuccessful;
      return;
    }
    if (review === 'failed') {
      draftText.value = lastSuccessful;
      continuitySummary.value = formatContinuitySelfCheckSummary({
        reviewed: false,
        hadGaps: false,
        refined: false,
        failed: true,
      });
      closedRunStatus.value = '';
      statusText.value = continuitySummary.value;
      failAiTaskProgress(aiTaskProgress, continuitySummary.value);
      return;
    }
    if (!review.hasMaterialGaps) {
      continuitySummary.value = formatContinuitySelfCheckSummary({
        reviewed: true,
        hadGaps: false,
        refined: false,
      });
      closedRunStatus.value = formatFromPlanClosedRunStatus({
        phase: 'closed',
        hasMaterialGaps: false,
      });
      statusText.value = closedRunStatus.value;
      completeAiTaskProgress(aiTaskProgress, closedRunStatus.value);
      return;
    }

    // 验收发现缺口：保留首稿并展示缺口，由作者决定是否再改一刀，不自动发起第二刀。
    reviewedDraft.value = lastSuccessful;
    reviewedPlan.value = editablePlanText.value.trim();
    reviewGapsText.value = review.reviewText;
    continuitySummary.value = formatContinuitySelfCheckSummary({
      reviewed: true,
      hadGaps: true,
      refined: false,
      reviewText: review.reviewText,
    });
    closedRunStatus.value = '首稿已生成，验收发现缺口；核对后可选择再改一刀';
    statusText.value = closedRunStatus.value;
    completeAiTaskProgress(aiTaskProgress, closedRunStatus.value);
  } finally {
    generatingDraft.value = false;
  }
}

async function confirmReviewedSegment() {
  const session = segmentReview.value;
  const text = pendingSegmentText.value;
  if (!session || !props.chapter || !text.trim() || segmentReviewLocked.value) return;
  const changes = pendingChanges.value.filter((_, index) => !segmentChangeIssues.value[index]);
  const stateUnknown =
    changes.length === 0 &&
    (!session.stateKnown || segmentTextEdited.value || segmentIssueCount.value > 0);
  const requestEpoch = segmentRead + 1;
  generatingDraft.value = true;
  errorMessage.value = '';
  try {
    const result = await sendSegmentRequest({
      action: 'continue',
      revision: session.revision,
      sessionId: session.id,
      text,
      expectedIndex: session.confirmed.length,
      changes,
      stateUnknown,
    });
    if ('single' in result) throw new Error('逐段会话状态异常');
    displaySegmentSession(result);
  } catch (error) {
    if (!(error instanceof StaleSegmentRequest))
      errorMessage.value = presentErrorFromCaught(error, '确认本段失败');
  } finally {
    if (segmentRead === requestEpoch) generatingDraft.value = false;
  }
}

async function rewriteReviewedSegment() {
  const session = segmentReview.value;
  if (!session || !props.chapter) return;
  const requestEpoch = segmentRead + 1;
  generatingDraft.value = true;
  errorMessage.value = '';
  try {
    const result = await sendSegmentRequest({
      action: 'rewrite',
      revision: session.revision,
      sessionId: session.id,
      expectedIndex: session.confirmed.length,
    });
    if ('single' in result) throw new Error('逐段会话状态异常');
    displaySegmentSession(result);
  } catch (error) {
    if (!(error instanceof StaleSegmentRequest))
      errorMessage.value = presentErrorFromCaught(error, '重写本段失败');
  } finally {
    if (segmentRead === requestEpoch) generatingDraft.value = false;
  }
}

async function retrySegmentSession() {
  const session = segmentReview.value;
  if (!session || !canRetrySegment.value || isBusy.value) return;
  const requestEpoch = segmentRead + 1;
  generatingDraft.value = true;
  errorMessage.value = '';
  try {
    const result = await sendSegmentRequest({
      action: 'retry',
      sessionId: session.id,
      revision: session.revision,
    });
    if ('single' in result || result.status !== 'waiting') throw new Error('未能恢复检查点');
    displaySegmentSession(result);
    statusText.value = '已恢复上次检查点，请核对后再继续';
    return result;
  } catch (error) {
    if (!(error instanceof StaleSegmentRequest))
      errorMessage.value = presentErrorFromCaught(error, '恢复检查点失败');
  } finally {
    if (segmentRead === requestEpoch) generatingDraft.value = false;
  }
}

async function restoreAndEditPendingSegment(caret?: number) {
  const session = await retrySegmentSession();
  if (!session) return;
  await nextTick();
  if (props.visible && segmentReview.value === session) {
    await segmentComparePane.value?.enterDraftEditor(caret);
  }
}

async function cancelSegmentSession() {
  const session = segmentReview.value;
  if (!session || !props.chapter) return;
  const requestEpoch = segmentRead + 1;
  generatingDraft.value = true;
  errorMessage.value = '';
  try {
    await sendSegmentRequest({
      action: 'cancel',
      sessionId: session.id,
      revision: session.revision,
    });
    clearSegmentPreview();
    segmentReview.value = null;
    pendingSegmentText.value = '';
    step.value = 'instruction';
    statusText.value = '已取消逐段改写';
  } catch (error) {
    if (!(error instanceof StaleSegmentRequest))
      errorMessage.value = presentErrorFromCaught(error, '取消逐段改写失败');
  } finally {
    if (segmentRead === requestEpoch) generatingDraft.value = false;
  }
}
async function applySegmentSession() {
  const session = segmentReview.value;
  const chapter = props.chapter;
  const project = props.projectId;
  if (!session || !chapter || session.status !== 'complete') return;
  const requestEpoch = segmentRead + 1;
  applying.value = true;
  errorMessage.value = '';
  try {
    const result = await sendSegmentRequest({
      action: 'apply',
      sessionId: session.id,
      revision: session.revision,
      text: draftText.value,
    });
    if ('single' in result || result.status !== 'applied') throw new Error('应用未完成');
    segmentReview.value = null;
    const warning = result.postprocessWarning?.trim();
    statusText.value = warning
      ? presentInfo(`逐段改写已应用；${warning}`)
      : presentSuccess('逐段改写已应用');
    let updated: ChapterItem | undefined = result.chapter;
    if (!updated) {
      try {
        updated = (await apiClient.getWorkspace(project)).knowledge.chapters.find((item) =>
          chapter.chapterId
            ? item.chapterId === chapter.chapterId
            : item.chapterNo === chapter.chapterNo
        );
      } catch {
        presentInfo('正文已应用，但刷新章节失败，请稍后重新加载');
      }
    }
    if (
      !props.visible ||
      props.projectId !== project ||
      props.chapter?.chapterNo !== chapter.chapterNo ||
      props.chapter?.chapterId !== chapter.chapterId
    )
      return;
    if (updated) emit('applied', updated);
    emit('close');
  } catch (error) {
    if (!(error instanceof StaleSegmentRequest))
      errorMessage.value = presentErrorFromCaught(error, '应用失败，草稿已保留');
  } finally {
    if (segmentRead === requestEpoch) applying.value = false;
  }
}

async function runContinuityReview(
  chapter: ChapterItem
): Promise<{ hasMaterialGaps: boolean; reviewText: string } | 'aborted' | 'failed'> {
  const currentPlan = plan.value;
  const draft = draftText.value.trim();
  if (!currentPlan || !draft) {
    return { hasMaterialGaps: false, reviewText: '' };
  }

  const passLabel = formatFromPlanClosedRunStatus({ phase: 'review' });
  statusText.value = passLabel;
  applyAiTaskProgressEvent(aiTaskProgress, {
    taskKey: 'chapter.optimize.draft',
    stage: 'continuity_review',
    message: passLabel,
  });

  const signal = planStream.begin();
  bindInterruptHandler();
  let outcome: { hasMaterialGaps: boolean; reviewText: string } | 'aborted' | 'error' = 'error';

  try {
    await apiClient.optimizeChapterContinuityReviewSSE(
      props.projectId,
      chapter.chapterNo,
      {
        planText: editablePlanText.value.trim(),
        draftText: draft,
        planId: currentPlan.planId,
      },
      {
        onStage: ({ stage }) => {
          const label = `${passLabel} · ${formatChapterOptimizeStageLabel(stage)}`;
          statusText.value = label;
          applyAiTaskProgressEvent(aiTaskProgress, {
            taskKey: 'chapter.optimize.draft',
            stage,
            message: label,
          });
        },
        onEnd: (event) => {
          outcome = {
            hasMaterialGaps: event.hasMaterialGaps,
            reviewText: event.reviewText,
          };
        },
        onError: (messageText) => {
          errorMessage.value = messageText;
          outcome = 'error';
        },
      },
      { signal }
    );
  } catch (error) {
    if (isSseAbortError(error) || passLoopAborted.value) {
      outcome = 'aborted';
      cancelAiTaskProgress(aiTaskProgress, '已中断文笔优化生成');
    } else {
      errorMessage.value = presentErrorFromCaught(error, '方案验收失败');
      outcome = 'error';
    }
  } finally {
    planStream.abort();
    clearInterruptHandler();
  }

  if (outcome === 'aborted') {
    return 'aborted';
  }
  if (outcome === 'error') {
    return 'failed';
  }
  return outcome;
}

async function revertToDraftBeforeRefine() {
  if (!draftBeforeRefine.value.trim()) {
    return;
  }
  draftText.value = draftBeforeRefine.value;
  presentInfo('已回退到自检前的成稿');
}

async function refineFromReview() {
  const chapter = props.chapter;
  if (!chapter || rewriteMode.value !== 'from-plan' || !plan.value) {
    return;
  }
  if (!canRefineFromReview.value || !draftText.value.trim() || isBusy.value) {
    return;
  }

  const started = tryStartAiTaskProgress(aiTaskProgress, {
    taskKey: 'chapter.optimize.draft',
    message: formatFromPlanClosedRunStatus({ phase: 'draft2' }),
    source: 'dialog:writing-optimize-refine',
    chapterNo: chapter.chapterNo,
    interruptible: true,
    force: false,
  });
  if (!started.ok) {
    errorMessage.value = '当前有其他 AI 任务进行中，请先等待或中断';
    return;
  }

  refiningFromReview.value = true;
  generatingDraft.value = true;
  errorMessage.value = '';
  const previous = draftText.value.trim();
  const gaps = reviewGapsText.value;
  draftBeforeRefine.value = previous;
  passLoopAborted.value = false;

  try {
    const outcome = await runSingleDraftPass({
      chapter,
      isDirect: false,
      passIndex: 2,
      passTotal: 2,
      sourceText: previous,
      reviewGaps: gaps.includes('【连续性自检缺口】') ? gaps : `【连续性自检缺口】\n${gaps}`,
      completeOnEnd: true,
    });
    if (outcome !== 'ok') {
      draftText.value = previous;
      continuitySummary.value = formatContinuitySelfCheckSummary({
        reviewed: true,
        hadGaps: true,
        refined: false,
        reviewText: gaps,
      });
      closedRunStatus.value = '再改一刀未完成，已保留点击前成稿';
      statusText.value = closedRunStatus.value;
      return;
    }
    reviewGapsText.value = '';
    continuitySummary.value = formatContinuitySelfCheckSummary({
      reviewed: true,
      hadGaps: true,
      refined: true,
      reviewText: gaps,
    });
    closedRunStatus.value = formatFromPlanClosedRunStatus({
      phase: 'closed',
      hasMaterialGaps: true,
    });
    statusText.value = closedRunStatus.value;
    presentSuccess('已按验收缺口再改一刀，请核对终稿');
  } finally {
    refiningFromReview.value = false;
    generatingDraft.value = false;
  }
}

async function repairMarkedIssues() {
  const chapter = props.chapter;
  const notes = markFixNotes.value.trim();
  if (!chapter || rewriteMode.value !== 'from-plan' || !plan.value) {
    return;
  }
  if (!notes) {
    errorMessage.value = '请先写下仍有问题的地方';
    return;
  }
  if (!draftText.value.trim()) {
    errorMessage.value = '当前没有可修复的成稿';
    return;
  }
  if (generatingDraft.value || repairingMarked.value) {
    return;
  }

  const started = tryStartAiTaskProgress(aiTaskProgress, {
    taskKey: 'chapter.optimize.draft',
    message: formatFromPlanClosedRunStatus({ phase: 'mark_fix' }),
    source: 'dialog:writing-optimize-mark-fix',
    chapterNo: chapter.chapterNo,
    interruptible: true,
    force: false,
  });
  if (!started.ok) {
    errorMessage.value = '当前有其他 AI 任务进行中，请先等待或中断';
    return;
  }

  repairingMarked.value = true;
  generatingDraft.value = true;
  errorMessage.value = '';
  const previous = draftText.value.trim();
  draftBeforeRefine.value = previous;
  passLoopAborted.value = false;

  try {
    const outcome = await runSingleDraftPass({
      chapter,
      isDirect: false,
      passIndex: 2,
      passTotal: 2,
      sourceText: previous,
      reviewGaps: `【作者标记问题】\n${notes}`,
      completeOnEnd: true,
    });
    if (outcome !== 'ok') {
      draftText.value = previous;
      return;
    }
    markFixNotes.value = '';
    continuitySummary.value = '已按你标记的问题修复一刀；请核对终稿后再应用';
    closedRunStatus.value = '已按标记问题修复，请核对终稿';
    statusText.value = closedRunStatus.value;
    presentSuccess('已按标记问题修复，请核对终稿');
  } finally {
    repairingMarked.value = false;
    generatingDraft.value = false;
  }
}

async function applyDraft() {
  const chapter = props.chapter;
  if (!chapter || !draftText.value.trim()) {
    return;
  }
  const confirmed = await confirmAction({
    title: '应用文笔优化正文',
    content: `将覆盖第 ${chapter.chapterNo} 章正文，并保留现有摘要。是否继续？`,
    okText: '确认应用',
  });
  if (!confirmed) {
    return;
  }
  if (segmentReview.value?.status === 'complete') {
    await applySegmentSession();
    return;
  }

  applying.value = true;
  errorMessage.value = '';
  try {
    const result = await apiClient.applyChapterOptimization(props.projectId, chapter.chapterNo, {
      draftText: draftText.value,
      expectedChapterUpdatedAt: expectedChapterUpdatedAt.value,
      planId: plan.value?.planId,
      preserveSummary: true,
    });
    presentSuccess('文笔优化正文已应用');
    emit('applied', result.chapter);
    emit('close');
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '应用文笔优化正文失败');
  } finally {
    applying.value = false;
  }
}
</script>

<template>
  <a-modal
    :open="props.visible"
    width="100%"
    wrap-class-name="writing-optimize-fullscreen"
    transition-name=""
    :style="{ top: 0, paddingBottom: 0, maxWidth: '100vw', margin: 0 }"
    :title="`文笔优化${props.chapter ? ` · 第${props.chapter.chapterNo}章` : ''}`"
    :footer="null"
    destroy-on-close
    :mask-closable="!isBusy"
    :closable="!applying"
    @cancel="close"
  >
    <div class="wo-shell">
      <header class="wo-chrome">
        <p v-if="step === 'instruction'" class="modal-subtitle">{{ modeSubtitle }}</p>
        <div class="mode-toggle" role="group" aria-label="文笔优化模式">
          <button
            v-for="option in rewriteModeOptions"
            :key="option.mode"
            type="button"
            class="mode-toggle-button mode-choice"
            :class="{ active: rewriteMode === option.mode }"
            :aria-pressed="rewriteMode === option.mode"
            :aria-label="option.label"
            :aria-describedby="'writing-optimize-purpose-' + option.mode"
            :disabled="isBusy"
            @click="setRewriteMode(option.mode)"
          >
            <span class="mode-choice-label">{{ option.label }}</span>
            <span :id="'writing-optimize-purpose-' + option.mode" class="mode-choice-purpose">
              {{ option.purpose }}
            </span>
          </button>
        </div>

        <button
          v-if="refinementEntryEnabled"
          type="button"
          class="mode-toggle-button refinement-entry-button"
          :disabled="isBusy"
          title="草稿入口：仅带 ?refinement=1 时可见"
          @click="openRefinement"
        >
          智能精修（草稿）
        </button>

        <div v-if="isAutoLoopMode" class="run-prefs">
          <label class="run-pref">
            循环轮数上限
            <select v-model.number="roundBudget" :disabled="isBusy">
              <option v-for="count in roundBudgetOptions" :key="`round-${count}`" :value="count">
                {{ count }}
              </option>
            </select>
          </label>
          <span class="field-hint">
            1～5，对每一窗生效。每轮＝复诊该窗上一稿 + 只改命中段落；中间轮每轮最多约 12
            段，多出来的顺延。最后一轮会把本轮点到的条目全部改完再结束。没有明显未落实或改坏会提前收敛。
          </span>
        </div>

        <ol class="stepper">
          <li
            v-for="(stepKey, index) in stepperSteps"
            :key="stepKey"
            :class="[`step--${stepVisualFor(stepKey)}`, { active: step === stepKey }]"
            :aria-current="step === stepKey ? 'step' : undefined"
          >
            {{ index + 1 }}. {{ stepperLabels[stepKey] }}
            <span
              v-if="!isSegmentReviewPath && stepVisualFor(stepKey) === 'running'"
              class="step-badge"
              >生成中</span
            >
            <span
              v-else-if="
                stepKey !== 'instruction' &&
                !isSegmentReviewPath &&
                stepVisualFor(stepKey) === 'awaiting'
              "
              class="step-badge step-badge--await"
              >待确认</span
            >
          </li>
        </ol>

        <AiTaskProgressPanel
          :progress="dialogProgress"
          show-trace-on-error
          @interrupt="interruptDialogProgress"
          @dismiss="dismissDialogProgress"
        />
        <details v-if="lastOperationId" class="operation-usage" aria-label="上次改写 Token 用量">
          <summary>Token 用量</summary>
          <div class="operation-usage-heading">
            <h3>上次改写 Token</h3>
            <button
              class="aq-btn aq-btn-ghost operation-usage-button"
              type="button"
              :disabled="usageLoading"
              @click="queryLastUsage"
            >
              查上次改写用量
            </button>
          </div>
          <div v-if="lastUsageResult || usageLoading" class="operation-usage-result" role="status">
            <p v-if="usageLoading">正在查询用量…</p>
            <p v-else-if="typeof lastUsageResult === 'string'">{{ lastUsageResult }}</p>
            <template v-else-if="lastUsageResult">
              <ul class="operation-usage-values" role="list">
                <li v-for="entry in lastUsageResult" :key="entry">{{ entry }}</li>
              </ul>
              <p>括号内为该项有统计数据的调用次数 / 总调用次数。缓存命中已计入输入。</p>
            </template>
          </div>
        </details>

        <div
          v-if="
            !segmentProgressActive &&
            (!dialogProgress.active || !dialogProgress.interruptible) &&
            (generatingPlan || generatingDraft || autoLoopRunning)
          "
          class="stream-actions"
        >
          <SseInterruptButton @interrupt="interruptGeneration" />
        </div>
        <p v-if="standaloneStatusText" class="message message-info">
          {{ standaloneStatusText }}
        </p>
        <p v-if="closedRunStatus && !isBusy" class="message message-info">{{ closedRunStatus }}</p>
        <p v-if="errorMessage" class="message message-error">{{ errorMessage }}</p>
        <pre v-if="generatingPlan && streamedPlanText" class="plan-stream-preview">{{
          streamedPlanText
        }}</pre>
      </header>

      <div class="wo-body">
        <section v-if="step === 'instruction'" class="step-section step-section--fill">
          <fieldset v-if="isDirectMode" class="execution-choice" :disabled="isBusy">
            <legend class="aq-field-label">生成方式</legend>
            <div class="execution-options">
              <label
                v-for="option in directExecutionOptions"
                :key="option.value"
                class="execution-option"
              >
                <input
                  v-model="directExecution"
                  type="radio"
                  name="writing-optimize-execution"
                  :value="option.value"
                  :aria-labelledby="`execution-${option.value}-label`"
                  :aria-describedby="`execution-${option.value}-description`"
                />
                <span class="execution-option-copy">
                  <span :id="`execution-${option.value}-label`" class="execution-option-title">
                    {{ option.label }}
                  </span>
                  <span
                    :id="`execution-${option.value}-description`"
                    class="execution-option-description"
                  >
                    {{ option.description }}
                  </span>
                </span>
              </label>
            </div>
          </fieldset>
          <label class="field-label" for="writing-optimize-instruction">文笔优化要求</label>
          <textarea
            id="writing-optimize-instruction"
            v-model="instruction"
            class="instruction-input"
            rows="6"
            :disabled="isBusy"
            placeholder="例如：收紧节奏，减少解释性叙述，加强人物之间的张力，同时保持剧情和人物设定不变。"
          />
          <div v-if="isAutoLoopMode" class="persona-picker">
            <p class="field-label">角色卡</p>
            <p class="field-hint">
              复诊和改写都会注入勾选角色的人设与角色卡全文。默认勾上正文里出现的名字；不勾则按正文出场人物，没有名字时用全部已发布人物。
            </p>
            <p v-if="personasLoading" class="field-hint">正在加载人物…</p>
            <p v-else-if="personaChipOptions.length === 0" class="field-hint">
              项目还没有可注入的人物。
            </p>
            <div v-else class="chip-list">
              <button
                v-for="persona in personaChipOptions"
                :key="persona.id"
                type="button"
                class="chip-button"
                :class="{ 'chip-button-active': selectedPersonaNames.includes(persona.name) }"
                :disabled="isBusy"
                @click="togglePersonaChip(persona.name)"
              >
                {{ persona.name }}
              </button>
            </div>
          </div>
        </section>

        <section v-else-if="step === 'plan'" class="step-section step-section--fill">
          <div class="plan-editor-head">
            <label class="field-label" for="writing-optimize-plan"
              >当前优化方案（可直接编辑）</label
            >
            <span v-if="planRevisionRound > 0" class="revision-badge">
              已完成 {{ planRevisionRound }} 轮 AI 调整
            </span>
          </div>
          <textarea
            id="writing-optimize-plan"
            v-model="editablePlanText"
            class="plan-input"
            rows="14"
            :disabled="isBusy"
          />

          <div class="revision-panel">
            <label class="field-label" for="writing-optimize-plan-feedback">方案修改意见</label>
            <textarea
              id="writing-optimize-plan-feedback"
              v-model="planRevisionFeedback"
              class="revision-feedback-input"
              rows="4"
              maxlength="2000"
              :disabled="isBusy"
              placeholder="例如：保留第二项不变；第三项不要删减对白，改为增加人物心理活动。"
            />
            <div class="revision-actions">
              <span class="field-hint">AI 将基于上方当前方案调整；可反复提交多轮意见。</span>
              <button
                class="secondary-button"
                type="button"
                :disabled="!canRevisePlan"
                @click="revisePlan"
              >
                {{ generatingPlan ? '调整中…' : 'AI 按意见修改方案' }}
              </button>
            </div>
          </div>
        </section>

        <section v-else-if="step === 'loop'" class="wo-loop">
          <p v-if="autoLoopRestored" class="message message-info">
            已恢复上次未看完的循环结果，可直接对比应用，或从失败处继续。
          </p>
          <p v-if="autoLoopError" class="message message-error">
            {{ autoLoopError }}
          </p>
          <p v-else-if="autoLoopStoppedText" class="message message-info">
            {{ autoLoopStoppedText }}
          </p>

          <div class="wo-loop-split">
            <aside class="wo-rail">
              <AutoLoopRoundsPanel
                :rounds="autoLoopRounds"
                :live-items="autoLoopItems"
                :active-round-index="autoLoopRoundIndex"
                :active-round-budget="autoLoopActiveBudget"
                :live-window-index="autoLoopWindowIndex"
                :live-window-total="autoLoopWindowTotal"
                :paragraph-count="autoLoopParagraphCount"
                :running="autoLoopRunning"
                :prompt-lab-calls="autoLoopPromptLabCalls"
                @open-diagnose-lab="openPromptLab"
              />
            </aside>
            <div class="wo-main">
              <ChapterOptimizeComparePane
                v-model="draftText"
                workspace
                :original="originalText"
                draft-title="循环成稿（可编辑）"
                :draft-disabled="autoLoopRunning || applying"
                :show-diff="shouldRenderOptimizeDiff(autoLoopRunning)"
              />
            </div>
          </div>
        </section>

        <section
          v-else-if="segmentPreview || (segmentReview && segmentReview.status !== 'complete')"
          class="step-section step-section--fill segment-review"
        >
          <ChapterOptimizeComparePane
            v-if="segmentDraftStreaming || segmentReview?.pending"
            ref="segmentComparePane"
            :key="
              segmentReview
                ? `${segmentReview.id}:${segmentReview.revision}:${segmentReview.confirmed.length}`
                : 'first-segment'
            "
            workspace
            :model-value="segmentPreview ? segmentPreviewText : pendingSegmentText"
            :original="
              segmentDraftStreaming
                ? (segmentPreview?.pendingOriginal ?? originalText)
                : segmentReview?.pendingOriginal
            "
            :original-title="
              segmentDraftStreaming && !segmentPreview?.pendingOriginal ? '原文' : '本段原文'
            "
            draft-title="优化正文（可编辑）"
            :draft-disabled="segmentDraftStreaming || segmentReviewLocked"
            :can-restore-draft="canRetrySegment && !isBusy"
            :show-diff="!segmentDraftStreaming"
            @update:model-value="pendingSegmentText = $event"
            @restore-draft="restoreAndEditPendingSegment"
          />
          <template v-if="!segmentPreview && segmentReview?.pending">
            <fieldset class="segment-states" :disabled="segmentReviewLocked">
              <legend class="aq-field-label">
                本段衔接状态
                <span v-if="pendingChanges.length" class="segment-state-count">
                  {{ pendingChanges.length }} 条
                </span>
              </legend>
              <div
                v-for="group in segmentStateGroups"
                :key="group.subject"
                class="segment-state-group"
              >
                <strong class="segment-state-group-title">{{ group.subject }}</strong>
                <div class="segment-state-timelines">
                  <div
                    v-for="timeline in group.timelines"
                    :key="timeline.label"
                    class="segment-state-chips"
                  >
                    <span v-if="timeline.label" class="segment-state-timeline">
                      {{ timeline.label }}
                    </span>
                    <button
                      v-for="index in timeline.entries"
                      :key="index"
                      type="button"
                      class="segment-state-chip"
                      :class="{ 'segment-state-chip--issue': segmentChangeIssues[index] }"
                      :aria-expanded="selectedSegmentState === index"
                      :aria-controls="`segment-state-editor-${index}`"
                      @click="selectedSegmentState = selectedSegmentState === index ? null : index"
                    >
                      {{
                        segmentFieldLabels[pendingChanges[index].field] ??
                        pendingChanges[index].field
                      }}
                      · {{ pendingChanges[index].value || '待填写' }}
                      <span v-if="segmentChangeIssues[index]"> · 待核对</span>
                    </button>
                  </div>
                </div>
              </div>
              <div
                v-for="(change, index) in pendingChanges"
                v-show="selectedSegmentState === index"
                :id="`segment-state-editor-${index}`"
                :key="index"
                class="segment-state-row"
              >
                <div
                  class="segment-state-fields"
                  :class="{ 'segment-state-fields--timeline': segmentTimelineOptions.length > 0 }"
                >
                  <label class="segment-state-field">
                    <span class="aq-field-label">状态对象</span>
                    <input
                      v-model="change.subject"
                      class="aq-field-input"
                      placeholder="人物或物品"
                      required
                    />
                  </label>
                  <label class="segment-state-field">
                    <span class="aq-field-label">状态类型</span>
                    <select v-model="change.field" class="aq-field-select">
                      <option value="presence">在场</option>
                      <option value="location">位置</option>
                      <option value="posture">姿态</option>
                      <option value="body">身体</option>
                      <option value="clothing">衣着</option>
                      <option value="holder">持有人</option>
                      <option value="object_location">物品位置</option>
                      <option value="object_state">物品状态</option>
                      <option value="unfinished_action">未完成动作</option>
                    </select>
                  </label>
                  <label class="segment-state-field segment-state-value">
                    <span class="aq-field-label">状态值</span>
                    <input v-model="change.value" class="aq-field-input" required />
                  </label>
                  <label v-if="segmentTimelineOptions.length" class="segment-state-field">
                    <span class="aq-field-label">状态时间线</span>
                    <select v-model="change.timeline" class="aq-field-select" required>
                      <option value="" disabled>请选择时间线</option>
                      <option
                        v-for="option in segmentTimelineOptions"
                        :key="option.id"
                        :value="option.id"
                      >
                        {{ option.label }}
                      </option>
                    </select>
                  </label>
                </div>
                <div class="segment-state-proof">
                  <label class="aq-field-label" :for="`segment-state-evidence-${index}`">
                    状态依据
                  </label>
                  <button
                    type="button"
                    class="aq-btn aq-btn-ghost segment-state-action"
                    @click="
                      pendingChanges.splice(index, 1);
                      selectedSegmentState = null;
                    "
                  >
                    移除此状态
                  </button>
                  <textarea
                    :id="`segment-state-evidence-${index}`"
                    v-model="change.evidence"
                    class="aq-field-textarea segment-evidence-input"
                    rows="2"
                    placeholder="引用本段正文中的原句"
                    :aria-invalid="
                      Boolean(change.evidence && !pendingSegmentText.includes(change.evidence))
                    "
                    required
                  />
                  <p v-if="segmentChangeIssues[index]" class="message message-error">
                    {{ segmentChangeIssues[index] }}
                  </p>
                </div>
              </div>
              <div
                class="segment-state-toolbar"
                :class="{ 'segment-state-toolbar--empty': !pendingChanges.length }"
              >
                <div v-if="!pendingChanges.length" class="segment-state-empty">
                  <p v-if="!segmentReview.stateKnown">本段未提取到可核对的状态。</p>
                  <p v-else>本段没有可确认的衔接状态。</p>
                  <p>可以直接确认，后续按本段正文衔接。</p>
                </div>
                <button
                  type="button"
                  class="aq-btn aq-btn-secondary segment-state-action"
                  @click="addOrResumeSegmentState"
                >
                  {{ incompleteManualStateIndex === -1 ? '补充状态' : '继续填写' }}
                </button>
              </div>
              <details v-if="segmentReview.inheritedState" class="segment-disclosure">
                <summary>查看前段沿用状态</summary>
                <pre class="segment-reading">{{ segmentReview.inheritedState }}</pre>
              </details>
            </fieldset>
          </template>
          <details
            v-if="segmentReview?.confirmed.length"
            class="segment-disclosure segment-confirmed"
          >
            <summary>已确认正文（{{ segmentReview.confirmed.length }} 段）</summary>
            <ol class="segment-confirmed-list">
              <li v-for="(confirmed, index) in segmentReview.confirmed" :key="index">
                <strong>第 {{ index + 1 }} 段</strong>
                <pre class="segment-reading">{{ confirmed }}</pre>
              </li>
            </ol>
          </details>
        </section>
        <section v-else class="step-section step-section--fill">
          <ChapterOptimizeComparePane
            ref="draftComparePaneRef"
            v-model="draftText"
            workspace
            :original="segmentReview?.chapterOriginal ?? originalText"
            draft-title="优化正文（可编辑）"
            :draft-disabled="generatingDraft || applying"
            :show-diff="shouldRenderOptimizeDiff(generatingDraft)"
          />
          <ChapterAiReviewPanel
            v-if="!generatingDraft && draftText.trim()"
            :findings="aiReviewFindings"
            :unverified="aiReviewUnverified"
            :kept-items="aiReviewKeeps"
            :running="aiReviewRunning"
            :fixing="aiReviewFixing"
            :disabled="applying || aiReviewRunning || aiReviewFixing"
            :ran="aiReviewRan"
            :stale="aiReviewStale"
            :error-message="aiReviewError"
            :fix-error-message="aiReviewFixError"
            :fix-info-message="aiReviewFixInfo"
            :show-undo-fix="Boolean(aiReviewFixRecord)"
            :can-undo-fix="canUndoFixNow"
            @review="runAiReview"
            @locate="locateAiReviewFinding"
            @fix="runAiReviewFix"
            @keep="keepAiReviewFinding"
            @unkeep="unkeepAiReviewFinding"
            @undo-fix="undoAiReviewFix"
          />
          <div v-if="aiReviewFixRecord" class="ai-review-fix-diff">
            <p class="field-hint">本轮修复前后差异（只对比本轮修复，不代表已保存）。</p>
            <ChapterOptimizeComparePane
              :model-value="aiReviewFixRecord.afterText"
              :original="aiReviewFixRecord.beforeText"
              original-title="本轮修复前"
              draft-title="本轮修复后"
              :draft-disabled="true"
              :show-editors="false"
              :show-diff="true"
            />
          </div>
          <div
            v-if="!isDirectMode && (continuitySummary || draftText.trim()) && !generatingDraft"
            class="continuity-panel"
          >
            <p v-if="continuitySummary" class="message message-info">{{ continuitySummary }}</p>
            <template v-if="reviewGapsText.trim()">
              <pre class="continuity-gaps">{{ reviewGapsText }}</pre>
              <div class="revision-actions">
                <span class="field-hint"
                  >核对首稿与缺口后决定是否再改一刀；最多一次，不会自动覆盖入库。</span
                >
                <button
                  class="primary-button"
                  type="button"
                  :disabled="isBusy || !canRefineFromReview"
                  @click="refineFromReview"
                >
                  {{ refiningFromReview ? '再改一刀中…' : '按验收缺口再改一刀' }}
                </button>
              </div>
              <p v-if="!canRefineFromReview" class="field-hint">
                方案或首稿已改动，旧验收缺口失效；可重新生成首稿或自行标记修复。
              </p>
            </template>
            <button
              v-if="draftBeforeRefine.trim() && draftBeforeRefine !== draftText"
              class="secondary-button continuity-revert"
              type="button"
              :disabled="isBusy"
              @click="revertToDraftBeforeRefine"
            >
              回退到自检前成稿
            </button>
            <label class="field-label" for="writing-optimize-mark-fix"
              >仍有问题？标记后让 AI 修</label
            >
            <textarea
              id="writing-optimize-mark-fix"
              v-model="markFixNotes"
              class="mark-fix-input"
              rows="3"
              :disabled="isBusy"
              placeholder="例如：视频通话被删了但还写「视频后」；第3段男主坐着却写成挺腰抽送。"
            />
            <div class="revision-actions">
              <span class="field-hint"
                >只修你标出的问题，不会自动覆盖入库；确认后点「应用优化正文」。</span
              >
              <button
                class="primary-button"
                type="button"
                :disabled="isBusy || !markFixNotes.trim() || !draftText.trim()"
                @click="repairMarkedIssues"
              >
                {{ repairingMarked ? '修复中…' : '按标记修复' }}
              </button>
            </div>
          </div>
        </section>
      </div>

      <footer class="wo-footer">
        <template v-if="step === 'instruction'">
          <button
            v-if="segmentRequestAction !== 'start'"
            class="secondary-button"
            type="button"
            :disabled="isBusy"
            @click="close"
          >
            取消
          </button>
          <button
            v-if="isAutoLoopMode"
            class="primary-button"
            type="button"
            :disabled="!canStartAutoLoop"
            @click="startAutoLoop"
          >
            {{ autoLoopRunning ? '循环中…' : '开始自动循环' }}
          </button>
          <button
            v-else-if="isDirectMode"
            class="primary-button"
            type="button"
            :disabled="!canGenerateDraft"
            @click="generateDraft"
          >
            {{
              generatingDraft ? '生成中…' : isSegmentReviewPath ? '开始逐段确认' : '直接生成正文'
            }}
          </button>
          <button
            v-else
            class="primary-button"
            type="button"
            :disabled="!canGeneratePlan"
            @click="generatePlan"
          >
            {{ generatingPlan ? '生成中…' : '生成优化方案' }}
          </button>
        </template>
        <template v-else-if="step === 'plan'">
          <button
            class="secondary-button"
            type="button"
            :disabled="isBusy"
            @click="step = 'instruction'"
          >
            修改要求
          </button>
          <button class="secondary-button" type="button" :disabled="isBusy" @click="generatePlan">
            放弃当前方案并重生成
          </button>
          <button
            class="primary-button"
            type="button"
            :disabled="!canGenerateDraft"
            @click="generateDraft"
          >
            按方案改写并收口
          </button>
        </template>
        <template v-else-if="step === 'loop'">
          <button
            v-if="autoLoopRunning"
            class="secondary-button"
            type="button"
            @click="stopAutoLoopAndAccept"
          >
            停在当前轮并收下
          </button>
          <button
            v-else
            class="secondary-button"
            type="button"
            :disabled="isBusy"
            @click="step = 'instruction'"
          >
            修改要求
          </button>
          <button
            v-if="autoLoopCanResume && !autoLoopRunning"
            class="primary-button"
            type="button"
            :disabled="!canContinueAutoLoop"
            @click="continueAutoLoop"
          >
            {{ autoLoopResumeActionText }}
          </button>
          <button
            class="secondary-button"
            type="button"
            :disabled="!canStartAutoLoop"
            @click="startAutoLoop"
          >
            重新开始循环
          </button>
          <button class="primary-button" type="button" :disabled="!canApply" @click="applyDraft">
            {{ applying ? '应用中…' : '应用循环成稿' }}
          </button>
        </template>
        <template v-else-if="segmentReview && segmentReview.status !== 'complete'">
          <button
            v-if="!segmentProgressActive"
            class="secondary-button"
            type="button"
            :disabled="applying"
            @click="cancelSegmentSession"
          >
            取消逐段改写
          </button>
          <button
            v-if="canRetrySegment"
            class="secondary-button"
            type="button"
            :disabled="isBusy"
            @click="retrySegmentSession"
          >
            恢复上次检查点
          </button>
          <template v-if="segmentReview.status === 'waiting' || segmentReview.status == null">
            <p
              v-if="segmentConfirmNote"
              id="segment-confirm-note"
              class="segment-confirm-note"
              :class="{ 'segment-confirm-note--issue': segmentIssueCount }"
              role="status"
            >
              {{ segmentConfirmNote }}
            </p>
            <button
              class="secondary-button"
              type="button"
              :disabled="isBusy"
              @click="rewriteReviewedSegment"
            >
              重写本段
            </button>
            <button
              class="primary-button"
              type="button"
              :disabled="isBusy || !pendingSegmentText.trim()"
              :aria-describedby="segmentConfirmNote ? 'segment-confirm-note' : undefined"
              @click="confirmReviewedSegment"
            >
              {{ segmentIssueCount ? '略过待核对状态并继续' : '确认本段并继续' }}
            </button>
          </template>
        </template>
        <template v-else>
          <button
            v-if="isDirectMode"
            class="secondary-button"
            type="button"
            :disabled="isBusy"
            @click="step = 'instruction'"
          >
            修改要求
          </button>
          <button
            v-else
            class="secondary-button"
            type="button"
            :disabled="isBusy"
            @click="step = 'plan'"
          >
            返回方案
          </button>
          <button class="secondary-button" type="button" :disabled="isBusy" @click="generateDraft">
            重新按方案改写并收口
          </button>
          <button class="primary-button" type="button" :disabled="!canApply" @click="applyDraft">
            {{ applying ? '应用中…' : '应用优化正文' }}
          </button>
        </template>
      </footer>
    </div>
  </a-modal>
  <a-modal
    :open="refinementOpen"
    :title="`智能精修${props.chapter ? ` · 第${props.chapter.chapterNo}章` : ''}`"
    width="1100px"
    :footer="null"
    destroy-on-close
    @cancel="closeRefinement"
  >
    <ChapterRefinementPanel
      :project-id="props.projectId"
      :chapter="props.chapter"
      @applied="onRefinementApplied"
    />
  </a-modal>
  <AutoLoopPromptLabDrawer
    :open="promptLabOpen"
    :project-id="projectId"
    :chapter-no="chapter?.chapterNo ?? 0"
    :call="promptLabCall"
    @close="closePromptLab"
  />
</template>

<style scoped>
.wo-shell {
  display: flex;
  flex-direction: column;
  min-height: 100%;
  overflow: visible;
}
.wo-chrome {
  flex: 0 0 auto;
}
.wo-body {
  flex: 1 0 auto;
  overflow: visible;
  display: flex;
  flex-direction: column;
}
.wo-footer {
  flex: 0 0 auto;
  position: sticky;
  bottom: 0;
  z-index: 2;
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  padding: 12px 0 8px;
  /* 留出右下角常驻编辑对话按钮的位置。 */
  padding-inline-end: 6rem;
  border-top: 1px solid var(--aq-border);
  background: var(--aq-surface);
}
.wo-loop {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wo-loop-split {
  display: grid;
  grid-template-columns: minmax(280px, 340px) minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}
.wo-rail {
  height: auto;
  overflow: visible;
  padding: 8px;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  background: #f8fafc;
}
.wo-main {
  min-width: 0;
  overflow: visible;
}
.modal-subtitle {
  margin: 0 0 8px;
  color: var(--aq-text-secondary);
  font-size: 13px;
}

.mode-toggle {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 3px;
  margin: 0 0 8px;
  padding: 3px;
  width: min(100%, 44rem);
  max-width: 100%;
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius-sm);
  background: var(--aq-surface-muted);
}

.mode-toggle-button {
  padding: 6px 14px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--aq-text-secondary);
  cursor: pointer;
  transition:
    background-color 180ms ease,
    color 180ms ease;
}

.mode-choice {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 6px 10px;
  text-align: left;
}

.mode-choice-label {
  flex: none;
  font-weight: 600;
}

.mode-choice-purpose {
  color: var(--aq-text-secondary);
  font-size: 12px;
  font-weight: 400;
  line-height: 1.45;
}

.mode-toggle-button:hover:not(:disabled) {
  color: var(--aq-text);
}

.mode-toggle-button.active {
  background: var(--aq-surface);
  color: var(--aq-primary-hover);
  font-weight: 600;
  box-shadow: inset 0 0 0 1px var(--aq-border-strong);
}

.mode-toggle-button:disabled {
  cursor: not-allowed;
  opacity: 0.65;
}

.mode-toggle-button:focus-visible {
  outline: 2px solid var(--aq-primary);
  outline-offset: 2px;
}

/* 草稿入口：与正式 mode 视觉区分，默认不渲染 */
.refinement-entry-button {
  margin: 0 0 8px;
  border: 1px dashed #c7d2fe;
  background: #eef2ff;
  color: #4338ca;
  font-size: 13px;
}

.refinement-entry-button:hover:not(:disabled) {
  color: #312e81;
  background: #e0e7ff;
}

.run-prefs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
  margin: 0 0 8px;
  padding: 8px 10px;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  background: #f9fafb;
}

.run-pref {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: #374151;
  font-size: 13px;
}

.run-pref--check {
  font-weight: 600;
}

.run-pref select {
  padding: 2px 6px;
  border: 1px solid #d1d5db;
  border-radius: 4px;
  background: #fff;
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
  min-width: 0;
  padding: 4px 9px;
  border-radius: 6px;
  color: var(--aq-text-secondary);
  text-align: center;
  font-size: 13px;
}

.stepper li.active {
  background: var(--aq-primary-soft);
  color: var(--aq-primary-hover);
  font-weight: 600;
}

.stepper li.step--running {
  background: var(--aq-primary-soft);
  color: var(--aq-primary-hover);
  box-shadow: inset 0 0 0 1px var(--aq-border-strong);
}

.stepper li.step--awaiting {
  background: #ecfdf5;
  color: #047857;
}

.stepper li.step--failed {
  background: #fef2f2;
  color: #b91c1c;
}

.step-badge {
  display: inline-block;
  margin-left: 0.35rem;
  padding: 0.05rem 0.35rem;
  border-radius: 4px;
  background: var(--aq-primary-muted);
  color: var(--aq-text);
  font-size: 0.72rem;
  font-weight: 600;
}

.step-badge--await {
  background: #d1fae5;
  color: #047857;
}

.step-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.step-section--fill {
  flex: 1 0 auto;
}

.execution-choice {
  min-inline-size: 0;
  margin: 0 0 0.4rem;
  padding: 0;
  border: 0;
}

.execution-options {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.25rem;
  width: min(100%, 27rem);
  margin-top: 0.4rem;
  padding: 0.25rem;
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius-sm);
  background: var(--aq-surface-muted);
}

.execution-option {
  display: flex;
  align-items: flex-start;
  gap: 0.4rem;
  min-width: 0;
  min-height: 3rem;
  padding: 0.45rem 0.55rem;
  border: 1px solid transparent;
  border-radius: var(--aq-radius-xs);
  cursor: pointer;
}

.execution-option:has(input:checked) {
  border-color: var(--aq-border-strong);
  background: var(--aq-surface);
}

.execution-option:hover:not(:has(input:disabled)) {
  background: var(--aq-primary-soft);
}

.execution-option:has(input:focus-visible) {
  outline: 2px solid var(--aq-primary);
  outline-offset: 1px;
}

.execution-option:has(input:focus-visible) input {
  outline: 0;
}

.execution-option:has(input:disabled) {
  opacity: 0.65;
  cursor: not-allowed;
}

.execution-option input {
  flex: none;
  margin: 0.2rem 0 0;
  accent-color: var(--aq-primary);
}

.execution-option-copy {
  display: grid;
  gap: 0.1rem;
}

.execution-option-title {
  color: var(--aq-text);
  font-size: 0.875rem;
  font-weight: 600;
}

.execution-option-description {
  color: var(--aq-text-secondary);
  font-size: 0.75rem;
  line-height: 1.45;
}

.operation-usage {
  width: fit-content;
  margin: 0 0 0.5rem auto;
  padding: 0.25rem 0.75rem;
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius-sm);
  background: var(--aq-surface-muted);
}

.operation-usage summary {
  cursor: pointer;
  color: #166452;
  font-size: 0.8rem;
}

.operation-usage-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.25rem 0.75rem;
}

.operation-usage-heading h3 {
  margin: 0;
  color: var(--aq-text);
  font-size: 0.875rem;
}

.operation-usage-button {
  min-height: 2rem;
  padding: 0.25rem 0.5rem;
  color: var(--aq-primary-hover);
  font-size: 0.8rem;
}

.operation-usage-result {
  display: grid;
  gap: 0.35rem;
  padding-block: 0.4rem 0.3rem;
  border-top: 1px solid var(--aq-border);
}

.operation-usage-result p {
  margin: 0;
  color: var(--aq-text-secondary);
  font-size: 0.75rem;
}

.operation-usage-values {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem 1rem;
  margin: 0;
  padding: 0;
  color: var(--aq-text);
  font-size: 0.85rem;
  font-variant-numeric: tabular-nums;
  list-style: none;
}

.field-label {
  margin: 0;
  color: var(--aq-text);
  font-weight: 600;
}

.instruction-input,
.plan-input,
.revision-feedback-input {
  width: 100%;
  padding: 0.7rem;
  border: 1px solid var(--aq-border-strong);
  border-radius: var(--aq-radius-xs);
  color: var(--aq-text);
  font: inherit;
  line-height: 1.65;
  resize: vertical;
}

.instruction-input {
  flex: 1;
  min-height: 160px;
  resize: none;
}

.plan-input {
  flex: 1;
  min-height: 160px;
  resize: none;
}

.segment-review {
  min-width: 0;
  gap: 0.75rem;
}

.segment-states {
  display: grid;
  align-self: flex-start;
  width: 100%;
  min-inline-size: 0;
  gap: 0.5rem;
  margin: 0;
  padding: 0.5rem 0 0;
  border: 0;
}

.segment-state-group {
  display: grid;
  grid-template-columns: minmax(4.5rem, 14%) minmax(0, 1fr);
  align-items: center;
  gap: 0.35rem 0.6rem;
  padding: 0.35rem 0;
  border-top: 1px solid #dce5df;
}
.segment-state-group-title {
  color: #263a31;
  overflow-wrap: anywhere;
}
.segment-state-count,
.segment-state-timeline {
  margin-inline-start: 0.25rem;
  color: #687b70;
  font-size: 0.75rem;
  font-weight: 400;
}
.segment-state-timelines,
.segment-state-chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.3rem 0.45rem;
}
.segment-state-timeline {
  overflow-wrap: anywhere;
}
.segment-state-chip {
  max-width: 100%;
  padding: 0.25rem 0.5rem;
  border: 1px solid transparent;
  border-radius: 6px;
  background: #f4f6f4;
  color: #166452;
  font-size: 0.8rem;
  text-align: left;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.segment-state-chip[aria-expanded='true'] {
  border-color: #166452;
  background: #e6f0e9;
}
.segment-state-chip:focus-visible {
  outline: 2px solid #166452;
  outline-offset: 2px;
}
.segment-state-chip--issue,
.segment-state-chip--issue[aria-expanded='true'] {
  color: #92400e;
  border-color: #f0cf9c;
  background: #fdf6e9;
}

.segment-state-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 0.5rem 0.75rem;
}

.segment-state-toolbar--empty {
  justify-content: space-between;
  padding: 0.55rem 0.65rem;
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius-sm);
  background: var(--aq-surface-muted);
}

.segment-state-empty {
  flex: 1 1 11rem;
  min-width: 0;
  display: grid;
  gap: 0.25rem;
  font-size: 0.85rem;
}

.segment-state-empty p {
  margin: 0;
  color: var(--aq-text-secondary);
}

.segment-confirm-note {
  flex: 1 0 100%;
  order: -1;
  margin: 0;
  color: var(--aq-text-secondary);
  font-size: 0.85rem;
  text-align: end;
}
.segment-confirm-note--issue {
  color: #92400e;
}

.segment-state-row {
  display: grid;
  gap: 0.5rem;
  padding: 0.6rem 0.65rem;
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius-sm);
  background: var(--aq-surface-muted);
}

.segment-state-fields {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1.4fr);
  gap: 0.45rem 0.55rem;
}

.segment-state-fields--timeline {
  grid-template-columns: minmax(0, 1fr) minmax(0, 0.95fr) minmax(0, 1fr) minmax(0, 1.35fr);
}

.segment-state-field {
  display: grid;
  min-width: 0;
  gap: 0.2rem;
}

.segment-state-field .aq-field-label,
.segment-state-proof .aq-field-label {
  font-size: 0.8rem;
}

.segment-state-field .aq-field-input,
.segment-state-field .aq-field-select,
.segment-evidence-input {
  padding: 0.4rem 0.5rem;
}

.segment-state-proof {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.25rem 0.55rem;
  padding-top: 0.25rem;
  border-top: 1px solid var(--aq-border);
}

.segment-state-proof .message {
  grid-column: 1 / -1;
  margin: 0;
}

.segment-evidence-input {
  grid-column: 1 / -1;
  min-height: 3rem;
  overflow-wrap: anywhere;
}

.segment-state-action {
  flex-shrink: 0;
  min-height: 2rem;
  padding: 0.25rem 0.55rem;
  font-size: 0.8rem;
}

.segment-state-row .segment-state-action {
  justify-self: end;
}

.segment-disclosure summary {
  width: fit-content;
  cursor: pointer;
  color: var(--aq-primary-hover);
  font-size: 0.875rem;
  font-weight: 600;
}

.segment-disclosure summary:focus-visible {
  outline: 2px solid var(--aq-primary);
  outline-offset: 3px;
}

.segment-confirmed {
  padding-top: 0.75rem;
  border-top: 1px solid var(--aq-border);
}

.segment-confirmed-list {
  display: grid;
  gap: 0.75rem;
  margin: 0.75rem 0 0;
  padding: 0;
  list-style: none;
}

.segment-reading {
  margin: 0.35rem 0 0;
  padding: 0.6rem 0.75rem;
  border-radius: var(--aq-radius-xs);
  background: var(--aq-surface-muted);
  font: inherit;
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

@media (max-width: 640px) {
  .segment-state-fields {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .segment-state-fields:not(.segment-state-fields--timeline) .segment-state-value {
    grid-column: 1 / -1;
  }
}

@media (max-width: 520px) {
  .mode-toggle {
    grid-template-columns: minmax(0, 1fr);
  }

  .mode-choice {
    flex-direction: row;
    align-items: baseline;
    gap: 8px;
  }

  .segment-state-fields--timeline .segment-state-value,
  .segment-state-fields--timeline .segment-state-field:last-child {
    grid-column: 1 / -1;
  }
}

.plan-stream-preview {
  max-height: 120px;
  margin: 0 0 8px;
  padding: 0.9rem;
  overflow: auto;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  background: #fafafa;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: inherit;
}

.plan-editor-head,
.revision-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}

.revision-badge {
  color: #2563eb;
  font-size: 0.82rem;
}

.revision-panel {
  display: grid;
  gap: 0.5rem;
  padding: 0.75rem;
  border: 1px solid #dbeafe;
  border-radius: 8px;
  background: #f8fbff;
}

.ai-review-fix-diff {
  margin-top: 0.75rem;
  padding: 0.75rem;
  border: 1px solid #dbeafe;
  border-radius: 8px;
  background: #f8fbff;
}

.continuity-panel {
  display: grid;
  gap: 0.5rem;
  margin-top: 0.75rem;
  padding: 0.75rem;
  border: 1px solid #dbeafe;
  border-radius: 8px;
  background: #f8fbff;
}

.continuity-revert {
  justify-self: start;
}

.continuity-gaps {
  max-height: 12rem;
  margin: 0;
  padding: 0.6rem 0.75rem;
  overflow: auto;
  border: 1px solid #e5e7eb;
  border-radius: 6px;
  background: #ffffff;
  color: #374151;
  font: inherit;
  font-size: 0.85rem;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

.mark-fix-input {
  width: 100%;
  min-height: 4.5rem;
  padding: 0.6rem 0.75rem;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  resize: vertical;
  font: inherit;
  line-height: 1.5;
}

.field-hint {
  color: #6b7280;
  font-size: 0.82rem;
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
  transition:
    background-color 180ms ease,
    border-color 180ms ease,
    opacity 180ms ease;
}

.primary-button {
  border: none;
  background: var(--aq-primary-hover);
  color: var(--aq-text-inverse);
}

.primary-button:hover:not(:disabled) {
  background: var(--aq-text);
}

.secondary-button {
  border: 1px solid var(--aq-border-strong);
  background: var(--aq-surface);
  color: var(--aq-text);
}

.secondary-button:hover:not(:disabled) {
  border-color: var(--aq-primary);
  background: var(--aq-primary-soft);
}

.primary-button:disabled,
.secondary-button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.primary-button:focus-visible,
.secondary-button:focus-visible {
  outline: 2px solid var(--aq-primary);
  outline-offset: 2px;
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

.persona-picker {
  display: grid;
  gap: 0.45rem;
  margin-top: 0.85rem;
}

.chip-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
}

.chip-button {
  border: 1px solid #d1d5db;
  background: #fff;
  color: #374151;
  border-radius: 8px;
  padding: 0.35rem 0.75rem;
  cursor: pointer;
  font-size: 0.85rem;
}

.chip-button:hover:not(:disabled) {
  border-color: #93c5fd;
  background: #f0f5ff;
}

.chip-button-active {
  background: #eff6ff;
  border-color: #93c5fd;
  color: #1d4ed8;
}

.chip-button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

@media (max-width: 960px) {
  .wo-loop-split {
    grid-template-columns: 1fr;
  }
}
</style>

<style>
.writing-optimize-fullscreen.ant-modal-wrap {
  overflow: hidden;
}
.writing-optimize-fullscreen.ant-modal-wrap .ant-modal {
  max-width: 100%;
  top: 0;
  padding-bottom: 0;
  margin: 0;
}
.writing-optimize-fullscreen.ant-modal-wrap .ant-modal-content {
  display: flex;
  flex-direction: column;
  height: 100vh;
  border-radius: 0;
  box-shadow: none;
}
.writing-optimize-fullscreen.ant-modal-wrap .ant-modal-header {
  flex: 0 0 auto;
  padding: 12px 16px;
  margin-bottom: 0;
  border-bottom: 1px solid #e5e7eb;
}
.writing-optimize-fullscreen.ant-modal-wrap .ant-modal-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 8px 16px 0;
  display: flex;
  flex-direction: column;
}
</style>
