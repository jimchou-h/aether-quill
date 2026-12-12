<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, shallowRef, watch } from 'vue';
import { buildOptimizeDiffBundle, type OptimizeDiffBundle } from '../../utils/chapterOptimizeDiff';

const props = withDefaults(
  defineProps<{
    original?: string;
    originalTitle?: string;
    draftTitle?: string;
    draftDisabled?: boolean;
    canRestoreDraft?: boolean;
    workspace?: boolean;
    scopeLabel?: string;
    initialPane?: 'original' | 'draft';
    /** 流式未完成时关掉对照，避免每条 SSE 重算整章 diff */
    showDiff?: boolean;
    /** 只看红绿对照时关掉上下两栏编辑器，避免和工作台自己的成稿框重复 */
    showEditors?: boolean;
  }>(),
  {
    original: undefined,
    workspace: false,
    scopeLabel: '',
    initialPane: 'draft',
    showDiff: true,
    showEditors: true,
    originalTitle: '原文',
    draftTitle: '成稿（可编辑）',
  }
);

const emit = defineEmits<{ restoreDraft: [caret?: number] }>();
const draft = defineModel<string>({ required: true });
const hasOriginal = computed(() => props.original !== undefined);
const canCompare = computed(() => props.showDiff && hasOriginal.value);
const canOpenDraftEditor = computed(() => !props.draftDisabled || props.canRestoreDraft);
const workspaceView = shallowRef<'edit' | 'compare'>('compare');
const workspacePane = shallowRef(props.initialPane);
const workspaceScroll = { original: 0, selection: 0, draft: 0 };
const workspaceComparing = computed(() => canCompare.value && workspaceView.value === 'compare');
const workspaceDraftTitle = computed(() =>
  workspaceComparing.value || props.draftDisabled
    ? props.draftTitle.replace(/（可编辑）$/u, '')
    : props.draftTitle
);

/** 流式生成中用只读 pre，避免 textarea 每个合批都重绑整章 value。 */
const showStreamPreview = computed(() => props.draftDisabled === true && props.showDiff === false);
watch(showStreamPreview, (streaming) => {
  if (props.workspace && streaming) workspacePane.value = 'draft';
});

/** 流式预览只渲染末尾，布局成本与章长脱钩；完整正文仍在 model 里，结束后进可编辑框。 */
const STREAM_PREVIEW_CHARS = 3000;
const streamPreviewText = computed(() => {
  const text = draft.value;
  if (text.length <= STREAM_PREVIEW_CHARS) {
    return text;
  }
  return `…\n${text.slice(-STREAM_PREVIEW_CHARS)}`;
});

/**
 * 输入与对照拆开：编辑 textarea 不自动算 diff。
 * 仅在生成刚结束时自动算一次；之后改字会卸掉旧对照，需点「生成对照」。
 */
const diffBundle = shallowRef<OptimizeDiffBundle | null>(null);
const diffComputing = shallowRef(false);
const diffStale = shallowRef(false);
const diffMountKey = shallowRef(0);
let computeToken = 0;
let pendingOriginal = '';
let pendingDraft = '';
let syncedOriginal = '';
let syncedDraft = '';

function invalidateDiff() {
  computeToken += 1;
  diffBundle.value = null;
  diffComputing.value = false;
  diffStale.value = true;
  pendingOriginal = '';
  pendingDraft = '';
}

function clearDiffSurface() {
  computeToken += 1;
  diffBundle.value = null;
  diffComputing.value = false;
  diffStale.value = false;
  pendingOriginal = '';
  pendingDraft = '';
  syncedOriginal = '';
  syncedDraft = '';
}

function runDiff() {
  const sourceOriginal = props.original;
  if (!props.showDiff || sourceOriginal === undefined) {
    return;
  }

  const token = ++computeToken;
  const sourceDraft = draft.value;
  pendingOriginal = sourceOriginal;
  pendingDraft = sourceDraft;
  // 先销毁旧 DOM，再异步挂新树，避免对着旧 span 做错误 patch
  diffBundle.value = null;
  diffComputing.value = true;
  diffStale.value = false;

  const settleDiff = () => {
    if (token !== computeToken || !canCompare.value) {
      return;
    }
    diffBundle.value = buildOptimizeDiffBundle(sourceOriginal, sourceDraft);
    syncedOriginal = sourceOriginal;
    syncedDraft = sourceDraft;
    pendingOriginal = '';
    pendingDraft = '';
    diffMountKey.value += 1;
    diffComputing.value = false;
  };
  if (props.workspace) {
    return nextTick(settleDiff);
  }
  window.setTimeout(settleDiff, 0);
}

