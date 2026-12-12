<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router';
import {
  apiClient,
  type ChapterItem,
  type ProjectWritingStyleGuide,
  type WritingStyleGuideEntry,
  type WritingStyleGuideScope,
  type WritingStyleGuideSuggestion,
  type WritingStyleSampleSceneType,
} from '../../services/api';
import AppModal from '../common/AppModal.vue';
import SettingsCollapsiblePanel from './SettingsCollapsiblePanel.vue';
import { presentErrorFromCaught, presentSuccess } from '../../utils/pageFeedback';
import {
  WRITING_STYLE_GUIDE_CHARACTER_NAME_MAX_LENGTH,
  WRITING_STYLE_GUIDE_EXCEPTION_MAX_LENGTH,
  WRITING_STYLE_GUIDE_EXTRACT_MAX_CHAPTERS,
  WRITING_STYLE_GUIDE_MAX_ENTRIES,
  WRITING_STYLE_GUIDE_POV_MAX_LENGTH,
  WRITING_STYLE_GUIDE_SCENE_OPTIONS,
  WRITING_STYLE_GUIDE_SCOPE_OPTIONS,
  WRITING_STYLE_GUIDE_TEXT_MAX_LENGTH,
  buildReviewRuleFromEntry,
  createGuideEntryId,
  evidenceFreshness,
  findReviewRuleForEntry,
  mergeGuideDrafts,
  normalizeGuideScopeFields,
  scopeLabel,
  suggestionToDraft,
  toggleExtractChapter,
  validateGuideEntries,
  type GuideDraftSuggestion,
} from '../../utils/writingStyleGuide';

const props = defineProps<{
  projectId: string;
}>();

interface EntryFormState {
  id: string | null;
  text: string;
  scope: WritingStyleGuideScope;
  sceneType: WritingStyleSampleSceneType | '';
  pov: string;
  characterId: string;
  characterName: string;
  exception: string;
  source: 'extracted' | 'manual';
  evidence: WritingStyleGuideEntry['evidence'];
  createdAt: string | null;
}

const expanded = ref(false);
const loading = ref(false);
const saving = ref(false);
const extracting = ref(false);
const errorMessage = ref('');
const message = ref('');
const conflictMessage = ref('');
const extractionWarning = ref('');
const guideVersion = ref(0);
const entries = ref<WritingStyleGuideEntry[]>([]);
const dirty = ref(false);
const guideLoadFailed = ref(false);
const chapters = ref<ChapterItem[]>([]);
const chaptersLoadFailed = ref(false);
const selectedChapterNos = ref<number[]>([]);
const chapterModalOpen = ref(false);
const reviewModalOpen = ref(false);
const drafts = ref<GuideDraftSuggestion[]>([]);
const entryModalOpen = ref(false);
const entryForm = ref<EntryFormState>(emptyEntryForm());
const ruleModalOpen = ref(false);
const ruleForm = ref({ text: '', example: '', enabled: true });
const ruleEntry = ref<WritingStyleGuideEntry | null>(null);
const ruleSaving = ref(false);
let loadSeq = 0;
let disposed = false;

const savedChapters = computed(() =>
  chapters.value.filter((chapter) => chapter.content.trim().length > 0)
);
const chapterByNo = computed(
  () => new Map(savedChapters.value.map((chapter) => [chapter.chapterNo, chapter]))
);
const acceptedDraftCount = computed(() => drafts.value.filter((draft) => draft.accepted).length);
const atCapacity = computed(() => entries.value.length >= WRITING_STYLE_GUIDE_MAX_ENTRIES);
const overLimit = computed(() => entries.value.length > WRITING_STYLE_GUIDE_MAX_ENTRIES);
const modalTitle = computed(() => (entryForm.value.id ? '编辑指南条目' : '新增指南条目'));
const panelMeta = computed<Array<{ label: string; tone?: 'default' | 'success' | 'warning' }>>(
  () => [
    { label: `v${guideVersion.value}` },
    {
      label: `${entries.value.length} / ${WRITING_STYLE_GUIDE_MAX_ENTRIES} 条`,
      ...(overLimit.value ? { tone: 'warning' as const } : {}),
    },
    ...(dirty.value ? [{ label: '未保存', tone: 'warning' as const }] : []),
  ]
);
const reviewSubtitle = computed(() => {
  if (!drafts.value.length) {
    return '';
  }
  const additions = drafts.value.filter((draft) => draft.action === 'add').length;
  const similar = drafts.value.filter(
    (draft) => draft.action === 'merge' || draft.action === 'evidence'
  ).length;
  const replacements = drafts.value.length - additions - similar;
  return `本轮 ${additions} 条增补、${replacements} 条替换、${similar} 条相似建议。勾选后点「应用所选」进入草案，保存指南后生效。`;
});
const draftActionLabels = {
  add: '增补',
  replace: '替换',
  merge: '相似 · 合并写法',
  evidence: '相似 · 补充证据',
};

function emptyEntryForm(): EntryFormState {
  return {
    id: null,
    text: '',
    scope: 'book',
    sceneType: '',
    pov: '',
    characterId: '',
    characterName: '',
    exception: '',
    source: 'manual',
    evidence: undefined,
    createdAt: null,
  };
}

function resetMessages() {
  errorMessage.value = '';
  message.value = '';
}

function markDirty() {
  dirty.value = true;
}

