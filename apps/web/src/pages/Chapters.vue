<script setup lang="ts">
import { computed, onMounted, onUnmounted, provide, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import {
  apiClient,
  type ChapterDeleteBasis,
  type ChapterItem,
  type PersonaItem,
  type ChapterPendingAction,
  type ChapterSummarySource,
  type SummaryJob,
} from '../services/api';
import ChapterImportForm from '../components/chapters/ChapterImportForm.vue';
import ChapterImportDialog from '../components/chapters/ChapterImportDialog.vue';
import ChapterList from '../components/chapters/ChapterList.vue';
import ChapterHistoryDialog from '../components/chapters/ChapterHistoryDialog.vue';
const showChapterHistory = ref(false);
import { useAuthStore } from '../stores/auth';
import { deleteChapterDraft, type ChapterEditSubmission } from '../services/chapterDraftStorage';
import ChapterOptimizeDialog from '../components/chapters/ChapterOptimizeDialog.vue';
import ChapterOptimizeWorkbenchDialog from '../components/chapters/ChapterOptimizeWorkbenchDialog.vue';
import AiTaskProgressPanel from '../components/common/AiTaskProgressPanel.vue';
import {
  applyAiTaskProgressEvent,
  cancelAiTaskProgress,
  completeAiTaskProgress,
  createAiTaskProgressState,
  failAiTaskProgress,
  formatAiActivityBusyMessage,
  resetAiTaskProgress,
  tryStartAiTaskProgress,
} from '../composables/useAiTaskProgress';
import {
  CHAPTER_AI_ACTIVITY_INTERRUPT_KEY,
  CHAPTER_AI_ACTIVITY_KEY,
} from '../composables/chapterAiActivityContext';
import {
  presentError,
  presentErrorFromCaught,
  presentInfo,
  presentSuccess,
} from '../utils/pageFeedback';
import { useAbortableSse } from '../composables/useAbortableSse';
import { isSseAbortError } from '../utils/sseStream';
import {
  confirmChapterAfterSaveActions,
  formatChapterAfterSaveProgressMessage,
} from '../utils/chapterAfterSave';
import { confirmAction } from '../composables/useAppConfirm';
import { chapterSummaryVersion } from '../utils/chapterSummaryForm';
import { resolveOptimizeEntryGuard } from '../utils/chapterRefinement';
import { isChapterConflict } from '../utils/chapterConflict';
import {
  applyChapterLockResult,
  isSameChapterLockTarget,
  type ChapterLockTarget,
} from '../utils/chapterLock';
const route = useRoute();
const projectId = computed(() => String(route.params.id || ''));
const auth = useAuthStore();
const draftScope = computed(() =>
  auth.user?.userId && projectId.value ? JSON.stringify([auth.user.userId, projectId.value]) : ''
);

const chapters = ref<ChapterItem[]>([]);
const hasWorkspace = ref(false);
const chapterDirectoryVersion = ref<string>();
const insertDirectoryVersion = ref<string>();
const insertConflict = ref('');
let workspaceRead = 0;
let scopeRevision = 0;
const personas = ref<PersonaItem[]>([]);
const personasLoading = ref(false);
const personasError = ref(false);
const updatingPersonaChapterNo = ref<number | null>(null);
let personaRead = 0;
async function loadPersonas() {
  const read = ++personaRead;
  const project = projectId.value;
  personasLoading.value = true;
  personasError.value = false;
  try {
    const result = await apiClient.getPersonas(project);
    if (!Array.isArray(result)) throw new Error('无效的人物数据');
    if (read === personaRead && project === projectId.value) personas.value = result;
  } catch {
    if (read === personaRead && project === projectId.value) personasError.value = true;
  } finally {
    if (read === personaRead && project === projectId.value) personasLoading.value = false;
  }
}
watch(
  projectId,
  () => {
    personas.value = [];
    void loadPersonas();
  },
  { immediate: true }
);
const loading = ref(false);
const submitting = ref(false);
const savingChapterNo = ref<number | null>(null);
const batchSummarizing = ref(false);
const summarizingChapterNo = ref<number | null>(null);
const summarySavingChapterNo = ref<number | null>(null);
const summaryEditingChapterNo = ref<number | null>(null);
const summaryFormError = ref('');
const generatingRelationChapterNo = ref<number | null>(null);
const latestSummaryJob = ref<SummaryJob | null>(null);
const message = ref('');
const errorMessage = ref('');
const selectedChapterNo = ref<number | null>(null);
const selectedChapter = computed(() =>
  chapters.value.find((chapter) => chapter.chapterNo === selectedChapterNo.value)
);
const parsingStructuredChapterNo = ref<number | null>(null);
const chapterLockTarget = ref<ChapterLockTarget | null>(null);
const lockingChapterNo = computed(() =>
  chapterLockTarget.value && chapterLockTarget.value.projectId === projectId.value
    ? chapterLockTarget.value.chapterNo
    : null
);
const showImportModal = ref(false);
const showImportNovelModal = ref(false);
const showWritingOptimizeModal = ref(false);
const showWorkbenchModal = ref(false);
const writingOptimizingChapter = ref<ChapterItem | null>(null);
const workbenchChapter = ref<ChapterItem | null>(null);
const afterSaveSse = useAbortableSse();
const aiTaskProgress = createAiTaskProgressState();
const activityInterruptHandler = ref<(() => void) | null>(null);

provide(CHAPTER_AI_ACTIVITY_KEY, aiTaskProgress);
provide(CHAPTER_AI_ACTIVITY_INTERRUPT_KEY, activityInterruptHandler);

async function runChapterAfterSaveIfConfirmed(
  chapterNo: number,
  pendingActions: ChapterPendingAction[],
  confirmAfterSave = true,
  expectedContentHash?: string,
  expectedChapterId?: string
): Promise<'ran' | 'skipped' | 'declined' | 'failed'> {
  if (pendingActions.length === 0) {
    return 'skipped';
  }
  if (confirmAfterSave && !confirmChapterAfterSaveActions(pendingActions)) {
    return 'declined';
  }

  const started = tryStartAiTaskProgress(aiTaskProgress, {
    taskKey: 'chapter.after-save',
    message: `第 ${chapterNo} 章：正在执行保存后处理…`,
    source: 'after-save',
    chapterNo,
    interruptible: true,
  });
  if (!started.ok) {
    errorMessage.value = presentError(formatAiActivityBusyMessage(started.current));
    return 'declined';
  }

  const selected = pendingActions.map((action) => action.type);
  const signal = afterSaveSse.begin();
  activityInterruptHandler.value = () => {
    afterSaveSse.abort();
  };

  try {
    let lastError: string | null = null;
    let completed = false;
    await apiClient.chapterAfterSaveSSE(
      projectId.value,
      chapterNo,
      selected,
      {
        onProgress: (event) => {
          applyAiTaskProgressEvent(aiTaskProgress, {
            taskKey: `chapter.after-save.${event.action}`,
            stage: event.status,
            message: formatChapterAfterSaveProgressMessage(event.action, event.status, chapterNo),
          });
          aiTaskProgress.value = {
            ...aiTaskProgress.value,
            chapterNo,
            source: 'after-save',
            interruptible: true,
          };
        },
        onError: (errMessage) => {
          lastError = errMessage;
        },
        onDone: (result) => {
          completed = result.completed;
        },
      },
      { signal, expectedContentHash, expectedChapterId }
    );
    if (lastError || !completed) {
      const failure = lastError || `第 ${chapterNo} 章后处理未全部完成`;
      failAiTaskProgress(aiTaskProgress, failure);
      errorMessage.value = presentError(failure);
      return 'failed';
    }
    completeAiTaskProgress(aiTaskProgress, `第 ${chapterNo} 章后处理已完成`);
    return 'ran';
  } catch (error) {
    if (isSseAbortError(error)) {
      cancelAiTaskProgress(aiTaskProgress, `第 ${chapterNo} 章后处理已中断`);
      return 'declined';
    }
    const failText = presentErrorFromCaught(error, '章节后处理失败');
    failAiTaskProgress(aiTaskProgress, failText);
    errorMessage.value = failText;
    return 'failed';
  } finally {
    activityInterruptHandler.value = null;
    afterSaveSse.abort();
  }
}

async function handleUpdatePersonaStates(chapterNo: number) {
  if (updatingPersonaChapterNo.value !== null) return;
  const project = projectId.value;
  errorMessage.value = '';
  message.value = '';
  updatingPersonaChapterNo.value = chapterNo;
  try {
    const outcome = await runChapterAfterSaveIfConfirmed(
      chapterNo,
      [{ type: 'persona', label: '更新人物出场与状态', estimatedTokens: 800 }],
      false,
      chapters.value.find((chapter) => chapter.chapterNo === chapterNo)?.contentHash
    );
    if (project !== projectId.value) return;
    await loadPersonas();
    if (project === projectId.value && outcome === 'ran') {
      message.value = presentSuccess('第 ' + chapterNo + ' 章人物状态提取已完成');
    }
  } finally {
    updatingPersonaChapterNo.value = null;
  }
}

const exportingChapters = ref(false);
const renumbering = ref(false);
const showHint = ref(true);
const showMoreMenu = ref(false);
const moreMenuRef = ref<HTMLElement | null>(null);

function dismissAiTaskProgress() {
  resetAiTaskProgress(aiTaskProgress);
}

function interruptPageAiActivity() {
  const handler = activityInterruptHandler.value;
  if (handler) {
    handler();
    return;
  }
  cancelAiTaskProgress(aiTaskProgress);
}

const importFormRef = ref<InstanceType<typeof ChapterImportForm> | null>(null);
const chapterListRef = ref<InstanceType<typeof ChapterList> | null>(null);

function findChapter(target: Pick<ChapterItem, 'chapterId' | 'chapterNo'>) {
  return chapters.value.find((chapter) =>
    target.chapterId
      ? chapter.chapterId === target.chapterId
      : chapter.chapterNo === target.chapterNo
  );
}

async function updateCommittedChapter(result: ChapterItem) {
  const known = findChapter(result);
  if (known?.chapterNo !== result.chapterNo) {
    await loadWorkspace();
    return;
  }
  chapters.value = chapters.value.map((chapter) => (chapter === known ? result : chapter));
}

function openImportModal() {
  insertDirectoryVersion.value = chapterDirectoryVersion.value;
  insertConflict.value = '';
  showImportModal.value = true;
  showMoreMenu.value = false;
}

function closeImportModal() {
  showImportModal.value = false;
  insertConflict.value = '';
}

async function refreshInsertDirectory() {
  if (!(await loadWorkspace()) || !showImportModal.value) return;
  insertDirectoryVersion.value = chapterDirectoryVersion.value;
  insertConflict.value = '';
}

function openImportNovelModal() {
  showImportNovelModal.value = true;
}

function closeImportNovelModal() {
  showImportNovelModal.value = false;
}

async function handleImportNovelDone() {
  showImportNovelModal.value = false;
  await loadWorkspace();
}

const summaryJobDotClass = computed(() => {
  const job = latestSummaryJob.value;
  if (!job) return 'dot-idle';
  if (job.status === 'processing') return 'dot-processing';
  if (job.status === 'completed') return 'dot-completed';
  if (job.status === 'failed') return 'dot-failed';
  return 'dot-idle';
});

function toggleMoreMenu() {
  showMoreMenu.value = !showMoreMenu.value;
}

function handleOpenImportNovel() {
  showMoreMenu.value = false;
  openImportNovelModal();
}

function handleClickOutside(event: MouseEvent) {
  if (
    showMoreMenu.value &&
    moreMenuRef.value &&
    !moreMenuRef.value.contains(event.target as Node)
  ) {
    const menuEl = document.querySelector('.dropdown-menu');
    if (menuEl && !menuEl.contains(event.target as Node)) {
      showMoreMenu.value = false;
    }
  }
}

function sortByChapterNo(items: ChapterItem[]) {
  return [...items].sort((a, b) => b.chapterNo - a.chapterNo);
}

function selectRouteChapter() {
  const raw = route.query.chapterNo;
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) return;
  const chapterNo = Number(raw);
  if (
    Number.isSafeInteger(chapterNo) &&
    chapters.value.some((chapter) => chapter.chapterNo === chapterNo)
  ) {
    selectedChapterNo.value = chapterNo;
  }
}

