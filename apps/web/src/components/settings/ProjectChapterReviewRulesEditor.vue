<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router';
import { apiClient, type ProjectSettings } from '../../services/api';
import { presentErrorFromCaught, presentSuccess } from '../../utils/pageFeedback';
import { CHAPTER_REVIEW_RULES_MAX } from '../../utils/writingStyleGuide';
import SettingsCollapsiblePanel from './SettingsCollapsiblePanel.vue';

const RULE_TEXT_MAX = 2000;
const RULE_EXAMPLE_MAX = 1000;

interface ReviewRuleDraft {
  id: string;
  text: string;
  example: string;
  enabled: boolean;
}

interface ReviewRulePayload {
  id: string;
  text: string;
  example?: string;
  enabled?: boolean;
}

const props = defineProps<{
  projectId: string;
}>();

const expanded = ref(false);
const loading = ref(false);
const saving = ref(false);
const errorMessage = ref('');
const message = ref('');
const rules = ref<ReviewRuleDraft[]>([]);
const savedRules = ref<ReviewRuleDraft[]>([]);
const highlightedRuleId = ref('');
let loadSeq = 0;
let hasLoadedOnce = false;
let highlightTimer: ReturnType<typeof setTimeout> | null = null;

const enabledCount = computed(() => rules.value.filter((rule) => rule.enabled).length);
const atCapacity = computed(() => rules.value.length >= CHAPTER_REVIEW_RULES_MAX);
const dirty = computed(() => signature(rules.value) !== signature(savedRules.value));
const panelMeta = computed<Array<{ label: string; tone?: 'default' | 'success' | 'warning' }>>(
  () => [
    { label: `${rules.value.length} / ${CHAPTER_REVIEW_RULES_MAX} 条` },
    {
      label: `${enabledCount.value} 条启用`,
      tone: enabledCount.value > 0 ? ('success' as const) : ('default' as const),
    },
    ...(dirty.value ? [{ label: '未保存', tone: 'warning' as const }] : []),
  ]
);

function signature(list: ReviewRuleDraft[]) {
  return JSON.stringify(
    list.map((rule) => ({
      id: rule.id,
      text: rule.text.trim(),
      example: rule.example.trim(),
      enabled: rule.enabled,
    }))
  );
}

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

async function load(): Promise<boolean> {
  const seq = ++loadSeq;
  loading.value = true;
  errorMessage.value = '';
  try {
    const settings = await apiClient.getSettings(props.projectId);
    if (seq === loadSeq) {
      rules.value = toDrafts(settings);
      savedRules.value = toDrafts(settings);
      hasLoadedOnce = true;
    }
    return seq === loadSeq;
  } catch (error) {
    if (seq === loadSeq) {
      hasLoadedOnce = false;
      expanded.value = true;
      errorMessage.value = presentErrorFromCaught(error, '加载验收规则失败');
    }
    return false;
  } finally {
    if (seq === loadSeq) {
      loading.value = false;
    }
  }
}

