<template>
  <section
    v-if="open"
    class="next-discussion-panel"
    data-testid="next-chapter-discussion-panel"
    aria-label="下一章讨论"
  >
    <header class="next-discussion-header">
      <div>
        <strong>讨论下一章</strong>
        <span class="next-discussion-target">第 {{ targetChapterNo }} 章</span>
      </div>
      <button
        type="button"
        class="aq-btn aq-btn-ghost"
        data-testid="discussion-close"
        @click="$emit('close')"
      >
        收起
      </button>
    </header>

    <p class="next-discussion-note">
      {{
        targetError
          ? '目标章确认失败。可点击重新确认，或收起后重开；确认前不能发送。'
          : targetPending
            ? '正在确认目标章…确认前可以先输入，但发送、整理和采纳会锁定。'
            : '对话按项目与目标章保存在当前浏览器。引用前文的回答会标注章号。'
      }}
      <button
        v-if="targetError"
        type="button"
        class="aq-btn aq-btn-ghost"
        data-testid="discussion-retry-target"
        @click="$emit('retry-target')"
      >
        重新确认
      </button>
    </p>

    <div class="next-discussion-field aq-field-group">
      <label class="aq-field-label" for="discussion-direction-input">已选方向</label>
      <input
        id="discussion-direction-input"
        class="aq-field-input"
        :value="direction"
        :disabled="targetPending"
        data-testid="discussion-direction"
        placeholder="例如：第二个方向，但揭晓留到下一章"
        @input="onDirectionInput"
      />
    </div>

    <div ref="listEl" class="next-discussion-messages" data-testid="discussion-messages">
      <p v-if="messages.length === 0" class="next-discussion-empty">
        还没有讨论。先说说卡在哪里，或直接给出你想试的方向。
      </p>
      <article
        v-for="(message, index) in messages"
        :key="index"
        class="next-discussion-message"
        :class="[
          `next-discussion-message--${message.role}`,
          { 'is-incomplete': message.incomplete },
        ]"
      >
        <div class="next-discussion-role">
          <span>{{ message.role === 'user' ? '作者' : '助手' }}</span>
          <span v-if="message.incomplete" class="next-discussion-incomplete">未完成</span>
        </div>
        <MarkdownContent :source="message.content" :throttle-ms="streaming ? 200 : 0">
          <template #empty><span>…</span></template>
        </MarkdownContent>
      </article>
    </div>

    <p v-if="error" class="next-discussion-error" role="alert" data-testid="discussion-error">
      {{ error }}<button type="button" :disabled="targetPending" @click="retry">重试</button>
    </p>

    <footer class="next-discussion-composer">
      <div class="aq-field-group">
        <label class="aq-field-label" for="discussion-input-field">把想法发给我</label>
        <textarea
          id="discussion-input-field"
          v-model="draft"
          class="aq-field-textarea"
          data-testid="discussion-input"
          rows="2"
          placeholder="例如：蓝铜钥匙为什么打不开门？"
          :disabled="streaming"
          @keydown.enter.exact.prevent="submit"
        ></textarea>
      </div>
      <div class="next-discussion-actions">
        <button
          type="button"
          class="aq-btn aq-btn-secondary"
          data-testid="discussion-organize"
          :disabled="targetPending || !canOrganize"
          @click="organize"
        >
          {{ organizing ? '整理中…' : '整理成章节大纲' }}
        </button>
        <button
          type="button"
          class="aq-btn aq-btn-primary"
          data-testid="discussion-send"
          :disabled="targetPending || !draft.trim() || streaming"
          @click="submit"
        >
          {{ streaming ? '讨论中…' : '发送' }}
        </button>
      </div>
    </footer>

    <section v-if="outlineDraft" class="next-discussion-outline" data-testid="discussion-outline">
      <div class="aq-field-group">
        <label class="aq-field-label" for="discussion-outline-field">章节大纲草案</label>
        <textarea
          id="discussion-outline-field"
          :value="editableOutline"
          class="aq-field-textarea"
          rows="6"
          :disabled="targetPending"
          data-testid="discussion-outline-input"
          @input="onOutlineInput"
        ></textarea>
      </div>
      <div class="next-discussion-actions">
        <button
          type="button"
          class="aq-btn aq-btn-primary"
          data-testid="discussion-adopt"
          :disabled="targetPending || !editableOutline.trim()"
          @click="adopt"
        >
          采纳到工作台
        </button>
      </div>
    </section>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';