watch(() => route.query.chapterNo, selectRouteChapter);

async function loadWorkspace() {
  const read = ++workspaceRead;
  const scopeAtLoad = draftScope.value;
  const projectAtLoad = projectId.value;
  const isCurrentRead = () =>
    read === workspaceRead && scopeAtLoad === draftScope.value && projectAtLoad === projectId.value;
  loading.value = true;
  errorMessage.value = '';
  try {
    const workspace = await apiClient.getWorkspace(projectAtLoad);
    if (!isCurrentRead()) return false;
    const previousSelection = selectedChapter.value;
    chapters.value = sortByChapterNo(workspace.knowledge.chapters);
    chapterDirectoryVersion.value = workspace.knowledge.chapterDirectoryVersion;
    hasWorkspace.value = true;
    latestSummaryJob.value = workspace.latestSummaryJob;
    selectedChapterNo.value =
      (previousSelection && findChapter(previousSelection)?.chapterNo) ??
      chapters.value[0]?.chapterNo ??
      null;
    if (!previousSelection) selectRouteChapter();
    return true;
  } catch (error) {
    if (isCurrentRead()) errorMessage.value = presentErrorFromCaught(error, '加载章节失败');
    return false;
  } finally {
    if (isCurrentRead()) loading.value = false;
  }
}