function chapterUpdatedLabel(value: string | undefined) {
  if (!value) {
    return '—';
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN');
}

function evidenceNote(entry: WritingStyleGuideEntry): string {
  if (!entry.evidence) {
    return '';
  }
  if (chaptersLoadFailed.value) {
    return '章节列表加载失败，暂无法核对来源';
  }
  const freshness = evidenceFreshness(
    entry.evidence,
    chapterByNo.value.get(entry.evidence.chapterNo)
  );
  if (freshness === 'stale') {
    return '来源章已更新，此处显示提取时的历史引文';
  }
  if (freshness === 'missing') {
    return '来源章已删除，此处显示提取时的历史引文';
  }
  return '来源仍与保存版本一致';
}

async function loadGuide(): Promise<boolean> {
  const seq = ++loadSeq;
  errorMessage.value = '';
  try {
    const guide: ProjectWritingStyleGuide = await apiClient.getWritingStyleGuide(props.projectId);
    if (seq !== loadSeq) {
      return false;
    }
    entries.value = guide.entries.map((entry) => ({ ...entry }));
    guideVersion.value = guide.version;
    dirty.value = false;
    guideLoadFailed.value = false;
    return true;
  } catch (error) {
    if (seq === loadSeq) {
      expanded.value = true;
      guideLoadFailed.value = true;
      errorMessage.value = presentErrorFromCaught(error, '加载文风指南失败');
    }
    return false;
  }
}

async function retryLoadGuide() {
  loading.value = true;
  try {
    await loadGuide();
  } finally {
    loading.value = false;
  }
}

async function loadChapters() {
  try {
    const workspace = await apiClient.getWorkspace(props.projectId);
    chapters.value = workspace.knowledge.chapters.map((chapter) => ({ ...chapter }));
    chaptersLoadFailed.value = false;
  } catch (error) {
    chaptersLoadFailed.value = true;
    expanded.value = true;
    errorMessage.value = presentErrorFromCaught(error, '加载章节列表失败');
  }
}

async function loadAll() {
  loading.value = true;
  resetMessages();
  conflictMessage.value = '';
  try {
    await Promise.all([loadGuide(), loadChapters()]);
  } finally {
    loading.value = false;
  }
}

function openCreateEntry() {
  if (guideLoadFailed.value) {
    errorMessage.value = '文风指南尚未加载成功，请先重新加载';
    return;
  }
  if (atCapacity.value) {
    errorMessage.value = `文风指南最多 ${WRITING_STYLE_GUIDE_MAX_ENTRIES} 条`;
    return;
  }
  resetMessages();
  entryForm.value = emptyEntryForm();
  entryModalOpen.value = true;
}

function openEditEntry(entry: WritingStyleGuideEntry) {
  resetMessages();
  entryForm.value = {
    id: entry.id,
    text: entry.text,
    scope: entry.scope,
    sceneType: entry.sceneType ?? '',
    pov: entry.pov ?? '',
    characterId: entry.characterId ?? '',
    characterName: entry.characterName ?? '',
    exception: entry.exception ?? '',
    source: entry.source,
    evidence: entry.evidence ? { ...entry.evidence } : undefined,
    createdAt: entry.createdAt,
  };
  entryModalOpen.value = true;
}

function closeEntryModal() {
  entryModalOpen.value = false;
}

function submitEntryForm() {
  const form = entryForm.value;
  const existing = entries.value.find((entry) => entry.id === form.id);
  const now = new Date().toISOString();
  const normalized = normalizeGuideScopeFields({
    scope: form.scope,
    sceneType: form.sceneType || undefined,
    pov: form.pov,
    characterId: form.characterId,
    characterName: form.characterName,
  });
  const nextEntry: WritingStyleGuideEntry = {
    id: form.id ?? createGuideEntryId(),
    text: form.text.trim(),
    ...normalized,
    ...(form.exception.trim() ? { exception: form.exception.trim() } : {}),
    source: form.source,
    ...(form.evidence ? { evidence: { ...form.evidence } } : {}),
    ...(existing?.additionalEvidence ? { additionalEvidence: existing.additionalEvidence } : {}),
    createdAt: form.createdAt ?? now,
    updatedAt: now,
  };
  const validation = validateGuideEntries([nextEntry]);
  if (validation) {
    errorMessage.value = validation;
    return;
  }
  if (form.id) {
    entries.value = entries.value.map((entry) => (entry.id === form.id ? nextEntry : entry));
  } else {
    entries.value = [...entries.value, nextEntry];
  }
  markDirty();
  closeEntryModal();
}

function removeEntry(entry: WritingStyleGuideEntry) {
  if (!window.confirm('确定从当前指南删除这条写法吗？保存后才会生效。')) {
    return;
  }
  entries.value = entries.value.filter((item) => item.id !== entry.id);
  markDirty();
}

async function openChapterModal() {
  resetMessages();
  extractionWarning.value = '';
  if (guideLoadFailed.value) {
    errorMessage.value = '文风指南尚未加载成功，请先重新加载';
    return;
  }
  await loadChapters();
  selectedChapterNos.value = selectedChapterNos.value.filter((chapterNo) =>
    chapterByNo.value.has(chapterNo)
  );
  chapterModalOpen.value = true;
}

function toggleChapter(chapterNo: number) {
  selectedChapterNos.value = toggleExtractChapter(selectedChapterNos.value, chapterNo);
}

async function startExtract() {
  if (dirty.value) {
    errorMessage.value = '当前指南有未保存修改，请先保存后再提取，避免覆盖草稿';
    return;
  }
  if (!selectedChapterNos.value.length) {
    errorMessage.value = '请选择一到三章已保存正文';
    return;
  }
  extracting.value = true;
  resetMessages();
  extractionWarning.value = '';
  try {
    const chapterVersions = selectedChapterNos.value
      .map((chapterNo) => chapterByNo.value.get(chapterNo))
      .filter((chapter): chapter is ChapterItem => Boolean(chapter))
      .map((chapter) => ({
        chapterNo: chapter.chapterNo,
        ...(chapter.contentHash ? { contentHash: chapter.contentHash } : {}),
        updatedAt: chapter.updatedAt,
      }));
    const result = await apiClient.extractWritingStyleGuide(
      props.projectId,
      [...selectedChapterNos.value],
      chapterVersions
    );
    if (result.guideVersion !== guideVersion.value) {
      conflictMessage.value = '文风指南已更新，请载入最新版本后再提取。';
      chapterModalOpen.value = false;
      return;
    }
    drafts.value = result.suggestions.map((suggestion: WritingStyleGuideSuggestion) => {
      const draft = suggestionToDraft(suggestion);
      // 合并建议未给出例外时沿用原条目，避免合并后静默丢掉例外说明。
      if (draft.action === 'merge' && draft.baseEntryId && !draft.exception) {
        const base = entries.value.find((entry) => entry.id === draft.baseEntryId);
        if (base?.exception) {
          draft.exception = base.exception;
        }
      }
      return draft;
    });
    chapterModalOpen.value = false;
    if (drafts.value.length === 0) {
      message.value = result.unverified.length
        ? `本轮没有可确认的新建议，另有 ${result.unverified.length} 条未通过核实`
        : '本轮没有可确认的新建议，当前指南保持不变';
      return;
    }
    if (result.unverified.length > 0) {
      extractionWarning.value = `另有 ${result.unverified.length} 条建议无法在所选章节中核实，未进入草案`;
    }
    reviewModalOpen.value = true;
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '提取文风指南失败');
  } finally {
    extracting.value = false;
  }
}

