<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ChapterAiReviewFinding, ChapterAiReviewUnverifiedItem } from '../../services/api';
import type { AiReviewKeepRecord } from '../../utils/chapterAiReview';

const props = defineProps<{
  findings: ChapterAiReviewFinding[];
  unverified: ChapterAiReviewUnverifiedItem[];
  keptItems: AiReviewKeepRecord[];
  running: boolean;
  fixing: boolean;
  disabled: boolean;
  ran: boolean;
  stale: boolean;
  errorMessage?: string;
  infoMessage?: string;
  fixErrorMessage?: string;
  fixInfoMessage?: string;
  showUndoFix: boolean;
  canUndoFix: boolean;
}>();

const emit = defineEmits<{
  review: [];
  locate: [finding: ChapterAiReviewFinding];
  fix: [findingIds: string[]];
  keep: [finding: ChapterAiReviewFinding];
  unkeep: [keepId: string];
  undoFix: [];
}>();

const selectedIds = ref<string[]>([]);

watch(
  () => props.findings.map((finding) => finding.findingId).join('\u0000'),
  () => {
    const available = new Set(props.findings.map((finding) => finding.findingId));
    selectedIds.value = selectedIds.value.filter((id) => available.has(id));
  }
);

watch(
  () => props.stale,
  (stale) => {
    if (stale) {
      selectedIds.value = [];
    }
  }
);

const selectedCount = computed(() => selectedIds.value.length);
const fixDisabled = computed(
  () => props.fixing || props.running || props.disabled || props.stale || selectedCount.value === 0
);

function toggle(findingId: string) {
  if (props.fixing || props.disabled || props.stale) {
    return;
  }
  selectedIds.value = selectedIds.value.includes(findingId)
    ? selectedIds.value.filter((id) => id !== findingId)
    : [...selectedIds.value, findingId];
}

function emitFix() {
  if (fixDisabled.value) {
    return;
  }
  emit('fix', [...selectedIds.value]);
}

function locate(finding: ChapterAiReviewFinding) {
  if (props.running || props.stale) {
    return;
  }
  emit('locate', finding);
}

function keep(finding: ChapterAiReviewFinding) {
  if (props.fixing || props.disabled || props.stale) {
    return;
  }
  emit('keep', finding);
}

function unkeep(keepId: string) {
  if (props.fixing || props.disabled) {
    return;
  }
  emit('unkeep', keepId);
}

function quotePreview(quote: string) {
  return quote.length > 120 ? `${quote.slice(0, 120)}…` : quote;
}
</script>