async function handleImportChapter(payload: { chapterNo: number; title: string; content: string }) {
  if (insertConflict.value) return;
  const revision = scopeRevision;
  const isCurrent = () => scopeRevision === revision;
  const projectAtInsert = projectId.value;
  submitting.value = true;
  errorMessage.value = '';
  message.value = '';
  try {
    const result = await apiClient.insertChapter(projectAtInsert, {
      ...payload,
      expectedDirectoryVersion: insertDirectoryVersion.value,
    });
    if (!isCurrent()) return;
    const chapterNo = result.chapterNo;
    if (result.pendingActions && result.pendingActions.length > 0) {
      const outcome = await runChapterAfterSaveIfConfirmed(
        chapterNo,
        result.pendingActions,
        true,
        result.contentHash,
        result.chapterId
      );
      if (!isCurrent()) return;
      if (outcome === 'ran') {
        message.value = presentSuccess(`第${chapterNo}章已插入，后处理已完成`);
      } else if (outcome === 'declined') {
        message.value = presentSuccess(`第${chapterNo}章已插入（未执行后处理）`);
      } else {
        message.value = presentSuccess(`第${chapterNo}章已插入`);
      }
    } else {
      message.value = presentSuccess(`第${chapterNo}章已插入`);
    }
    importFormRef.value?.resetForm();
    closeImportModal();
    if (await loadWorkspace())
      selectedChapterNo.value = findChapter(result)?.chapterNo ?? chapterNo;
  } catch (error) {
    if (!isCurrent()) return;
    const failure = presentErrorFromCaught(error, '保存章节失败');
    if (isChapterConflict(error)) insertConflict.value = failure;
    else errorMessage.value = failure;
  } finally {
    if (isCurrent()) submitting.value = false;
  }
}

async function handleSaveChapter(payload: ChapterEditSubmission): Promise<boolean> {
  const { draft, restoredFrom, chapterNo, title, content } = payload;
  const scopeAtSave = draftScope.value;
  if (!scopeAtSave || draft.scope !== scopeAtSave || savingChapterNo.value !== null) return false;
  if (!title.trim() || !content.trim()) {
    errorMessage.value = presentError('请填写章节标题和正文');
    return false;
  }
  const projectAtSave = projectId.value;
  const revision = scopeRevision;
  const isCurrentScope = () => scopeRevision === revision;
  savingChapterNo.value = payload.chapterNo;
  errorMessage.value = '';
  message.value = '';
  try {
    let contentHash = draft.basisContentHash;
    if (!contentHash) {
      const subtle = globalThis.crypto?.subtle;
      if (!subtle) throw new Error('无法计算正文版本，请保留草稿后重试');
      const digest = await subtle.digest('SHA-256', new TextEncoder().encode(draft.basisContent));
      contentHash = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, '0')
      ).join('');
    }
    if (!isCurrentScope()) return false;
    const result = await apiClient.upsertChapter(projectAtSave, {
      chapterNo,
      title,
      content,
      expectedEditBasis: { title: draft.basisTitle, contentHash, chapterId: draft.chapterId },
    });
    if (!isCurrentScope()) return false;
    if (result.chapterNo !== undefined) await updateCommittedChapter(result);
    if (!isCurrentScope()) return false;
    chapterListRef.value?.clearEditing(draft);
    const savedChapterNo = result.chapterNo ?? chapterNo;
    message.value = presentSuccess(
      result.contentChanged === false
        ? `第${savedChapterNo}章无内容变更，已跳过自动处理`
        : `第${savedChapterNo}章已更新`
    );
    void (async () => {
      try {
        await deleteChapterDraft(draft.id, draft.changedAt);
        if (restoredFrom) await deleteChapterDraft(restoredFrom.id, restoredFrom.changedAt);
        if (isCurrentScope()) void chapterListRef.value?.refreshDrafts();
      } catch {
        if (isCurrentScope()) errorMessage.value = '章节已保存，但本地草稿清理失败';
      }
      if (!isCurrentScope() || result.contentChanged === false || !result.pendingActions?.length)
        return;
      try {
        const currentChapterNo = result.chapterId ? findChapter(result)?.chapterNo : savedChapterNo;
        if (currentChapterNo === undefined) return;
        const outcome = await runChapterAfterSaveIfConfirmed(
          currentChapterNo,
          result.pendingActions,
          true,
          result.contentHash,
          result.chapterId
        );
        if (!isCurrentScope()) return;
        if (outcome === 'ran')
          message.value = presentSuccess(`第${currentChapterNo}章后处理已完成`);
        else if (outcome === 'declined')
          message.value = presentSuccess(`第${currentChapterNo}章已保存（未执行后处理）`);
      } catch (error) {
        if (isCurrentScope())
          errorMessage.value = presentErrorFromCaught(error, '章节已保存，但后处理失败');
      }
    })();
    return true;
  } catch (error) {
    if (isCurrentScope()) {
      const saveError = presentErrorFromCaught(error, '更新章节失败');
      if (isChapterConflict(error)) await loadWorkspace();
      if (isCurrentScope()) errorMessage.value = saveError;
    }
    return false;
  } finally {
    if (isCurrentScope()) savingChapterNo.value = null;
  }
}

