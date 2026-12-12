<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { MessageOutlined } from '@ant-design/icons-vue';
import {
  apiClient,
  buildGenerationPersonaProfile,
  buildPersonasContextPayload,
  type PersonaItem,
  type PreviewRetrievalResult,
  type WriteContextReadiness,
} from '../services/api';
import RetrievalPreviewDialog from '../components/workbench/RetrievalPreviewDialog.vue';
import { useGenerationStore } from '../stores/generation';
import { useEditorStore } from '../stores/editor';
import { useAuthStore } from '../stores/auth';
import { workbenchTasks } from '../utils/workbenchSession';
import KnowledgePanel from '../components/workbench/KnowledgePanel.vue';
import PromptConsole from '../components/workbench/PromptConsole.vue';
import WorkbenchStepper from '../components/workbench/WorkbenchStepper.vue';
import type { WorkbenchStepItem } from '../components/workbench/WorkbenchStepper.vue';
import WorkbenchOutputPanel from '../components/workbench/WorkbenchOutputPanel.vue';
import { presentErrorFromCaught, presentInfo, presentSuccess } from '../utils/pageFeedback';
import { confirmChapterAfterSaveActions } from '../utils/chapterAfterSave';
import { runChapterPostSaveFlow } from '../utils/chapterPostSaveFlow';
import {
  resolveEffectiveStructuredMatchingText,
  resolveWorkbenchStructuredInfo,
} from '../utils/structured-matching';
import type {
  ChapterStructuredInfo,
  DiscussionEvidenceRef,
  StructuredInfoParseResult,
} from '../services/api';
import { confirmAction } from '../composables/useAppConfirm';
import {
  isAdoptTargetProjectStale,
  lockDiscussionAdoptTarget,
  type DiscussionAdoptTarget,
} from '../utils/discussionAdoptTarget';
import {
  buildDiscussionTargetChangeNotice,
  isDiscussionTargetReady,
  isDiscussionTargetResponseCurrent,
  nextUnsavedChapterNo,
  resolveProvisionalDiscussionTarget,
  resolveServerDiscussionTarget,
} from '../utils/discussionTarget';
import '../components/workbench/workbench-tokens.css';

const NextChapterDiscussionPanel = defineAsyncComponent(
  () => import('../components/chat/NextChapterDiscussionPanel.vue')
);
const route = useRoute();
const projectId = computed(() => String(route.params.id || ''));
const workbenchStructuredByChapter = ref<Record<string, ChapterStructuredInfo>>({});

const generationStore = useGenerationStore();
const editorStore = useEditorStore();
const auth = useAuthStore();

const loading = ref(false);
const errorMessage = ref('');

const projectName = ref('');
const activePersonaName = ref('');
const chapterCount = ref(0);
const outlineReady = ref(false);
const outlineSummary = ref('');

const personaNames = ref<string[]>([]);
const personas = ref<PersonaItem[]>([]);
const promptConsoleRef = ref<InstanceType<typeof PromptConsole> | null>(null);

const previewVisible = ref(false);
const previewLoading = ref(false);
const previewResult = ref<PreviewRetrievalResult | null>(null);
const previewError = ref('');
type WriteTaskPayload = {
  chapterNo: number;
  goal: string;
  pov: string;
  mustInclude: string[];
  avoid: string[];
  targetWords?: number;
  appearingCharacters: string[];
  selectedEventIds: string[];
  selectedEvidenceIds?: string[];
};

const pendingGenerateTask = ref<WriteTaskPayload | null>(null);
let pendingPreviewProjectId = '';
let previewRequestVersion = 0;
const confirmedEvidence = new Map<string, string[]>();
function evidenceKey(project: string, intent: 'outline' | 'draft', task: WriteTaskPayload) {
  const fields = { ...task };
  delete fields.selectedEvidenceIds;
  return JSON.stringify([project, intent, fields]);
}
const lastWriteTask = ref<WriteTaskPayload | null>(null);
const taskScope = computed(() => JSON.stringify([auth.user?.userId ?? '', projectId.value]));
let restoringTask = false;
watch(
  taskScope,
  (key) => {
    generationStore.bindWorkbenchScope(key);
    restoringTask = true;
    lastWriteTask.value = workbenchTasks.get(key) ?? null;
    pendingGenerateTask.value = null;
    previewVisible.value = false;
    restoringTask = false;
  },
  { immediate: true, flush: 'sync' }
);
watch(
  lastWriteTask,
  (task) => {
    if (restoringTask || !auth.user?.userId || !projectId.value) return;
    if (task)
      workbenchTasks.set(taskScope.value, {
        ...task,
        mustInclude: [...task.mustInclude],
        avoid: [...task.avoid],
        appearingCharacters: [...task.appearingCharacters],
        selectedEventIds: [...task.selectedEventIds],
      });
    else workbenchTasks.delete(taskScope.value);
  },
  { flush: 'sync' }
);
const previewIntent = ref<'outline' | 'draft'>('outline');
const outputTab = ref<'outline' | 'draft' | 'evidence'>(
  generationStore.isDone ? 'draft' : 'outline'
);
const selectedEvidenceReceipt = computed(() =>
  outputTab.value === 'outline'
    ? generationStore.outlineEvidenceSelection
    : generationStore.draftEvidenceSelection
);

async function confirmDraftReplacement() {
  if (!generationStore.draftEdited) return true;
  const scope = taskScope.value;
  const confirmed = await confirmAction({
    title: '替换已修改的正文草稿',
    content: '继续生成会替换你在工作台修改过的草稿。',
    okText: '确认替换',
    cancelText: '保留草稿',
  });
  return confirmed && scope === taskScope.value;
}

const discussionOpen = ref(false);
const targetChapterNo = computed(() => nextUnsavedChapterNo(editorStore.chapters));

function discussionTargetStorageKey(): string {
  return `aq:next-chapter-discussion-target:${projectId.value}`;
}

