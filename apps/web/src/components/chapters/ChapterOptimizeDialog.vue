<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue';
import {
  apiClient,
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
import type {
  AutoLoopPromptLabCall,
  SegmentReviewSession,
  SegmentReviewRequest,
} from '../../services/api';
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
const directExecution = shallowRef<'continuous' | 'review'>('continuous');
const segmentReview = shallowRef<SegmentReviewSession | null>(null);
const pendingSegmentText = shallowRef('');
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
async function sendSegmentRequest(payload: SegmentReviewRequest) {
  const chapter = props.chapter;
  if (!chapter) throw new Error('章节不存在');
  const epoch = ++segmentRead;
  const project = props.projectId;
  const isStale = () =>
    epoch !== segmentRead ||
    !props.visible ||
    project !== props.projectId ||
    chapter.chapterNo !== props.chapter?.chapterNo;
  try {
    const result = await apiClient.segmentReview(project, chapter.chapterNo, {
      ...payload,
      clientRequestId: requestId(payload),
    });
    if (isStale()) throw new StaleSegmentRequest();
    segmentRequest = null;
    return result;
  } catch (error) {
    if (isStale()) throw new StaleSegmentRequest();
    throw error;
  }
}

function displaySegmentSession(session: SegmentReviewSession) {
  segmentReview.value = session;
  pendingSegmentText.value = session.pending ?? '';
  pendingChanges.value = structuredClone(session.changes ?? []);
  acceptUnknownState.value = false;
  segmentTextEdited.value = false;
  rewriteMode.value = 'direct';
  directExecution.value = 'review';
  step.value = 'draft';
  if (session.baseUpdatedAt) expectedChapterUpdatedAt.value = session.baseUpdatedAt;
  if (session.operationId) lastOperationId.value = session.operationId;
  if (session.status === 'complete') statusText.value = '全部段落已确认，请对比后应用';
}
async function restoreSegmentSession() {
  const chapter = props.chapter;
  if (!chapter) return;
  const read = ++segmentRead;
  const project = props.projectId;
  const chapterNo = chapter.chapterNo;
  try {
    const session = await apiClient.getSegmentReview(project, chapterNo);
    if (
      read !== segmentRead ||
      !props.visible ||
      props.projectId !== project ||
      props.chapter?.chapterNo !== chapterNo
    )
      return;
    if (session && !['cancelled', 'applied'].includes(session.status))
      displaySegmentSession(session);
  } catch (error) {
    if (read === segmentRead && props.visible)
      errorMessage.value = presentErrorFromCaught(error, '读取逐段改写失败');
  }
}
const pendingChanges = ref<
  Array<{ subject: string; field: string; value: string; evidence: string; timeline?: string }>
>([]);
const acceptUnknownState = shallowRef(false);
const segmentTextEdited = shallowRef(false);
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
const lastUsageMessage = shallowRef('');
watch(lastOperationId, () => {
  lastUsageMessage.value = '';
});
watch(
  usageKey,
  (key) => {
    lastUsageMessage.value = '';
    try {
      lastOperationId.value = key ? localStorage.getItem(key) || '' : '';
    } catch {
      lastOperationId.value = '';
    }
  },
  { immediate: true }
);

function formatOperationUsage(
  usage: NonNullable<Awaited<ReturnType<typeof apiClient.getAuthorOperationUsage>>>
): string {
  const dimension = ({ tokens, covered }: typeof usage.input) =>
    `${tokens ?? '未知'}（${covered}/${usage.attempts}）`;
  return `调用 ${usage.attempts} 次，输入 ${dimension(usage.input)}，输出 ${dimension(usage.output)}，缓存 ${dimension(usage.cache)}`;
}

async function queryLastUsage() {
  const key = usageKey.value;
  const id = lastOperationId.value;
  if (!key || !id || usageLoading.value) return;
  usageLoading.value = true;
  try {
    const usage = await apiClient.getAuthorOperationUsage(props.projectId, id);
    if (key !== usageKey.value || id !== lastOperationId.value) return;
    lastUsageMessage.value = usage ? formatOperationUsage(usage) : '上次改写暂无用量报告';
  } catch {
    if (key === usageKey.value && id === lastOperationId.value)
      lastUsageMessage.value = '上次改写用量暂不可用';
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
  () => Boolean(draftText.value.trim()) && !isBusy.value && !segmentReview.value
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
const stepperSteps = computed(() => resolveWritingOptimizeStepperSteps(rewriteMode.value));
const stepperLabels: Record<WritingOptimizeStep, string> = {
  instruction: '优化要求',
  plan: '优化方案',
  draft: '正文对比',
  loop: '自动循环',
};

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
    return '根据自由要求直接改写整章正文；只有确认应用后才会覆盖原文。';
  }
  return '根据自由要求先生成编辑方案，再按方案改写；成稿后对照方案验收改写拍点、保留内容和连续性，有缺口最多自动修一刀。你可再标记残留问题修复。只有确认应用后才会覆盖原文。';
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

function setRewriteMode(mode: WritingOptimizeRewriteMode) {
  if (isBusy.value || rewriteMode.value === mode) {
    return;
  }
  rewriteMode.value = mode;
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
  segmentReview.value = null;
  pendingSegmentText.value = '';
  pendingChanges.value = [];
  acceptUnknownState.value = false;
  segmentTextEdited.value = false;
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
      dismissIdleAiTaskProgress(aiTaskProgress);
    }
  },
  { immediate: true }
);