/**
 * AQ-396：锁定是纯元数据操作——不走保存/后处理链路，不重载 workspace，
 * 服务端确认后只回写目标章节的 isLocked，避免覆盖编辑器草稿。
 */
async function handleToggleChapterLock(chapterNo: number) {
  const chapter = chapters.value.find((item) => item.chapterNo === chapterNo);
  if (!chapter || lockingChapterNo.value !== null) {
    return;
  }
  const target: ChapterLockTarget = { projectId: projectId.value, chapterNo };
  chapterLockTarget.value = target;
  errorMessage.value = '';
  message.value = '';
  try {
    const confirmed = await apiClient.setChapterLock(
      target.projectId,
      chapterNo,
      !chapter.isLocked
    );
    chapters.value = applyChapterLockResult(chapters.value, target, projectId.value, confirmed);
    if (target.projectId === projectId.value) {
      message.value = presentSuccess(`第${chapterNo}章已${confirmed.isLocked ? '锁定' : '解锁'}`);
    }
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '切换章节锁定失败');
  } finally {
    if (isSameChapterLockTarget(chapterLockTarget.value, target)) {
      chapterLockTarget.value = null;
    }
  }
}

/**
 * 6.1：打开文笔优化 / 智能精修前，如果编辑器里还有相对已保存正文的未保存改动，
 * 要求作者「先保存并继续」或「返回编辑器」，避免用旧正文发起精修后静默丢弃改动。
 * 返回 true 表示可以继续打开对话框。
 */
async function ensureChapterSavedBeforeOptimize(chapterNo: number): Promise<boolean> {
  const pending = chapterListRef.value?.getPendingEdit?.();
  if (!pending || pending.chapterNo !== chapterNo) {
    return true;
  }
  const guard = resolveOptimizeEntryGuard({ chapterNo, hasPendingEdit: true });
  const confirmed = await confirmAction({
    title: guard.title,
    content: guard.content,
    okText: guard.okText,
    cancelText: guard.cancelText,
  });
  if (!confirmed) {
    return false;
  }
  return handleSaveChapter(pending);
}

async function handleParseStructuredChapter(chapterNo: number) {
  errorMessage.value = '';
  const started = tryStartAiTaskProgress(aiTaskProgress, {
    taskKey: 'chapter.structured-parse',
    message: `正在解析第 ${chapterNo} 章结构化信息…`,
    source: 'page',
    chapterNo,
    interruptible: false,
  });
  if (!started.ok) {
    errorMessage.value = presentError(formatAiActivityBusyMessage(started.current));
    return;
  }
  parsingStructuredChapterNo.value = chapterNo;
  try {
    await apiClient.parseChapterStructuredInfo(projectId.value, chapterNo, { mode: 'chapter' });
    completeAiTaskProgress(aiTaskProgress, `第 ${chapterNo} 章结构化解析完成`);
    message.value = presentSuccess(`第${chapterNo}章结构化信息已解析`);
    await loadWorkspace();
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '解析结构化信息失败');
    failAiTaskProgress(aiTaskProgress, '解析结构化信息失败');
  } finally {
    parsingStructuredChapterNo.value = null;
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function pollSummaryJob(jobId: string) {
  for (let i = 0; i < 20; i += 1) {
    const job = await apiClient.getSummaryJob(projectId.value, jobId);
    latestSummaryJob.value = job;
    applyAiTaskProgressEvent(aiTaskProgress, {
      traceId: job.id,
      taskKey: 'chapter.summarize',
      stage: job.status,
      message: `正在生成章节摘要（${job.processedChapters}/${job.totalChapters}）…`,
      currentStep: job.processedChapters,
      totalSteps: job.totalChapters,
    });
    if (aiTaskProgress.value.chapterNo == null && summarizingChapterNo.value != null) {
      aiTaskProgress.value = {
        ...aiTaskProgress.value,
        chapterNo: summarizingChapterNo.value,
        source: aiTaskProgress.value.source ?? 'page',
      };
    }
    if (job.status === 'completed' || job.status === 'failed') {
      return job;
    }
    await sleep(1000);
  }
  return latestSummaryJob.value;
}

function summarySourceText(source?: ChapterSummarySource) {
  if (source === 'manual') {
    return '人工摘要';
  }
  if (source === 'llm') {
    return '语义摘要';
  }
  if (source === 'fallback') {
    return '规则摘要';
  }
  return '未标注';
}

function jobStatusText(job: SummaryJob | null) {
  if (!job) {
    return '暂无摘要任务';
  }
  if (job.status === 'processing') {
    return `处理中 ${job.processedChapters}/${job.totalChapters}`;
  }
  if (job.status === 'completed') {
    const latest = job.summaries[job.summaries.length - 1];
    const sourceText = latest ? summarySourceText(latest.summarySource) : '已完成';
    return `已完成 ${job.processedChapters}/${job.totalChapters}（${sourceText}）`;
  }
  return `失败：${job.errorMessage || '未知错误'}`;
}

async function handleSummarizeChapter(chapterNo: number) {
  errorMessage.value = '';
  const chapter = chapters.value.find((item) => item.chapterNo === chapterNo);
  let replacePayload: {
    confirmReplace: boolean;
    expectedVersion?: string;
    expectedChapterUpdatedAt?: string;
  } = {
    confirmReplace: false,
  };
  if (chapter?.summarySource === 'manual') {
    const confirmed = await confirmAction({
      title: '替换人工摘要？',
      content: `第 ${chapterNo} 章已有人工摘要。重新生成会用 AI 结果替换它；若生成失败或版本已变化，原人工摘要会保留。`,
      okText: '确认替换',
      cancelText: '取消',
    });
    if (!confirmed) {
      return;
    }
    replacePayload = {
      confirmReplace: true,
      expectedVersion: await chapterSummaryVersion(chapter.summary),
      expectedChapterUpdatedAt: chapter.updatedAt,
    };
  }
  const started = tryStartAiTaskProgress(aiTaskProgress, {
    taskKey: 'chapter.summarize',
    message: `正在生成第 ${chapterNo} 章摘要…`,
    source: 'page',
    chapterNo,
    interruptible: false,
  });
  if (!started.ok) {
    errorMessage.value = presentError(formatAiActivityBusyMessage(started.current));
    return;
  }

  summarizingChapterNo.value = chapterNo;
  try {
    const created = await apiClient.createChapterSummaryJob(
      projectId.value,
      chapterNo,
      replacePayload
    );
    latestSummaryJob.value = created;
    applyAiTaskProgressEvent(aiTaskProgress, {
      traceId: created.id,
      taskKey: 'chapter.summarize',
      stage: created.status,
      message: `正在生成第 ${chapterNo} 章摘要…`,
      currentStep: created.processedChapters,
      totalSteps: created.totalChapters,
    });

    const finalJob =
      created.status === 'completed' || created.status === 'failed'
        ? created
        : await pollSummaryJob(created.id);

    await loadWorkspace();

    if (!finalJob) {
      completeAiTaskProgress(aiTaskProgress, `第 ${chapterNo} 章摘要任务已提交，请稍后刷新查看`);
      message.value = presentInfo(`第${chapterNo}章摘要任务已提交，请稍后刷新查看结果`);
      return;
    }

    if (finalJob.status === 'completed') {
      const latest = finalJob.summaries.find((item) => item.chapterNo === chapterNo);
      if (latest?.skipped) {
        completeAiTaskProgress(aiTaskProgress, `第 ${chapterNo} 章人工摘要已保留`);
        message.value = presentInfo(`第${chapterNo}章人工摘要已保留：${latest.reason || ''}`);
        return;
      }
      completeAiTaskProgress(
        aiTaskProgress,
        `第 ${chapterNo} 章摘要已完成（${summarySourceText(latest?.summarySource)}）`
      );
      message.value = presentSuccess(
        `第${chapterNo}章摘要已更新（${summarySourceText(latest?.summarySource)}）`
      );
    } else if (finalJob.status === 'failed') {
      const failText = finalJob.errorMessage || `第${chapterNo}章摘要生成失败`;
      failAiTaskProgress(aiTaskProgress, failText);
      errorMessage.value = presentError(failText);
    }
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '触发章节摘要失败');
    failAiTaskProgress(aiTaskProgress, '触发章节摘要失败');
  } finally {
    summarizingChapterNo.value = null;
  }
}