/** 讨论一旦开始，目标章锁定到发起时的章号；刷新/冲突重试不改变它。 */
const discussionTargetChapterNo = ref<number | null>(null);
/** 上次收起时的目标章，用于重开后判断目标是否已被其它入口推进。 */
const lastDiscussionTargetNo = ref<number | null>(null);
/** 目标章须由服务端确认后，才允许发送、整理与采纳。 */
const discussionTargetStatus = ref<'idle' | 'loading' | 'confirmed' | 'error'>('idle');
const discussionTargetUserId = computed(() => auth.user?.userId ?? '');
const discussionDialogZIndex = 1400;
const discussionTrigger = ref<HTMLButtonElement | null>(null);
let discussionTargetRequestId = 0;

/** 收起、切项目、退出登录、重新打开共用：让在途的目标请求失效，晚到响应不得改写目标锁。 */
function invalidateDiscussionTargetRequest(): void {
  discussionTargetRequestId += 1;
  discussionTargetStatus.value = 'idle';
}

watch(
  projectId,
  () => {
    // 切项目后旧项目会话不再适用：收起面板并作废在途目标请求。
    discussionOpen.value = false;
    invalidateDiscussionTargetRequest();
    const stored = Number(sessionStorage.getItem(discussionTargetStorageKey()));
    discussionTargetChapterNo.value = Number.isFinite(stored) && stored > 0 ? stored : null;
    lastDiscussionTargetNo.value = null;
  },
  { immediate: true }
);

watch(discussionTargetUserId, (next, previous) => {
  if (previous && previous !== next) {
    // 账号切换：旧账号的目标与会话一律作废。
    discussionOpen.value = false;
    invalidateDiscussionTargetRequest();
    lastDiscussionTargetNo.value = null;
    return;
  }
  // 首次恢复登录用户：此前请求可能带着空账号被丢弃，必须按真实账号重发一次。
  if (!previous && next && discussionOpen.value && discussionTargetStatus.value !== 'confirmed') {
    void confirmDiscussionTarget(projectId.value, next);
  }
});

function lockDiscussionTarget(): number {
  // 已有锁定章时不在本地重算，避免章节列表滞后把界面临时改回旧章。
  const resolved = resolveProvisionalDiscussionTarget(
    discussionTargetChapterNo.value,
    editorStore.chapters
  );
  if (discussionTargetChapterNo.value !== resolved) {
    discussionTargetChapterNo.value = resolved;
    sessionStorage.setItem(discussionTargetStorageKey(), String(resolved));
  }
  return resolved;
}

function clearDiscussionTarget(): void {
  invalidateDiscussionTargetRequest();
  discussionTargetChapterNo.value = null;
  sessionStorage.removeItem(discussionTargetStorageKey());
}

/** 只读当前讨论目标：采纳等操作不得触发重算，避免草案落到新章号。 */
function peekDiscussionTarget(): number {
  return discussionTargetChapterNo.value ?? nextUnsavedChapterNo(editorStore.chapters);
}

function rememberDiscussionTarget(): void {
  lastDiscussionTargetNo.value = discussionTargetChapterNo.value;
  clearDiscussionTarget();
}

async function closeDiscussion(): Promise<void> {
  discussionOpen.value = false;
  rememberDiscussionTarget();
  await nextTick();
  discussionTrigger.value?.focus({ preventScroll: true });
}

/** 服务端确认项目与目标章；成功前面板可输入，但发送、整理与采纳保持锁定。 */
const DISCUSSION_TARGET_TIMEOUT_MS = 10_000;

async function confirmDiscussionTarget(projectAtOpen: string, userIdAtOpen: string): Promise<void> {
  const requestId = ++discussionTargetRequestId;
  discussionTargetStatus.value = 'loading';
  // 请求悬挂时也要给作者重试入口，不能一直停在「正在确认目标章」。
  const timer = setTimeout(() => {
    if (requestId !== discussionTargetRequestId || !discussionOpen.value) {
      return;
    }
    discussionTargetRequestId += 1;
    discussionTargetStatus.value = 'error';
  }, DISCUSSION_TARGET_TIMEOUT_MS);
  const previous = lastDiscussionTargetNo.value;
  const isCurrentResponse = () =>
    isDiscussionTargetResponseCurrent({
      requestId,
      activeRequestId: discussionTargetRequestId,
      openedUserId: userIdAtOpen,
      currentUserId: discussionTargetUserId.value,
      openedProjectId: projectAtOpen,
      currentProjectId: projectId.value,
      open: discussionOpen.value,
    });
  try {
    const target = await apiClient.getNextChapterDiscussionTarget(projectAtOpen);
    // 收起、切项目、退出登录或重新打开后，晚到的成功响应不再应用。
    if (!isCurrentResponse()) {
      return;
    }
    const resolved = resolveServerDiscussionTarget(target?.targetChapterNo, editorStore.chapters);
    if (discussionTargetChapterNo.value !== resolved) {
      discussionTargetChapterNo.value = resolved;
      sessionStorage.setItem(discussionTargetStorageKey(), String(resolved));
    }
    discussionTargetStatus.value = 'confirmed';
    // 仅按服务端确认的章号提示一次；本地推算不触发提示。
    const notice = buildDiscussionTargetChangeNotice(previous, resolved);
    if (notice) {
      presentInfo(notice);
    }
  } catch {
    // 失败响应也须作废判断，避免旧请求把已确认的新会话改成失败状态。
    if (isCurrentResponse()) {
      discussionTargetStatus.value = 'error';
    }
  } finally {
    clearTimeout(timer);
  }
}

async function retryDiscussionTarget(): Promise<void> {
  if (!discussionOpen.value) {
    return;
  }
  if (discussionTargetStatus.value === 'confirmed' || discussionTargetStatus.value === 'loading') {
    return;
  }
  await confirmDiscussionTarget(projectId.value, discussionTargetUserId.value);
}

