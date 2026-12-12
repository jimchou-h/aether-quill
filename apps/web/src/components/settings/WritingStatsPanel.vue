<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { apiClient, type ProjectWritingStats, type ProjectTokenUsage } from '../../services/api';
import { presentErrorFromCaught } from '../../utils/pageFeedback';
import ProjectTokenUsageDialog from './ProjectTokenUsageDialog.vue';

const props = defineProps<{
  projectId: string;
}>();

const loading = ref(false);
const errorMessage = ref('');
const stats = ref<ProjectWritingStats | null>(null);
const usage = ref<ProjectTokenUsage | null>(null);
const usageError = ref('');
const usageOpen = ref(false);
const usageLoading = ref(false);

const usageValue = computed(() => {
  if (!usage.value) return usageLoading.value ? '加载中' : '不可用';
  const { attempts, input, output } = usage.value.total;
  if (attempts > 0 && input.tokens === undefined && output.tokens === undefined) return '未知';
  return ((input.tokens ?? 0) + (output.tokens ?? 0)).toLocaleString();
});

let statsRead = 0;
let usageRead = 0;
let mounted = true;
async function loadUsage(page = 1, cutoff?: string) {
  const read = ++usageRead;
  const project = props.projectId;
  const isCurrent = () => mounted && read === usageRead && project === props.projectId;
  usageError.value = '';
  usageLoading.value = true;
  try {
    const result = await apiClient.getProjectTokenUsage(project, page, cutoff);
    if (isCurrent()) usage.value = result;
  } catch {
    if (isCurrent()) {
      usageError.value = '用量暂不可用，请重试';
      usage.value = null;
    }
  } finally {
    if (isCurrent()) usageLoading.value = false;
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
function openUsage() {
  usageOpen.value = true;
  if (!usage.value && !usageError.value && !usageLoading.value) void loadUsage();
}

function closeUsage() {
  usageOpen.value = false;
  usageLoading.value = false;
  usageRead++;
}

function changeUsagePage(page: number) {
  if (usage.value) void loadUsage(page, usage.value.cutoff);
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
      <button class="aq-btn aq-btn-secondary" type="button" :disabled="loading" @click="loadStats">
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
        <div class="stat-card stat-card-usage">
          <div class="stat-heading">
            <span class="stat-label">AI 消耗 Token</span>
            <button class="usage-link" type="button" aria-haspopup="dialog" @click="openUsage">
              查看明细
            </button>
          </div>
          <strong class="stat-value">{{ usageValue }}</strong>
        </div>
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

      <ProjectTokenUsageDialog
        :open="usageOpen"
        :usage="usage"
        :loading="usageLoading"
        :error="usageError"
        @close="closeUsage"
        @refresh="loadUsage()"
        @page="changeUsagePage"
      />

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
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius);
  padding: 1rem;
  margin-bottom: 1rem;
  background: var(--aq-surface);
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
  color: var(--aq-text);
}

.stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(160px, 100%), 1fr));
  gap: 0.75rem;
  margin-bottom: 1rem;
}

.stat-card {
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius-sm);
  padding: 0.75rem;
  background: var(--aq-surface-muted);
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  overflow-wrap: anywhere;
}

.stat-card-usage {
  border-color: var(--aq-border-strong);
  background: var(--aq-primary-soft);
}

.stat-label {
  font-size: 0.82rem;
  line-height: 1.25rem;
  color: var(--aq-text-secondary);
}

.stat-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.25rem;
}

.usage-link {
  margin: -0.125rem -0.25rem;
  padding: 0.25rem;
  min-height: 24px;
  border: 0;
  border-radius: 3px;
  background: transparent;
  color: var(--aq-primary-hover);
  font: inherit;
  font-size: 0.75rem;
  white-space: nowrap;
  cursor: pointer;
}

.usage-link:hover {
  text-decoration: underline;
  text-underline-offset: 0.2em;
}

.stat-value {
  font-size: 1.15rem;
  font-variant-numeric: tabular-nums;
  color: var(--aq-text);
}

.chapter-stats {
  border-top: 1px solid var(--aq-border);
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
  color: var(--aq-text-secondary);
  padding: 0.35rem 0.5rem;
  border-radius: var(--aq-radius-xs);
  background: var(--aq-surface-muted);
}

.empty-hint {
  margin: 0;
  color: var(--aq-text-secondary);
  font-size: 0.88rem;
}

.message {
  margin-bottom: 0.75rem;
  font-size: 0.9rem;
}

.message-error {
  color: var(--aq-danger);
}
</style>
