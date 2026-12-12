<script setup lang="ts">
import { computed } from 'vue';
import type { PersonaItem } from '../../services/api';
import { chapterPersonaStates } from '../../utils/chapterPersonaStates';

const props = defineProps<{
  chapterNo: number;
  contentHash?: string;
  personas: PersonaItem[];
  loading: boolean;
  error: boolean;
  hasContent: boolean;
  updateDisabled: boolean;
  updating: boolean;
}>();
const emit = defineEmits<{ update: [chapterNo: number]; retry: [] }>();

const rows = computed(() =>
  chapterPersonaStates(props.personas, props.chapterNo, props.contentHash)
);
</script>

<template>
  <section class="chapter-section" aria-label="章末人物状态" data-testid="chapter-persona-states">
    <div class="state-heading">
      <h5 class="state-title">章末人物状态</h5>
      <button
        type="button"
        class="aq-btn aq-btn-ghost state-action"
        :disabled="!hasContent || updateDisabled || updating"
        @click="emit('update', chapterNo)"
      >
        {{ updating ? '更新中…' : '更新本章人物状态' }}
      </button>
    </div>
    <p v-if="loading" class="state-message" role="status">正在读取人物状态…</p>
    <div v-else-if="error" class="state-retry">
      <p class="state-message" role="alert">人物状态读取失败。</p>
      <button type="button" class="aq-btn aq-btn-ghost state-action" @click="emit('retry')">
        重试
      </button>
    </div>
    <p v-else-if="!rows.length" class="state-message">
      {{ hasContent ? '本章暂无已记录的出场人物。' : '保存正文后可更新人物状态。' }}
    </p>
    <ul v-else class="state-list" role="list">
      <li v-for="row in rows" :key="row.id" class="state-row">
        <div class="state-person">
          <strong class="state-name">{{ row.name }}</strong>
          <span class="state-source">{{ row.label }}</span>
        </div>
        <p class="state-text">{{ row.text }}</p>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.state-heading,
.state-retry,
.state-person {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem 0.5rem;
}

.state-heading {
  justify-content: space-between;
  margin-bottom: 0.4rem;
}

.state-title {
  margin: 0;
  color: var(--aq-text);
  font-size: 0.82rem;
}

.state-action {
  font-size: 0.78rem;
}

.state-message {
  margin: 0;
  color: var(--aq-text-secondary);
  font-size: 0.875rem;
}

.state-retry .state-message {
  color: var(--aq-danger);
}

.state-list {
  display: grid;
  gap: 0.75rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.state-row {
  min-width: 0;
  padding-inline-start: 0.7rem;
  border-inline-start: 2px solid var(--aq-border);
  overflow-wrap: anywhere;
}

.state-name {
  color: var(--aq-text);
  font-size: 0.875rem;
}

.state-source {
  padding: 0.1rem 0.375rem;
  border-radius: var(--aq-radius-xs);
  background: var(--aq-surface-muted);
  color: var(--aq-text-secondary);
  font-size: 0.75rem;
}

.state-text {
  margin: 0.2rem 0 0;
  color: var(--aq-text);
  font-size: 0.875rem;
  line-height: 1.6;
  white-space: pre-wrap;
}
</style>