async function toggleDiscussion(): Promise<void> {
  if (discussionOpen.value) {
    discussionOpen.value = false;
    // 收起会作废在途请求；晚到响应不再改写目标锁。
    rememberDiscussionTarget();
    return;
  }
  // 先按已有目标或本地待写章立即打开，作者可以马上输入；服务端确认后才开放发送。
  const projectAtOpen = projectId.value;
  const userIdAtOpen = discussionTargetUserId.value;
  if (discussionTargetChapterNo.value === null) {
    lockDiscussionTarget();
  }
  discussionOpen.value = true;
  await confirmDiscussionTarget(projectAtOpen, userIdAtOpen);
}

const readinessVisible = ref(false);
const readinessLoading = ref(false);
const readinessBatchSummarizing = ref(false);
const readinessUpdatingPersonas = ref(false);
const readinessSnapshot = ref<WriteContextReadiness | null>(null);
type GenerationIntent = 'outline' | 'draft' | 'regenerate' | 'regenerate-outline';
const readinessRequest = ref<{
  projectId: string;
  task: WriteTaskPayload;
  intent: GenerationIntent;
} | null>(null);
const readinessBusy = computed(
  () => readinessBatchSummarizing.value || readinessUpdatingPersonas.value
);
function isOutlineIntent(intent: GenerationIntent | undefined) {
  return intent === 'outline' || intent === 'regenerate-outline';
}
const readinessNeedsSummary = computed(
  () =>
    isOutlineIntent(readinessRequest.value?.intent) &&
    Boolean(readinessSnapshot.value?.priorChaptersMissingSummary.length)
);
watch(projectId, () => {
  readinessVisible.value = false;
  readinessRequest.value = null;
});

const evidenceCount = computed(
  () =>
    generationStore.citations.length +
    generationStore.consistencyNotes.length +
    generationStore.usedRelationEvents.length
);

const workflowSteps = computed<WorkbenchStepItem[]>(() => {
  const hasOutline = generationStore.hasOutline;
  const outlineDone = generationStore.outlineConfirmed;
  const draftActive =
    generationStore.isStreaming || generationStore.isDone || Boolean(generationStore.draftText);

  let requirements: WorkbenchStepItem['status'] = 'active';
  let outline: WorkbenchStepItem['status'] = 'locked';
  let draft: WorkbenchStepItem['status'] = 'locked';

  if (generationStore.isOutlineStreaming) {
    requirements = 'done';
    outline = 'active';
  } else if (hasOutline && !outlineDone) {
    requirements = 'done';
    outline = 'active';
  } else if (outlineDone) {
    requirements = 'done';
    outline = 'done';
    draft = draftActive ? 'active' : 'pending';
  } else if (hasOutline) {
    requirements = 'done';
    outline = 'active';
  }

  if (generationStore.isDone) {
    draft = 'done';
  }

  return [
    {
      id: 'requirements',
      label: '写作要求',
      hint: '章节号、目标与约束',
      status: requirements,
    },
    {
      id: 'outline',
      label: '章节大纲',
      hint: '生成并确认结构',
      status: outline,
    },
    {
      id: 'draft',
      label: '正文草稿',
      hint: '流式生成与落库',
      status: draft,
    },
  ];
});

watch(
  () => generationStore.isOutlineStreaming,
  (streaming) => {
    if (streaming) {
      outputTab.value = 'outline';
    }
  }
);

watch(
  () => generationStore.isStreaming,
  (streaming) => {
    if (streaming) {
      outputTab.value = 'draft';
    }
  }
);

watch(
  () => generationStore.isDone,
  (done) => {
    if (done && evidenceCount.value > 0) {
      outputTab.value = 'draft';
    }
  }
);

function applyWorkspaceSnapshot(workspace: Awaited<ReturnType<typeof apiClient.getWorkspace>>) {
  projectName.value = workspace.project.name;
  chapterCount.value = workspace.knowledge.chapters.length;
  outlineReady.value = Boolean(workspace.knowledge.outlineSummary.trim());
  outlineSummary.value = workspace.knowledge.outlineSummary;
  activePersonaName.value =
    workspace.personas.find(
      (item: { id: string; name: string }) => item.id === workspace.settings.activePersonaId
    )?.name || '未指定';
  personas.value = workspace.personas.map((item) => ({
    ...item,
    relationEventIds: item.relationEventIds ?? [],
    appearedChapterNos: item.appearedChapterNos ?? [],
    lastAppearedChapterNo: item.lastAppearedChapterNo ?? null,
  }));
  personaNames.value = personas.value.map((item) => item.name);
  editorStore.setChapters(workspace.knowledge.chapters);
  workbenchStructuredByChapter.value = workspace.knowledge.workbenchStructuredByChapter ?? {};
}

async function loadWorkspace() {
  loading.value = true;
  errorMessage.value = '';
  try {
    const workspace = await apiClient.getWorkspace(projectId.value);
    applyWorkspaceSnapshot(workspace);
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '加载工作台失败');
  } finally {
    loading.value = false;
  }
}

async function refreshWorkspaceData() {
  errorMessage.value = '';
  try {
    const workspace = await apiClient.getWorkspace(projectId.value);
    applyWorkspaceSnapshot(workspace);
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '刷新工作台数据失败');
  }
}

function onStructuredParsed(result: StructuredInfoParseResult) {
  const ch = result.chapter;
  const info = result.structuredInfo ?? ch.structuredInfo;
  if (info) {
    const existing = editorStore.chapters.find((item) => item.chapterNo === ch.chapterNo);
    if (existing) {
      editorStore.addOrUpdateChapter({
        ...existing,
        structuredInfo: info,
      });
    } else {
      workbenchStructuredByChapter.value = {
        ...workbenchStructuredByChapter.value,
        [String(ch.chapterNo)]: info,
      };
    }
  }
  void refreshWorkspaceData();
}