async function handleSave() {
  if (!hasLoadedOnce) {
    errorMessage.value = '验收规则尚未加载成功，请刷新后再保存';
    return;
  }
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
    savedRules.value = toDrafts(settings);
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

function mergeRule(rule: ReviewRulePayload): boolean {
  if (rules.value.some((item) => item.id === rule.id)) {
    // 同 id 本地草稿可能含未保存编辑，只定位不覆盖
    return true;
  }
  if (rules.value.length >= CHAPTER_REVIEW_RULES_MAX) {
    return false;
  }
  const draft: ReviewRuleDraft = {
    id: rule.id,
    text: rule.text,
    example: rule.example ?? '',
    enabled: rule.enabled !== false,
  };
  rules.value = [...rules.value, draft];
  // 服务端原子追加已生效，同步基线，避免其它未保存编辑被误标为已保存或整组误报未保存。
  if (hasLoadedOnce) {
    savedRules.value = [...savedRules.value, { ...draft }];
  }
  return true;
}

async function focusRule(ruleId: string, rule?: ReviewRulePayload) {
  expanded.value = true;
  if (rule) {
    if (!hasLoadedOnce) {
      // 未成功载入服务端规则前不能只合并单条，否则保存会覆盖掉其余规则
      const loaded = await load();
      if (!loaded) {
        return;
      }
    }
    if (!mergeRule(rule)) {
      errorMessage.value = `验收规则已达 ${CHAPTER_REVIEW_RULES_MAX} 条上限，无法从文风指南加入新规则`;
      return;
    }
  } else {
    await load();
  }
  await nextTick();
  highlightedRuleId.value = ruleId;
  const target =
    document.getElementById(`chapter-review-rule-${ruleId}`) ??
    document.getElementById('chapter-review-rules');
  target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  if (highlightTimer) {
    clearTimeout(highlightTimer);
  }
  highlightTimer = setTimeout(() => {
    highlightedRuleId.value = '';
  }, 2400);
}

function handleReviewRulesFocus(event: Event) {
  const detail = (
    event as CustomEvent<{
      projectId: string;
      ruleId?: string;
      rule?: ReviewRulePayload;
    }>
  ).detail;
  if (detail?.projectId !== props.projectId) return;
  if (detail.ruleId) {
    void focusRule(detail.ruleId, detail.rule);
    return;
  }
  expanded.value = true;
  void load();
}

onBeforeRouteLeave(() => {
  if (!dirty.value) {
    return true;
  }
  return window.confirm('验收规则有未保存修改，确定离开当前页面吗？');
});

// 同一设置路由切换项目时不会触发离开守卫，需在更新前拦截并保留草稿。
onBeforeRouteUpdate((to, from) => {
  if (to.params.id === from.params.id || !dirty.value) {
    return true;
  }
  return window.confirm('验收规则有未保存修改，切换项目会丢弃这些修改，确定切换吗？');
});

watch(
  () => props.projectId,
  () => {
    hasLoadedOnce = false;
    expanded.value = false;
    rules.value = [];
    savedRules.value = [];
    if (props.projectId) {
      void load();
    }
  }
);

onMounted(() => {
  window.addEventListener('chapter-review-rules:focus', handleReviewRulesFocus);
  if (props.projectId) {
    void load();
  }
});

onUnmounted(() => {
  window.removeEventListener('chapter-review-rules:focus', handleReviewRulesFocus);
  if (highlightTimer) {
    clearTimeout(highlightTimer);
  }
});
</script>

<template>
  <SettingsCollapsiblePanel
    id="chapter-review-rules"
    v-model:open="expanded"
    panel-id="chapter-review-rules"
    title="AI 验收规则"
    description="写下本项目要盯的表达问题；成稿验收只按启用规则检查，示例可写正反例帮助模型区分。"
    :meta="panelMeta"
  >
    <template #actions>
      <button
        class="secondary-button"
        type="button"
        :disabled="atCapacity"
        :title="atCapacity ? `验收规则最多 ${CHAPTER_REVIEW_RULES_MAX} 条` : undefined"
        @click="addRule"
      >
        新增规则
      </button>
    </template>

    <p v-if="errorMessage" class="message message-error">{{ errorMessage }}</p>
    <p v-if="message" class="message message-ok">{{ message }}</p>
    <p v-if="loading" class="message">正在加载验收规则...</p>

    <template v-else>
      <p v-if="rules.length === 0" class="empty-state">
        还没有验收规则。添加后，成稿的「AI 验收」才会按启用规则检查。
      </p>

      <div v-else class="rule-list">
        <article
          v-for="(rule, index) in rules"
          :id="`chapter-review-rule-${rule.id}`"
          :key="rule.id"
          class="rule-card"
          :class="{
            'rule-card--highlight': highlightedRuleId === rule.id,
            'rule-card--disabled': !rule.enabled,
          }"
        >
          <header class="rule-card__head">
            <span class="rule-index">规则 {{ index + 1 }}</span>
            <label class="rule-switch">
              <input v-model="rule.enabled" type="checkbox" />
              {{ rule.enabled ? '启用' : '已停用' }}
            </label>
            <button
              class="action-button action-danger"
              type="button"
              :aria-label="`删除规则 ${index + 1}`"
              @click="removeRule(rule.id)"
            >
              删除
            </button>
          </header>
          <label class="rule-field">
            <span class="rule-field__label">规则正文</span>
            <textarea
              v-model="rule.text"
              class="field-textarea"
              rows="3"
              :maxlength="RULE_TEXT_MAX"
              placeholder="例如：紧张场面不要连续堆叠破折号；被打断的对白除外。"
            ></textarea>
          </label>
          <label class="rule-field">
            <span class="rule-field__label">示例（选填）</span>
            <textarea
              v-model="rule.example"
              class="field-textarea"
              rows="2"
              :maxlength="RULE_EXAMPLE_MAX"
              placeholder="正例：被打断的对白保留破折号；反例：同一段三次以上滥用破折号。"
            ></textarea>
          </label>
        </article>
      </div>

      <div class="rule-footer">
        <span v-if="dirty" class="rule-footer__hint">有未保存修改</span>
        <button
          class="primary-button"
          type="button"
          :disabled="saving || !dirty"
          @click="handleSave"
        >
          {{ saving ? '保存中...' : dirty ? '保存验收规则' : '已保存' }}
        </button>
      </div>
    </template>
  </SettingsCollapsiblePanel>
</template>

<style scoped>
.message {
  margin: 0;
  font-size: 0.85rem;
  color: var(--aq-text-secondary);
}

.empty-state {
  margin: 0;
  padding: 1.75rem 1rem;
  color: var(--aq-text-muted);
  font-size: 0.9rem;
  text-align: center;
}

.rule-list {
  display: grid;
  gap: 0.85rem;
}

.rule-card {
  display: grid;
  gap: 0.75rem;
  padding: 0.9rem 1rem 1rem;
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius-sm);
  background: var(--aq-surface);
  transition:
    border-color var(--aq-transition),
    box-shadow var(--aq-transition);
}

.rule-card:hover {
  border-color: var(--aq-primary-muted);
}

.rule-card--disabled {
  background: var(--aq-surface-muted);
}

.rule-card--highlight {
  border-color: var(--aq-warning);
  box-shadow: 0 0 0 2px rgb(217 119 6 / 16%);
}

.rule-card__head {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.rule-index {
  font-size: 0.9rem;
  font-weight: 600;
  color: var(--aq-text);
}

.rule-switch {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  margin-left: auto;
  font-size: 0.85rem;
  color: var(--aq-text-secondary);
  cursor: pointer;
}

.rule-field {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
}

.rule-field__label {
  font-size: 0.85rem;
  font-weight: 600;
  color: var(--aq-text);
}

.rule-card .field-textarea {
  min-height: 84px;
  line-height: 1.65;
}

.rule-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.75rem;
  padding-top: 0.15rem;
}

.rule-footer__hint {
  margin-right: auto;
  font-size: 0.8rem;
  color: var(--aq-text-muted);
}
</style>
