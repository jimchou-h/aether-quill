<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import { apiClient, type ProjectWritingStats, type ProjectTokenUsage } from '../../services/api';
import { presentErrorFromCaught } from '../../utils/pageFeedback';

const props = defineProps<{
  projectId: string;
}>();

const loading = ref(false);
const errorMessage = ref('');
const stats = ref<ProjectWritingStats | null>(null);
const usage = ref<ProjectTokenUsage | null>(null);
const usageError = ref('');
const usageOpen = ref(false);

type UsageOperation = ProjectTokenUsage['operations'][number];
function operationSummary(operation: UsageOperation, phase?: string) {
  const attempts = phase
    ? operation.attempts.filter((attempt) => attempt.phase === phase)
    : operation.attempts;
  const input = attempts.filter((attempt) => attempt.usage?.inputTokens !== undefined);
  const output = attempts.filter((attempt) => attempt.usage?.outputTokens !== undefined);
  const total = [
    ...input.map((attempt) => attempt.usage!.inputTokens!),
    ...output.map((attempt) => attempt.usage!.outputTokens!),
  ];
  return {
    count: attempts.length,
    received: attempts.filter((attempt) => attempt.usage !== undefined).length,
    tokens: total.length ? total.reduce((sum, value) => sum + value, 0) : undefined,
  };
}
function operationLabel(type?: string) {
  if (type === 'new-chapter') return '新章写作';
  if (type === 'scene-draft') return '按场成稿';
  if (type === 'post-processing') return '独立后处理';
  return type || '类型未知';
}
function phases(operation: UsageOperation) {
  return [...new Set(operation.attempts.map((attempt) => attempt.phase))];
}

let statsRead = 0;
let usageRead = 0;
let mounted = true;
async function loadUsage(page = 1, cutoff?: string) {
  const read = ++usageRead;
  const project = props.projectId;
  usageError.value = '';
  try {
    const result = await apiClient.getProjectTokenUsage(project, page, cutoff);
    if (mounted && read === usageRead && project === props.projectId) usage.value = result;
  } catch {
    if (mounted && read === usageRead && project === props.projectId) {
      usageError.value = '用量暂不可用，请重试';
      usage.value = null;
    }
  }
}
async function loadStats() {
  const read = ++statsRead;
  const project = props.projectId;
  loading.value = true;
  errorMessage.value = '';
  try {
    const [result] = await Promise.all([apiClient.getProjectStats(project), loadUsage()]);
    if (mounted && read === statsRead && project === props.projectId) stats.value = result;
  } catch (error) {
    if (mounted && read === statsRead && project === props.projectId) {
      errorMessage.value = presentErrorFromCaught(error, '加载写作统计失败');
      stats.value = null;
    }
  } finally {
    if (mounted && read === statsRead && project === props.projectId) loading.value = false;
  }
}
function toggleUsage() {
  usageOpen.value = !usageOpen.value;
  if (!usageOpen.value) usageRead++;
  else if (!usage.value && !usageError.value) void loadUsage();
}
watch(
  () => props.projectId,
  () => {
    statsRead++;
    usageRead++;
    stats.value = null;
    usage.value = null;
    usageOpen.value = false;
    errorMessage.value = '';
    usageError.value = '';
    void loadStats();
  },
  { immediate: true, flush: 'sync' }
);
onBeforeUnmount(() => {
  mounted = false;
  statsRead++;
  usageRead++;
});
</script>