function buildPreviewProjectCtx(
  workspace: Awaited<ReturnType<typeof apiClient.getWorkspace>>,
  docList: Array<{ id: string; title: string; content: string; docType?: string }>
) {
  const activePersona =
    workspace.personas.find((item) => item.id === workspace.settings.activePersonaId) ||
    workspace.personas.find((item) => item.status === 'published') ||
    null;

  const tailK = Math.max(
    workspace.settings.priorChapterTailChars ?? 800,
    workspace.settings.contextExcerptMaxChars ?? 400
  );

  const chapterCtxByNo = new Map<
    number,
    {
      chapterNo: number;
      title: string;
      summary: string;
      content: string;
      contentTail: string;
      contentHash?: string;
      structuredMatchingText?: string;
    }
  >();

  for (const ch of workspace.knowledge.chapters) {
    const structured = resolveWorkbenchStructuredInfo(
      ch.chapterNo,
      workspace.knowledge.chapters,
      workspace.knowledge.workbenchStructuredByChapter
    );
    chapterCtxByNo.set(ch.chapterNo, {
      chapterNo: ch.chapterNo,
      title: ch.title,
      summary: ch.summary || '',
      content: ch.content,
      contentTail:
        ch.content.trim().length <= tailK ? ch.content.trim() : ch.content.trim().slice(-tailK),
      contentHash: ch.contentHash,
      structuredMatchingText: resolveEffectiveStructuredMatchingText(structured),
    });
  }

  for (const [key, draft] of Object.entries(
    workspace.knowledge.workbenchStructuredByChapter ?? {}
  )) {
    const chapterNo = Number(key);
    if (!Number.isFinite(chapterNo) || chapterNo <= 0 || chapterCtxByNo.has(chapterNo)) {
      continue;
    }
    chapterCtxByNo.set(chapterNo, {
      chapterNo,
      title: `第${chapterNo}章`,
      summary: '',
      content: '',
      contentTail: '',
      structuredMatchingText: resolveEffectiveStructuredMatchingText(draft),
    });
  }

  return {
    outlineSummary: workspace.knowledge.outlineSummary,
    personaProfile: activePersona ? buildGenerationPersonaProfile(activePersona) : '未配置人物设定',
    chapters: [...chapterCtxByNo.values()].sort((a, b) => a.chapterNo - b.chapterNo),
    knowledgeDocuments: docList.map((doc) => ({
      id: doc.id,
      title: doc.title,
      content: doc.content,
      docType: doc.docType ?? 'other',
      personaId: (doc as { personaId?: string | null }).personaId ?? null,
    })),
    chapterSummaryPromptCount: workspace.settings.chapterSummaryPromptCount,
    chapterSummaryMemoryCount: workspace.settings.chapterSummaryMemoryCount ?? 3,
    priorChapterTailChars: workspace.settings.priorChapterTailChars ?? 800,
    contextExcerptMaxChars: workspace.settings.contextExcerptMaxChars ?? 400,
    outlineMaxChars: (workspace.settings as { outlineMaxChars?: number }).outlineMaxChars ?? 4000,
    personaProfileMaxChars:
      (workspace.settings as { personaProfileMaxChars?: number }).personaProfileMaxChars ?? 2000,
    relationMemoMaxChars:
      (workspace.settings as { relationMemoMaxChars?: number }).relationMemoMaxChars ?? 2000,
    personas: buildPersonasContextPayload(workspace.personas),
  };
}

async function openRetrievalPreview(task: WriteTaskPayload, intent: 'outline' | 'draft') {
  const requestedProjectId = projectId.value;
  const version = ++previewRequestVersion;
  pendingPreviewProjectId = requestedProjectId;
  errorMessage.value = '';
  pendingGenerateTask.value = task;
  previewIntent.value = intent;
  previewVisible.value = true;
  previewLoading.value = true;
  previewResult.value = null;
  previewError.value = '';

  try {
    const workspace = await apiClient.getWorkspace(requestedProjectId);
    const docRes = await apiClient.documents.list(requestedProjectId);
    const docList = apiClient.unwrapPayload(docRes) as Array<{
      id: string;
      title: string;
      content: string;
      docType?: string;
    }>;

    const result = await apiClient.previewRetrieval(requestedProjectId, {
      prompt: task.goal,
      chapterNo: task.chapterNo,
      useStructuredKb: true,
      projectCtx: buildPreviewProjectCtx(workspace, docList),
      extraContext: {
        task: {
          chapterNo: task.chapterNo,
          goal: task.goal,
          pov: task.pov,
          mustInclude: task.mustInclude,
          avoid: task.avoid,
        },
      },
    });
    if (projectId.value === requestedProjectId && version === previewRequestVersion)
      previewResult.value = result;
  } catch (error) {
    if (projectId.value === requestedProjectId && version === previewRequestVersion)
      previewError.value = presentErrorFromCaught(error, '检索预览失败');
  } finally {
    if (projectId.value === requestedProjectId && version === previewRequestVersion)
      previewLoading.value = false;
  }
}

async function proceedAfterReadiness(task: WriteTaskPayload, intent: GenerationIntent) {
  readinessVisible.value = false;
  readinessSnapshot.value = null;
  readinessRequest.value = null;
  const actualIntent =
    intent === 'regenerate-outline' ? 'outline' : intent === 'regenerate' ? 'draft' : intent;
  const cached = confirmedEvidence.get(evidenceKey(projectId.value, actualIntent, task));
  if ((intent === 'regenerate-outline' || intent === 'regenerate') && cached === undefined) {
    await openRetrievalPreview(task, actualIntent);
    return;
  }
  if (cached !== undefined && (intent === 'regenerate-outline' || intent === 'regenerate'))
    task = { ...task, selectedEvidenceIds: cached };
  if (intent === 'regenerate-outline') {
    outputTab.value = 'outline';
    await generationStore.generateOutline(projectId.value, task);
    return;
  }
  if (intent === 'regenerate') {
    generationStore.resetDraft();
    outputTab.value = 'draft';
    await generationStore.generate(projectId.value, task);
    return;
  }
  await openRetrievalPreview(task, intent);
}