import { apiClient } from '../../services/api';
import MarkdownContent from '../common/MarkdownContent.vue';
import { useAuthStore } from '../../stores/auth';
import { useNextChapterDiscussion } from '../../composables/useNextChapterDiscussion';
import {
  createNextChapterDiscussionIdbStorage,
  nextChapterDiscussionSessionKey,
  type NextChapterDiscussionSessionRecord,
} from '../../services/nextChapterDiscussionStorage';

const props = defineProps<{
  projectId: string;
  targetChapterNo: number;
  open: boolean;
  /** 服务端尚未确认目标章：作者可输入，但发送/整理/采纳不可用。 */
  targetPending: boolean;
  targetError?: boolean;
}>();
const emit = defineEmits<{
  (event: 'close'): void;
  (event: 'retry-target'): void;
  (
    event: 'adopt',
    payload: {
      outlineText: string;
      goal: string;
      evidenceRefs: NextChapterDiscussionSessionRecord['evidenceRefs'];
    }
  ): void;
}>();

const auth = useAuthStore();
const storage = createNextChapterDiscussionIdbStorage();
const draft = ref('');
const listEl = ref<HTMLElement | null>(null);
let savedKey = '';
let detached = false;

const chat = useNextChapterDiscussion({
  projectId: () => props.projectId,
  targetChapterNo: () => props.targetChapterNo,
  api: apiClient,
  onSnapshot: (snapshot) => {
    const userId = auth.user?.userId ?? '';
    // 目标章确认前不写入会话与草案字段，避免临时改动落到旧章存档。
    if (!userId || detached || props.targetPending) {
      return;
    }
    const key = nextChapterDiscussionSessionKey(userId, props.projectId, props.targetChapterNo);
    void storage.save({
      key,
      messages: snapshot.messages,
      selectedDirection: snapshot.selectedDirection,
      outlineDraft: snapshot.outlineDraft,
      ...(snapshot.editedOutline !== undefined ? { editedOutline: snapshot.editedOutline } : {}),
      evidenceRefs: snapshot.evidenceRefs,
      updatedAt: new Date().toISOString(),
    });
  },
});

const messages = computed(() => chat.messages.value);
const streaming = computed(() => chat.streaming.value);
const organizing = computed(() => chat.organizing.value);
const error = computed(() => chat.error.value);
const direction = computed(() => chat.selectedDirection.value);
const outlineDraft = computed(() => chat.outlineDraft.value);
const editableOutline = computed(() => chat.editedOutline.value);
const canOrganize = computed(
  () => !streaming.value && !organizing.value && messages.value.length > 0
);

watch(
  [() => props.projectId, () => auth.user?.userId ?? '', () => props.targetChapterNo],
  async ([projectId, userId, targetChapterNo]) => {
    detached = false;
    chat.detach();
    savedKey = nextChapterDiscussionSessionKey(userId, projectId, targetChapterNo);
    if (!userId) {
      return;
    }
    const restored = await storage.load(savedKey);
    if (detached || restored?.key !== savedKey) {
      return;
    }
    chat.hydrate({
      messages: restored?.messages ?? [],
      selectedDirection: restored?.selectedDirection ?? '',
      outlineDraft: restored?.outlineDraft ?? '',
      ...(restored?.editedOutline !== undefined ? { editedOutline: restored.editedOutline } : {}),
      evidenceRefs: restored?.evidenceRefs ?? [],
    });
  },
  { immediate: true }
);

watch(
  () => messages.value.length,
  async () => {
    await nextTick();
    if (listEl.value) {
      listEl.value.scrollTop = listEl.value.scrollHeight;
    }
  }
);

function onOutlineInput(event: Event) {
  chat.setEditedOutline((event.target as HTMLTextAreaElement).value);
}

function onDirectionInput(event: Event) {
  chat.setDirection((event.target as HTMLInputElement).value);
}

async function submit() {
  if (props.targetPending) {
    return;
  }
  const question = draft.value;
  draft.value = '';
  await chat.send(question);
}