async function handleSaveSummary(payload: {
  chapterNo: number;
  plot: string;
  characters: string;
  openThreads: string;
  token: number;
  expectedVersion?: string;
  expectedChapterUpdatedAt?: string;
}) {
  errorMessage.value = '';
  summaryFormError.value = '';
  summarySavingChapterNo.value = payload.chapterNo;
  summaryEditingChapterNo.value = payload.chapterNo;
  try {
    await apiClient.updateChapterSummary(projectId.value, payload.chapterNo, {
      plot: payload.plot,
      characters: payload.characters,
      openThreads: payload.openThreads,
      expectedVersion: payload.expectedVersion,
      expectedChapterUpdatedAt: payload.expectedChapterUpdatedAt,
    });
    await loadWorkspace();
    message.value = presentSuccess(`第${payload.chapterNo}章人工摘要已保存`);
  } catch (error) {
    summaryFormError.value = presentErrorFromCaught(error, '保存人工摘要失败');
  } finally {
    summarySavingChapterNo.value = null;
    summaryEditingChapterNo.value = null;
  }
}

async function handleGenerateChapterRelationEvents(chapterNo: number) {
  errorMessage.value = '';
  const started = tryStartAiTaskProgress(aiTaskProgress, {
    taskKey: 'chapter.relation-events',
    message: `正在抽取第 ${chapterNo} 章关系事件…`,
    source: 'page',
    chapterNo,
    interruptible: false,
  });
  if (!started.ok) {
    errorMessage.value = presentError(formatAiActivityBusyMessage(started.current));
    return;
  }
  generatingRelationChapterNo.value = chapterNo;
  try {
    const result = await apiClient.generateChapterRelationEvents(projectId.value, chapterNo);

    const removedHint =
      result.removedCount > 0 ? `，已清除该章旧事件 ${result.removedCount} 条` : '';

    if (result.createdCount > 0) {
      completeAiTaskProgress(aiTaskProgress, `第 ${chapterNo} 章关系事件抽取完成`);
      message.value = presentSuccess(
        `第${chapterNo}章已写入 ${result.createdCount} 条关系事件${removedHint}` +
          (result.skippedCount > 0 ? `，跳过 ${result.skippedCount} 条重复` : '')
      );
      return;
    }

    if (result.skippedCount > 0) {
      completeAiTaskProgress(aiTaskProgress, '关系事件抽取完成（无新增）');
      message.value = presentInfo(
        `第${chapterNo}章未写入新关系事件${removedHint}，跳过 ${result.skippedCount} 条重复`
      );
      return;
    }

    completeAiTaskProgress(aiTaskProgress, '关系事件抽取完成（无新增）');
    message.value = presentInfo(`第${chapterNo}章未识别到可写入的关系事件${removedHint}`);
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '生成关系事件失败');
    failAiTaskProgress(aiTaskProgress, '生成关系事件失败');
  } finally {
    generatingRelationChapterNo.value = null;
  }
}

function ensureAiActivityIdle(): boolean {
  if (!aiTaskProgress.value.active) {
    return true;
  }
  errorMessage.value = presentError(formatAiActivityBusyMessage(aiTaskProgress.value));
  return false;
}

