<script setup lang="ts">
import { computed, ref, watch, nextTick, onMounted, onUnmounted } from 'vue';
import type {
  ChapterDeleteBasis,
  ChapterItem,
  ChapterStructuredInfo,
  PersonaItem,
} from '../../services/api';
import ChapterPersonaStates from './ChapterPersonaStates.vue';
import {
  listProjectChapterDrafts,
  putChapterDraft,
  deleteChapterDraft,
  type ChapterDraftPointer,
  type ChapterEditSubmission,
  type ChapterLocalDraft,
} from '../../services/chapterDraftStorage';
import { isPersonaKeywordSupplement } from '../../utils/structured-matching';
import { formatChapterTabTitle } from '../../utils/chapterTabLabel';
import { chapterLockActionLabel } from '../../utils/chapterLock';
import {
  chapterSummaryVersion,
  isValidChapterSummaryForm,
  parseChapterSummaryForm,
  type ChapterSummaryForm,
} from '../../utils/chapterSummaryForm';

const props = defineProps<{
  personas: PersonaItem[];
  personasLoading: boolean;
  personasError: boolean;
  updatingPersonaChapterNo: number | null;
  draftScope: string;
  chapters: ChapterItem[];
  chapterDirectoryVersion?: string;
  loading: boolean;
  selectedChapterNo: number | null;
  summarizingChapterNo: number | null;
  generatingRelationChapterNo: number | null;
  optimizingChapterNo?: number | null;
  savingChapterNo: number | null;
  parsingStructuredChapterNo: number | null;
  lockingChapterNo: number | null;
  summarySavingChapterNo?: number | null;
  summaryEditingChapterNo?: number | null;
  summaryFormError?: string;
}>();

const emit = defineEmits<{
  retryPersonas: [];
  select: [chapterNo: number];
  summarize: [chapterNo: number];
  updatePersonaStates: [chapterNo: number];
  generateRelationEvents: [chapterNo: number];
  writingOptimize: [chapter: ChapterItem];
  sceneWorkbench: [chapter: ChapterItem];
  save: [payload: ChapterEditSubmission];
  parseStructured: [chapterNo: number];
  delete: [chapterNo: number, basis: ChapterDeleteBasis];
  toggleLock: [chapterNo: number];
  saveSummary: [
    payload: {
      chapterNo: number;
      plot: string;
      characters: string;
      openThreads: string;
      token: number;
      expectedVersion?: string;
      expectedChapterUpdatedAt?: string;
    },
  ];
}>();

const deleteTarget = ref<{ chapterNo: number; basis: ChapterDeleteBasis }>();

function confirmDelete(chapterNo: number) {
  const chapter = props.chapters.find((item) => item.chapterNo === chapterNo);
  if (!chapter) return;
  deleteTarget.value = {
    chapterNo,
    basis: {
      chapterId: chapter.chapterId,
      expectedChapterUpdatedAt: chapter.updatedAt,
      expectedDirectoryVersion: props.chapterDirectoryVersion,
    },
  };
}

function cancelDelete() {
  deleteTarget.value = undefined;
}

function handleDelete() {
  const target = deleteTarget.value;
  if (!target) return;
  emit('delete', target.chapterNo, target.basis);
  cancelDelete();
}

const editingChapterNo = ref<number | null>(null);
const editTitle = ref('');
const editContent = ref('');
const draft = ref<ChapterLocalDraft | null>(null);
const projectDrafts = ref<ChapterLocalDraft[]>([]);
const draftNotice = ref('');
const restoredFrom = ref<ChapterDraftPointer>();
let draftRead = 0;

async function refreshDrafts() {
  const read = ++draftRead;
  const { draftScope } = props;
  if (!draftScope) return;
  try {
    const records = await listProjectChapterDrafts(draftScope);
    if (read === draftRead) projectDrafts.value = records;
  } catch {
    if (read === draftRead) draftNotice.value = '读取本地草稿失败';
  }
}

async function discardDraft(item: ChapterLocalDraft) {
  try {
    await deleteChapterDraft(item.id, item.changedAt);
    await refreshDrafts();
  } catch {
    draftNotice.value = '丢弃本地草稿失败';
  }
}

function draftMatchesChapter(item: ChapterLocalDraft, chapter: ChapterItem) {
  return item.basisTitle === chapter.title && item.basisContent === chapter.content;
}

function chapterForDraft(item: ChapterLocalDraft) {
  if (item.chapterId) return props.chapters.find((chapter) => chapter.chapterId === item.chapterId);
  const originalPosition = props.chapters.find((chapter) => chapter.chapterNo === item.chapterNo);
  if (originalPosition && !originalPosition.chapterId) return originalPosition;
  const matches = props.chapters.filter((chapter) => draftMatchesChapter(item, chapter));
  if (matches.length === 1) return matches[0];
  return undefined;
}

function restoreDraft(item: ChapterLocalDraft) {
  const chapter = selectedChapter.value;
  if (!chapter || item.scope !== props.draftScope || chapterForDraft(item) !== chapter) return;
  startEdit(chapter);
  restoredFrom.value = { id: item.id, changedAt: item.changedAt };
  editTitle.value = item.title;
  editContent.value = item.content;
  draftNotice.value = '已恢复草稿';
}