function closeReviewModal(force = false) {
  if (
    !force &&
    acceptedDraftCount.value > 0 &&
    !window.confirm('还有已勾选但未应用的提取建议，确定取消本轮提取吗？')
  ) {
    return;
  }
  reviewModalOpen.value = false;
  drafts.value = [];
  extractionWarning.value = '';
}

function applyDrafts() {
  if (!acceptedDraftCount.value) {
    errorMessage.value = '请至少勾选一条建议，或取消本轮提取';
    return;
  }
  const accepted = drafts.value.filter((draft) => draft.accepted);
  const staleScope = accepted.some((draft) => {
    if (draft.action !== 'merge' && draft.action !== 'evidence') return false;
    const current = baseEntryOf(draft);
    return (
      !current ||
      JSON.stringify(normalizeGuideScopeFields(current)) !==
        JSON.stringify(normalizeGuideScopeFields(draft))
    );
  });
  if (staleScope) {
    errorMessage.value = '已有条目的适用范围已变化，请保存指南后重新提取。';
    return;
  }
  const conflicts = accepted.some(
    (draft) =>
      draft.baseEntryId &&
      accepted.some(
        (other) =>
          other !== draft &&
          other.baseEntryId === draft.baseEntryId &&
          (draft.action === 'replace' || (draft.action === 'merge' && other.action === 'merge'))
      )
  );
  if (conflicts) {
    errorMessage.value = '同一现有条目只能选一种合并写法；替换时请单独采纳。';
    return;
  }
  const merged = mergeGuideDrafts(entries.value, drafts.value);
  const validation = validateGuideEntries(merged);
  if (validation) {
    errorMessage.value = validation;
    return;
  }
  const replacedIds = new Set(
    accepted
      .filter((draft) => draft.action === 'replace' && draft.baseEntryId)
      .map((draft) => draft.baseEntryId as string)
  );
  const replaceCollision = merged.some(
    (entry, index) =>
      replacedIds.has(entry.id) &&
      merged.some(
        (other, otherIndex) =>
          otherIndex !== index && guideContentKey(entry) === guideContentKey(other)
      )
  );
  entries.value = merged;
  markDirty();
  closeReviewModal(true);
  message.value = replaceCollision
    ? '已把所选建议加入草案：替换后的写法与已有条目相同，已保留两条以维持验收规则关联，可手动修改区分后再保存'
    : '已把所选建议加入草案，保存指南后生效';
}

function guideContentKey(entry: WritingStyleGuideEntry): string {
  return [
    entry.text.trim(),
    entry.exception?.trim() ?? '',
    JSON.stringify(normalizeGuideScopeFields(entry)),
  ].join('|');
}

function baseEntryOf(draft: GuideDraftSuggestion): WritingStyleGuideEntry | undefined {
  return draft.baseEntryId
    ? entries.value.find((entry) => entry.id === draft.baseEntryId)
    : undefined;
}

function scopeOfDraft(draft: GuideDraftSuggestion) {
  return scopeLabel(draft);
}