async function handleOpenWritingOptimizeDialog(chapter: ChapterItem) {
  if (!ensureAiActivityIdle()) {
    return;
  }
  if (!(await ensureChapterSavedBeforeOptimize(chapter.chapterNo))) {
    return;
  }
  // 保存后章节对象可能已刷新（updatedAt 变化），取最新一份，避免精修基于旧版本
  const fresh = findChapter(chapter);
  if (!fresh) return;
  writingOptimizingChapter.value = fresh;
  showWritingOptimizeModal.value = true;
}

function handleCloseWritingOptimizeDialog() {
  showWritingOptimizeModal.value = false;
  writingOptimizingChapter.value = null;
}

async function handleOpenWorkbenchDialog(chapter: ChapterItem) {
  if (!ensureAiActivityIdle()) {
    return;
  }
  if (!(await ensureChapterSavedBeforeOptimize(chapter.chapterNo))) {
    return;
  }
  const fresh = findChapter(chapter);
  if (!fresh) return;
  workbenchChapter.value = fresh;
  showWorkbenchModal.value = true;
}

function handleCloseWorkbenchDialog() {
  showWorkbenchModal.value = false;
  workbenchChapter.value = null;
}

async function handleChapterContentApplied(updated: ChapterItem) {
  message.value = presentSuccess(`第${updated.chapterNo}章正文已更新`);
  if (await loadWorkspace()) {
    selectedChapterNo.value = findChapter(updated)?.chapterNo ?? selectedChapterNo.value;
  }
}

async function handleDeleteChapter(chapterNo: number, basis: ChapterDeleteBasis) {
  const revision = scopeRevision;
  const project = projectId.value;
  const isCurrent = () => scopeRevision === revision;
  errorMessage.value = '';
  message.value = '';
  try {
    await apiClient.deleteChapter(project, chapterNo, basis);
    if (!isCurrent()) return;
    message.value = presentSuccess(`第${chapterNo}章已删除`);
    await loadWorkspace();
  } catch (error) {
    if (!isCurrent()) return;
    const failure = presentErrorFromCaught(error, '删除章节失败');
    if (isChapterConflict(error)) await loadWorkspace();
    if (isCurrent()) errorMessage.value = failure;
  }
}

async function handleRenumberChapters() {
  const revision = scopeRevision;
  const project = projectId.value;
  const isCurrent = () => scopeRevision === revision;
  renumbering.value = true;
  errorMessage.value = '';
  message.value = '';
  try {
    const result = await apiClient.renumberChapters(project, chapterDirectoryVersion.value);
    if (!isCurrent()) return;
    message.value = presentSuccess(`章节已重新编号，共调整 ${result.renumberedCount} 个章节`);
    await loadWorkspace();
  } catch (error) {
    if (!isCurrent()) return;
    const failure = presentErrorFromCaught(error, '章节重新编号失败');
    if (isChapterConflict(error)) await loadWorkspace();
    if (isCurrent()) errorMessage.value = failure;
  } finally {
    if (isCurrent()) renumbering.value = false;
  }
}

async function handleExportChapters() {
  exportingChapters.value = true;
  errorMessage.value = '';
  message.value = '';
  try {
    const blob = await apiClient.exportProjectChaptersTxt(projectId.value);
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    const date = new Date().toISOString().slice(0, 10);
    anchor.href = url;
    anchor.download = `chapters-${projectId.value}-${date}.txt`;
    anchor.click();
    URL.revokeObjectURL(url);
    message.value = presentSuccess('全部章节已导出为 txt 文件');
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '导出章节失败');
  } finally {
    exportingChapters.value = false;
  }
}

async function handleGenerateSummaries() {
  errorMessage.value = '';
  const started = tryStartAiTaskProgress(aiTaskProgress, {
    taskKey: 'chapter.summarize.batch',
    message: '正在批量生成章节摘要…',
    source: 'page',
    interruptible: false,
  });
  if (!started.ok) {
    errorMessage.value = presentError(formatAiActivityBusyMessage(started.current));
    return;
  }
  batchSummarizing.value = true;
  try {
    const created = await apiClient.createBatchSummaryJob(projectId.value);
    latestSummaryJob.value = created;
    applyAiTaskProgressEvent(aiTaskProgress, {
      traceId: created.id,
      taskKey: 'chapter.summarize.batch',
      stage: created.status,
      message: '正在批量生成章节摘要…',
      currentStep: created.processedChapters,
      totalSteps: created.totalChapters,
    });

    const finalJob =
      created.status === 'completed' || created.status === 'failed'
        ? created
        : await pollSummaryJob(created.id);

    await loadWorkspace();

    if (!finalJob) {
      completeAiTaskProgress(aiTaskProgress, '批量摘要任务已提交，请稍后刷新查看');
      message.value = presentInfo('批量摘要任务已提交，请稍后刷新查看结果');
      return;
    }

    if (finalJob.status === 'completed') {
      completeAiTaskProgress(
        aiTaskProgress,
        `批量摘要完成（${finalJob.processedChapters}/${finalJob.totalChapters}）`
      );
      message.value = presentSuccess(
        `批量摘要完成（${finalJob.processedChapters}/${finalJob.totalChapters}）`
      );
    } else if (finalJob.status === 'failed') {
      const failText = finalJob.errorMessage || '批量摘要生成失败';
      failAiTaskProgress(aiTaskProgress, failText);
      errorMessage.value = presentError(failText);
    }
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '触发批量摘要失败');
    failAiTaskProgress(aiTaskProgress, '触发批量摘要失败');
  } finally {
    batchSummarizing.value = false;
  }
}

watch(
  [projectId, draftScope],
  ([project, scope]) => {
    scopeRevision += 1;
    workspaceRead += 1;
    chapters.value = [];
    chapterDirectoryVersion.value = undefined;
    hasWorkspace.value = false;
    selectedChapterNo.value = null;
    savingChapterNo.value = null;
    submitting.value = false;
    renumbering.value = false;
    showChapterHistory.value = false;
    closeImportModal();
    closeImportNovelModal();
    if (project && scope) void loadWorkspace();
  },
  { immediate: true }
);

onMounted(() => {
  document.addEventListener('click', handleClickOutside);
});