watch([() => props.projectId, () => props.chapter?.chapterNo], () => {
  if (props.visible) {
    resetState();
    void restoreSegmentSession();
  }
});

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
          });
        },
        onStage: ({ stage, segmentIndex, segmentTotal }) => {
          const label = `${passLabel} · ${formatChapterOptimizeStageLabel(stage, segmentIndex, segmentTotal)}`;
          statusText.value = label;
          const prep = resolveChapterOptimizePrepProgress(stage);
          applyAiTaskProgressEvent(aiTaskProgress, {
            taskKey,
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
          statusText.value =
            input.passTotal > 1 ? `${passLabel}已完成` : '优化正文已生成，请对比确认';
          if (event.operationUsage) {
            statusText.value += `；${formatOperationUsage(event.operationUsage)}`;
          }
          if (outcome === 'error') {
            errorMessage.value = '未收到有效响应';
            failAiTaskProgress(aiTaskProgress, errorMessage.value);
          } else if (input.completeOnEnd) {
            completeAiTaskProgress(aiTaskProgress, '优化正文已生成，请对比确认');
          }
        },
        onError: (messageText, usage) => {
          errorMessage.value = messageText;
          if (usage) {
            statusText.value = formatOperationUsage(usage);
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
    errorMessage.value = '';
    try {
      const result = await sendSegmentRequest({
        action: 'start',
        instruction: instruction.value.trim(),
        appearingCharacters: [...selectedPersonaNames.value],
      });
      if (!('single' in result)) {
        displaySegmentSession(result);
        acceptUnknownState.value = false;
        segmentTextEdited.value = false;
        step.value = 'draft';
        return;
      }
    } catch (error) {
      if (!(error instanceof StaleSegmentRequest))
        errorMessage.value = presentErrorFromCaught(error, '逐段改写失败');
      return;
    } finally {
      if (segmentRead === requestEpoch) generatingDraft.value = false;
    }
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
  if (!session || !props.chapter || !pendingSegmentText.value.trim()) return;
  const requestEpoch = segmentRead + 1;
  generatingDraft.value = true;
  errorMessage.value = '';
  try {
    const result = await sendSegmentRequest({
      action: 'continue',
      revision: session.revision,
      sessionId: session.id,
      text: pendingSegmentText.value,
      expectedIndex: session.confirmed.length,
      changes: pendingChanges.value,
      stateUnknown:
        (!session.stateKnown || segmentTextEdited.value) && pendingChanges.value.length === 0,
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
  if (!session || session.status !== 'failed' || session.canRetry !== true || isBusy.value) return;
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
  } catch (error) {
    if (!(error instanceof StaleSegmentRequest))
      errorMessage.value = presentErrorFromCaught(error, '恢复检查点失败');
  } finally {
    if (segmentRead === requestEpoch) generatingDraft.value = false;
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
    });
    if ('single' in result || result.status !== 'applied') throw new Error('应用未完成');
    segmentReview.value = null;
    const warning = result.postprocessWarning?.trim();
    statusText.value = warning
      ? presentInfo(`逐段改写已应用；${warning}`)
      : presentSuccess('逐段改写已应用');
    let updated = result.chapter;
    if (!updated) {
      try {
        updated = (await apiClient.getWorkspace(project)).knowledge.chapters.find(
          (item) => item.chapterNo === chapter.chapterNo
        );
      } catch {
        presentInfo('正文已应用，但刷新章节失败，请稍后重新加载');
      }
    }
    if (
      !props.visible ||
      props.projectId !== project ||
      props.chapter?.chapterNo !== chapter.chapterNo
    )
      return;
    if (updated) emit('applied', updated);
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
        <p class="modal-subtitle">{{ modeSubtitle }}</p>
        <div class="mode-toggle" role="radiogroup" aria-label="文笔优化模式">
          <button
            type="button"
            class="mode-toggle-button"
            :class="{ active: rewriteMode === 'from-plan' }"
            :disabled="isBusy"
            @click="setRewriteMode('from-plan')"
          >
            方案改写
          </button>
          <button
            type="button"
            class="mode-toggle-button"
            :class="{ active: rewriteMode === 'direct' }"
            :disabled="isBusy"
            @click="setRewriteMode('direct')"
          >
            直接改写
          </button>
          <button
            type="button"
            class="mode-toggle-button"
            :class="{ active: rewriteMode === 'auto-loop' }"
            :disabled="isBusy"
            @click="setRewriteMode('auto-loop')"
          >
            自动循环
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
          >
            {{ index + 1 }}. {{ stepperLabels[stepKey] }}
            <span v-if="stepVisualFor(stepKey) === 'running'" class="step-badge">生成中</span>
            <span
              v-else-if="stepVisualFor(stepKey) === 'awaiting'"
              class="step-badge step-badge--await"
              >待确认</span
            >
          </li>
        </ol>

        <AiTaskProgressPanel
          :progress="aiTaskProgress"
          show-trace-on-error
          @interrupt="interruptGeneration"
        />
        <button
          v-if="lastOperationId"
          class="secondary-button"
          type="button"
          :disabled="usageLoading"
          @click="queryLastUsage"
        >
          查上次改写用量
        </button>
        <p v-if="lastUsageMessage" role="status" class="message message-info">
          {{ lastUsageMessage }}
        </p>

        <div v-if="generatingPlan || generatingDraft || autoLoopRunning" class="stream-actions">
          <SseInterruptButton @interrupt="interruptGeneration" />
        </div>
        <p v-if="statusText && !aiTaskProgress.active" class="message message-info">
          {{ statusText }}
        </p>
        <p v-if="closedRunStatus && !isBusy" class="message message-info">{{ closedRunStatus }}</p>
        <p v-if="errorMessage" class="message message-error">{{ errorMessage }}</p>
        <pre v-if="generatingPlan && streamedPlanText" class="plan-stream-preview">{{
          streamedPlanText
        }}</pre>
      </header>

      <div class="wo-body">
        <section v-if="step === 'instruction'" class="step-section step-section--fill">
          <label v-if="isDirectMode" class="field-label">
            生成方式
            <select v-model="directExecution" :disabled="isBusy">
              <option value="continuous">连续生成</option>
              <option value="review">逐段确认</option>
            </select>
          </label>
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
                :original="originalText"
                draft-title="循环成稿（可编辑）"
                :draft-disabled="autoLoopRunning || applying"
                :show-diff="shouldRenderOptimizeDiff(autoLoopRunning)"
              />
            </div>
          </div>
        </section>

        <section v-else-if="segmentReview" class="step-section step-section--fill">
          <p v-if="segmentReview.status === 'complete'">全部段落已确认，请对比后应用</p>
          <p v-else>
            已确认 {{ segmentReview.confirmed.length }} /
            {{ segmentReview.segmentTotal }} 段；请核对本段后继续。
          </p>
          <p v-if="segmentReview.status === 'generating'">生成仍在进行中，请等待或取消。</p>
          <p v-if="segmentReview.status === 'failed'">上次生成未完成，检查点已保留。</p>
          <div v-for="(confirmed, index) in segmentReview.confirmed" :key="index">
            <strong>第 {{ index + 1 }} 段（已确认）</strong>
            <pre>{{ confirmed }}</pre>
          </div>
          <template v-if="segmentReview.status !== 'complete'">
            <textarea
              v-model="pendingSegmentText"
              class="plan-input"
              rows="14"
              :disabled="
                isBusy || segmentReview.status === 'generating' || segmentReview.status === 'failed'
              "
              @input="
                segmentTextEdited = true;
                pendingChanges = [];
                acceptUnknownState = false;
              "
            />
            <p v-if="!segmentReview.stateKnown || segmentTextEdited">
              正文已修改或状态未知，请重新补充状态，或选择沿用正文衔接。
            </p>
            <details v-if="segmentReview.inheritedState">
              <summary>查看前段沿用状态</summary>
              <pre>{{ segmentReview.inheritedState }}</pre>
            </details>
            <label v-if="(!segmentReview.stateKnown || segmentTextEdited) && !pendingChanges.length"
              ><input v-model="acceptUnknownState" type="checkbox" />沿用正文衔接</label
            >
            <div v-for="(change, index) in pendingChanges" :key="index">
              <input
                v-model="change.subject"
                aria-label="状态对象"
                :disabled="
                  isBusy ||
                  segmentReview.status === 'generating' ||
                  segmentReview.status === 'failed'
                "
              />
              <select
                v-model="change.field"
                aria-label="状态类型"
                :disabled="
                  isBusy ||
                  segmentReview.status === 'generating' ||
                  segmentReview.status === 'failed'
                "
              >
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
              <label v-if="segmentTimelineOptions.length">
                时间线
                <select
                  v-model="change.timeline"
                  aria-label="状态时间线"
                  :disabled="
                    isBusy ||
                    segmentReview.status === 'generating' ||
                    segmentReview.status === 'failed'
                  "
                >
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
              <input
                v-model="change.evidence"
                aria-label="状态依据"
                :disabled="
                  isBusy ||
                  segmentReview.status === 'generating' ||
                  segmentReview.status === 'failed'
                "
              />
              <span v-if="!pendingSegmentText.includes(change.evidence)"
                >依据已失效，请移除或重新核对</span
              >
              <input
                v-model="change.value"
                aria-label="状态值"
                :disabled="
                  isBusy ||
                  segmentReview.status === 'generating' ||
                  segmentReview.status === 'failed'
                "
              />
              <button type="button" @click="pendingChanges.splice(index, 1)">移除此状态</button>
            </div>
            <button
              type="button"
              :disabled="
                isBusy || segmentReview.status === 'generating' || segmentReview.status === 'failed'
              "
              @click="
                pendingChanges.push({
                  subject: '',
                  field: 'holder',
                  value: '',
                  evidence: '',
                  ...(segmentTimelineOptions.length ? { timeline: '' } : {}),
                })
              "
            >
              补充状态
            </button>
          </template>
        </section>
        <section v-else class="step-section step-section--fill">
          <ChapterOptimizeComparePane
            ref="draftComparePaneRef"
            v-model="draftText"
            :original="originalText"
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
          <button class="secondary-button" type="button" :disabled="isBusy" @click="close">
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
            {{ generatingDraft ? '生成中…' : '直接生成正文' }}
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
        <template v-else-if="segmentReview">
          <button
            class="secondary-button"
            type="button"
            :disabled="applying"
            @click="cancelSegmentSession"
          >
            取消逐段改写
          </button>
          <button
            v-if="segmentReview.status === 'complete'"
            class="primary-button"
            type="button"
            :disabled="isBusy"
            @click="applySegmentSession"
          >
            应用优化正文
          </button>
          <button
            v-if="segmentReview.status === 'failed' && segmentReview.canRetry === true"
            class="secondary-button"
            type="button"
            :disabled="isBusy"
            @click="retrySegmentSession"
          >
            恢复上次检查点
          </button>
          <template v-if="segmentReview.status === 'waiting' || segmentReview.status == null">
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
              :disabled="
                isBusy ||
                !pendingSegmentText.trim() ||
                ((!segmentReview.stateKnown || segmentTextEdited) &&
                  !pendingChanges.length &&
                  !acceptUnknownState) ||
                pendingChanges.some(
                  (change) =>
                    !change.subject.trim() ||
                    !change.value.trim() ||
                    (segmentTimelineOptions.length > 0 &&
                      !segmentTimelineOptions.some((option) => option.id === change.timeline)) ||
                    !change.evidence.trim() ||
                    !pendingSegmentText.includes(change.evidence)
                )
              "
              @click="confirmReviewedSegment"
            >
              确认本段并继续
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
  border-top: 1px solid #e5e7eb;
  background: #fff;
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
  color: #6b7280;
  font-size: 13px;
}

.mode-toggle {
  display: flex;
  gap: 0;
  margin: 0 0 8px;
  padding: 3px;
  width: fit-content;
  max-width: 100%;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  background: #f3f4f6;
}

.mode-toggle-button {
  padding: 6px 14px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #4b5563;
  cursor: pointer;
  transition:
    background-color 180ms ease,
    color 180ms ease;
}

.mode-toggle-button:hover:not(:disabled) {
  color: #1f2937;
}

.mode-toggle-button.active {
  background: #fff;
  color: #1d4ed8;
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
}

.mode-toggle-button:disabled {
  cursor: not-allowed;
  opacity: 0.65;
}

.mode-toggle-button:focus-visible {
  outline: 2px solid #2563eb;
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
  gap: 6px;
  margin: 0 0 8px;
  padding: 0;
  list-style: none;
}

.stepper li {
  flex: 1;
  padding: 6px 10px;
  border-radius: 6px;
  background: #f3f4f6;
  color: #6b7280;
  text-align: center;
  font-size: 13px;
}

.stepper li.active {
  background: #dbeafe;
  color: #1d4ed8;
  font-weight: 600;
}

.stepper li.step--running {
  background: #eff6ff;
  color: #1d4ed8;
  box-shadow: inset 0 0 0 1px #93c5fd;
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
  background: #dbeafe;
  color: #1d4ed8;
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

.field-label {
  margin: 0;
  color: #111827;
  font-weight: 600;
}

.instruction-input,
.plan-input,
.revision-feedback-input {
  width: 100%;
  padding: 0.7rem;
  border: 1px solid #d1d5db;
  border-radius: 6px;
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
  background: #2563eb;
  color: #fff;
}

.primary-button:hover:not(:disabled) {
  background: #1d4ed8;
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

.primary-button:focus-visible,
.secondary-button:focus-visible {
  outline: 2px solid #2563eb;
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
