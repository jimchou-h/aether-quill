<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    title: string;
    description?: string;
    open: boolean;
    panelId: string;
    meta?: Array<{ label: string; tone?: 'default' | 'success' | 'warning' }>;
  }>(),
  { description: '', meta: () => [] }
);

const emit = defineEmits<{
  'update:open': [value: boolean];
}>();

const contentId = computed(() => `${props.panelId}-body`);

function toggle() {
  emit('update:open', !props.open);
}
</script>

<template>
  <section class="settings-panel" :class="{ 'settings-panel--open': open }">
    <header class="settings-panel__header">
      <button
        class="settings-panel__toggle"
        type="button"
        :aria-expanded="open"
        :aria-controls="contentId"
        @click="toggle"
      >
        <svg class="settings-panel__chevron" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path
            d="M7.5 4.75 13 10l-5.5 5.25"
            stroke="currentColor"
            stroke-width="1.75"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        <span class="settings-panel__heading">
          <span class="settings-panel__title-row">
            <span class="settings-panel__title">{{ title }}</span>
            <span
              v-for="item in meta"
              :key="item.label"
              class="settings-panel__chip"
              :class="`settings-panel__chip--${item.tone ?? 'default'}`"
            >
              {{ item.label }}
            </span>
          </span>
          <span v-if="description" class="settings-panel__description">{{ description }}</span>
        </span>
      </button>
      <div v-if="open && $slots.actions" class="settings-panel__actions">
        <slot name="actions" />
      </div>
    </header>

    <div v-show="open" :id="contentId" class="settings-panel__body">
      <slot />
    </div>
  </section>
</template>

<style scoped>
.settings-panel {
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius);
  background: var(--aq-surface);
  margin-bottom: 1rem;
  overflow: hidden;
}

.settings-panel__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1rem 1.15rem;
}

.settings-panel__toggle {
  display: flex;
  flex: 1 1 auto;
  align-items: flex-start;
  gap: 0.7rem;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: none;
  border-radius: var(--aq-radius-sm);
  background: none;
  font: inherit;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.settings-panel__toggle:focus-visible {
  outline: 2px solid var(--aq-primary);
  outline-offset: 4px;
}

.settings-panel__chevron {
  flex: 0 0 auto;
  width: 20px;
  height: 20px;
  margin-top: 1px;
  color: var(--aq-text-muted);
  transition:
    transform var(--aq-transition),
    color var(--aq-transition);
}

.settings-panel--open .settings-panel__chevron {
  transform: rotate(90deg);
  color: var(--aq-primary);
}

.settings-panel__toggle:hover .settings-panel__title {
  color: var(--aq-primary-hover);
}

.settings-panel__heading {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  min-width: 0;
}

.settings-panel__title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.55rem;
}

.settings-panel__title {
  font-size: 1rem;
  font-weight: 600;
  line-height: 1.4;
  color: var(--aq-text);
  transition: color var(--aq-transition);
}

.settings-panel__description {
  font-size: 0.85rem;
  line-height: 1.5;
  color: var(--aq-text-secondary);
}

.settings-panel__chip {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--aq-border);
  border-radius: 999px;
  padding: 0.08rem 0.55rem;
  font-size: 0.76rem;
  font-weight: 500;
  line-height: 1.5;
  color: var(--aq-text-secondary);
  background: var(--aq-surface-muted);
}

.settings-panel__chip--success {
  border-color: #a7f3d0;
  color: #065f46;
  background: var(--aq-success-soft);
}

.settings-panel__chip--warning {
  border-color: #fde68a;
  color: #92400e;
  background: var(--aq-warning-soft);
}

.settings-panel__actions {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

.settings-panel__body {
  display: flex;
  flex-direction: column;
  gap: 1rem;
  padding: 1rem 1.15rem 1.15rem;
  border-top: 1px solid var(--aq-border);
}

@media (max-width: 720px) {
  .settings-panel__header {
    flex-direction: column;
    align-items: stretch;
  }

  .settings-panel__actions {
    justify-content: flex-start;
  }
}
</style>