<template>
  <section class="panel">
    <div class="panel-header">
      <h3 class="panel-title">写作统计</h3>
      <button class="secondary-button" type="button" :disabled="loading" @click="loadStats">
        {{ loading ? '刷新中...' : '刷新' }}
      </button>
    </div>

    <p v-if="errorMessage" class="message message-error">{{ errorMessage }}</p>
    <p v-if="loading && !stats" class="message">正在加载统计数据...</p>

    <template v-else-if="stats">
      <div class="stats-grid">
        <div class="stat-card">
          <span class="stat-label">项目总字数</span>
          <strong class="stat-value">{{ stats.totalCharCount.toLocaleString() }}</strong>
        </div>
        <button class="stat-card" type="button" @click="toggleUsage">
          <span class="stat-label">AI 消耗 Token</span>
          <strong class="stat-value">{{
            !usage
              ? '不可用'
              : usage.total.attempts &&
                  usage.total.input.tokens === undefined &&
                  usage.total.output.tokens === undefined
                ? '未知'
                : (
                    (usage.total.input.tokens ?? 0) + (usage.total.output.tokens ?? 0)
                  ).toLocaleString()
          }}</strong>
          <span>查看明细</span>
        </button>
        <div class="stat-card">
          <span class="stat-label">生成次数</span>
          <strong class="stat-value">{{ stats.generationTotal }}</strong>
        </div>
        <div class="stat-card">
          <span class="stat-label">成功 / 失败</span>
          <strong class="stat-value">
            {{ stats.generationCompleted }} / {{ stats.generationFailed }}
          </strong>
        </div>
      </div>

      <section v-if="usageOpen" aria-label="Token 用量明细">
        <p v-if="usageError">
          {{ usageError }} <button type="button" @click="loadUsage()">重试</button>
        </p>
        <template v-else-if="usage">
          <p>
            采集起点：{{ usage.capturedSince }}；仅包含已接入的文本模型操作，可核实的切点前 trace
            以未归类历史用量列示；其他历史和未接入调用不在此范围。
          </p>
          <p>
            请求 {{ usage.total.attempts }} 次；输入回执 {{ usage.total.input.covered }} /
            {{ usage.total.attempts }}，输出回执 {{ usage.total.output.covered }} /
            {{ usage.total.attempts }}
          </p>
          <p v-if="!usage.operations.length">暂无用量记录。</p>
          <details v-for="operation in usage.operations" :key="operation.operationId">
            <summary>
              {{ operation.history ? '时间未知' : operation.createdAt }} ·
              {{
                operation.history
                  ? '未归类历史用量'
                  : operationLabel(operation.attempts[0]?.operationType)
              }}
              ·
              {{
                operation.attempts[0]?.chapterNo
                  ? `第 ${operation.attempts[0].chapterNo} 章`
                  : '章节未知'
              }}
              · {{ operation.history ? '调用数未知' : `${operation.attempts.length} 次调用` }}
            </summary>
            <p v-if="!operation.history">
              已知 Token {{ operationSummary(operation).tokens ?? '未知' }} · 回执
              {{ operationSummary(operation).received }} / {{ operationSummary(operation).count }}
            </p>
            <p v-for="phase in phases(operation)" :key="phase">
              {{ phase }}：已知 Token {{ operationSummary(operation, phase).tokens ?? '未知' }} ·
              回执 {{ operationSummary(operation, phase).received }} /
              {{ operationSummary(operation, phase).count }}
            </p>
            <p v-if="operation.history">
              已知输入 {{ operation.history.input }} · 输出
              {{ operation.history.output }}；章节、阶段及调用数未知。
            </p>
            <ul>
              <li v-for="attempt in operation.attempts" :key="attempt.attemptId">
                {{ attempt.phase }} · {{ attempt.segmentNo ? `第 ${attempt.segmentNo} 段 · ` : ''
                }}{{ attempt.model }} · {{ attempt.status || '进行中' }} · 输入
                {{ attempt.usage?.inputTokens ?? '未知' }} · 输出
                {{ attempt.usage?.outputTokens ?? '未知' }} · 缓存
                {{ attempt.usage?.cacheTokens ?? '未知' }}
              </li>
              <li v-for="event in operation.events" :key="event.eventId">
                {{ event.phase }} · 复用 · 无模型调用
              </li>
            </ul>
          </details>
          <button
            type="button"
            :disabled="usage.page <= 1"
            @click="loadUsage(usage.page - 1, usage.cutoff)"
          >
            上一页
          </button>
          <span> {{ usage.page }} / {{ Math.max(usage.pages, 1) }} </span>
          <button
            type="button"
            :disabled="usage.page >= usage.pages"
            @click="loadUsage(usage.page + 1, usage.cutoff)"
          >
            下一页
          </button>
        </template>
      </section>

      <div v-if="stats.chapterCharCounts.length > 0" class="chapter-stats">
        <h4 class="sub-title">各章字数</h4>
        <ul class="chapter-list">
          <li v-for="item in stats.chapterCharCounts" :key="item.chapterNo" class="chapter-row">
            <span>第 {{ item.chapterNo }} 章</span>
            <span>{{ item.charCount.toLocaleString() }} 字</span>
          </li>
        </ul>
      </div>
      <p v-else class="empty-hint">暂无章节数据。</p>
    </template>
  </section>
</template>

<style scoped>
.panel {
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  padding: 1rem;
  margin-bottom: 1rem;
  background: #fff;
}

.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 0.75rem;
}

.panel-title {
  margin: 0;
}

.sub-title {
  margin: 0 0 0.5rem;
  font-size: 0.9rem;
  color: #374151;
}

.stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 0.75rem;
  margin-bottom: 1rem;
}

.stat-card {
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  padding: 0.75rem;
  background: #f9fafb;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.stat-label {
  font-size: 0.82rem;
  color: #6b7280;
}

.stat-value {
  font-size: 1.15rem;
  color: #111827;
}

.chapter-stats {
  border-top: 1px solid #e5e7eb;
  padding-top: 0.75rem;
}

.chapter-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  max-height: 280px;
  overflow-y: auto;
}

.chapter-row {
  display: flex;
  justify-content: space-between;
  font-size: 0.88rem;
  color: #4b5563;
  padding: 0.35rem 0.5rem;
  border-radius: 6px;
  background: #f9fafb;
}

.empty-hint {
  margin: 0;
  color: #9ca3af;
  font-size: 0.88rem;
}

.message {
  margin-bottom: 0.75rem;
  font-size: 0.9rem;
}

.message-error {
  color: #b42318;
}

.secondary-button {
  border: 1px solid #d1d5db;
  background: #fff;
  color: #374151;
  border-radius: 6px;
  padding: 0.4rem 0.75rem;
  cursor: pointer;
  font-size: 0.85rem;
}

.secondary-button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
</style>
