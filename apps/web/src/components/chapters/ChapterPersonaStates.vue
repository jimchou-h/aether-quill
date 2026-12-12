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
  updating: boolean;
}>();
const emit = defineEmits<{ update: [chapterNo: number]; retry: [] }>();
const rows = computed(() =>
  chapterPersonaStates(props.personas, props.chapterNo, props.contentHash)
);
</script>
<template>
  <section class="chapter-section" data-testid="chapter-persona-states">
    <div class="summary-heading">
      <h5 class="section-title">章末人物状态</h5>
      <button
        type="button"
        class="aq-btn aq-btn-ghost"
        :disabled="updating"
        @click="emit('update', chapterNo)"
      >
        {{ updating ? '更新中…' : '更新本章人物状态' }}
      </button>
    </div>
    <p v-if="loading">正在读取人物状态…</p>
    <p v-else-if="error" role="alert">
      人物状态读取失败。<button type="button" @click="emit('retry')">重试</button>
    </p>
    <p v-else-if="!rows.length">本章暂无已记录的出场人物，请更新人物状态。</p>
    <ul v-else>
      <li v-for="row in rows" :key="row.id">
        <strong>{{ row.name }}</strong> · {{ row.label }}：{{ row.text }}
      </li>
    </ul>
  </section>
</template>