async function checkGenerationReadiness(task: WriteTaskPayload, intent: GenerationIntent) {
  if (readinessLoading.value) {
    return;
  }
  if (task.chapterNo <= 1) {
    await proceedAfterReadiness(task, intent);
    return;
  }

  const requestedProjectId = projectId.value;
  readinessLoading.value = true;
  try {
    const readiness = await apiClient.getWriteContextReadiness(requestedProjectId, task.chapterNo);
    if (projectId.value !== requestedProjectId) {
      return;
    }
    if (
      readiness.priorChapterMissingPersonaStates?.length ||
      (isOutlineIntent(intent) && readiness.priorChaptersMissingSummary.length)
    ) {
      readinessSnapshot.value = readiness;
      readinessRequest.value = { projectId: requestedProjectId, task, intent };
      readinessVisible.value = true;
      return;
    }
  } catch (error) {
    if (projectId.value === requestedProjectId) {
      presentInfo(presentErrorFromCaught(error, '上下文就绪检查失败，将直接继续生成'));
    }
  } finally {
    readinessLoading.value = false;
  }

  if (projectId.value === requestedProjectId) {
    await proceedAfterReadiness(task, intent);
  }
}

async function handleGenerateOutline(task: WriteTaskPayload) {
  if (!(await confirmDraftReplacement())) return;
  await checkGenerationReadiness(task, 'outline');
}

async function handleReadinessContinue() {
  const request = readinessRequest.value;
  if (!request || request.projectId !== projectId.value) {
    return;
  }
  await proceedAfterReadiness(request.task, request.intent);
}

async function handleReadinessBatchSummarize() {
  const request = readinessRequest.value;
  const snapshot = readinessSnapshot.value;
  if (!request || request.projectId !== projectId.value || !snapshot) {
    return;
  }

  readinessBatchSummarizing.value = true;
  errorMessage.value = '';
  try {
    await apiClient.createBatchSummaryJob(request.projectId, {
      chapterNos: snapshot.priorChaptersMissingSummary,
    });
    presentSuccess(`已提交第 ${snapshot.priorChaptersMissingSummary.join('、')} 章摘要任务`);
    await refreshWorkspaceData();
    if (request.projectId !== projectId.value) {
      return;
    }
    if (snapshot.priorChapterMissingPersonaStates?.length) {
      readinessSnapshot.value = { ...snapshot, priorChaptersMissingSummary: [] };
      return;
    }
    await proceedAfterReadiness(request.task, request.intent);
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '批量补摘要失败');
  } finally {
    readinessBatchSummarizing.value = false;
  }
}

async function handleReadinessUpdatePersonas() {
  const request = readinessRequest.value;
  if (!request || request.projectId !== projectId.value) {
    return;
  }
  const chapterNo = request.task.chapterNo - 1;
  readinessUpdatingPersonas.value = true;
  try {
    let completed = false;
    let failure = '';
    await apiClient.chapterAfterSaveSSE(request.projectId, chapterNo, ['persona'], {
      onDone: (result) => {
        completed = result.completed;
      },
      onError: (message) => {
        failure = message;
      },
    });
    if (request.projectId !== projectId.value) {
      return;
    }
    const readiness = await apiClient.getWriteContextReadiness(
      request.projectId,
      request.task.chapterNo
    );
    if (request.projectId !== projectId.value) {
      return;
    }
    readinessSnapshot.value = {
      ...readiness,
      priorChaptersMissingSummary: readiness.priorChaptersMissingSummary.filter((chapter) =>
        readinessSnapshot.value?.priorChaptersMissingSummary.includes(chapter)
      ),
    };
    if (failure || !completed || readiness.priorChapterMissingPersonaStates?.length) {
      throw new Error(failure || `第 ${chapterNo} 章人物状态未全部更新`);
    }
    presentSuccess(`第 ${chapterNo} 章人物状态已更新`);
    if (!readinessNeedsSummary.value) {
      await proceedAfterReadiness(request.task, request.intent);
    }
  } catch (error) {
    if (request.projectId === projectId.value) {
      presentErrorFromCaught(error, '更新上一章人物状态失败');
    }
  } finally {
    readinessUpdatingPersonas.value = false;
  }
}

async function confirmPreviewAndContinue(selectedIds: string[]) {
  previewVisible.value = false;
  const task = pendingGenerateTask.value;
  if (!task || pendingPreviewProjectId !== projectId.value || previewLoading.value) {
    return;
  }
  confirmedEvidence.set(evidenceKey(projectId.value, previewIntent.value, task), [...selectedIds]);

  const selectedTask: WriteTaskPayload = { ...task, selectedEvidenceIds: selectedIds };
  if (previewIntent.value === 'outline') {
    lastWriteTask.value = task;
    outputTab.value = 'outline';
    await generationStore.generateOutline(projectId.value, selectedTask);
    if (generationStore.hasOutline) {
      presentSuccess(`第${task.chapterNo}章大纲已生成，请确认后继续`);
    }
    return;
  }

  if (!generationStore.outlineConfirmed) {
    presentInfo('请先确认章节大纲后再生成正文');
    outputTab.value = 'outline';
    return;
  }

  outputTab.value = 'draft';
  await generationStore.generate(projectId.value, selectedTask);
  if (generationStore.isDone) {
    presentSuccess(`第${task.chapterNo}章草稿生成完成`);
  }
}

function handleConfirmOutline() {
  generationStore.confirmOutline();
  if (generationStore.outlineConfirmed) {
    presentSuccess('大纲已确认，可切换到「正文草稿」或点击生成正文');
  }
}

async function handleRegenerateOutline() {
  const task = lastWriteTask.value;
  if (!task?.goal.trim()) {
    presentInfo('请先在左侧填写本章目标');
    return;
  }
  if (await confirmDraftReplacement()) await checkGenerationReadiness(task, 'regenerate-outline');
}

async function handleGenerateDraft() {
  if (!generationStore.outlineConfirmed) {
    presentInfo('请先确认章节大纲');
    outputTab.value = 'outline';
    return;
  }
  const task = lastWriteTask.value;
  if (!task) {
    presentInfo('请先在左侧填写写作要求');
    return;
  }
  if (await confirmDraftReplacement()) await checkGenerationReadiness(task, 'draft');
}

