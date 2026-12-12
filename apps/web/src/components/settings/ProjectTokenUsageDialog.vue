<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ProjectTokenUsage } from '../../services/api';

const props = defineProps<{
  open: boolean;
  usage: ProjectTokenUsage | null;
  loading: boolean;
  error: string;
}>();

const emit = defineEmits<{
  close: [];
  refresh: [];
  page: [page: number];
}>();

const operationLabels: Record<string, string> = {
  'new-chapter': '新章写作',
  'scene-draft': '按场成稿',
  'post-processing': '独立后处理',
};
const phaseLabels: Record<string, string> = {
  outline: '大纲',
  draft: '正文生成',
  'plot-context': '情节梳理',
  'scene-plan': '场景方案',
  'scene-draft': '场景成稿',
  'scene-review': '场景检查',
  'scene-fix-span': '局部修复',
  'identity-relations': '人物关系抽取',
  'structured-info': '正文结构解析',
  'relation-events': '关系事件抽取',
  'persona-state': '章末人物状态',
  'safety-rewrite': '内容安全改写',
  summary: '章节摘要',
};
const statusLabels: Record<string, string> = {
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
};
const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const dialogBody = ref<HTMLElement | null>(null);
const records = ref<HTMLUListElement | null>(null);

type UsageAttempt = ProjectTokenUsage['operations'][number]['attempts'][number];

function summarize(attempts: UsageAttempt[]) {
  let received = 0;
  let tokens: number | undefined;
  for (const { usage } of attempts) {
    if (!usage) continue;
    received++;
    if (usage.inputTokens !== undefined || usage.outputTokens !== undefined) {
      tokens = (tokens ?? 0) + (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
    }
  }
  return { received, tokens, count: attempts.length };
}

const operations = computed(() =>
  (props.usage?.operations ?? []).map((operation) => {
    const { attempts, history } = operation;
    const type = attempts[0]?.operationType;
    const summary = summarize(attempts);
    return {
      ...operation,
      name: history ? '未归类历史用量' : type ? (operationLabels[type] ?? type) : '类型未知',
      chapter: attempts[0]?.chapterNo,
      tokens: history ? history.input + history.output : summary.tokens,
      received: summary.received,
      phases: [...new Set(attempts.map(({ phase }) => phase))].map((phase) => ({
        label: phaseLabels[phase] ?? phase,
        key: phase,
        ...summarize(attempts.filter((attempt) => attempt.phase === phase)),
      })),
    };
  })
);

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : dateTime.format(date);
}

function formatTokens(value?: number) {
  return value?.toLocaleString() ?? '未知';
}

function navigate(page: number) {
  if (!props.loading && props.usage && page >= 1 && page <= props.usage.pages) emit('page', page);
}

function retry() {
  dialogBody.value?.focus({ preventScroll: true });
  emit('refresh');
}

watch(
  () => props.usage,
  () => {
    if (records.value) records.value.scrollTop = 0;
  }
);
</script>

