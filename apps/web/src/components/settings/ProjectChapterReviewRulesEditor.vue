<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { apiClient, type ProjectSettings } from '../../services/api';
import { presentErrorFromCaught, presentSuccess } from '../../utils/pageFeedback';

const CHAPTER_REVIEW_RULES_MAX = 50;
const RULE_TEXT_MAX = 2000;
const RULE_EXAMPLE_MAX = 1000;

interface ReviewRuleDraft {
  id: string;
  text: string;
  example: string;
  enabled: boolean;
}

const props = defineProps<{
  projectId: string;
}>();

const loading = ref(false);
const saving = ref(false);
const errorMessage = ref('');
const message = ref('');
const rules = ref<ReviewRuleDraft[]>([]);
let loadSeq = 0;

const enabledCount = computed(() => rules.value.filter((rule) => rule.enabled).length);
const atCapacity = computed(() => rules.value.length >= CHAPTER_REVIEW_RULES_MAX);

function createRuleId() {
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `rule-${random}`;
}

function toDrafts(settings: ProjectSettings): ReviewRuleDraft[] {
  return (settings.chapterReviewRules ?? []).map((rule) => ({
    id: rule.id,
    text: rule.text,
    example: rule.example ?? '',
    enabled: rule.enabled !== false,
  }));
}

function addRule() {
  if (atCapacity.value) {
    return;
  }
  rules.value.push({ id: createRuleId(), text: '', example: '', enabled: true });
}

function removeRule(id: string) {
  rules.value = rules.value.filter((rule) => rule.id !== id);
}

function validate(): string {
  for (let index = 0; index < rules.value.length; index += 1) {
    const rule = rules.value[index]!;
    const text = rule.text.trim();
    if (!text) {
      return `第 ${index + 1} 条验收规则正文不能为空`;
    }
    if (text.length > RULE_TEXT_MAX) {
      return `第 ${index + 1} 条验收规则超过 ${RULE_TEXT_MAX} 字`;
    }
    if (rule.example.trim().length > RULE_EXAMPLE_MAX) {
      return `第 ${index + 1} 条验收规则示例超过 ${RULE_EXAMPLE_MAX} 字`;
    }
  }
  return '';
}

async function load() {
  const seq = ++loadSeq;
  loading.value = true;
  errorMessage.value = '';
  try {
    const settings = await apiClient.getSettings(props.projectId);
    if (seq === loadSeq) {
      rules.value = toDrafts(settings);
    }
  } catch (error) {
    if (seq === loadSeq) {
      errorMessage.value = presentErrorFromCaught(error, '加载验收规则失败');
    }
  } finally {
    if (seq === loadSeq) {
      loading.value = false;
    }
  }
}

async function handleSave() {
  const validation = validate();
  if (validation) {
    errorMessage.value = validation;
    return;
  }
  saving.value = true;
  errorMessage.value = '';
  message.value = '';
  try {
    const settings = await apiClient.updateSettings(props.projectId, {
      chapterReviewRules: rules.value.map((rule) => ({
        id: rule.id,
        text: rule.text.trim(),
        ...(rule.example.trim() ? { example: rule.example.trim() } : {}),
        enabled: rule.enabled,
      })),
    });
    rules.value = toDrafts(settings);
    message.value = presentSuccess(
      enabledCount.value > 0
        ? `验收规则已保存（${enabledCount.value} 条启用）`
        : '验收规则已保存，但当前没有启用规则'
    );
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '保存验收规则失败');
  } finally {
    saving.value = false;
  }
}

watch(
  () => props.projectId,
  () => {
    if (props.projectId) {
      void load();
    }
  }
);

onMounted(() => {
  if (props.projectId) {
    void load();
  }
});
</script>

<template>
  <section class="panel">
    <div class="page-toolbar">
      <div>
        <h3 class="panel-title">AI 验收规则</h3>
        <p class="panel-subtitle">
          用自然语言写下本项目要盯的表达问题；方案改写与直接改写的成稿验收都只按这些启用规则检查。示例可写正反例，帮助模型区分该改与不该改。
        </p>
      </div>
      <button class="primary-button" type="button" :disabled="atCapacity" @click="addRule">
        新增规则
      </button>
    </div>

    <p v-if="errorMessage" class="message message-error">{{ errorMessage }}</p>
    <p v-if="message" class="message message-ok">{{ message }}</p>
    <p v-if="loading" class="message">正在加载验收规则...</p>

    <template v-else>
      <div class="table-toolbar">
        <span class="table-count">
          已用 {{ rules.length }} / {{ CHAPTER_REVIEW_RULES_MAX }} 条，启用 {{ enabledCount }} 条
        </span>
      </div>

      <p v-if="rules.length === 0" class="empty-state">
        还没有验收规则。添加后方可在成稿页使用「AI 验收」。
      </p>

      <div v-else class="rule-list">
        <article v-for="(rule, index) in rules" :key="rule.id" class="rule-item">
          <header class="rule-head">
            <strong>规则 {{ index + 1 }}</strong>
            <label class="rule-toggle">
              <input v-model="rule.enabled" type="checkbox" />
              启用
            </label>
            <button class="table-button danger" type="button" @click="removeRule(rule.id)">
              删除
            </button>
          </header>
          <label class="field-label">
            规则正文
            <textarea
              v-model="rule.text"
              class="field-input"
              rows="3"
              :maxlength="RULE_TEXT_MAX"
              placeholder="例如：紧张场面不要连续堆叠破折号；被打断的对白除外。"
            ></textarea>
          </label>
          <label class="field-label">
            示例（选填）
            <textarea
              v-model="rule.example"
              class="field-input"
              rows="2"
              :maxlength="RULE_EXAMPLE_MAX"
              placeholder="正例：被打断的对白保留破折号；反例：同一段三次以上滥用破折号。"
            ></textarea>
          </label>
        </article>
      </div>

      <div class="form-actions">
        <button class="primary-button" type="button" :disabled="saving" @click="handleSave">
          {{ saving ? '保存中...' : '保存验收规则' }}
        </button>
      </div>
    </template>
  </section>
</template>

<style scoped>
.rule-list {
  display: grid;
  gap: 12px;
}

.rule-item {
  border: 1px solid var(--border-color, #e5e7eb);
  border-radius: 8px;
  padding: 12px;
  display: grid;
  gap: 8px;
}

.rule-head {
  display: flex;
  align-items: center;
  gap: 12px;
}

.rule-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
}

.form-actions {
  margin-top: 16px;
}
</style>