function handleOutlineTextUpdate(value: string) {
  generationStore.setOutlineText(value);
}

async function handleAcceptDraft() {
  const scopeAtSave = taskScope.value;
  const projectAtSave = projectId.value;
  const chNo = generationStore.chapterNo;
  const operationId = generationStore.authorOperationId;
  const content = generationStore.draftText;
  const saved = await generationStore.acceptDraft(projectAtSave, chNo);
  if (scopeAtSave !== taskScope.value) return;
  if (!saved) {
    // 冲突时刷新章节列表，保留本地草稿供作者处理
    void loadWorkspace();
    return;
  }
  editorStore.addOrUpdateChapter({
    chapterNo: chNo,
    title: `第${chNo}章`,
    content,
    summary: '',
    updatedAt: new Date().toISOString(),
  });
  presentSuccess(`第${chNo}章草稿已落库`);
  promptConsoleRef.value?.resetForm();
  generationStore.reset();
  lastWriteTask.value = null;
  pendingGenerateTask.value = null;
  outputTab.value = 'outline';
  await loadWorkspace();

  const outcome = await runChapterPostSaveFlow(chNo, saved.pendingActions ?? [], {
    confirm: confirmChapterAfterSaveActions,
    run: async ({ actions, onProgress }) => {
      let lastError: string | null = null;
      let doneCompleted = true;
      await apiClient.chapterAfterSaveSSE(
        projectId.value,
        chNo,
        actions,
        {
          onProgress: (event) => {
            if (event.status === 'started') {
              return;
            }
            onProgress(event);
          },
          onDone: (result) => {
            doneCompleted = result.completed;
          },
          onError: (message) => {
            lastError = message;
          },
        },
        { operationId }
      );
      if (lastError) {
        throw new Error(lastError);
      }
      return { completed: doneCompleted };
    },
    onProgress: (message) => presentInfo(message),
    onComplete: (message) => presentSuccess(message),
    onError: (message) => presentErrorFromCaught(new Error(message), message),
  });
  if (outcome === 'ran' || outcome === 'failed') {
    await loadWorkspace();
  }
}

async function handleRegenerateDraft() {
  const task = lastWriteTask.value;
  if (!task || !generationStore.outlineConfirmed) {
    return;
  }
  if (await confirmDraftReplacement()) await checkGenerationReadiness(task, 'regenerate');
}

async function handleAdoptDiscussion(
  payload: { outlineText: string; goal: string; evidenceRefs: DiscussionEvidenceRef[] },
  overwrite = false,
  lockedTarget?: DiscussionAdoptTarget
) {
  // 发起时就锁定项目与章号；确认框与冲突重试沿用同一目标，不能随路由变化。
  const target = lockedTarget ?? lockDiscussionAdoptTarget(projectId.value, peekDiscussionTarget());
  const adoptTrigger = document.activeElement;
  const restoreAdoptFocus = () => {
    if (adoptTrigger instanceof HTMLButtonElement && adoptTrigger.isConnected) {
      adoptTrigger.focus({ preventScroll: true });
    }
  };
  let allowOverwrite = overwrite;
  const hasUnsaved =
    generationStore.isStreaming ||
    generationStore.isOutlineStreaming ||
    Boolean(generationStore.outlineText.trim()) ||
    Boolean(generationStore.draftText.trim());
  if (!allowOverwrite && hasUnsaved) {
    const confirmed = await confirmAction({
      title: '替换工作台内容？',
      content: '采纳讨论大纲会替换当前工作台的大纲和草稿。取消可保留原内容与讨论草案。',
      okText: '采纳并替换',
      cancelText: '取消',
      zIndex: discussionDialogZIndex + 10,
      afterClose: restoreAdoptFocus,
    });
    if (!confirmed) {
      return;
    }
    allowOverwrite = true;
  }
  // 确认框期间切换项目时不要再把原大纲发给新项目。
  if (isAdoptTargetProjectStale(target, projectId.value)) {
    presentInfo('讨论发生在其它项目，请回到该项目后再采纳');
    return;
  }
  const chapterNo = target.chapterNo;
  try {
    const adopted = await apiClient.adoptDiscussionOutline(target.projectId, {
      targetChapterNo: chapterNo,
      outlineText: payload.outlineText,
      goal: payload.goal,
      evidenceRefs: payload.evidenceRefs,
      overwrite: allowOverwrite,
    });
    if (isAdoptTargetProjectStale(target, projectId.value)) {
      presentInfo('已采纳到原项目，当前项目已切换，请回到该项目继续写作');
      return;
    }
    generationStore.adoptDiscussionOutline({
      outlineId: adopted.outlineId,
      chapterNo,
      outlineText: payload.outlineText,
      goal: payload.goal,
      // 只使用服务端复核后的引用，避免原请求里的过期引用被带入工作台。
      evidenceRefs: adopted.evidenceRefs,
    });
    lastWriteTask.value = {
      chapterNo,
      goal: payload.goal || payload.outlineText.slice(0, 200),
      pov: '',
      mustInclude: [],
      avoid: [],
      targetWords: undefined,
      appearingCharacters: [],
      selectedEventIds: [],
    };
    pendingGenerateTask.value = null;
    outputTab.value = 'outline';
    discussionOpen.value = false;
    clearDiscussionTarget();
    void loadWorkspace();
    presentSuccess(`第 ${chapterNo} 章大纲已进入工作台，请确认后再生成正文`);
  } catch (error) {
    const detail = error as {
      response?: { data?: { code?: number; error?: string } };
      code?: number;
      error?: string;
    };
    const data = detail?.response?.data ?? detail;
    const code = data?.code ?? detail?.code;
    if (data?.error === 'WORKBENCH_DRAFT_CONFLICT' && !allowOverwrite) {
      // 服务端有草稿但本地未显示（刷新/其他标签页）：先刷新，再显式确认。
      await loadWorkspace();
      const confirmed = await confirmAction({
        title: '服务器已有工作台草稿',
        content: `第 ${chapterNo} 章在服务器保留着未保存的大纲/草稿。采纳讨论大纲会替换它，确认继续吗？`,
        okText: '确认替换',
        cancelText: '取消',
        zIndex: discussionDialogZIndex + 10,
        afterClose: restoreAdoptFocus,
      });
      if (!confirmed) {
        presentInfo('已取消采纳，服务器草稿已保留');
        return;
      }
      await handleAdoptDiscussion(payload, true, target);
      return;
    }
    if (data?.error === 'WORKBENCH_TARGET_CONFLICT' || code === 1309) {
      void loadWorkspace();
      presentErrorFromCaught(
        error,
        `第 ${chapterNo} 章已被另一操作保存，讨论草案已保留，请处理冲突后再采纳`
      );
      return;
    }
    presentErrorFromCaught(error, '采纳讨论大纲失败');
  }
}