async function saveGuide() {
  const validation = validateGuideEntries(entries.value);
  if (validation) {
    errorMessage.value = validation;
    return;
  }
  saving.value = true;
  resetMessages();
  conflictMessage.value = '';
  try {
    const saved = await apiClient.saveWritingStyleGuide(props.projectId, {
      baseVersion: guideVersion.value,
      entries: entries.value,
    });
    entries.value = saved.entries.map((entry) => ({ ...entry }));
    guideVersion.value = saved.version;
    dirty.value = false;
    message.value = presentSuccess('文风指南已保存，后续改写任务将使用该版本');
  } catch (error) {
    if (isGuideConflict(error)) {
      conflictMessage.value =
        '文风指南已在其他操作中更新。当前修改尚未保存，请重新载入最新版本，核对后再确认。';
    } else {
      errorMessage.value = presentErrorFromCaught(error, '保存文风指南失败');
    }
  } finally {
    saving.value = false;
  }
}

function isGuideConflict(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'response' in error &&
    (error as { response?: { status?: number } }).response?.status === 409
  );
}

async function reloadAfterConflict() {
  if (!window.confirm('重新载入会丢弃当前未保存的修改。确认载入最新指南吗？')) {
    return;
  }
  conflictMessage.value = '';
  if (await loadGuide()) {
    message.value = '已载入最新指南，请重新核对';
  }
}

async function openRuleModal(entry: WritingStyleGuideEntry) {
  resetMessages();
  if (dirty.value) {
    errorMessage.value = '请先保存文风指南，再加入验收规则';
    return;
  }
  ruleEntry.value = entry;
  const projectId = props.projectId;
  try {
    const settings = await apiClient.getSettings(projectId);
    if (disposed || props.projectId !== projectId) return;
    const existing = findReviewRuleForEntry(settings.chapterReviewRules, entry.id);
    if (existing) {
      message.value = '该偏好已加入验收规则，请在下方「AI 验收规则」中查看或编辑';
      focusReviewRules(projectId, existing);
      return;
    }
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '读取验收规则失败');
    return;
  }
  const preset = buildReviewRuleFromEntry(entry);
  ruleForm.value = { text: preset.text, example: '', enabled: true };
  ruleModalOpen.value = true;
}

async function saveRule() {
  const entry = ruleEntry.value;
  if (!entry) {
    return;
  }
  if (!ruleForm.value.text.trim()) {
    errorMessage.value = '验收规则正文不能为空';
    return;
  }
  const projectId = props.projectId;
  ruleSaving.value = true;
  resetMessages();
  try {
    const preset = buildReviewRuleFromEntry(entry);
    const savedRule = {
      id: preset.id,
      text: ruleForm.value.text.trim(),
      ...(ruleForm.value.example.trim() ? { example: ruleForm.value.example.trim() } : {}),
      enabled: ruleForm.value.enabled,
    };
    const settings = await apiClient.updateSettings(projectId, {
      chapterReviewRulesAppend: savedRule,
    });
    if (disposed || props.projectId !== projectId) return;
    const applied =
      settings.chapterReviewRules.find((rule) => rule.id === savedRule.id) ?? savedRule;
    ruleModalOpen.value = false;
    const existedBefore =
      applied.text !== savedRule.text || (applied.example ?? '') !== (savedRule.example ?? '');
    message.value = existedBefore
      ? '该偏好已存在验收规则，已为你定位到该规则'
      : presentSuccess('已加入项目验收规则，可在下方规则中继续编辑');
    focusReviewRules(projectId, applied);
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '加入验收规则失败');
  } finally {
    ruleSaving.value = false;
  }
}

function focusReviewRules(
  projectId: string,
  rule: { id: string; text: string; example?: string; enabled?: boolean }
) {
  window.dispatchEvent(
    new CustomEvent('chapter-review-rules:focus', {
      detail: { projectId, ruleId: rule.id, rule },
    })
  );
}

function hasUnsavedWork(): boolean {
  return dirty.value || drafts.value.length > 0 || entryModalOpen.value;
}

function handleBeforeUnload(event: BeforeUnloadEvent) {
  if (!hasUnsavedWork()) {
    return;
  }
  event.preventDefault();
  event.returnValue = '';
}

onBeforeRouteLeave(() => {
  if (!hasUnsavedWork()) {
    return true;
  }
  return window.confirm('文风指南有未保存修改或未应用的提取草案，确定离开当前页面吗？');
});

// 同一设置路由切换项目时不会触发离开守卫，需在更新前拦截并保留草稿。
onBeforeRouteUpdate((to, from) => {
  if (to.params.id === from.params.id || !hasUnsavedWork()) {
    return true;
  }
  return window.confirm(
    '文风指南有未保存修改或未应用的提取草案，切换项目会丢弃这些修改，确定切换吗？'
  );
});

watch(
  () => props.projectId,
  () => {
    expanded.value = false;
    chapters.value = [];
    chaptersLoadFailed.value = false;
    if (props.projectId) {
      void loadAll();
    }
  }
);

onMounted(() => {
  window.addEventListener('beforeunload', handleBeforeUnload);
  if (props.projectId) {
    void loadAll();
  }
});

onUnmounted(() => {
  disposed = true;
  window.removeEventListener('beforeunload', handleBeforeUnload);
});
</script>