watch(
  [editTitle, editContent],
  () => {
    const current = draft.value;
    if (!current?.scope || editingChapterNo.value === null) return;
    const next = {
      ...current,
      title: editTitle.value,
      content: editContent.value,
      changedAt: Math.max(Date.now(), current.changedAt + 1),
    };
    draft.value = next;
    const source = restoredFrom.value;
    void putChapterDraft(next)
      .then(async () => {
        if (source) await deleteChapterDraft(source.id, source.changedAt);
        if (draft.value?.id === next.id && draft.value.changedAt === next.changedAt) {
          draftNotice.value = '已暂存';
        }
      })
      .catch(() => {
        if (draft.value?.id === next.id && draft.value.changedAt === next.changedAt) {
          draftNotice.value = '本地草稿暂存失败，可继续编辑并手动保存';
        }
      });
  },
  { flush: 'sync' }
);
const localError = ref('');
const showMoreActions = ref(false);

const summaryEditing = ref(false);
/** 表单实际归属的章号；切换章节后不允许再用旧的 A 章内容保存到 B 章。 */
const summaryFormChapterNo = ref<number | null>(null);
const summaryForm = ref<ChapterSummaryForm>({ plot: '', characters: '', openThreads: '' });
/** 打开表单时锁定的摘要版本；提交时不再读取可能已被刷新的章节数据。 */
const summaryFormVersion = ref('');
const summaryFormChapterUpdatedAt = ref('');
let summarySaveToken = 0;

const searchQuery = ref('');
const jumpToChapterNo = ref('');
const jumpError = ref('');
const chapterTabsRef = ref<HTMLElement | null>(null);

const selectedChapter = computed(
  () => props.chapters.find((chapter) => chapter.chapterNo === props.selectedChapterNo) ?? null
);
const drafts = computed(() =>
  projectDrafts.value.filter((item) => chapterForDraft(item) === selectedChapter.value)
);
const detachedDrafts = computed(() => projectDrafts.value.filter((item) => !chapterForDraft(item)));

const filteredChapters = computed(() => {
  if (!searchQuery.value.trim()) {
    return props.chapters;
  }
  const query = searchQuery.value.toLowerCase();
  return props.chapters.filter(
    (chapter) =>
      chapter.title.toLowerCase().includes(query) || chapter.chapterNo.toString().includes(query)
  );
});

function chapterTabSubtitle(chapter: ChapterItem) {
  return formatChapterTabTitle(chapter.chapterNo, chapter.title);
}

function formatTime(value: string) {
  return new Date(value).toLocaleString();
}