onMounted(() => {
  void loadWorkspace();
});
</script>

<template>
  <div class="wb-root workbench-page">
    <header class="wb-page-header">
      <div class="wb-page-header-main">
        <h1 class="wb-page-title">写作工作台</h1>
        <p class="wb-page-subtitle">三步完成：配置要求 → 确认大纲 → 生成并保存正文</p>
      </div>
      <div class="wb-page-header-tools">
        <button
          ref="discussionTrigger"
          type="button"
          class="aq-btn aq-btn-secondary wb-discussion-trigger"
          data-testid="discussion-open"
          aria-haspopup="dialog"
          @click="toggleDiscussion"
        >
          <MessageOutlined aria-hidden="true" />
          讨论下一章
          <span class="wb-discussion-target">
            第 {{ discussionTargetChapterNo ?? targetChapterNo }} 章
          </span>
        </button>
        <KnowledgePanel
          v-if="!loading"
          class="wb-knowledge-inline"
          :project-name="projectName"
          :chapter-count="chapterCount"
          :outline-ready="outlineReady"
          :active-persona-name="activePersonaName"
          :outline-summary="outlineSummary"
          compact
        />
      </div>
    </header>

    <div v-if="loading" class="wb-loading">
      <div class="wb-loading-card">
        <div class="wb-spinner" />
        <p>正在加载项目上下文…</p>
      </div>
    </div>

    <template v-else>
      <WorkbenchStepper class="wb-stepper-block" :steps="workflowSteps" />

      <div
        v-if="errorMessage || generationStore.errorMessage || generationStore.outlineErrorMessage"
        class="wb-alert wb-alert--error"
        role="alert"
      >
        {{ errorMessage || generationStore.errorMessage || generationStore.outlineErrorMessage }}
      </div>

      <p v-if="selectedEvidenceReceipt" role="status">
        已确认带入 {{ selectedEvidenceReceipt.includedIds.length }} 项材料。
        <span v-if="selectedEvidenceReceipt.unavailableIds.length">
          {{ selectedEvidenceReceipt.unavailableIds.length }} 项未带入。
        </span>
        <span v-if="selectedEvidenceReceipt.unknownIds.length">
          {{ selectedEvidenceReceipt.unknownIds.length }} 项暂无带入结果。
        </span>
      </p>
      <div class="wb-layout">
        <aside class="wb-sidebar" aria-label="写作要求配置">
          <PromptConsole
            ref="promptConsoleRef"
            :generating="generationStore.isOutlineStreaming || generationStore.isStreaming"
            :project-id="projectId"
            :persona-names="personaNames"
            :personas="personas"
            :knowledge-chapters="editorStore.chapters"
            :workbench-structured-by-chapter="workbenchStructuredByChapter"
            @generate="handleGenerateOutline"
            @structured-parsed="onStructuredParsed"
          />
        </aside>

        <main class="wb-main" aria-label="生成产出">
          <WorkbenchOutputPanel
            v-model:active-tab="outputTab"
            :outline-text="generationStore.outlineText"
            :outline-confirmed="generationStore.outlineConfirmed"
            :is-outline-streaming="generationStore.isOutlineStreaming"
            :is-draft-streaming="generationStore.isStreaming"
            :has-outline="generationStore.hasOutline"
            :draft-text="generationStore.draftText"
            :citations="generationStore.citations"
            :consistency-notes="generationStore.consistencyNotes"
            :used-relation-events="generationStore.usedRelationEvents"
            :is-done="generationStore.isDone"
            :is-accepting="generationStore.isAccepting"
            :generation-phase="generationStore.generationPhase"
            :phase-panel-collapsed="generationStore.phasePanelCollapsed"
            :ai-task-progress="generationStore.aiTaskProgress"
            :evidence-count="evidenceCount"
            @update:outline-text="handleOutlineTextUpdate"
            @update:draft-text="generationStore.setDraftText"
            @confirm="handleConfirmOutline"
            @regenerate-outline="handleRegenerateOutline"
            @generate-draft="handleGenerateDraft"
            @accept-draft="handleAcceptDraft"
            @regenerate-draft="handleRegenerateDraft"
            @interrupt-streaming="generationStore.interruptStreaming"
          />
        </main>
      </div>
    </template>

    <NextChapterDiscussionPanel
      v-if="discussionOpen"
      :project-id="projectId"
      :target-chapter-no="discussionTargetChapterNo ?? targetChapterNo"
      :chapters="editorStore.chapters"
      :open="discussionOpen"
      :z-index="discussionDialogZIndex"
      :target-pending="!isDiscussionTargetReady(discussionTargetStatus)"
      :target-error="discussionTargetStatus === 'error'"
      @close="closeDiscussion"
      @retry-target="retryDiscussionTarget"
      @adopt="handleAdoptDiscussion"
    />

    <div
      v-if="readinessVisible && readinessSnapshot"
      class="wb-readiness-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="readiness-title"
    >
      <div class="wb-readiness-dialog" @click.stop>
        <h3 id="readiness-title">前文上下文提示</h3>
        <div class="wb-readiness-body" tabindex="0">
          <p v-if="readinessNeedsSummary" class="wb-readiness-text">
            第
            <strong>{{ readinessSnapshot.priorChaptersMissingSummary.join('、') }}</strong>
            章缺少摘要，AI 对前文剧情理解可能不完整。前章衔接段仍会注入；近期池将使用正文摘录降级。
          </p>
          <p
            v-if="readinessSnapshot.priorChapterMissingPersonaStates?.length"
            class="wb-readiness-text"
          >
            第 <strong>{{ readinessSnapshot.chapterNo - 1 }}</strong> 章缺少
            <strong>{{ readinessSnapshot.priorChapterMissingPersonaStates.join('、') }}</strong>
            的可用章末状态。更新后，本章可以从这些人物在上一章结束时的状态接着写。
          </p>
        </div>
        <footer class="wb-readiness-actions">
          <button
            type="button"
            class="ghost-button"
            :disabled="readinessBusy"
            @click="readinessVisible = false"
          >
            取消
          </button>
          <button
            type="button"
            class="ghost-button"
            :disabled="readinessBusy"
            @click="handleReadinessContinue"
          >
            仍继续生成
          </button>
          <button
            v-if="readinessNeedsSummary"
            type="button"
            :class="
              readinessSnapshot.priorChapterMissingPersonaStates?.length
                ? 'ghost-button'
                : 'primary-button'
            "
            :disabled="readinessBusy"
            @click="handleReadinessBatchSummarize"
          >
            {{ readinessBatchSummarizing ? '提交中...' : '一键补摘要' }}
          </button>
          <button
            v-if="readinessSnapshot.priorChapterMissingPersonaStates?.length"
            type="button"
            class="primary-button"
            :disabled="readinessBusy"
            @click="handleReadinessUpdatePersonas"
          >
            {{ readinessUpdatingPersonas ? '正在提取人物状态…' : '更新上一章人物状态' }}
          </button>
        </footer>
      </div>
    </div>

    <RetrievalPreviewDialog
      :visible="previewVisible"
      :loading="previewLoading"
      :result="previewResult"
      :error-message="previewError"
      @close="previewVisible = false"
      @confirm="confirmPreviewAndContinue"
    />
  </div>