watch(
  canCompare,
  (ready) => {
    if (!ready) {
      clearDiffSurface();
      return;
    }
    // 流式/循环刚结束：自动出一次对照，之后改字需手动确认
    if (props.workspace) {
      workspaceScroll.original = 0;
      workspaceScroll.draft = 0;
      workspaceView.value = 'compare';
      workspacePane.value = 'draft';
    }
    runDiff();
  },
  { immediate: true }
);

watch(
  () => props.original,
  (value) => {
    if (!canCompare.value) {
      return;
    }
    if (value === syncedOriginal || value === pendingOriginal) {
      return;
    }
    if (diffBundle.value != null || diffComputing.value) {
      invalidateDiff();
    }
  }
);

watch(draft, (value) => {
  if (!canCompare.value) {
    return;
  }
  if (value === syncedDraft || value === pendingDraft) {
    return;
  }
  if (diffBundle.value != null || diffComputing.value || diffStale.value) {
    invalidateDiff();
  }
});

onBeforeUnmount(() => {
  computeToken += 1;
});

const inlineDiff = computed(
  () => diffBundle.value?.inline ?? { originalSegments: [], draftSegments: [] }
);
const addedCount = computed(() => diffBundle.value?.addedCount ?? 0);
const removedCount = computed(() => diffBundle.value?.removedCount ?? 0);
const modifiedCount = computed(() => diffBundle.value?.modifiedCount ?? 0);
const hasDiff = computed(() =>
  Boolean(diffBundle.value && props.original?.trim() && diffBundle.value.lines.length > 0)
);
const workspaceOriginal = computed(() =>
  hasDiff.value
    ? inlineDiff.value.originalSegments
    : [{ text: props.original ?? '', removed: false }]
);
const workspaceDraft = computed(() =>
  hasDiff.value ? inlineDiff.value.draftSegments : [{ text: draft.value, added: false }]
);

const draftTextareaRef = shallowRef<HTMLTextAreaElement | null>(null);
const workspaceOriginalContent = shallowRef<HTMLElement | null>(null);
const workspaceDraftContent = shallowRef<HTMLElement | null>(null);

function workspaceScrollElements() {
  const original = workspaceOriginalContent.value?.querySelector('pre, textarea');
  const draft = workspaceDraftContent.value?.querySelector('pre, textarea');
  // 按场成稿用整章输入框划选，对照中只展示本场原文，两处位置分别记录。
  return [
    [original instanceof HTMLTextAreaElement ? 'selection' : 'original', original],
    ['draft', draft],
  ] as const;
}

async function switchWorkspace(
  view: typeof workspaceView.value,
  pane: typeof workspacePane.value,
  refreshDiff = false
) {
  for (const [key, element] of workspaceScrollElements()) {
    if (element?.clientHeight) workspaceScroll[key] = element.scrollTop;
  }
  workspaceView.value = view;
  workspacePane.value = pane;
  if (refreshDiff && !diffBundle.value && !diffComputing.value) await runDiff();
  await nextTick();
  for (const [key, element] of workspaceScrollElements()) {
    if (element?.clientHeight) element.scrollTop = workspaceScroll[key];
  }
}

function showEditor(pane: 'original' | 'draft' = 'draft') {
  return switchWorkspace('edit', pane);
}

async function enterDraftEditor(caret?: number) {
  if (props.draftDisabled) {
    if (props.canRestoreDraft) emit('restoreDraft', caret);
    return;
  }
  await showEditor();
  const textarea =
    draftTextareaRef.value ??
    workspaceDraftContent.value?.querySelector<HTMLTextAreaElement>('textarea:not([disabled])');
  if (!textarea || textarea.disabled) return;
  textarea.focus({ preventScroll: true });
  if (caret !== undefined) textarea.setSelectionRange(caret, caret);
  textarea.scrollTop = workspaceScroll.draft;
}

function editFromComparison(event: MouseEvent) {
  if (!canOpenDraftEditor.value) return;
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed) return;
  const target = event.currentTarget;
  let caret: number | undefined;
  if (
    target instanceof HTMLElement &&
    selection?.anchorNode &&
    target.contains(selection.anchorNode)
  ) {
    const precedingText = document.createRange();
    precedingText.setStart(target, 0);
    precedingText.setEnd(selection.anchorNode, selection.anchorOffset);
    caret = precedingText.toString().length;
  }
  void enterDraftEditor(caret);
}

function showComparison() {
  return switchWorkspace('compare', workspacePane.value, true);
}