<template>
  <SettingsCollapsiblePanel
    v-model:open="expanded"
    panel-id="writing-style-guide"
    title="项目文风指南"
    description="从已保存章节提取可核实的写法，逐条确认后用于所有正文与章节大纲生成。"
    :meta="panelMeta"
  >
    <template #actions>
      <button
        class="secondary-button"
        type="button"
        :disabled="loading || extracting || guideLoadFailed"
        @click="openChapterModal"
      >
        从章节提取
      </button>
      <button
        class="primary-button"
        type="button"
        :disabled="saving || !dirty || guideLoadFailed"
        @click="saveGuide"
      >
        {{ saving ? '保存中...' : dirty ? '保存指南' : '已保存' }}
      </button>
    </template>

    <p v-if="errorMessage" class="message message-error">{{ errorMessage }}</p>
    <p v-if="message" class="message message-ok">{{ message }}</p>
    <div v-if="conflictMessage" class="message message-warning">
      <span>{{ conflictMessage }}</span>
      <button class="action-button" type="button" @click="reloadAfterConflict">载入最新指南</button>
    </div>

    <p v-if="loading" class="message">正在加载文风指南...</p>
    <div v-else-if="guideLoadFailed" class="message message-warning">
      <span>文风指南未加载成功，为避免覆盖已有内容，编辑功能已暂停。</span>
      <button class="action-button" type="button" @click="retryLoadGuide">重新加载</button>
    </div>
    <template v-else>
      <p class="panel-note">
        已确认条目会注入所有正文与章节大纲生成任务（新章草稿、大纲、改写、精修等），适用范围仅作标注；
        最多注入 20 条，不设总字数上限，建议每条写得简短具体。
      </p>
      <div class="panel-row">
        <span class="panel-count">
          共 {{ entries.length }} / {{ WRITING_STYLE_GUIDE_MAX_ENTRIES }} 条
        </span>
        <button
          class="action-button"
          type="button"
          :disabled="atCapacity || guideLoadFailed"
          @click="openCreateEntry"
        >
          新增条目
        </button>
      </div>
      <p v-if="overLimit" class="message message-warning">
        当前有 {{ entries.length }} 条，超过 {{ WRITING_STYLE_GUIDE_MAX_ENTRIES }} 条上限。
        全部旧条目已保留展示，请删除或合并到
        {{ WRITING_STYLE_GUIDE_MAX_ENTRIES }} 条以内后再保存新版本。
      </p>
      <p v-if="dirty" class="field-hint">有未保存修改：保存指南后才能加入验收规则。</p>

      <p v-if="entries.length === 0" class="empty-state">
        暂无已确认的文风指南。可从章节提取，或直接新增一条作者偏好。
      </p>

      <div v-else class="table-wrap">
        <table class="data-table guide-table">
          <thead>
            <tr>
              <th scope="col">适用范围</th>
              <th scope="col">写法与证据</th>
              <th scope="col">来源</th>
              <th scope="col" class="actions-col">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="entry in entries" :key="entry.id">
              <td class="scope-cell">
                <span class="scope-badge" :class="`scope-badge--${entry.scope}`">
                  {{ scopeLabel(entry) }}
                </span>
              </td>
              <td class="text-cell">
                <p class="guide-text">{{ entry.text }}</p>
                <p v-if="entry.exception" class="guide-exception">例外：{{ entry.exception }}</p>
                <div v-if="entry.evidence" class="evidence-card">
                  <p class="evidence-quote">「{{ entry.evidence.quote }}」</p>
                  <p class="evidence-meta">
                    第 {{ entry.evidence.chapterNo }} 章 · {{ entry.evidence.chapterTitle }} ·
                    {{ evidenceNote(entry) }}
                  </p>
                </div>
                <div
                  v-for="item in entry.additionalEvidence"
                  :key="`${item.chapterNo}-${item.contentHash}-${item.startOffset}-${item.endOffset}`"
                  class="evidence-card"
                >
                  <p class="evidence-quote">「{{ item.quote }}」</p>
                  <p class="evidence-meta">
                    第 {{ item.chapterNo }} 章 · {{ item.chapterTitle }} · 补充证据
                  </p>
                </div>
              </td>
              <td>
                <span class="source-badge">
                  {{ entry.source === 'extracted' ? 'AI 提取' : '作者提供' }}
                </span>
              </td>
              <td class="actions-col">
                <div class="row-actions">
                  <button
                    class="action-button"
                    type="button"
                    :disabled="dirty"
                    :title="dirty ? '请先保存指南后再加入验收规则' : undefined"
                    @click="openRuleModal(entry)"
                  >
                    加入验收规则
                  </button>
                  <button class="action-button" type="button" @click="openEditEntry(entry)">
                    编辑
                  </button>
                  <button
                    class="action-button action-danger"
                    type="button"
                    @click="removeEntry(entry)"
                  >
                    删除
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>

    <AppModal
      :open="chapterModalOpen"
      title="从已保存章节提取"
      subtitle="选择一至三章已保存正文作为本轮取样边界；未保存或超出预算的章节不会参与提取。"
      title-id="writing-style-guide-extract-title"
      width="min(860px, 100%)"
      @close="chapterModalOpen = false"
    >
      <p class="field-hint">
        已选 {{ selectedChapterNos.length }} / {{ WRITING_STYLE_GUIDE_EXTRACT_MAX_CHAPTERS }} 章
      </p>
      <p v-if="savedChapters.length === 0" class="empty-state">当前项目还没有已保存正文的章节。</p>
      <ul v-else class="chapter-list">
        <li v-for="chapter in savedChapters" :key="chapter.chapterNo">
          <label class="chapter-option">
            <input
              type="checkbox"
              :checked="selectedChapterNos.includes(chapter.chapterNo)"
              :disabled="
                !selectedChapterNos.includes(chapter.chapterNo) &&
                selectedChapterNos.length >= WRITING_STYLE_GUIDE_EXTRACT_MAX_CHAPTERS
              "
              @change="toggleChapter(chapter.chapterNo)"
            />
            <span>
              第 {{ chapter.chapterNo }} 章 · {{ chapter.title || '未命名' }}
              <span class="field-hint">
                · {{ chapter.content.trim().length }} 字 · 更新于
                {{ chapterUpdatedLabel(chapter.updatedAt) }}
              </span>
            </span>
          </label>
        </li>
      </ul>

      <template #footer>
        <button
          class="secondary-button"
          type="button"
          :disabled="extracting"
          @click="chapterModalOpen = false"
        >
          取消
        </button>
        <button
          class="primary-button"
          type="button"
          :disabled="extracting || selectedChapterNos.length === 0"
          @click="startExtract"
        >
          {{ extracting ? '提取中...' : '开始提取' }}
        </button>
      </template>
    </AppModal>

    <AppModal
      :open="reviewModalOpen"
      title="核对提取建议"
      :subtitle="reviewSubtitle"
      title-id="writing-style-guide-review-title"
      width="min(960px, 100%)"
      @close="closeReviewModal()"
    >
      <p v-if="errorMessage" class="message message-error">{{ errorMessage }}</p>
      <p v-if="extractionWarning" class="message message-warning">{{ extractionWarning }}</p>
      <div class="draft-list">
        <article v-for="draft in drafts" :key="draft.suggestionId" class="draft-card">
          <header class="draft-header">
            <label class="draft-accept">
              <input v-model="draft.accepted" type="checkbox" />
              采纳
            </label>
            <span class="draft-badge">{{ draftActionLabels[draft.action] }}</span>
            <span class="field-hint">置信度：{{ draft.confidence === 'high' ? '高' : '低' }}</span>
          </header>

          <label v-if="draft.action === 'merge' || draft.action === 'evidence'" class="field-label">
            处理方式
            <select v-model="draft.action" class="field-input">
              <option value="merge">合并写法并保留新旧证据</option>
              <option value="evidence">仅补充证据，沿用已有写法</option>
            </select>
          </label>

          <div :class="{ 'draft-comparison': baseEntryOf(draft) && draft.action !== 'evidence' }">
            <div v-if="baseEntryOf(draft)" class="draft-current">
              <strong>已有写法 · {{ scopeLabel(baseEntryOf(draft)!) }}</strong>
              <p>{{ baseEntryOf(draft)!.text }}</p>
              <p v-if="baseEntryOf(draft)!.exception">例外：{{ baseEntryOf(draft)!.exception }}</p>
              <p v-if="baseEntryOf(draft)!.evidence" class="evidence-quote">
                「{{ baseEntryOf(draft)!.evidence!.quote }}」
              </p>
              <p class="field-hint">
                已有
                {{ 1 + (baseEntryOf(draft)!.additionalEvidence?.length ?? 0) }}
                条证据，确认后与新证据一并保留。
              </p>
            </div>
            <label v-if="draft.action !== 'evidence'" class="field-label">
              {{ draft.action === 'merge' ? '合并后的写法' : '建议写法' }}
              <textarea
                v-model="draft.text"
                class="field-textarea"
                rows="3"
                :maxlength="WRITING_STYLE_GUIDE_TEXT_MAX_LENGTH"
              />
            </label>
          </div>

          <div v-if="draft.action !== 'evidence'" class="form-grid">
            <label v-if="draft.action !== 'merge'" class="field-label">
              适用范围
              <select v-model="draft.scope" class="field-input">
                <option
                  v-for="option in WRITING_STYLE_GUIDE_SCOPE_OPTIONS"
                  :key="option.value"
                  :value="option.value"
                >
                  {{ option.label }}
                </option>
              </select>
            </label>
            <label v-if="draft.action !== 'merge' && draft.scope === 'scene'" class="field-label">
              场景类型
              <select v-model="draft.sceneType" class="field-input">
                <option value="">请选择</option>
                <option
                  v-for="option in WRITING_STYLE_GUIDE_SCENE_OPTIONS"
                  :key="option.value"
                  :value="option.value"
                >
                  {{ option.label }}
                </option>
              </select>
            </label>
            <label v-if="draft.action !== 'merge' && draft.scope === 'pov'" class="field-label">
              叙述视角
              <input
                v-model="draft.pov"
                class="field-input"
                :maxlength="WRITING_STYLE_GUIDE_POV_MAX_LENGTH"
              />
            </label>
            <label
              v-if="draft.action !== 'merge' && draft.scope === 'character'"
              class="field-label"
            >
              绑定角色
              <input
                v-model="draft.characterName"
                class="field-input"
                :maxlength="WRITING_STYLE_GUIDE_CHARACTER_NAME_MAX_LENGTH"
              />
            </label>
            <label class="field-label">
              例外（可选）
              <input
                v-model="draft.exception"
                class="field-input"
                :maxlength="WRITING_STYLE_GUIDE_EXCEPTION_MAX_LENGTH"
              />
            </label>
          </div>

          <div v-if="draft.evidence" class="evidence-block">
            <p class="evidence-quote">「{{ draft.evidence?.quote }}」</p>
            <p class="evidence-meta">
              第 {{ draft.evidence?.chapterNo ?? 0 }} 章 · {{ draft.evidence?.chapterTitle }} ·
              {{ scopeOfDraft(draft) }} · {{ evidenceNote(draft) }}
            </p>
            <p class="field-hint">观察：{{ draft.evidence?.observation || '模型未补充' }}</p>
            <p class="field-hint">理由：{{ draft.reason }}</p>
          </div>
        </article>
      </div>

      <template #footer>
        <button class="secondary-button" type="button" @click="closeReviewModal()">
          取消本轮提取
        </button>
        <button
          class="primary-button"
          type="button"
          :disabled="acceptedDraftCount === 0"
          @click="applyDrafts"
        >
          应用所选（{{ acceptedDraftCount }}）
        </button>
      </template>
    </AppModal>

    <AppModal
      :open="entryModalOpen"
      :title="modalTitle"
      subtitle="手写条目标记为作者提供；提取条目保留原引文与来源快照。"
      title-id="writing-style-guide-entry-title"
      width="min(760px, 100%)"
      @close="closeEntryModal"
    >
      <p v-if="errorMessage" class="message message-error">{{ errorMessage }}</p>
      <form class="entry-form" @submit.prevent="submitEntryForm">
        <label class="field-label">
          写法
          <textarea
            v-model="entryForm.text"
            class="field-textarea"
            rows="4"
            :maxlength="WRITING_STYLE_GUIDE_TEXT_MAX_LENGTH"
          />
        </label>
        <div class="form-grid">
          <label class="field-label">
            适用范围
            <select v-model="entryForm.scope" class="field-input">
              <option
                v-for="option in WRITING_STYLE_GUIDE_SCOPE_OPTIONS"
                :key="option.value"
                :value="option.value"
              >
                {{ option.label }}
              </option>
            </select>
          </label>
          <label v-if="entryForm.scope === 'scene'" class="field-label">
            场景类型
            <select v-model="entryForm.sceneType" class="field-input">
              <option value="">请选择</option>
              <option
                v-for="option in WRITING_STYLE_GUIDE_SCENE_OPTIONS"
                :key="option.value"
                :value="option.value"
              >
                {{ option.label }}
              </option>
            </select>
          </label>
          <label v-if="entryForm.scope === 'pov'" class="field-label">
            叙述视角
            <input
              v-model="entryForm.pov"
              class="field-input"
              :maxlength="WRITING_STYLE_GUIDE_POV_MAX_LENGTH"
            />
          </label>
          <label v-if="entryForm.scope === 'character'" class="field-label">
            绑定角色
            <input
              v-model="entryForm.characterName"
              class="field-input"
              :maxlength="WRITING_STYLE_GUIDE_CHARACTER_NAME_MAX_LENGTH"
            />
          </label>
        </div>
        <label class="field-label">
          例外（可选）
          <input
            v-model="entryForm.exception"
            class="field-input"
            :maxlength="WRITING_STYLE_GUIDE_EXCEPTION_MAX_LENGTH"
          />
        </label>
        <p v-if="entryForm.evidence" class="field-hint">
          来源：第 {{ entryForm.evidence.chapterNo }} 章 · {{ entryForm.evidence.chapterTitle }}「{{
            entryForm.evidence.quote
          }}」
        </p>
      </form>

      <template #footer>
        <button class="secondary-button" type="button" @click="closeEntryModal">取消</button>
        <button class="primary-button" type="button" @click="submitEntryForm">加入草案</button>
      </template>
    </AppModal>

    <AppModal
      :open="ruleModalOpen"
      title="加入验收规则"
      subtitle="核对规则文本与例外后明确保存；保存后可在项目验收规则中独立调整，后续修改指南不会自动改动它。"
      title-id="writing-style-guide-rule-title"
      width="min(720px, 100%)"
      @close="ruleModalOpen = false"
    >
      <p v-if="errorMessage" class="message message-error">{{ errorMessage }}</p>
      <label class="field-label">
        规则正文
        <textarea v-model="ruleForm.text" class="field-textarea" rows="4" />
      </label>
      <label class="field-label">
        示例（可选）
        <textarea v-model="ruleForm.example" class="field-textarea" rows="3" />
      </label>
      <label class="rule-enabled">
        <input v-model="ruleForm.enabled" type="checkbox" />
        保存后立即启用
      </label>

      <template #footer>
        <button
          class="secondary-button"
          type="button"
          :disabled="ruleSaving"
          @click="ruleModalOpen = false"
        >
          取消
        </button>
        <button class="primary-button" type="button" :disabled="ruleSaving" @click="saveRule">
          {{ ruleSaving ? '保存中...' : '保存验收规则' }}
        </button>
      </template>
    </AppModal>
  </SettingsCollapsiblePanel>
