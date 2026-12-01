<script setup lang="ts">
import type { ChapterAiReviewFinding, ChapterAiReviewUnverifiedItem } from '../../services/api';

const props = defineProps<{
  findings: ChapterAiReviewFinding[];
  unverified: ChapterAiReviewUnverifiedItem[];
  running: boolean;
  disabled: boolean;
  ran: boolean;
  stale: boolean;
  errorMessage?: string;
  infoMessage?: string;
}>();

const emit = defineEmits<{
  review: [];
  locate: [finding: ChapterAiReviewFinding];
}>();

function locate(finding: ChapterAiReviewFinding) {
  if (props.running || props.stale) {
    return;
  }
  emit('locate', finding);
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
          只按项目设置里启用的验收规则检查当前完整工作稿；生成、修复和应用不会自动触发。
        </p>
      </div>
      <button
        class="secondary-button"
        type="button"
        :disabled="disabled || running"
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

      <ul v-else class="ai-review-list">
        <li v-for="finding in findings" :key="finding.findingId" class="ai-review-item">
          <div class="ai-review-quote">“{{ quotePreview(finding.quote) }}”</div>
          <p class="ai-review-reason">{{ finding.reason }}</p>
          <p class="ai-review-rule">规则：{{ finding.ruleText }}</p>
          <p v-if="finding.instruction" class="field-hint">建议：{{ finding.instruction }}</p>
          <div class="ai-review-actions">
            <span class="field-hint">段落 {{ finding.paragraph || '—' }}</span>
            <button class="table-button" type="button" @click="locate(finding)">定位原文</button>
          </div>
        </li>
      </ul>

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

.ai-review-unverified {
  margin-top: 8px;
}

.ai-review-unverified summary {
  cursor: pointer;
  color: #6b7280;
}
</style>