function focusDraftRange(start: number, end: number) {
  const textarea = draftTextareaRef.value;
  if (!textarea) {
    return false;
  }
  const length = draft.value.length;
  const safeStart = Math.max(0, Math.min(start, length));
  const safeEnd = Math.max(safeStart, Math.min(end, length));
  textarea.focus();
  textarea.setSelectionRange(safeStart, safeEnd);
  const ratio = length > 0 ? safeStart / length : 0;
  const scroller = props.workspace ? textarea : (textarea.parentElement ?? textarea);
  scroller.scrollTop = Math.max(0, (scroller.scrollHeight - scroller.clientHeight) * ratio - 60);
  return true;
}

function selectRange(start: number, end: number) {
  if (props.workspace && (workspaceComparing.value || workspacePane.value !== 'draft')) {
    void showEditor().then(() => focusDraftRange(start, end));
    return true;
  }
  return focusDraftRange(start, end);
}

defineExpose({ selectRange, showEditor, enterDraftEditor });
</script>

<template>
  <div v-if="workspace" class="rewrite-workspace">
    <div class="workspace-tools">
      <span v-if="scopeLabel" class="workspace-scope">{{ scopeLabel }}</span>
      <div class="workspace-tools-right">
        <div class="workspace-switch workspace-narrow-switch" role="group" aria-label="查看正文栏">
          <button
            type="button"
            :aria-pressed="workspacePane === 'original'"
            @click="switchWorkspace(workspaceView, 'original')"
          >
            原文
          </button>
          <button
            type="button"
            :aria-pressed="workspacePane === 'draft'"
            @click="switchWorkspace(workspaceView, 'draft')"
          >
            成稿
          </button>
        </div>
        <div
          v-if="canCompare || canRestoreDraft"
          class="workspace-switch"
          role="group"
          aria-label="成稿显示方式"
        >
          <button
            v-if="canCompare"
            type="button"
            :aria-pressed="workspaceComparing"
            @click="showComparison"
          >
            差异对照
          </button>
          <button
            type="button"
            :aria-pressed="!draftDisabled && !workspaceComparing"
            :disabled="!canOpenDraftEditor"
            @click="enterDraftEditor()"
          >
            编辑正文
          </button>
        </div>
        <slot name="tools" />
      </div>
    </div>
    <div
      class="workspace-papers"
      :class="{ 'diff-block': workspaceComparing && hasDiff }"
      :data-active-pane="workspacePane"
    >
      <section class="workspace-paper workspace-paper--original">
        <h4 class="workspace-paper-heading">{{ originalTitle }}</h4>
        <div ref="workspaceOriginalContent" class="workspace-paper-content">
          <pre
            v-if="workspaceComparing"
            class="original-text"
            :class="{ 'diff-pane diff-pane--original': hasDiff }"
          ><template v-for="(seg, idx) in workspaceOriginal" :key="`${diffMountKey}-${idx}`"><span :class="{ 'diff-removed-text': seg.removed }">{{ seg.text }}</span></template></pre>
          <slot v-else name="original-editor">
            <pre class="original-text">{{ original }}</pre>
          </slot>
        </div>
      </section>
      <section class="workspace-paper workspace-paper--draft">
        <h4 class="workspace-paper-heading">{{ workspaceDraftTitle }}</h4>
        <div ref="workspaceDraftContent" class="workspace-paper-content">
          <pre
            v-if="workspaceComparing"
            class="draft-input"
            :class="{
              'diff-pane diff-pane--draft': hasDiff,
              'workspace-editable-preview': canOpenDraftEditor,
            }"
            @click="editFromComparison"
          ><template v-for="(seg, idx) in workspaceDraft" :key="`${diffMountKey}-${idx}`"><span :class="{ 'diff-added-text': seg.added }">{{ seg.text }}</span></template></pre>
          <pre
            v-else-if="showStreamPreview && (!$slots['draft-editor'] || draft)"
            class="draft-input draft-stream-preview"
            >{{ streamPreviewText }}</pre
          >
          <slot v-else name="draft-editor">
            <textarea
              ref="draftTextareaRef"
              v-model="draft"
              class="draft-input"
              :aria-label="draftTitle"
              :disabled="draftDisabled"
            />
          </slot>
        </div>
      </section>
    </div>
    <p v-if="workspaceComparing && diffComputing" class="diff-pending" role="status">
      正在生成对照…
    </p>
    <button
      v-else-if="workspaceComparing && diffStale"
      type="button"
      class="workspace-refresh"
      @click="showComparison"
    >
      刷新对照
    </button>
  </div>
  <div v-else class="optimize-compare">
    <div
      v-if="showEditors"
      class="compare-grid compare-grid--editors"
      :class="{ 'compare-grid--single': !hasOriginal }"
    >
      <div v-if="hasOriginal" class="compare-panel">
        <h4 class="panel-title">{{ originalTitle ?? '原文' }}</h4>
        <pre class="original-text">{{ original }}</pre>
      </div>
      <div class="compare-panel">
        <h4 class="panel-title">{{ draftTitle ?? '成稿（可编辑）' }}</h4>
        <pre v-if="showStreamPreview" class="draft-input draft-stream-preview">{{
          streamPreviewText
        }}</pre>
        <textarea
          v-else
          ref="draftTextareaRef"
          v-model="draft"
          class="draft-input"
          :aria-label="draftTitle"
          :disabled="draftDisabled"
        />
      </div>
    </div>

    <div v-if="canCompare" class="diff-toolbar">
      <button type="button" class="diff-action" :disabled="diffComputing" @click="runDiff">
        {{ diffBundle ? '刷新对照' : '生成对照' }}
      </button>
      <p v-if="diffComputing" class="diff-pending">正在生成对照…</p>
      <p v-else-if="diffStale" class="diff-pending">文稿已改动，对照已清除；确认后点击生成。</p>
      <p v-else-if="!diffBundle" class="diff-pending">编辑不会自动刷新对照，改完后点按钮生成。</p>
    </div>
    <p v-else-if="hasOriginal" class="diff-pending">生成完成后显示对照</p>

    <div v-if="hasDiff" :key="diffMountKey" class="diff-block">
      <div class="diff-summary">
        <span class="diff-badge diff-removed">-{{ removedCount }} 删除</span>
        <span class="diff-badge diff-added">+{{ addedCount }} 新增</span>
        <span class="diff-badge diff-modified">~{{ modifiedCount }} 修改</span>
      </div>
      <div class="compare-grid compare-grid--diff">
        <div class="compare-panel">
          <h4 class="panel-title">原文（标红为删除）</h4>
          <pre
            class="diff-pane diff-pane--original"
          ><template v-for="(seg, idx) in inlineDiff.originalSegments" :key="'o-' + idx"><span :class="{ 'diff-removed-text': seg.removed }">{{ seg.text }}</span></template></pre>
        </div>
        <div class="compare-panel">
          <h4 class="panel-title">成稿（标绿为新增）</h4>
          <pre
            class="diff-pane diff-pane--draft"
          ><template v-for="(seg, idx) in inlineDiff.draftSegments" :key="'d-' + idx"><span :class="{ 'diff-added-text': seg.added }">{{ seg.text }}</span></template></pre>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.optimize-compare {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.compare-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  align-items: stretch;
}
.compare-grid--single {
  grid-template-columns: minmax(0, 1fr);
}
.compare-panel {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}
.compare-grid--editors .compare-panel {
  height: auto;
}
.panel-title {
  margin: 0 0 6px;
  font-size: 12px;
  font-weight: 600;
  color: #4b5563;
}
.original-text,
.draft-input {
  flex: 0 0 200px;
  margin: 0;
  height: 200px;
  min-height: 200px;
  max-height: 200px;
  overflow: auto;
  padding: 10px 12px;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 13px;
  line-height: 1.65;
  color: #111827;
  box-sizing: border-box;
}
.diff-pane {
  margin: 0;
  height: auto;
  max-height: none;
  overflow: visible;
  padding: 10px 12px;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 14px;
  line-height: 1.75;
  font-weight: 500;
  color: #111827;
  box-sizing: border-box;
}
.diff-pane--original {
  background: #fef2f2;
  border-color: #fecaca;
}
.diff-pane--draft {
  background: #f0fdf4;
  border-color: #bbf7d0;
}
.original-text {
  background: #f8fafc;
  font-family: inherit;
}
.draft-input {
  width: 100%;
  font-family: inherit;
  resize: none;
}
.draft-stream-preview {
  background: #fff;
}
.diff-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
}
.diff-action {
  flex: 0 0 auto;
  padding: 6px 12px;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  background: #fff;
  color: #0f172a;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}
.diff-action:hover:not(:disabled) {
  border-color: #94a3b8;
  background: #f8fafc;
}
.diff-action:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.diff-pending {
  margin: 0;
  padding: 2px 0;
  font-size: 12px;
  color: #6b7280;
}
.diff-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.diff-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.diff-badge {
  padding: 2px 8px;
  border-radius: 4px;
  font-size: 12px;
}
.diff-added {
  background: #4ade80;
  color: #14532d;
}
.diff-removed {
  background: #f87171;
  color: #7f1d1d;
}
.diff-modified {
  background: #fbbf24;
  color: #78350f;
}
.diff-removed-text {
  background: #ef4444;
  color: #1c1917;
  font-weight: 600;
  text-decoration: line-through;
  padding: 0.08em 0.16em;
  border-radius: 3px;
  box-decoration-break: clone;
  -webkit-box-decoration-break: clone;
}
.diff-added-text {
  background: #22c55e;
  color: #052e16;
  font-weight: 700;
  padding: 0.08em 0.16em;
  border-radius: 3px;
  box-decoration-break: clone;
  -webkit-box-decoration-break: clone;
}

.rewrite-workspace {
  min-width: 0;
}
.workspace-tools,
.workspace-tools-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
}
.workspace-tools {
  justify-content: space-between;
  margin-bottom: 8px;
}
.workspace-tools-right {
  margin-inline-start: auto;
}
.workspace-scope {
  color: var(--aq-text-secondary);
  font-size: 13px;
}
.workspace-switch {
  display: flex;
  gap: 2px;
  padding: 3px;
  border-radius: var(--aq-radius-xs);
  background: var(--aq-surface-muted);
}
.workspace-switch button,
.workspace-refresh {
  border: 0;
  border-radius: 4px;
  padding: 4px 9px;
  background: transparent;
  color: var(--aq-text-secondary);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.workspace-switch button[aria-pressed='true'] {
  background: var(--aq-surface);
  color: var(--aq-text);
  font-weight: 600;
}
.workspace-switch button:disabled {
  cursor: default;
  opacity: 0.55;
}
.workspace-switch button:focus-visible,
.workspace-refresh:focus-visible {
  outline: 2px solid var(--aq-primary);
  outline-offset: 1px;
}
.workspace-narrow-switch {
  display: none;
}
.workspace-papers {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0;
  min-width: 0;
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius-sm);
  overflow: clip;
}
.workspace-paper {
  min-width: 0;
  background: var(--aq-surface);
}
.workspace-paper--original {
  border-inline-end: 1px solid var(--aq-border);
  background: #f4f6f4;
}
.workspace-paper-heading {
  margin: 0;
  border-bottom: 1px solid var(--aq-border);
  padding: 8px 16px;
  color: var(--aq-text);
  font-size: 13px;
  font-weight: 600;
}
.workspace-paper-content {
  display: flex;
  flex-direction: column;
  height: clamp(270px, 51dvh, 720px);
  min-width: 0;
  color: #28352f;
}
.workspace-paper-content :is(.original-text, .draft-input) {
  flex: 1 1 auto;
  width: 100%;
  height: 100%;
  max-height: none;
  min-height: 0;
  padding: 14px 16px;
  overflow: auto;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: inherit;
  font:
    16px/1.85 'Noto Serif CJK SC',
    'Songti SC',
    'Microsoft YaHei',
    serif;
  overflow-wrap: anywhere;
}
.workspace-paper-content textarea:focus-visible {
  outline: 2px solid var(--aq-primary);
  outline-offset: -2px;
}
.workspace-paper-content .workspace-editable-preview {
  cursor: text;
}
.workspace-paper-content :deep(.diff-removed-text),
.workspace-paper-content :deep(.diff-added-text) {
  padding: 0;
  font-weight: inherit;
}
.workspace-paper-content .diff-removed-text {
  background: #f3e8e4;
  color: #683b32;
  text-decoration-thickness: 1px;
}
.workspace-paper-content .diff-added-text {
  background: #e1efe4;
  color: #20523c;
}
.workspace-refresh {
  margin-top: 6px;
  color: var(--aq-text);
}
@media (max-width: 680px) {
  .workspace-narrow-switch {
    display: flex;
  }
  .workspace-tools-right {
    width: 100%;
    justify-content: space-between;
  }
  .workspace-papers {
    grid-template-columns: minmax(0, 1fr);
  }
  .workspace-paper--original {
    border-inline-end: 0;
  }
  .workspace-papers[data-active-pane='original'] .workspace-paper--draft,
  .workspace-papers[data-active-pane='draft'] .workspace-paper--original {
    display: none;
  }
  .workspace-paper-content :is(.original-text, .draft-input),
  .workspace-paper-heading {
    padding-inline: 12px;
  }
}
@media (max-width: 720px) {
  .compare-grid {
    grid-template-columns: 1fr;
  }
}
</style>