function summarySourceText(source?: ChapterItem['summarySource']) {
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

function hasStructuredPanel(info: ChapterStructuredInfo | undefined) {
  if (!info) {
    return false;
  }
  return Boolean(
    info.matchingText?.trim() ||
    (info.keywords && info.keywords.length > 0) ||
    info.narrativeSummary?.trim()
  );
}

function structuredParseSourceLabel(source?: ChapterStructuredInfo['parseSource']) {
  if (source === 'workbench') {
    return '写作工作台';
  }
  if (source === 'chapter') {
    return '章节正文';
  }
  return '';
}

function isEditing(chapterNo: number) {
  return editingChapterNo.value === chapterNo;
}

function isBusy(chapterNo: number) {
  return (
    props.summarizingChapterNo === chapterNo ||
    props.generatingRelationChapterNo === chapterNo ||
    props.optimizingChapterNo === chapterNo ||
    props.savingChapterNo === chapterNo ||
    props.parsingStructuredChapterNo === chapterNo ||
    props.lockingChapterNo === chapterNo ||
    (editingChapterNo.value !== null && editingChapterNo.value !== chapterNo)
  );
}

function isPersonaUpdateBusy(chapterNo: number) {
  return isBusy(chapterNo) || props.updatingPersonaChapterNo !== null;
}

function startEdit(chapter: ChapterItem) {
  draft.value = null;
  restoredFrom.value = undefined;
  editingChapterNo.value = chapter.chapterNo;
  editTitle.value = chapter.title;
  editContent.value = chapter.content;
  draft.value = {
    id: crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-'),
    scope: props.draftScope,
    chapterId: chapter.chapterId,
    chapterNo: chapter.chapterNo,
    title: chapter.title,
    content: chapter.content,
    basisTitle: chapter.title,
    basisContent: chapter.content,
    basisContentHash: chapter.contentHash,
    changedAt: Date.now(),
  };
  draftNotice.value = '';
  localError.value = '';
}

function cancelEdit() {
  draft.value = null;
  restoredFrom.value = undefined;
  editingChapterNo.value = null;
  editTitle.value = '';
  editContent.value = '';
  localError.value = '';
  draftNotice.value = '';
  void refreshDrafts();
}

function handleSave(chapterNo: number) {
  const title = editTitle.value.trim();
  // 空校验用 trim；emit 保留编辑器原文，避免仅空白差异触发 contentHash 变更
  const content = editContent.value;
  if (!title) {
    localError.value = '请填写章节标题';
    return;
  }
  if (!content.trim()) {
    localError.value = '请填写章节正文';
    return;
  }

  localError.value = '';
  if (!draft.value || editingChapterNo.value !== chapterNo) return;
  emit('save', {
    chapterNo,
    title,
    content,
    draft: { ...draft.value },
    restoredFrom: restoredFrom.value,
  });
}

async function startEditSummary() {
  if (!selectedChapter.value) {
    return;
  }
  const openedChapter = selectedChapter.value;
  summaryForm.value = parseChapterSummaryForm(openedChapter.summary);
  summaryFormVersion.value = (await chapterSummaryVersion(openedChapter.summary)) ?? '';
  summaryFormChapterUpdatedAt.value = openedChapter.updatedAt ?? '';
  summaryEditing.value = true;
  summaryFormChapterNo.value = openedChapter.chapterNo;
}

function cancelEditSummary() {
  summaryEditing.value = false;
  summaryFormChapterNo.value = null;
  summaryFormVersion.value = '';
  summaryFormChapterUpdatedAt.value = '';
  summaryForm.value = { plot: '', characters: '', openThreads: '' };
}

async function saveSummary() {
  const editingNo = summaryFormChapterNo.value;
  if (editingNo == null) {
    return;
  }
  const editingChapter = props.chapters.find((chapter) => chapter.chapterNo === editingNo);
  if (
    !editingChapter ||
    !summaryFormVersion.value ||
    !isValidChapterSummaryForm(summaryForm.value)
  ) {
    localError.value = '请填写完整的情节、人物与未收线';
    return;
  }
  if (editingNo !== props.selectedChapterNo) {
    localError.value = '摘要已切换到其他章节，请重新打开要编辑的章节';
    cancelEditSummary();
    return;
  }
  localError.value = '';
  summarySaveToken += 1;
  emit('saveSummary', {
    chapterNo: editingNo,
    plot: summaryForm.value.plot.trim(),
    characters: summaryForm.value.characters.trim(),
    openThreads: summaryForm.value.openThreads.trim(),
    token: summarySaveToken,
    expectedVersion: summaryFormVersion.value,
    expectedChapterUpdatedAt: summaryFormChapterUpdatedAt.value,
  });
}

watch(
  () => props.selectedChapterNo,
  (nextChapterNo) => {
    if (summaryEditing.value && summaryFormChapterNo.value !== nextChapterNo) {
      cancelEditSummary();
      localError.value = '已切换章节，未保存的摘要修改已丢弃';
    }
  }
);

watch(
  () => props.summaryEditingChapterNo,
  (value) => {
    if (value && value === selectedChapter.value?.chapterNo && !summaryEditing.value) {
      void startEditSummary();
    }
  }
);

watch(
  () => props.summarySavingChapterNo,
  (value, previous) => {
    if (
      previous === selectedChapter.value?.chapterNo &&
      value === null &&
      !props.summaryFormError
    ) {
      cancelEditSummary();
    }
  }
);

function handleJumpToChapter() {
  const input = jumpToChapterNo.value.trim();
  const chapterNo = Number(input);
  if (
    !/^[0-9]+$/.test(input) ||
    !Number.isSafeInteger(chapterNo) ||
    chapterNo < 1 ||
    !props.chapters.some((chapter) => chapter.chapterNo === chapterNo)
  ) {
    jumpError.value = '请输入存在的整数章号';
    return;
  }
  jumpError.value = '';
  jumpToChapterNo.value = '';
  emit('select', chapterNo);
}

function scrollToSelectedChapter() {
  nextTick(() => {
    if (chapterTabsRef.value && props.selectedChapterNo !== null) {
      const activeTab = chapterTabsRef.value.querySelector('.chapter-tab.active');
      if (activeTab) {
        activeTab.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  });
}

function clearEditing(saved: ChapterDraftPointer) {
  if (draft.value?.id === saved.id && draft.value.changedAt === saved.changedAt) cancelEdit();
}

/**
 * 6.1：当前编辑器里相对已保存正文的待提交改动。用于在打开文笔优化 / 智能精修前
 * 要求先保存或返回编辑器，避免用旧正文发起精修并静默丢弃未保存内容。
 */
const pendingEdit = computed<ChapterEditSubmission | null>(() => {
  const chapterNo = editingChapterNo.value;
  if (chapterNo === null || !draft.value) {
    return null;
  }
  const saved = props.chapters.find((chapter) => chapter.chapterNo === chapterNo);
  if (!saved) {
    return null;
  }
  if (editTitle.value === saved.title && editContent.value === saved.content) {
    return null;
  }
  return {
    chapterNo,
    title: editTitle.value,
    content: editContent.value,
    draft: { ...draft.value },
    restoredFrom: restoredFrom.value,
  };
});

function getPendingEdit() {
  return pendingEdit.value;
}

function toggleMoreActions() {
  showMoreActions.value = !showMoreActions.value;
}

function handleClickOutside(event: MouseEvent) {
  if (showMoreActions.value) {
    const target = event.target as Node;
    const moreBtn = document.querySelector('.more-actions-trigger');
    const menu = document.querySelector('.more-actions-menu');
    if (moreBtn && !moreBtn.contains(target) && menu && !menu.contains(target)) {
      showMoreActions.value = false;
    }
  }
}

onMounted(() => {
  document.addEventListener('click', handleClickOutside);
});

onUnmounted(() => {
  document.removeEventListener('click', handleClickOutside);
});

watch(
  () => props.draftScope,
  () => {
    projectDrafts.value = [];
    cancelDelete();
    cancelEdit();
  },
  { immediate: true }
);

watch(
  [() => selectedChapter.value?.chapterId, () => props.selectedChapterNo],
  ([chapterId, chapterNo]) => {
    if (draft.value?.chapterId && draft.value.chapterId === chapterId) {
      editingChapterNo.value = chapterNo;
    } else if (editingChapterNo.value !== null) {
      cancelEdit();
    } else {
      void refreshDrafts();
    }
    if (chapterNo !== null) scrollToSelectedChapter();
  }
);

watch(
  () => props.chapters,
  () => {
    if (props.selectedChapterNo !== null) {
      scrollToSelectedChapter();
    }
  }
);

defineExpose({ clearEditing, getPendingEdit, refreshDrafts });
</script>

<template>
  <section class="panel chapter-layout">
    <aside class="chapter-sidebar">
      <h3 class="panel-title">章节列表</h3>

      <p v-if="props.loading" class="message">正在加载章节...</p>
      <p v-else-if="props.chapters.length === 0" class="message">暂无章节，请先新增章节。</p>

      <template v-else>
        <div class="sidebar-controls">
          <div class="search-box">
            <input
              v-model="searchQuery"
              type="text"
              class="search-input"
              placeholder="搜索章节标题..."
            />
            <span v-if="searchQuery" class="search-clear" @click="searchQuery = ''">×</span>
          </div>
          <div class="jump-box">
            <input
              v-model="jumpToChapterNo"
              type="text"
              inputmode="numeric"
              class="jump-input"
              placeholder="章节号"
              @keydown.enter="handleJumpToChapter"
            />
            <button class="jump-button" @click="handleJumpToChapter">跳转</button>
            <span v-if="jumpError" role="alert">{{ jumpError }}</span>
          </div>
        </div>

        <p v-if="filteredChapters.length === 0" class="message">
          未找到匹配的章节（共 {{ props.chapters.length }} 章）
        </p>
        <p v-else-if="searchQuery" class="message search-result">
          找到 {{ filteredChapters.length }} 个匹配章节
        </p>

        <div ref="chapterTabsRef" class="chapter-tabs" role="tablist" aria-label="章节列表">
          <button
            v-for="chapter in filteredChapters"
            :key="chapter.chapterNo"
            type="button"
            class="chapter-tab"
            :class="{ active: chapter.chapterNo === props.selectedChapterNo }"
            role="tab"
            :aria-selected="chapter.chapterNo === props.selectedChapterNo"
            @click="emit('select', chapter.chapterNo)"
          >
            <span class="chapter-tab-no">
              第{{ chapter.chapterNo }}章
              <span v-if="chapter.isLocked" class="chapter-lock-badge">
                <svg
                  width="10"
                  height="10"
                  viewBox="0 0 16 16"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <path
                    d="M8 1a3.5 3.5 0 0 0-3.5 3.5V7H4a1.5 1.5 0 0 0-1.5 1.5v5A1.5 1.5 0 0 0 4 15h8a1.5 1.5 0 0 0 1.5-1.5v-5A1.5 1.5 0 0 0 12 7h-.5V4.5A3.5 3.5 0 0 0 8 1Zm2 6H6V4.5a2 2 0 1 1 4 0V7Z"
                  />
                </svg>
                已锁定
              </span>
            </span>
            <span v-if="chapterTabSubtitle(chapter)" class="chapter-tab-title">{{
              chapterTabSubtitle(chapter)
            }}</span>
          </button>
        </div>
      </template>
    </aside>

    <div class="chapter-detail">
      <p v-if="localError" class="message message-error">{{ localError }}</p>
      <details v-if="detachedDrafts.length" class="chapter-local-draft">
        <summary>查看无法匹配到章节的本地草稿</summary>
        <div v-for="item in detachedDrafts" :key="item.id" class="chapter-local-draft">
          <p>原第{{ item.chapterNo }}章 · {{ item.title }}</p>
          <pre>{{ item.content }}</pre>
          <button class="secondary-button" type="button" @click="discardDraft(item)">
            丢弃草稿
          </button>
        </div>
      </details>

      <p v-if="!props.loading && props.chapters.length === 0" class="message detail-empty">
        新增章节后，可在此查看正文与摘要。
      </p>

      <template v-else-if="selectedChapter">
        <div
          v-if="draftNotice || (drafts.length && editingChapterNo === null)"
          class="chapter-local-drafts"
        >
          <p v-if="draftNotice" role="status">{{ draftNotice }}</p>
          <template v-if="editingChapterNo === null">
            <div v-for="item in drafts" :key="item.id" class="chapter-local-draft">
              <p>
                本地草稿 · {{ item.title }} ·
                {{ formatTime(new Date(item.changedAt).toISOString()) }}
              </p>
              <template v-if="draftMatchesChapter(item, selectedChapter)">
                <button class="secondary-button" type="button" @click="restoreDraft(item)">
                  恢复草稿
                </button>
              </template>
              <details v-else>
                <summary>已保存章节有变化，查看两份正文</summary>
                <p>已保存 · {{ selectedChapter.title }}</p>
                <pre>{{ selectedChapter.content }}</pre>
                <p>本地草稿 · {{ item.title }}</p>
                <pre>{{ item.content }}</pre>
                <button class="secondary-button" type="button" @click="restoreDraft(item)">
                  以当前版本为基准恢复草稿
                </button>
              </details>
              <button class="secondary-button" type="button" @click="discardDraft(item)">
                丢弃草稿
              </button>
            </div>
          </template>
        </div>
        <details
          v-if="draft && !draftMatchesChapter(draft, selectedChapter)"
          class="chapter-local-draft"
        >
          <summary>查看服务器已保存版本</summary>
          <p>{{ selectedChapter.title }}</p>
          <pre>{{ selectedChapter.content }}</pre>
        </details>
        <header class="detail-toolbar">
          <div class="detail-heading">
            <div v-if="isEditing(selectedChapter.chapterNo)" class="detail-edit-heading">
              <label class="field-label" for="chapter-title-input">章节标题</label>
              <input
                id="chapter-title-input"
                v-model="editTitle"
                class="field-input"
                type="text"
                :disabled="props.savingChapterNo === selectedChapter.chapterNo"
              />
            </div>
            <div v-else class="detail-title-group">
              <h4 class="detail-title">
                第{{ selectedChapter.chapterNo }}章 · {{ selectedChapter.title }}
                <span v-if="selectedChapter.isLocked" class="chapter-lock-badge detail-lock-badge">
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 16 16"
                    fill="currentColor"
                    aria-hidden="true"
                  >
                    <path
                      d="M8 1a3.5 3.5 0 0 0-3.5 3.5V7H4a1.5 1.5 0 0 0-1.5 1.5v5A1.5 1.5 0 0 0 4 15h8a1.5 1.5 0 0 0 1.5-1.5v-5A1.5 1.5 0 0 0 12 7h-.5V4.5A3.5 3.5 0 0 0 8 1Zm2 6H6V4.5a2 2 0 1 1 4 0V7Z"
                    />
                  </svg>
                  已锁定
                </span>
              </h4>
              <p class="detail-meta">
                <span>{{ summarySourceText(selectedChapter.summarySource) }}</span>
                <span>更新于 {{ formatTime(selectedChapter.updatedAt) }}</span>
              </p>
            </div>
          </div>

          <div class="detail-actions">
            <template v-if="isEditing(selectedChapter.chapterNo)">
              <button
                class="primary-button"
                :disabled="props.savingChapterNo === selectedChapter.chapterNo"
                @click="handleSave(selectedChapter.chapterNo)"
              >
                {{ props.savingChapterNo === selectedChapter.chapterNo ? '保存中...' : '保存' }}
              </button>
              <button
                class="secondary-button"
                :disabled="props.savingChapterNo === selectedChapter.chapterNo"
                @click="cancelEdit"
              >
                取消
              </button>
            </template>
            <template v-else>
              <button
                class="secondary-button"
                :disabled="isBusy(selectedChapter.chapterNo)"
                @click="startEdit(selectedChapter)"
              >
                编辑
              </button>
              <button
                class="secondary-button"
                :disabled="isBusy(selectedChapter.chapterNo)"
                @click="emit('writingOptimize', selectedChapter)"
              >
                {{
                  props.optimizingChapterNo === selectedChapter.chapterNo ? '优化中...' : '章节优化'
                }}
              </button>
              <button
                class="secondary-button"
                :disabled="isBusy(selectedChapter.chapterNo)"
                :aria-pressed="selectedChapter.isLocked === true"
                @click="emit('toggleLock', selectedChapter.chapterNo)"
              >
                {{
                  props.lockingChapterNo === selectedChapter.chapterNo
                    ? '处理中...'
                    : chapterLockActionLabel(selectedChapter.isLocked)
                }}
              </button>
              <div class="dropdown-container">
                <button
                  class="secondary-button more-actions-trigger"
                  :disabled="isBusy(selectedChapter.chapterNo)"
                  @click="toggleMoreActions"
                >
                  更多
                  <svg
                    width="10"
                    height="6"
                    viewBox="0 0 10 6"
                    fill="currentColor"
                    style="margin-left: 0.25rem"
                  >
                    <path
                      d="M1 1l4 4 4-4"
                      stroke="currentColor"
                      stroke-width="1.5"
                      fill="none"
                      stroke-linecap="round"
                    />
                  </svg>
                </button>
                <div v-if="showMoreActions" class="dropdown-menu more-actions-menu">
                  <button
                    class="dropdown-item"
                    :disabled="isBusy(selectedChapter.chapterNo)"
                    @click="emit('summarize', selectedChapter.chapterNo)"
                  >
                    {{
                      props.summarizingChapterNo === selectedChapter.chapterNo
                        ? '生成中...'
                        : '生成摘要'
                    }}
                  </button>
                  <button
                    class="dropdown-item"
                    :disabled="
                      isPersonaUpdateBusy(selectedChapter.chapterNo) ||
                      !selectedChapter.content?.trim()
                    "
                    @click="emit('updatePersonaStates', selectedChapter.chapterNo)"
                  >
                    更新人物状态
                  </button>
                  <button
                    class="dropdown-item"
                    :disabled="isBusy(selectedChapter.chapterNo)"
                    @click="emit('parseStructured', selectedChapter.chapterNo)"
                  >
                    {{
                      props.parsingStructuredChapterNo === selectedChapter.chapterNo
                        ? '解析中...'
                        : '解析结构化信息'
                    }}
                  </button>
                  <button
                    class="dropdown-item"
                    aria-labelledby="scene-workbench-action-label"
                    aria-describedby="scene-workbench-action-purpose"
                    :disabled="isBusy(selectedChapter.chapterNo)"
                    @click="emit('sceneWorkbench', selectedChapter)"
                  >
                    <span id="scene-workbench-action-label">按场成稿</span>
                    <span id="scene-workbench-action-purpose" class="dropdown-item-purpose">
                      划选一场生成成稿，保留选区外原文。
                    </span>
                  </button>
                  <button
                    class="dropdown-item"
                    :disabled="isBusy(selectedChapter.chapterNo)"
                    @click="emit('generateRelationEvents', selectedChapter.chapterNo)"
                  >
                    {{
                      props.generatingRelationChapterNo === selectedChapter.chapterNo
                        ? '生成中...'
                        : '生成关系事件'
                    }}
                  </button>
                </div>
              </div>
              <button
                class="delete-button"
                :disabled="isBusy(selectedChapter.chapterNo)"
                @click="confirmDelete(selectedChapter.chapterNo)"
              >
                删除章节
              </button>
            </template>
          </div>
        </header>

        <section class="chapter-section">
          <div class="summary-heading">
            <h5 class="section-title">摘要</h5>
            <button
              type="button"
              class="aq-btn aq-btn-ghost summary-edit-trigger"
              data-testid="summary-edit"
              @click="startEditSummary"
            >
              编辑摘要
            </button>
          </div>
          <div v-if="summaryEditing" class="summary-editor">
            <div class="aq-field-group">
              <label class="aq-field-label" for="summary-plot-field">情节</label>
              <input
                id="summary-plot-field"
                v-model="summaryForm.plot"
                class="aq-field-input"
                data-testid="summary-plot"
              />
            </div>
            <div class="aq-field-group">
              <label class="aq-field-label" for="summary-characters-field">人物</label>
              <input
                id="summary-characters-field"
                v-model="summaryForm.characters"
                class="aq-field-input"
                data-testid="summary-characters"
              />
            </div>
            <div class="aq-field-group">
              <label class="aq-field-label" for="summary-threads-field">伏笔</label>
              <input
                id="summary-threads-field"
                v-model="summaryForm.openThreads"
                class="aq-field-input"
                data-testid="summary-open-threads"
              />
            </div>
            <p v-if="summaryFormError" class="summary-error" role="alert">{{ summaryFormError }}</p>
            <div class="summary-actions">
              <button type="button" class="aq-btn aq-btn-ghost" @click="cancelEditSummary">
                取消
              </button>
              <button
                type="button"
                class="aq-btn aq-btn-primary"
                data-testid="summary-save"
                :disabled="props.summarySavingChapterNo === selectedChapter.chapterNo"
                @click="saveSummary"
              >
                保存摘要
              </button>
            </div>
          </div>
          <template v-else>
            <p class="summary-text">{{ selectedChapter.summary || '暂无摘要' }}</p>
            <p v-if="selectedChapter.summaryUpdatedAt" class="summary-meta">
              摘要更新于 {{ formatTime(selectedChapter.summaryUpdatedAt) }}
            </p>
          </template>
        </section>
        <ChapterPersonaStates
          :chapter-no="selectedChapter.chapterNo"
          :content-hash="selectedChapter.contentHash"
          :personas="Array.isArray(personas) ? personas : []"
          :loading="personasLoading"
          :error="personasError"
          :has-content="Boolean(selectedChapter.content?.trim())"
          :update-disabled="isPersonaUpdateBusy(selectedChapter.chapterNo)"
          :updating="updatingPersonaChapterNo === selectedChapter.chapterNo"
          @update="emit('updatePersonaStates', $event)"
          @retry="emit('retryPersonas')"
        />

        <section
          v-if="hasStructuredPanel(selectedChapter.structuredInfo)"
          class="chapter-section structured-section"
        >
          <h5 class="section-title">结构化匹配（知识库）</h5>
          <p class="structured-hint text-muted">
            以下用于与知识库「文档标题」匹配与检索，不等同于上方章节摘要。
          </p>

          <div class="structured-block">
            <h6 class="structured-subtitle">匹配文本</h6>
            <p
              v-if="selectedChapter.structuredInfo?.matchingText?.trim()"
              class="summary-text structured-matching"
            >
              {{ selectedChapter.structuredInfo.matchingText }}
            </p>
            <p v-else class="summary-text text-muted">
              暂无匹配文本，可点击上方「解析结构化信息」重新生成。
            </p>
          </div>

          <div v-if="selectedChapter.structuredInfo?.keywords?.length" class="structured-block">
            <h6 class="structured-subtitle">关键词</h6>
            <ul class="keyword-list" aria-label="结构化关键词">
              <li
                v-for="(kw, kwIndex) in selectedChapter.structuredInfo.keywords"
                :key="`${kwIndex}-${kw}`"
                class="keyword-tag"
                :class="{
                  'keyword-tag--supplement': isPersonaKeywordSupplement(
                    kw,
                    selectedChapter.structuredInfo
                  ),
                }"
              >
                {{ kw }}
                <span
                  v-if="isPersonaKeywordSupplement(kw, selectedChapter.structuredInfo)"
                  class="keyword-tag-source"
                  >正文匹配</span
                >
              </li>
            </ul>
          </div>

          <p
            v-if="
              selectedChapter.structuredInfo?.parsedAt ||
              structuredParseSourceLabel(selectedChapter.structuredInfo?.parseSource)
            "
            class="structured-meta text-muted"
          >
            <template v-if="selectedChapter.structuredInfo?.parsedAt">
              解析于 {{ formatTime(selectedChapter.structuredInfo.parsedAt) }}
            </template>
            <template
              v-if="structuredParseSourceLabel(selectedChapter.structuredInfo?.parseSource)"
            >
              {{ selectedChapter.structuredInfo?.parsedAt ? ' · ' : '' }}来源：{{
                structuredParseSourceLabel(selectedChapter.structuredInfo?.parseSource)
              }}
            </template>
          </p>

          <details
            v-if="selectedChapter.structuredInfo?.narrativeSummary?.trim()"
            class="structured-details"
          >
            <summary>核对用概要（可能与章节摘要表述相近，可展开查看）</summary>
            <p class="summary-text text-muted structured-narrative">
              {{ selectedChapter.structuredInfo.narrativeSummary }}
            </p>
          </details>
        </section>

        <section class="chapter-section">
          <h5 class="section-title">正文</h5>
          <p
            v-if="!selectedChapter.structuredInfo?.matchingText?.trim()"
            class="message message-warn"
          >
            未生成结构化信息，无法匹配知识库。可点击上方「解析结构化信息」基于正文生成。
          </p>
          <textarea
            v-if="isEditing(selectedChapter.chapterNo)"
            v-model="editContent"
            class="field-textarea"
            :disabled="props.savingChapterNo === selectedChapter.chapterNo"
          />
          <pre v-else class="content-text">{{ selectedChapter.content || '暂无正文' }}</pre>
        </section>
      </template>
    </div>
  </section>

  <Teleport to="body">
    <div v-if="deleteTarget" class="modal-overlay" @click.self="cancelDelete">
      <div class="modal-content">
        <h3 class="modal-title">确认删除章节</h3>
        <p class="modal-message">
          确定要删除第 {{ deleteTarget.chapterNo }} 章吗？删除后将无法恢复，且后续章节号将自动调整。
        </p>
        <div class="modal-actions">
          <button class="secondary-button" @click="cancelDelete">取消</button>
          <button class="delete-button modal-delete" @click="handleDelete">确认删除</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.panel {
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  background: #fff;
}

.chapter-layout {
  display: grid;
  grid-template-columns: 260px minmax(0, 1fr);
  min-height: 560px;
  overflow: hidden;
}

.chapter-sidebar {
  border-right: 1px solid #e5e7eb;
  padding: 1rem;
  background: #f9fafb;
  display: flex;
  flex-direction: column;
  max-height: calc(100vh - 200px);
}

.panel-title {
  margin: 0 0 0.8rem;
  font-size: 1rem;
}

.message {
  margin: 0;
  color: #6b7280;
  font-size: 0.85rem;
}

.message-error {
  margin-bottom: 0.8rem;
  padding: 0.5rem 0.65rem;
  border-radius: 6px;
  background: #fef2f2;
  color: #991b1b;
}

.message-warn {
  margin: 0 0 0.75rem;
  padding: 0.5rem 0.65rem;
  border-radius: 6px;
  background: #fffbeb;
  color: #92400e;
  border: 1px solid #fde68a;
}

.text-muted {
  color: #6b7280;
}

.structured-section {
  background: #f8fafc;
  border-radius: 8px;
  padding: 0.75rem 0.85rem;
  border: 1px solid #e2e8f0;
}

.structured-hint {
  margin: 0 0 0.65rem;
  font-size: 0.78rem;
  line-height: 1.5;
}

.structured-block {
  margin-top: 0.65rem;
}

.structured-block:first-of-type {
  margin-top: 0;
}

.structured-subtitle {
  margin: 0 0 0.35rem;
  font-size: 0.75rem;
  font-weight: 600;
  color: #64748b;
  text-transform: none;
  letter-spacing: 0;
}

.structured-matching {
  margin: 0;
  padding: 0.5rem 0.55rem;
  border-radius: 6px;
  background: #fff;
  border: 1px solid #e2e8f0;
  font-size: 0.85rem;
}

.keyword-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.keyword-tag {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.2rem 0.45rem;
  border-radius: 999px;
  font-size: 0.75rem;
  color: #334155;
  background: #fff;
  border: 1px solid #cbd5e1;
}

.keyword-tag--supplement {
  border-color: var(--aq-primary-muted);
  background: #eff6ff;
  color: #1e40af;
}

.keyword-tag-source {
  font-size: 0.65rem;
  font-weight: 500;
  color: #3b82f6;
}

.structured-meta {
  margin: 0.55rem 0 0;
  font-size: 0.72rem;
}

.structured-details {
  margin-top: 0.65rem;
  padding: 0.45rem 0.5rem;
  border-radius: 6px;
  background: #fff;
  border: 1px solid #e2e8f0;
  font-size: 0.8rem;
}

.structured-details summary {
  cursor: pointer;
  color: #475569;
  user-select: none;
}

.structured-details summary:hover {
  color: #1e293b;
}

.structured-narrative {
  margin: 0.45rem 0 0;
  font-size: 0.82rem;
}

.sidebar-controls {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  margin-bottom: 0.8rem;
}

.search-box {
  position: relative;
}

.search-input {
  width: 100%;
  padding: 0.45rem 1.75rem 0.45rem 0.6rem;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  font-size: 0.85rem;
  box-sizing: border-box;
}

.search-clear {
  position: absolute;
  right: 0.5rem;
  top: 50%;
  transform: translateY(-50%);
  cursor: pointer;
  color: #6b7280;
  font-size: 1rem;
  line-height: 1;
}

.search-clear:hover {
  color: #1f2937;
}

.jump-box {
  display: flex;
  gap: 0.4rem;
}

.jump-input {
  flex: 1;
  padding: 0.45rem 0.6rem;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  font-size: 0.85rem;
  width: 60px;
}

.jump-button {
  padding: 0.45rem 0.8rem;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  background: #fff;
  color: #1f2937;
  font-size: 0.8rem;
  cursor: pointer;
  white-space: nowrap;
}

.jump-button:hover {
  background: #f3f4f6;
}

.search-result {
  margin-bottom: 0.5rem;
  font-size: 0.78rem;
  color: #4b5563;
}

.chapter-tabs {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  overflow-y: auto;
  flex: 1;
  padding-right: 2px;
}

.chapter-tabs::-webkit-scrollbar {
  width: 6px;
}

.chapter-tabs::-webkit-scrollbar-track {
  background: #f1f1f1;
  border-radius: 3px;
}

.chapter-tabs::-webkit-scrollbar-thumb {
  background: #c1c1c1;
  border-radius: 3px;
}

.chapter-tabs::-webkit-scrollbar-thumb:hover {
  background: #a1a1a1;
}

.chapter-tab {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.15rem;
  width: 100%;
  padding: 0.65rem 0.75rem;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  background: #fff;
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.2s,
    background 0.2s;
}

.chapter-tab:hover {
  border-color: #cbd5e1;
}

.chapter-tab.active {
  border-color: #111827;
  background: #fff;
  box-shadow: inset 3px 0 0 #111827;
}

.chapter-tab-no {
  font-size: 0.78rem;
  color: #6b7280;
}

.chapter-lock-badge {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  margin-left: 0.35rem;
  padding: 0.05rem 0.4rem;
  border-radius: 999px;
  border: 1px solid #d1d5db;
  background: #f3f4f6;
  color: #374151;
  font-size: 0.7rem;
  line-height: 1.4;
  white-space: nowrap;
}

.detail-lock-badge {
  vertical-align: middle;
  font-size: 0.72rem;
}

.chapter-tab-title {
  font-size: 0.9rem;
  color: #111827;
  line-height: 1.4;
}

.chapter-detail {
  padding: 1rem 1.1rem;
  min-width: 0;
}

.detail-empty {
  margin-top: 0.5rem;
}

.chapter-local-drafts p {
  margin: 0 0 0.5rem;
}

.chapter-local-draft {
  margin: 0 0 0.75rem;
  padding: 0.75rem;
  border: 1px solid var(--aq-border);
  border-radius: 0.5rem;
}

.chapter-local-draft pre {
  max-height: 16rem;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.detail-toolbar {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 0.75rem;
  margin-bottom: 1rem;
  padding-bottom: 0.9rem;
  border-bottom: 1px solid #e5e7eb;
}

.detail-heading {
  min-width: 0;
}

.detail-title-group,
.detail-edit-heading {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.detail-title {
  margin: 0;
  font-size: 1.05rem;
  color: #111827;
}

.detail-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin: 0;
  font-size: 0.78rem;
  color: #6b7280;
}

.detail-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-start;
  gap: 0.45rem;
}

.field-label {
  font-size: 0.8rem;
  color: #6b7280;
}

.field-input,
.field-textarea {
  width: 100%;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  padding: 0.5rem 0.6rem;
  font-size: 0.9rem;
  font-family: inherit;
}

.field-textarea {
  min-height: 360px;
  resize: vertical;
}

.primary-button,
.secondary-button {
  border-radius: 6px;
  padding: 0.45rem 0.8rem;
  cursor: pointer;
  font-size: 0.85rem;
  white-space: nowrap;
}

.primary-button {
  background: #111827;
  color: #fff;
  border: none;
}

.secondary-button {
  background: #fff;
  color: #111827;
  border: 1px solid #d1d5db;
}

.delete-button {
  background: #dc2626;
  color: #fff;
  border: none;
  border-radius: 6px;
  padding: 0.45rem 0.8rem;
  cursor: pointer;
  font-size: 0.85rem;
  white-space: nowrap;
}

.delete-button:hover:not(:disabled) {
  background: #b91c1c;
}

.delete-button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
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
  color: #111827;
  font-size: 0.85rem;
  text-align: left;
  cursor: pointer;
  border-radius: 6px;
  white-space: nowrap;
}

.dropdown-item-purpose {
  display: block;
  max-width: 13rem;
  margin-top: 2px;
  color: var(--aq-text-secondary);
  font-size: 0.75rem;
  line-height: 1.45;
  white-space: normal;
}

.dropdown-item:hover:not(:disabled) {
  background: #f3f4f6;
}

.dropdown-item:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.primary-button:disabled,
.secondary-button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.chapter-section + .chapter-section {
  margin-top: 1rem;
}

.section-title {
  margin: 0 0 0.45rem;
  font-size: 0.82rem;
  color: #4b5563;
}

.summary-text {
  margin: 0;
  color: #374151;
  line-height: 1.6;
  white-space: pre-wrap;
}

.summary-meta {
  margin: 0.35rem 0 0;
  font-size: 0.75rem;
  color: #6b7280;
}

.content-text {
  margin: 0;
  padding: 0.75rem;
  border-radius: 8px;
  background: #fafafa;
  border: 1px solid #e5e7eb;
  white-space: pre-wrap;
  color: #1f2937;
  min-height: 360px;
  max-height: 520px;
  overflow: auto;
}

@media (max-width: 900px) {
  .chapter-layout {
    grid-template-columns: 1fr;
  }

  .chapter-sidebar {
    border-right: none;
    border-bottom: 1px solid #e5e7eb;
  }
}

.modal-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
}