onUnmounted(() => {
  scopeRevision += 1;
  workspaceRead += 1;
  document.removeEventListener('click', handleClickOutside);
  afterSaveSse.abort();
});
</script>

<template>
  <div class="chapters-page">
    <div class="page-header">
      <div class="page-heading">
        <div class="page-title-row">
          <h2 class="page-title">章节模块</h2>
          <span class="chapter-count-badge">{{ chapters.length }} 章</span>
        </div>
        <p class="page-subtitle">
          查看小说正文与摘要，补录历史章节，并按章生成语义摘要或关系事件。
        </p>
      </div>
      <div class="header-actions">
        <div class="summary-status-inline">
          <span class="summary-status-dot" :class="summaryJobDotClass"></span>
          <span class="summary-status-text">{{ jobStatusText(latestSummaryJob) }}</span>
          <span v-if="latestSummaryJob?.operationUsage" class="summary-status-text">
            调用 {{ latestSummaryJob.operationUsage.attempts }} 次； 输入
            {{ latestSummaryJob.operationUsage.input.tokens ?? '未知' }}（{{
              latestSummaryJob.operationUsage.input.covered
            }}/{{ latestSummaryJob.operationUsage.attempts }}）； 输出
            {{ latestSummaryJob.operationUsage.output.tokens ?? '未知' }}（{{
              latestSummaryJob.operationUsage.output.covered
            }}/{{ latestSummaryJob.operationUsage.attempts }}）； 缓存
            {{ latestSummaryJob.operationUsage.cache.tokens ?? '未知' }}（{{
              latestSummaryJob.operationUsage.cache.covered
            }}/{{ latestSummaryJob.operationUsage.attempts }}）
          </span>
        </div>
        <button
          class="secondary-button"
          :disabled="batchSummarizing"
          @click="handleGenerateSummaries"
        >
          {{ batchSummarizing ? '生成中...' : '批量摘要' }}
        </button>
        <div class="dropdown-container">
          <button
            ref="moreMenuRef"
            class="secondary-button icon-button"
            type="button"
            aria-label="更多操作"
            @click="toggleMoreMenu"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
              <circle cx="8" cy="3" r="1.5" />
              <circle cx="8" cy="8" r="1.5" />
              <circle cx="8" cy="13" r="1.5" />
            </svg>
          </button>
          <div v-if="showMoreMenu" class="dropdown-menu dropdown-menu-right">
            <button
              class="dropdown-item"
              type="button"
              :disabled="renumbering || chapters.length < 2"
              @click="handleRenumberChapters"
            >
              {{ renumbering ? '编号中...' : '重新编号' }}
            </button>
            <button
              class="dropdown-item"
              type="button"
              :disabled="exportingChapters || chapters.length === 0"
              @click="handleExportChapters"
            >
              {{ exportingChapters ? '导出中...' : '导出全部章节' }}
            </button>
            <button
              class="dropdown-item"
              type="button"
              :disabled="showImportNovelModal"
              @click="handleOpenImportNovel"
            >
              导入小说
            </button>
          </div>
        </div>
        <button
          class="primary-button"
          type="button"
          :disabled="!hasWorkspace"
          @click="openImportModal"
        >
          新增章节
        </button>
      </div>
    </div>

    <div v-if="showHint" class="warning-banner">
      <span class="warning-banner-text">
        生成章节草稿时依赖「结构化信息」做知识库标题匹配；若未解析，将无法注入知识库文档。
      </span>
      <button class="warning-banner-close" aria-label="关闭提示" @click="showHint = false">
        &times;
      </button>
    </div>

    <p v-if="errorMessage" class="message message-error">{{ errorMessage }}</p>
    <p v-if="message" class="message message-ok">{{ message }}</p>
    <AiTaskProgressPanel
      :progress="aiTaskProgress"
      show-trace-on-error
      @dismiss="dismissAiTaskProgress"
      @interrupt="interruptPageAiActivity"
    />

    <button v-if="selectedChapterNo !== null" type="button" @click="showChapterHistory = true">
      查看章节历史
    </button>
    <ChapterHistoryDialog
      v-if="showChapterHistory && selectedChapter"
      :project-id="projectId"
      :chapter-no="selectedChapter.chapterNo"
      :chapter-id="selectedChapter.chapterId"
      :current-title="selectedChapter.title"
      :current-content="selectedChapter.content"
      :current-hash="selectedChapter.contentHash"
      @close="showChapterHistory = false"
      @restored="updateCommittedChapter"
    />
    <ChapterList
      ref="chapterListRef"
      :draft-scope="draftScope"
      :chapters="chapters"
      :chapter-directory-version="chapterDirectoryVersion"
      :loading="loading"
      :personas="personas"
      :personas-loading="personasLoading"
      :personas-error="personasError"
      :updating-persona-chapter-no="updatingPersonaChapterNo"
      :selected-chapter-no="selectedChapterNo"
      :summarizing-chapter-no="summarizingChapterNo"
      :generating-relation-chapter-no="generatingRelationChapterNo"
      :saving-chapter-no="savingChapterNo"
      :parsing-structured-chapter-no="parsingStructuredChapterNo"
      :locking-chapter-no="lockingChapterNo"
      :summary-saving-chapter-no="summarySavingChapterNo"
      :summary-editing-chapter-no="summaryEditingChapterNo"
      :summary-form-error="summaryFormError"
      @retry-personas="loadPersonas"
      @select="selectedChapterNo = $event"
      @summarize="handleSummarizeChapter"
      @update-persona-states="handleUpdatePersonaStates"
      @generate-relation-events="handleGenerateChapterRelationEvents"
      @writing-optimize="handleOpenWritingOptimizeDialog"
      @scene-workbench="handleOpenWorkbenchDialog"
      @save="handleSaveChapter"
      @parse-structured="handleParseStructuredChapter"
      @delete="handleDeleteChapter"
      @toggle-lock="handleToggleChapterLock"
      @save-summary="handleSaveSummary"
    />

    <ChapterImportDialog
      v-if="showImportNovelModal"
      :project-id="projectId"
      @imported="handleImportNovelDone"
      @close="closeImportNovelModal"
    />

    <ChapterOptimizeDialog
      :visible="showWritingOptimizeModal"
      :project-id="projectId"
      :chapter="writingOptimizingChapter"
      @close="handleCloseWritingOptimizeDialog"
      @applied="handleChapterContentApplied"
    />

    <ChapterOptimizeWorkbenchDialog
      :visible="showWorkbenchModal"
      :project-id="projectId"
      :chapter="workbenchChapter"
      @close="handleCloseWorkbenchDialog"
      @applied="handleChapterContentApplied"
    />

    <div
      v-if="showImportModal"
      class="modal-overlay"
      role="presentation"
      @click.self="closeImportModal"
    >
      <section
        class="modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-modal-title"
      >
        <header class="modal-header">
          <div>
            <h3 id="import-modal-title" class="modal-title">新增章节</h3>
            <p class="modal-subtitle">补录历史章节后，可在左侧列表中查看正文与摘要。</p>
          </div>
          <button type="button" class="modal-close" aria-label="关闭弹窗" @click="closeImportModal">
            ×
          </button>
        </header>

        <p v-if="insertConflict" class="message message-error" role="alert">{{ insertConflict }}</p>
        <button
          v-if="insertConflict"
          class="secondary-button"
          type="button"
          :disabled="loading"
          @click="refreshInsertDirectory"
        >
          刷新目录并保留输入
        </button>
        <ChapterImportForm
          ref="importFormRef"
          embedded
          :submitting="submitting"
          :blocked="Boolean(insertConflict)"
          @submit="handleImportChapter"
        />
      </section>
    </div>
  </div>