</template>

<style scoped>
.panel-note {
  margin: 0;
  padding: 0.65rem 0.8rem;
  border-left: 3px solid var(--aq-primary-muted);
  border-radius: var(--aq-radius-xs);
  background: var(--aq-bg-subtle);
  color: var(--aq-text-secondary);
  font-size: 0.83rem;
  line-height: 1.55;
}

.panel-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}

.panel-count {
  font-size: 0.85rem;
  color: var(--aq-text-secondary);
}

.message {
  margin: 0;
  font-size: 0.85rem;
  color: var(--aq-text-secondary);
}

.message-error {
  padding: 0.5rem 0.65rem;
  border-radius: var(--aq-radius-xs);
  background: var(--aq-danger-soft);
  color: #b91c1c;
}

.message-warning {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.75rem;
  padding: 0.5rem 0.65rem;
  border-radius: var(--aq-radius-xs);
  background: var(--aq-warning-soft);
  color: #b45309;
}

.message-ok {
  color: #047857;
}

.empty-state {
  margin: 0;
  padding: 1.75rem 1rem;
  color: var(--aq-text-muted);
  font-size: 0.9rem;
}

.table-wrap {
  overflow-x: auto;
}

.guide-table {
  width: 100%;
  min-width: 680px;
  border-collapse: collapse;
  font-size: 0.88rem;
}