<template>
  <a-modal
    :open="open"
    title="Token 用量明细"
    :width="680"
    :style="{ top: 'min(6vh, 3rem)' }"
    :z-index="1400"
    :wrap-props="{ 'aria-modal': true }"
    :footer="null"
    :destroy-on-close="true"
    @cancel="emit('close')"
  >
    <div ref="dialogBody" class="usage-body" tabindex="-1">
      <div v-if="error" class="usage-message">
        <p role="alert">{{ error }}</p>
        <a-button size="small" @click="retry">重新加载</a-button>
      </div>
      <p v-else-if="!usage" class="usage-message" role="status">正在加载用量明细…</p>
      <template v-else>
        <div class="usage-overview">
          <div>
            <p class="usage-coverage">
              <template v-if="usage.total.attempts">
                <span>模型调用 {{ usage.total.attempts }} 次</span>
                <span>输入回执 {{ usage.total.input.covered }} / {{ usage.total.attempts }}</span>
                <span>输出回执 {{ usage.total.output.covered }} / {{ usage.total.attempts }}</span>
              </template>
              <span v-else>无模型调用</span>
            </p>
            <p class="usage-scope">
              <time :datetime="usage.capturedSince">{{ formatDate(usage.capturedSince) }}</time>
              起仅统计已接入的文本模型用量，另含可核实的历史用量。
              <span v-if="usage.total.cache.covered">缓存命中已计入输入用量。</span>
            </p>
          </div>
          <a-button type="link" size="small" class="usage-refresh" @click="emit('refresh')">
            刷新用量
          </a-button>
        </div>

        <p v-if="!operations.length" class="usage-message">暂无用量记录。</p>
        <ul v-else ref="records" class="usage-records" role="list" aria-label="用量记录">
          <li v-for="operation in operations" :key="operation.operationId" class="usage-record">
            <details>
              <summary class="usage-record-heading">
                <span class="usage-record-main">
                  <strong>{{ operation.name }}</strong>
                  <span class="usage-record-meta">
                    <span v-if="operation.history">时间未知</span>
                    <time v-else :datetime="operation.createdAt">{{
                      formatDate(operation.createdAt)
                    }}</time>
                    <span>{{
                      operation.chapter == null ? '章节未知' : `第 ${operation.chapter} 章`
                    }}</span>
                  </span>
                </span>
                <span class="usage-record-total">
                  <strong v-if="operation.tokens !== undefined"
                    >{{ formatTokens(operation.tokens) }} Token</strong
                  >
                  <strong v-else>用量未知</strong>
                  <small v-if="operation.history">调用数未知</small>
                  <small v-else-if="!operation.attempts.length">无模型调用</small>
                  <small v-else
                    >回执 {{ operation.received }} / {{ operation.attempts.length }}</small
                  >
                </span>
                <span class="usage-chevron" aria-hidden="true"></span>
              </summary>

              <div class="usage-breakdown">
                <p v-if="operation.history">
                  已知输入 {{ formatTokens(operation.history.input) }} · 输出
                  {{ formatTokens(operation.history.output) }} · 阶段未知
                </p>
                <ul
                  v-if="operation.phases.length"
                  class="usage-phases"
                  role="list"
                  aria-label="阶段汇总"
                >
                  <li v-for="phase in operation.phases" :key="phase.key" class="usage-phase">
                    <span>
                      <strong>{{ phase.label }}</strong>
                      <small class="attempt-context">
                        {{ phase.count }} 次调用 · {{ phase.received }} 次有回执
                      </small>
                    </span>
                    <span class="phase-total">
                      {{
                        phase.tokens === undefined
                          ? '用量未知'
                          : `${formatTokens(phase.tokens)} Token`
                      }}
                    </span>
                  </li>
                </ul>
                <ul
                  v-if="operation.attempts.length || operation.events.length"
                  class="usage-attempts"
                  role="list"
                  aria-label="调用与复用明细"
                >
                  <li
                    v-for="attempt in operation.attempts"
                    :key="attempt.attemptId"
                    class="usage-attempt"
                  >
                    <div class="attempt-heading">
                      <strong>
                        {{ phaseLabels[attempt.phase] ?? attempt.phase }}
                        <template v-if="attempt.segmentNo != null">
                          · 第 {{ attempt.segmentNo }} 段</template
                        >
                      </strong>
                      <span class="attempt-status" :data-status="attempt.status">
                        {{ statusLabels[attempt.status ?? ''] ?? attempt.status ?? '进行中' }}
                      </span>
                    </div>
                    <span class="attempt-context">{{ attempt.model }}</span>
                    <span class="attempt-tokens">
                      输入 {{ formatTokens(attempt.usage?.inputTokens) }} · 输出
                      {{ formatTokens(attempt.usage?.outputTokens) }} · 缓存命中
                      {{ formatTokens(attempt.usage?.cacheTokens) }}
                    </span>
                  </li>
                  <li
                    v-for="event in operation.events"
                    :key="event.eventId"
                    class="usage-attempt usage-reuse"
                  >
                    <strong>
                      {{ phaseLabels[event.phase] ?? event.phase }}
                      <template v-if="event.segmentNo != null">
                        · 第 {{ event.segmentNo }} 段</template
                      >
                    </strong>
                    <span class="attempt-context">
                      {{ event.result === 'reused' ? 'Redis 复用' : event.result }} · 无模型调用
                    </span>
                  </li>
                </ul>
              </div>
            </details>
          </li>
        </ul>

        <div class="usage-pagination">
          <p v-if="loading" class="usage-progress" role="status">正在加载…</p>
          <a-button
            size="small"
            :aria-disabled="loading || usage.page <= 1"
            @click="navigate(usage.page - 1)"
          >
            上一页
          </a-button>
          <span aria-live="polite">{{ usage.page }} / {{ Math.max(usage.pages, 1) }}</span>
          <a-button
            size="small"
            :aria-disabled="loading || usage.page >= usage.pages"
            @click="navigate(usage.page + 1)"
          >
            下一页
          </a-button>
        </div>
      </template>
    </div>
  </a-modal>