<template>
  <div class="ai-review-panel">
    <div class="ai-review-head">
      <div>
        <h4 class="panel-title">AI 验收</h4>
        <p class="field-hint">
          只按项目设置里启用的验收规则检查当前完整工作稿；生成、修复和应用不会自动触发。保留一处后需手动再次验收，新清单会跳过该处。
        </p>
      </div>
      <button
        class="secondary-button"
        type="button"
        :disabled="disabled || running || fixing"
        @click="emit('review')"
      >
        {{ running ? '验收中…' : 'AI 验收' }}
      </button>
    </div>

    <p v-if="errorMessage" class="message message-error">{{ errorMessage }}</p>
    <p v-if="infoMessage && !errorMessage" class="message message-info">{{ infoMessage }}</p>

    <p v-if="stale" class="message message-info">
      工作稿已变化，上一轮验收结果已失效，请重新验收。
    </p>

    <template v-else-if="ran && !running">
      <p v-if="findings.length === 0" class="empty-state">未发现需处理项。</p>
      <p v-if="findings.length === 0 && keptItems.length" class="field-hint">
        另有 {{ keptItems.length }} 项已保留，再次验收时跳过。
      </p>

      <template v-else>
        <ul class="ai-review-list">
          <li v-for="finding in findings" :key="finding.findingId" class="ai-review-item">
            <label class="ai-review-check">
              <input
                type="checkbox"
                :checked="selectedIds.includes(finding.findingId)"
                :disabled="fixing || disabled || stale"
                @change="toggle(finding.findingId)"
              />
              勾选修复
            </label>
            <div class="ai-review-quote">“{{ quotePreview(finding.quote) }}”</div>
            <p class="ai-review-reason">{{ finding.reason }}</p>
            <p class="ai-review-rule">规则：{{ finding.ruleText }}</p>
            <p v-if="finding.instruction" class="field-hint">建议：{{ finding.instruction }}</p>
            <div class="ai-review-actions">
              <span class="field-hint">段落 {{ finding.paragraph || '—' }}</span>
              <button class="table-button" type="button" @click="locate(finding)">定位原文</button>
              <button
                class="table-button"
                type="button"
                :disabled="fixing || disabled || stale"
                @click="keep(finding)"
              >
                保留此处
              </button>
            </div>
          </li>
        </ul>

        <div class="ai-review-fixbar">
          <button class="primary-button" type="button" :disabled="fixDisabled" @click="emitFix">
            {{ fixing ? '修复中…' : `修复所选（${selectedCount}）` }}
          </button>
          <span class="field-hint">只替换勾选范围；其余正文与未勾选项保持原样。</span>
        </div>
      </template>

      <details v-if="unverified.length" class="ai-review-unverified">
        <summary>待确认 {{ unverified.length }} 项</summary>
        <ul>
          <li v-for="(item, index) in unverified" :key="`${item.ruleId}-${index}`">
            <div class="ai-review-quote">“{{ quotePreview(item.quote) }}”</div>
            <p class="field-hint">{{ item.reason }}</p>
            <p class="ai-review-rule">规则：{{ item.ruleText }}</p>
          </li>
        </ul>
      </details>
    </template>

    <details v-if="keptItems.length" class="ai-review-unverified">
      <summary>已保留 {{ keptItems.length }} 项（再次验收时跳过，可撤销）</summary>
      <ul>
        <li v-for="item in keptItems" :key="item.keepId">
          <div class="ai-review-quote">“{{ quotePreview(item.quote) }}”</div>
          <p class="ai-review-rule">规则：{{ item.ruleText }}</p>
          <div class="ai-review-actions">
            <span class="field-hint">仅保留当前稿这一处</span>
            <button
              class="table-button"
              type="button"
              :disabled="fixing || disabled"
              @click="unkeep(item.keepId)"
            >
              撤销保留
            </button>
          </div>
        </li>
      </ul>
    </details>

    <p v-if="fixErrorMessage" class="message message-error">{{ fixErrorMessage }}</p>
    <p v-if="fixInfoMessage && !fixErrorMessage" class="message message-info">
      {{ fixInfoMessage }}
    </p>

    <div v-if="showUndoFix" class="ai-review-undo">
      <button
        class="table-button"
        type="button"
        :disabled="!canUndoFix || fixing"
        @click="emit('undoFix')"
      >
        撤销本轮
      </button>
      <span v-if="!canUndoFix" class="field-hint">
        工作稿已变化，撤销不可用；旧修复结果不会被写回。
      </span>
    </div>
  </div>
</template>

<style scoped>
.ai-review-panel {
  margin-top: 16px;
  padding: 12px;
  border: 1px solid var(--border-color, #e5e7eb);
  border-radius: 8px;
  display: grid;
  gap: 8px;
}

.ai-review-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.ai-review-list,
.ai-review-unverified ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 10px;
}

.ai-review-item {
  border-left: 3px solid #f59e0b;
  padding-left: 10px;
  display: grid;
  gap: 4px;
}

.ai-review-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: #374151;
  cursor: pointer;
}

.ai-review-quote {
  font-weight: 600;
  word-break: break-all;
}

.ai-review-reason {
  margin: 0;
}

.ai-review-rule {
  margin: 0;
  color: #6b7280;
  font-size: 12px;
}

.ai-review-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}

.ai-review-fixbar,
.ai-review-undo {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.ai-review-unverified {
  margin-top: 8px;
}

.ai-review-unverified summary {
  cursor: pointer;
  color: #6b7280;
}
</style>