.guide-table th {
  padding: 0.5rem 0.6rem;
  border-bottom: 1px solid var(--aq-border);
  color: var(--aq-text-muted);
  font-size: 0.78rem;
  font-weight: 600;
  letter-spacing: 0.02em;
  text-align: left;
}

.guide-table td {
  padding: 0.8rem 0.6rem;
  border-bottom: 1px solid var(--aq-border);
  text-align: left;
  vertical-align: top;
}

.guide-table tbody tr:last-child td {
  border-bottom: none;
}

.guide-table tbody tr:hover {
  background: var(--aq-surface-muted);
}

.scope-cell {
  width: 132px;
}

.text-cell {
  min-width: 260px;
  max-width: 520px;
}

.scope-badge {
  display: inline-flex;
  align-items: center;
  border: 1px solid transparent;
  border-radius: 999px;
  padding: 0.1rem 0.55rem;
  font-size: 0.78rem;
  line-height: 1.5;
  white-space: nowrap;
}

.scope-badge--book {
  border-color: var(--aq-primary-muted);
  background: var(--aq-primary-soft);
  color: var(--aq-primary-hover);
}

.scope-badge--scene {
  border-color: #fed7aa;
  background: var(--aq-accent-soft);
  color: #b45309;
}

.scope-badge--pov {
  border-color: #c7d2fe;
  background: #eef2ff;
  color: #4338ca;
}