</template>

<style scoped>
.usage-body {
  display: grid;
  gap: 0.75rem;
  color: var(--aq-text);
}

.usage-body p {
  margin: 0;
}

.usage-body:focus {
  outline: none;
}

.usage-overview {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.5rem;
}

.usage-coverage,
.usage-record-meta {
  display: flex;
  flex-wrap: wrap;
  column-gap: 0.75rem;
}

.usage-coverage {
  font-size: 0.8125rem;
  font-weight: 600;
}

.usage-scope,
.usage-record-meta,
.usage-record-total small,
.attempt-context,
.usage-progress {
  color: var(--aq-text-secondary);
  font-size: 0.75rem;
}

.usage-body .usage-scope {
  margin-top: 0.25rem;
}

.usage-refresh {
  flex: none;
  padding-inline: 0.25rem;
}

.usage-records {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: min(54dvh, 32rem);
  overflow-y: auto;
  overscroll-behavior-y: contain;
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius-sm);
}

.usage-record + .usage-record {
  border-top: 1px solid var(--aq-border);
}

.usage-record-heading {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 0.75rem;
  padding: 0.65rem 0.875rem;
  cursor: pointer;
  overflow-wrap: anywhere;
}

.usage-record-heading::-webkit-details-marker {
  display: none;
}

.usage-record-heading:hover,
details[open] > .usage-record-heading {
  background: var(--aq-surface-muted);
}

.usage-record-heading:focus-visible {
  outline: 2px solid var(--aq-primary-hover);
  outline-offset: -2px;
}

.usage-record-total {
  display: grid;
  justify-items: end;
  font-variant-numeric: tabular-nums;
}

.usage-chevron {
  width: 0.4rem;
  height: 0.4rem;
  border-right: 1px solid currentColor;
  border-bottom: 1px solid currentColor;
  transform: rotate(45deg) translateY(-20%);
}

details[open] .usage-chevron {
  transform: rotate(225deg) translateY(-20%);
}

.usage-breakdown {
  display: grid;
  gap: 0.625rem;
  padding: 0.75rem 0.875rem 0.875rem;
  border-top: 1px solid var(--aq-border);
  font-size: 0.8125rem;
  overflow-wrap: anywhere;
}

.usage-phases,
.usage-attempts {
  display: grid;
  gap: 0.375rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.usage-phase,
.usage-attempt {
  padding: 0.5rem 0.625rem;
  border-radius: var(--aq-radius-xs);
}

.usage-phase {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.5rem;
  background: var(--aq-primary-soft);
}

.usage-attempt {
  border: 1px solid var(--aq-border);
}

.usage-reuse {
  background: var(--aq-surface-muted);
}

.attempt-heading {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  gap: 0.25rem 0.5rem;
}

.attempt-status {
  color: var(--aq-text-secondary);
  font-size: 0.75rem;
}

.attempt-status[data-status='succeeded'] {
  color: var(--aq-primary-hover);
}

.attempt-status[data-status='failed'] {
  color: var(--aq-danger);
}

.usage-breakdown .attempt-context,
.attempt-tokens {
  display: block;
}

.phase-total,
.attempt-tokens {
  font-variant-numeric: tabular-nums;
}

.usage-message {
  display: grid;
  gap: 0.5rem;
  justify-items: center;
  padding: 1.5rem 0.5rem;
  background: var(--aq-surface-muted);
  border-radius: var(--aq-radius-sm);
  color: var(--aq-text-secondary);
}

.usage-pagination {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.5rem;
  font-size: 0.8125rem;
  font-variant-numeric: tabular-nums;
}

.usage-progress {
  margin-inline-end: auto;
}

.usage-pagination button[aria-disabled='true'] {
  border-color: var(--aq-border);
  background: var(--aq-surface-muted);
  color: var(--aq-text-secondary);
  cursor: not-allowed;
}

@media (max-width: 480px) {
  .usage-record-heading {
    gap: 0.5rem;
  }

  .usage-record-meta {
    display: grid;
  }
}
</style>
