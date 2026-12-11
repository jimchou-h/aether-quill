<script setup lang="ts">
import { computed, shallowRef } from 'vue';
import { findOpenThreads } from '../../utils/foreshadowSearch';

const props = defineProps<{
  projectId: string;
  chapters: ReadonlyArray<{
    chapterNo: number;
    title: string;
    summary?: string;
    summaryStale?: boolean;
  }>;
  selected: readonly number[];
  disabled: boolean;
  open: boolean;
}>();
const emit = defineEmits<{
  (event: 'update:open', open: boolean): void;
  (event: 'update:selected', selected: number[]): void;
}>();
const keyword = shallowRef('');
const searchMode = shallowRef<'chapter' | 'foreshadow'>('chapter');
const previewChapterNo = shallowRef<number>();
const selectedChapters = computed(() =>
  props.selected.map((chapterNo) => ({
    chapterNo,
    title: props.chapters.find((chapter) => chapter.chapterNo === chapterNo)?.title ?? '',
  }))
);
const filteredChapters = computed(() => {
  const query = keyword.value.trim().toLowerCase();
  if (searchMode.value === 'foreshadow') {
    return props.chapters.filter((chapter) => findOpenThreads(chapter.summary, query));
  }
  const chapterQuery = query.replace(/\s/gu, '');
  return props.chapters.filter(
    ({ chapterNo, title }) =>
      `第${chapterNo}章`.includes(chapterQuery) || title.toLowerCase().includes(query)
  );
});

function toggle(chapterNo: number) {
  if (props.disabled) {
    return;
  }
  const current = props.selected;
  emit(
    'update:selected',
    current.includes(chapterNo)
      ? current.filter((item) => item !== chapterNo)
      : [...current, chapterNo]
  );
}
</script>

<template>
  <div class="discussion-picker">
    <div class="discussion-picker-heading">
      <span class="aq-field-label">参考章节</span>
      <button
        type="button"
        class="aq-btn aq-btn-secondary discussion-picker-trigger"
        data-testid="discussion-reference-toggle"
        aria-controls="discussion-reference-picker"
        :aria-expanded="open"
        :disabled="disabled"
        @click="emit('update:open', !open)"
      >
        选择章节
      </button>
    </div>
    <ul
      v-if="selectedChapters.length"
      class="reference-chips discussion-picker-chips discussion-scrollbar"
      data-testid="discussion-reference-selected"
    >
      <li
        v-for="chapter in selectedChapters"
        :key="chapter.chapterNo"
        class="discussion-picker-chip"
      >
        <span :title="chapter.title"
          >第 {{ chapter.chapterNo }} 章{{ chapter.title ? ` ${chapter.title}` : '' }}</span
        >
        <button
          type="button"
          :disabled="disabled"
          :aria-label="`移除第 ${chapter.chapterNo} 章`"
          :data-testid="`discussion-reference-remove-${chapter.chapterNo}`"
          @click="toggle(chapter.chapterNo)"
        >
          移除
        </button>
      </li>
    </ul>
    <p v-else class="discussion-picker-empty" data-testid="discussion-reference-empty">
      未选参考章节
    </p>
    <div v-if="open" id="discussion-reference-picker" class="discussion-picker-popover">
      <label
        >搜索范围
        <select v-model="searchMode" :disabled="disabled">
          <option value="chapter">章节</option>
          <option value="foreshadow">未收线</option>
        </select></label
      >
      <input
        v-model="keyword"
        class="aq-field-input"
        aria-label="搜索参考章节"
        placeholder="按章号或标题搜索"
        data-testid="discussion-reference-search"
        :disabled="disabled"
      />
      <p v-if="!filteredChapters.length" class="discussion-picker-note">没有匹配的章节</p>
      <ul v-else class="discussion-picker-list discussion-scrollbar">
        <li v-for="chapter in filteredChapters" :key="chapter.chapterNo">
          <div class="reference-option-row">
            <label>
              <input
                type="checkbox"
                :checked="selected.includes(chapter.chapterNo)"
                :disabled="disabled"
                :data-testid="`discussion-reference-option-${chapter.chapterNo}`"
                @change="toggle(chapter.chapterNo)"
              />
              <span>第 {{ chapter.chapterNo }} 章 {{ chapter.title }}</span>
              <span v-if="chapter.summaryStale">摘要待更新</span>
            </label>
            <button
              type="button"
              class="aq-btn aq-btn-ghost reference-preview-trigger"
              :aria-label="`查看第 ${chapter.chapterNo} 章摘要`"
              :aria-expanded="previewChapterNo === chapter.chapterNo"
              @click="
                previewChapterNo =
                  previewChapterNo === chapter.chapterNo ? undefined : chapter.chapterNo
              "
            >
              摘要
            </button>
          </div>
          <p v-if="searchMode === 'foreshadow'">
            未收线：{{ findOpenThreads(chapter.summary, keyword) }}
            <RouterLink
              :to="{
                name: 'chapters',
                params: { id: projectId },
                query: { chapterNo: String(chapter.chapterNo) },
              }"
              >查看来源章节</RouterLink
            >
          </p>
          <div v-if="previewChapterNo === chapter.chapterNo" class="reference-preview">
            <template v-if="chapter.summary?.trim()">
              <p class="reference-preview-label">已保存摘要</p>
              <p class="reference-preview-text">{{ chapter.summary.trim() }}</p>
            </template>
            <p v-else class="reference-preview-label">暂无摘要，讨论会在有正文时使用摘录。</p>
          </div>
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.reference-option-row {
  display: flex;
  align-items: center;
  gap: var(--aq-space-xs);
}

.reference-option-row label {
  flex: 1;
  min-width: 0;
}

.reference-preview-trigger {
  flex: none;
  padding: 0.28rem 0.45rem;
  color: var(--aq-primary-hover);
  font-size: 0.75rem;
}

.reference-preview-trigger[aria-expanded='true'] {
  background: var(--aq-primary-soft);
}

.reference-preview {
  margin: 0.2rem 0 0.45rem 0.55rem;
  padding: 0.45rem 0.6rem;
  border-left: 2px solid var(--aq-primary-muted);
  background: var(--aq-surface-muted);
  overflow-wrap: anywhere;
}

.reference-preview-label {
  margin: 0;
  color: var(--aq-text-secondary);
  font-size: 0.75rem;
}

.reference-preview-text {
  margin: 0.3rem 0 0;
  white-space: pre-wrap;
  font-size: 0.82rem;
  line-height: 1.6;
}
</style>