.scope-badge--character {
  border-color: #fbcfe8;
  background: #fdf2f8;
  color: #be185d;
}

.guide-text {
  margin: 0;
  color: var(--aq-text);
  line-height: 1.65;
}

.guide-exception {
  margin: 0.35rem 0 0;
  color: var(--aq-warning);
  font-size: 0.82rem;
}

.evidence-card {
  margin-top: 0.5rem;
  padding: 0.5rem 0.7rem;
  border-left: 3px solid var(--aq-border-strong);
  border-radius: var(--aq-radius-xs);
  background: var(--aq-surface-muted);
}

.evidence-quote {
  margin: 0;
  color: var(--aq-text-secondary);
  font-size: 0.82rem;
  line-height: 1.6;
}

.evidence-meta {
  margin: 0.2rem 0 0;
  color: var(--aq-text-muted);
  font-size: 0.78rem;
}

.source-badge {
  color: var(--aq-text-muted);
  font-size: 0.8rem;
  white-space: nowrap;
}

.actions-col {
  width: 1%;
  text-align: right;
  white-space: nowrap;
}

.row-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 0.35rem;
}

.chapter-list {
  list-style: none;
  margin: 0.5rem 0 0;
  padding: 0;
  max-height: 360px;
  overflow-y: auto;
}

.chapter-option {
  display: flex;
  gap: 0.5rem;
  align-items: flex-start;
  padding: 0.45rem 0.2rem;
  border-bottom: 1px solid var(--aq-border);
  font-size: 0.9rem;
}

.draft-list {
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
  max-height: 60vh;
  overflow-y: auto;
}

.draft-card {
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius-sm);
  padding: 0.85rem 0.9rem;
  background: var(--aq-surface-muted);
}

.draft-header {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  margin-bottom: 0.5rem;
}

.draft-accept {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  font-weight: 600;
  color: var(--aq-text);
}

.draft-badge {
  border-radius: 999px;
  background: #eef2ff;
  color: #4338ca;
  padding: 0.1rem 0.5rem;
  font-size: 0.75rem;
}

.draft-comparison {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
  gap: 12px;
}

.draft-current {
  margin: 0 0 0.5rem;
  padding: 0.4rem 0.55rem;
  border-radius: var(--aq-radius-xs);
  background: var(--aq-accent-soft);
  color: #9a3412;
  font-size: 0.82rem;
}

.evidence-block {
  margin-top: 0.5rem;
  padding: 0.5rem 0.6rem;
  border-radius: var(--aq-radius-xs);
  background: var(--aq-surface-muted);
}

.entry-form {
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
}

.form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.75rem;
}

.field-label {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  font-size: 0.875rem;
  font-weight: 600;
  color: var(--aq-text);
}

.field-hint {
  margin: 0;
  font-size: 0.8rem;
  color: var(--aq-text-secondary);
}

.rule-enabled {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin-top: 0.75rem;
  font-size: 0.88rem;
  color: var(--aq-text);
}

@media (max-width: 720px) {
  .form-grid {
    grid-template-columns: 1fr;
  }
}
</style>