</template>

<style scoped>
.wb-readiness-overlay {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(15, 23, 42, 0.45);
  padding: 1rem;
}

.wb-readiness-dialog {
  width: min(28rem, 100%);
  max-height: calc(100dvh - 2rem);
  display: flex;
  flex-direction: column;
  background: #fff;
  border-radius: 10px;
  padding: 1.25rem;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.18);
}

.wb-readiness-body {
  min-height: 0;
  overflow-y: auto;
  overflow-wrap: anywhere;
}

.wb-readiness-text {
  margin: 0.75rem 0 1.25rem;
  font-size: 0.92rem;
  line-height: 1.55;
  color: #374151;
}

.wb-readiness-actions {
  display: flex;
  flex-shrink: 0;
  flex-wrap: wrap;
  gap: 0.5rem;
  justify-content: flex-end;
}

.workbench-page {
  font-family: var(--wb-font);
  color: var(--wb-text);
  padding-bottom: 2.5rem;
  min-height: 100%;
}

.wb-page-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 1.25rem;
}

.wb-page-header-main {
  flex: 1 1 16rem;
  min-width: 0;
}

.wb-page-header-tools {
  display: flex;
  flex-wrap: wrap;
  align-items: stretch;
  gap: 0.625rem;
  min-width: 0;
  max-width: 100%;
}

.wb-discussion-trigger {
  flex: none;
  min-height: 2.75rem;
  gap: 0.5rem;
  border-radius: var(--wb-radius-sm);
  border-color: var(--aq-border);
  background: var(--aq-primary-soft);
  color: var(--aq-primary-hover);
  font-weight: 600;
}

.wb-discussion-target {
  padding-inline-start: 0.55rem;
  border-inline-start: 1px solid var(--aq-border);
  font-size: 0.8rem;
  font-weight: 500;
}

.wb-discussion-trigger:hover:not(:disabled) {
  border-color: var(--aq-primary);
  background: color-mix(in srgb, var(--aq-primary-muted) 45%, var(--aq-surface));
}

.wb-page-title {
  margin: 0 0 0.35rem;
  font-size: 1.65rem;
  font-weight: 700;
  letter-spacing: -0.02em;
  line-height: 1.25;
}

.wb-page-subtitle {
  margin: 0;
  font-size: 0.92rem;
  color: var(--wb-text-secondary);
  line-height: 1.5;
}

.wb-knowledge-inline {
  display: flex;
  align-items: center;
  min-width: 0;
  min-height: 2.75rem;
  max-width: 100%;
}

.wb-stepper-block {
  margin-bottom: 1.25rem;
}

.wb-alert {
  margin-bottom: 1rem;
  padding: 0.75rem 1rem;
  border-radius: var(--wb-radius-sm);
  font-size: 0.9rem;
  line-height: 1.5;
}

.wb-alert--error {
  background: var(--wb-danger-soft);
  border: 1px solid #fecaca;
  color: #991b1b;
}

.wb-layout {
  display: grid;
  grid-template-columns: minmax(300px, 0.38fr) minmax(0, 0.62fr);
  gap: 1.25rem;
  align-items: start;
}

.wb-sidebar,
.wb-main {
  min-width: 0;
}

.wb-loading {
  display: flex;
  justify-content: center;
  padding: 4rem 0;
}

.wb-loading-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1rem;
  padding: 2rem 2.5rem;
  border-radius: var(--wb-radius);
  border: 1px solid var(--wb-border);
  background: var(--wb-surface);
  color: var(--wb-text-secondary);
}

.wb-spinner {
  width: 28px;
  height: 28px;
  border: 3px solid var(--wb-border);
  border-top-color: var(--wb-primary);
  border-radius: 50%;
  animation: wb-spin 0.75s linear infinite;
}

@keyframes wb-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 1100px) {
  .wb-layout {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 640px) {
  .wb-page-title {
    font-size: 1.35rem;
  }
}

@media (prefers-reduced-motion: reduce) {
  .wb-spinner {
    animation: none;
  }
}
</style>