async function retry() {
  if (props.targetPending) {
    return;
  }
  if (chat.errorKind.value === 'outline') {
    await organize();
    return;
  }
  await chat.send('请继续刚才的讨论。');
}

async function organize() {
  if (props.targetPending) {
    return;
  }
  const lastUser = [...messages.value].reverse().find((message) => message.role === 'user');
  await chat.organize(lastUser?.content ?? direction.value);
}

function adopt() {
  if (props.targetPending) {
    return;
  }
  emit('adopt', {
    outlineText: editableOutline.value.trim(),
    goal: direction.value,
    evidenceRefs: chat.evidenceRefs.value.map((ref) => ({
      ...ref,
      hits: [...ref.hits],
    })),
  });
}

onBeforeUnmount(() => {
  detached = true;
  void savedKey;
});
</script>

<style scoped>
/* 与工作台其它栏一致：扁平卡片、边框分区、无渐变与阴影。 */
.next-discussion-panel {
  display: flex;
  flex-direction: column;
  min-width: 320px;
  max-width: 420px;
  max-height: calc(100vh - 7rem);
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius);
  background: var(--aq-surface);
  color: var(--aq-text);
  overflow: hidden;
}

.next-discussion-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.65rem 0.85rem;
  border-bottom: 1px solid var(--aq-border);
  background: var(--aq-surface-muted);
}

.next-discussion-header > div {
  display: flex;
  align-items: baseline;
  gap: 0.55rem;
  min-width: 0;
}

.next-discussion-header strong {
  font-family: var(--aq-font-display, Georgia, serif);
  font-size: 0.98rem;
  font-weight: 600;
}

.next-discussion-target {
  padding: 0.1rem 0.45rem;
  border-radius: 6px;
  background: var(--aq-primary-soft);
  color: var(--aq-primary);
  font-size: 0.72rem;
  font-weight: 600;
  white-space: nowrap;
}

.next-discussion-note {
  margin: 0;
  padding: 0.55rem 0.85rem;
  border-bottom: 1px solid var(--aq-border);
  color: var(--aq-text-secondary);
  font-size: 0.8rem;
  line-height: 1.55;
}

.next-discussion-field {
  padding: 0.85rem 0.85rem 0;
  margin-bottom: 0;
}

.next-discussion-messages {
  flex: 1;
  min-height: 180px;
  max-height: 42vh;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
  padding: 0.85rem;
  scrollbar-width: thin;
}

.next-discussion-empty {
  margin: 0;
  padding: 1.5rem 1rem;
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius-sm);
  background: var(--aq-surface-muted);
  color: var(--aq-text-muted);
  font-size: 0.84rem;
  line-height: 1.6;
  text-align: center;
}

.next-discussion-message {
  padding: 0.55rem 0.7rem;
  border-left: 2px solid var(--aq-border-strong);
  background: var(--aq-surface-muted);
  font-size: 0.86rem;
  line-height: 1.65;
}

.next-discussion-message--user {
  border-left-color: var(--aq-primary);
  background: var(--aq-primary-soft);
}

.next-discussion-message.is-incomplete {
  opacity: 0.72;
  border-left-style: dashed;
}

.next-discussion-role {
  display: flex;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.25rem;
  color: var(--aq-text-secondary);
  font-size: 0.74rem;
  font-weight: 600;
}

.next-discussion-incomplete {
  color: var(--aq-warning);
}

.next-discussion-error {
  margin: 0 0.85rem;
  padding: 0.5rem 0.65rem;
  border-left: 3px solid var(--aq-danger);
  background: var(--aq-danger-soft);
  color: var(--aq-danger);
  font-size: 0.8rem;
}

.next-discussion-error button {
  margin-left: 0.5rem;
  padding: 0;
  border: none;
  background: none;
  color: inherit;
  cursor: pointer;
  text-decoration: underline;
}

.next-discussion-composer {
  padding: 0.85rem;
  border-top: 1px solid var(--aq-border);
  background: var(--aq-surface);
}

.next-discussion-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 0.7rem;
  padding-top: 0.7rem;
  border-top: 1px solid var(--aq-border);
}

.next-discussion-outline {
  padding: 0.85rem;
  border-top: 1px solid var(--aq-border);
  background: var(--aq-surface-muted);
}
</style>