.modal-content {
  background: #fff;
  border-radius: 8px;
  padding: 1.5rem;
  max-width: 400px;
  width: 90%;
  box-shadow:
    0 20px 25px -5px rgba(0, 0, 0, 0.1),
    0 10px 10px -5px rgba(0, 0, 0, 0.04);
}

.modal-title {
  margin: 0 0 0.75rem;
  font-size: 1.1rem;
  color: #111827;
}

.modal-message {
  margin: 0 0 1rem;
  color: #4b5563;
  line-height: 1.5;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
}

.modal-delete {
  padding: 0.5rem 1rem;
}

.summary-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding-bottom: 0.4rem;
}

.summary-edit-trigger {
  font-size: 0.78rem;
}

.summary-editor {
  display: flex;
  flex-direction: column;
  padding: 0.9rem 1rem;
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius-sm, 8px);
  background: var(--aq-surface-muted);
}

.summary-editor .aq-field-group {
  margin-bottom: 0.7rem;
}

.summary-editor .aq-field-group:last-of-type {
  margin-bottom: 0;
}

.summary-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 0.85rem;
  padding-top: 0.75rem;
  border-top: 1px solid var(--aq-border);
}

.summary-error {
  margin: 0.3rem 0 0;
  padding-left: 0.6rem;
  border-left: 3px solid var(--aq-danger);
  color: var(--aq-danger);
  font-size: 0.8rem;
}
</style>