</template>

<style scoped>
.chapters-page {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.page-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 1rem;
}

.page-heading {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
}

.page-title-row {
  display: flex;
  align-items: center;
  gap: 0.6rem;
}

.page-title {
  margin: 0;
  font-size: 1.25rem;
}

.chapter-count-badge {
  display: inline-flex;
  align-items: center;
  padding: 0.1rem 0.5rem;
  border-radius: 999px;
  font-size: 0.75rem;
  color: #4b5563;
  background: #f3f4f6;
  border: 1px solid #e5e7eb;
}

.page-subtitle {
  margin: 0;
  color: #6b7280;
  font-size: 0.85rem;
}

.header-actions {
  display: flex;
  gap: 0.5rem;
  align-items: center;
}

.summary-status-inline {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.3rem 0.5rem;
  border-radius: 6px;
  background: #f9fafb;
  border: 1px solid #e5e7eb;
  font-size: 0.78rem;
  color: #6b7280;
  white-space: nowrap;
}

.summary-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}

.summary-status-dot.dot-idle {
  background: #9ca3af;
}

.summary-status-dot.dot-processing {
  background: #f59e0b;
  animation: pulse 1.5s ease-in-out infinite;
}

.summary-status-dot.dot-completed {
  background: #10b981;
}

.summary-status-dot.dot-failed {
  background: #ef4444;
}

@keyframes pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.4;
  }
}

.summary-status-text {
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.warning-banner {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.45rem 0.65rem;
  border-radius: 6px;
  background: #fffbeb;
  border: 1px solid #fde68a;
  font-size: 0.82rem;
  line-height: 1.5;
  color: #92400e;
}

.warning-banner-text {
  flex: 1;
}

.warning-banner-close {
  flex-shrink: 0;
  border: none;
  background: transparent;
  color: #92400e;
  font-size: 1.1rem;
  cursor: pointer;
  padding: 0 0.2rem;
  line-height: 1;
  opacity: 0.6;
}

.warning-banner-close:hover {
  opacity: 1;
}

.message {
  margin: 0;
  padding: 0.5rem 0.65rem;
  border-radius: 6px;
  font-size: 0.85rem;
}

.message-error {
  background: #fef2f2;
  color: #991b1b;
}

.message-ok {
  background: #ecfdf3;
  color: #027a48;
}

.header-actions .primary-button,
.header-actions .secondary-button {
  border-radius: 6px;
  padding: 0.45rem 0.8rem;
  cursor: pointer;
  white-space: nowrap;
  font-size: 0.85rem;
}

.primary-button {
  background: var(--aq-primary);
  color: var(--aq-text-inverse);
  border: none;
  border-radius: 6px;
  padding: 0.45rem 0.8rem;
  cursor: pointer;
  white-space: nowrap;
  font-size: 0.85rem;
}

.secondary-button {
  background: var(--aq-surface);
  color: var(--aq-text);
  border: 1px solid var(--aq-border-strong);
  border-radius: 6px;
  padding: 0.45rem 0.8rem;
  cursor: pointer;
  white-space: nowrap;
  font-size: 0.85rem;
}

.primary-button:disabled,
.secondary-button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.icon-button {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0.45rem 0.6rem;
}

.dropdown-container {
  position: relative;
}

.dropdown-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  min-width: 160px;
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12);
  padding: 0.35rem;
  z-index: 100;
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
}

.dropdown-item {
  display: block;
  width: 100%;
  padding: 0.5rem 0.7rem;
  border: none;
  background: transparent;
  color: var(--aq-text);
  font-size: 0.85rem;
  text-align: left;
  cursor: pointer;
  border-radius: 6px;
  white-space: nowrap;
}

.dropdown-item:hover:not(:disabled) {
  background: #f3f4f6;
}

.dropdown-item:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 1100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(15, 23, 42, 0.45);
}

.modal-dialog {
  width: min(720px, 100%);
  max-height: calc(100vh - 3rem);
  overflow: auto;
  border-radius: 12px;
  background: #fff;
  padding: 1.25rem;
  box-shadow: 0 24px 48px rgba(15, 23, 42, 0.18);
}

.modal-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 1rem;
  margin-bottom: 1rem;
}

.modal-title {
  margin: 0;
  font-size: 1.1rem;
}

.modal-subtitle {
  margin: 0.35rem 0 0;
  color: #6b7280;
  font-size: 0.85rem;
}

.modal-close {
  border: none;
  background: transparent;
  color: #6b7280;
  font-size: 1.5rem;
  line-height: 1;
  cursor: pointer;
}

.modal-close:hover {
  color: var(--aq-text);
}
</style>
