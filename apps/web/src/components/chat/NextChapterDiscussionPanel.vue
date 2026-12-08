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
        sessionStatus === 'error'
          ? '旧会话读取失败，发送与整理已锁定，避免覆盖浏览器存档。'
          : targetError
            ? '目标章确认失败。可点击重新确认，或收起后重开；确认前不能发送。'
            : writesLocked
              ? '正在确认目标章并恢复旧会话…确认前可以先输入，但发送、整理和采纳会锁定。'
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
      <button
        v-if="sessionStatus === 'error'"
        type="button"
        class="aq-btn aq-btn-ghost"
        data-testid="discussion-retry-session"
        @click="retrySession"
      >
        重新读取
      </button>
    </p>

    <div class="next-discussion-field aq-field-group">
      <label class="aq-field-label" for="discussion-direction-input">已选方向</label>
      <input
        id="discussion-direction-input"
        class="aq-field-input"
        :value="direction"
        :disabled="writesLocked"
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
        <p
          v-if="message.role === 'assistant'"
          class="next-discussion-report"
          data-testid="discussion-persona-report"
        >
          本次带入角色卡：{{ formatPersonaCardReport(message.personaCards) }}
        </p>
      </article>
    </div>

    <p v-if="error" class="next-discussion-error" role="alert" data-testid="discussion-error">
      {{ error }}<button type="button" :disabled="writesLocked" @click="retry">重试</button>
    </p>

    <footer class="next-discussion-composer">
      <div class="next-discussion-persona">
        <div class="next-discussion-persona-head">
          <span class="aq-field-label">角色卡（手动勾选）</span>
          <button
            type="button"
            class="aq-btn aq-btn-ghost"
            data-testid="discussion-persona-toggle"
            :disabled="writesLocked"
            @click="personaPickerOpen = !personaPickerOpen"
          >
            {{ personaPickerOpen ? '收起选项' : '选择角色卡' }}
          </button>
        </div>
        <div
          v-if="selectedCards.length > 0"
          class="next-discussion-persona-chips"
          data-testid="discussion-persona-selected"
        >
          <span v-for="card in selectedCards" :key="card.id" class="next-discussion-persona-chip">
            {{ card.title }}
            <button
              type="button"
              :disabled="writesLocked"
              :data-testid="`discussion-persona-remove-${card.id}`"
              @click="removePersonaCard(card.id)"
            >
              移除
            </button>
          </span>
        </div>
        <p v-else class="next-discussion-persona-note" data-testid="discussion-persona-empty">
          未勾选角色卡，本轮不会带入任何卡片。
        </p>
        <div v-if="personaPickerOpen" class="next-discussion-persona-picker">
          <input
            v-model="personaKeyword"
            class="aq-field-input"
            data-testid="discussion-persona-search"
            placeholder="搜索角色卡名称"
            :disabled="writesLocked"
          />
          <p v-if="personaLoadError" class="next-discussion-persona-note">
            角色卡读取失败，可收起后重开面板再试；不影响讨论与整理。
          </p>
          <p v-else-if="personaOptions.length === 0" class="next-discussion-persona-note">
            当前项目还没有角色卡。
          </p>
          <ul
            v-else
            class="next-discussion-persona-options"
            data-testid="discussion-persona-options"
          >
            <li v-for="option in filteredPersonaOptions" :key="option.id">
              <label>
                <input
                  type="checkbox"
                  :checked="isPersonaCardSelected(option.id)"
                  :disabled="
                    writesLocked ||
                    (!isPersonaCardSelected(option.id) &&
                      selectedCardIds.length >= DISCUSSION_PERSONA_CARD_MAX_COUNT)
                  "
                  :data-testid="`discussion-persona-option-${option.id}`"
                  @change="togglePersonaCard(option.id)"
                />
                <span>{{ option.title }}</span>
              </label>
            </li>
          </ul>
          <p
            v-if="selectedCardIds.length >= DISCUSSION_PERSONA_CARD_MAX_COUNT"
            class="next-discussion-persona-note"
          >
            最多勾选 {{ DISCUSSION_PERSONA_CARD_MAX_COUNT }} 张角色卡。
          </p>
        </div>
      </div>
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
          :disabled="writesLocked || !canOrganize"
          @click="organize"
        >
          {{ organizing ? '整理中…' : '整理成章节大纲' }}
        </button>
        <button
          type="button"
          class="aq-btn aq-btn-primary"
          data-testid="discussion-send"
          :disabled="writesLocked || !draft.trim() || streaming"
          @click="submit"
        >
          {{ streaming ? '讨论中…' : '发送' }}
        </button>
      </div>
    </footer>

    <section v-if="outlineDraft" class="next-discussion-outline" data-testid="discussion-outline">
      <p class="next-discussion-report" data-testid="discussion-outline-persona-report">
        本次整理带入角色卡：{{ formatPersonaCardReport(outlinePersonaCards) }}
      </p>
      <div class="aq-field-group">
        <label class="aq-field-label" for="discussion-outline-field">章节大纲草案</label>
        <textarea
          id="discussion-outline-field"
          :value="editableOutline"
          class="aq-field-textarea"
          rows="6"
          :disabled="writesLocked"
          data-testid="discussion-outline-input"
          @input="onOutlineInput"
        ></textarea>
      </div>
      <div class="next-discussion-actions">
        <button
          type="button"
          class="aq-btn aq-btn-primary"
          data-testid="discussion-adopt"
          :disabled="writesLocked || !editableOutline.trim()"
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
import {
  DISCUSSION_PERSONA_CARD_MAX_COUNT,
  formatPersonaCardReport,
  listPersonaCardOptions,
  type DiscussionPersonaCardOption,
} from '../../utils/discussionPersonaCards';
import { resolveAdoptGoal } from '../../utils/discussionAdoptGoal';
import {
  canApplyDiscussionRestore,
  isDiscussionWriteReady,
  shouldPersistDiscussionSnapshot,
  type DiscussionSessionStatus,
} from '../../utils/discussionTarget';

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
/** 旧会话恢复完成前，任何发送/整理/采纳与存档写入都必须等待。 */
const sessionStatus = ref<DiscussionSessionStatus>('idle');
const writesLocked = computed(
  () => !isDiscussionWriteReady(sessionStatus.value, props.targetPending)
);
let savedKey = '';
let detached = false;
let restoreToken = 0;
let personaLoadToken = 0;
const personaOptions = ref<DiscussionPersonaCardOption[]>([]);
const personaLoadError = ref(false);
const personaPickerOpen = ref(false);
const personaKeyword = ref('');

const chat = useNextChapterDiscussion({
  projectId: () => props.projectId,
  targetChapterNo: () => props.targetChapterNo,
  api: apiClient,
  onSnapshot: (snapshot) => {
    const userId = auth.user?.userId ?? '';
    // 账号、目标章或旧会话任一未就绪都不写存档，避免读取中的快照覆盖原记录。
    if (
      !shouldPersistDiscussionSnapshot({
        userId,
        detached,
        targetPending: props.targetPending,
        sessionStatus: sessionStatus.value,
      })
    ) {
      return;
    }
    const key = nextChapterDiscussionSessionKey(userId, props.projectId, props.targetChapterNo);
    void storage.save({
      key,
      messages: snapshot.messages,
      selectedDirection: snapshot.selectedDirection,
      ...(snapshot.selectedPersonaCardIds && snapshot.selectedPersonaCardIds.length > 0
        ? { selectedPersonaCardIds: [...snapshot.selectedPersonaCardIds] }
        : {}),
      outlineDraft: snapshot.outlineDraft,
      ...(snapshot.editedOutline !== undefined ? { editedOutline: snapshot.editedOutline } : {}),
      outlineGoal: snapshot.outlineGoal ?? '',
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
const selectedCardIds = computed(() => [...chat.selectedPersonaCardIds.value]);
const outlinePersonaCards = computed(() => chat.outlinePersonaCards.value);
const outlineDraft = computed(() => chat.outlineDraft.value);
const editableOutline = computed(() => chat.editedOutline.value);
const canOrganize = computed(
  () => !streaming.value && !organizing.value && messages.value.length > 0
);
const selectedCards = computed(() =>
  selectedCardIds.value.map(
    (id) =>
      personaOptions.value.find((option) => option.id === id) ?? {
        id,
        // 读取失败与卡片已删除都会缺名称，措辞不能断言成已删除。
        title: personaLoadError.value ? '名称未读取到' : '已失效的角色卡',
      }
  )
);
const filteredPersonaOptions = computed(() => {
  const keyword = personaKeyword.value.trim().toLowerCase();
  if (!keyword) {
    return personaOptions.value;
  }
  return personaOptions.value.filter((option) => option.title.toLowerCase().includes(keyword));
});

function isPersonaCardSelected(id: string): boolean {
  return selectedCardIds.value.includes(id);
}

function applyPersonaCardIds(nextIds: string[]): void {
  if (writesLocked.value) {
    return;
  }
  chat.setSelectedPersonaCardIds(nextIds);
}

function togglePersonaCard(id: string): void {
  applyPersonaCardIds(
    isPersonaCardSelected(id)
      ? selectedCardIds.value.filter((item) => item !== id)
      : [...selectedCardIds.value, id]
  );
}

function removePersonaCard(id: string): void {
  applyPersonaCardIds(selectedCardIds.value.filter((item) => item !== id));
}

async function loadPersonaOptions(projectId: string): Promise<void> {
  const token = ++personaLoadToken;
  personaLoadError.value = false;
  try {
    // 走已做项目鉴权的专用接口：通用文档列表既不校验项目成员，也会带回卡片内容。
    const response = await apiClient.listNextChapterPersonaCards(projectId);
    if (token !== personaLoadToken) {
      return;
    }
    personaOptions.value = listPersonaCardOptions(response);
  } catch {
    if (token !== personaLoadToken) {
      return;
    }
    personaOptions.value = [];
    personaLoadError.value = true;
  }
}

async function restoreSession(
  projectId: string,
  userId: string,
  targetChapterNo: number
): Promise<void> {
  const token = ++restoreToken;
  savedKey = nextChapterDiscussionSessionKey(userId, projectId, targetChapterNo);
  // 账号资料晚到时 userId 仍为空：保持 loading，写入继续锁定，等 watcher 重跑。
  if (!userId) {
    sessionStatus.value = 'loading';
    return;
  }
  sessionStatus.value = 'loading';
  try {
    const restored = await storage.load(savedKey);
    // 没有存档是正常空会话，必须继续开放写入；读取失败会走 catch。
    if (token !== restoreToken || detached || !canApplyDiscussionRestore(restored?.key, savedKey)) {
      return;
    }
    chat.hydrate({
      messages: restored?.messages ?? [],
      selectedDirection: restored?.selectedDirection ?? '',
      selectedPersonaCardIds: restored?.selectedPersonaCardIds ?? [],
      outlineDraft: restored?.outlineDraft ?? '',
      ...(restored?.editedOutline !== undefined ? { editedOutline: restored.editedOutline } : {}),
      outlineGoal: restored?.outlineGoal ?? '',
      evidenceRefs: restored?.evidenceRefs ?? [],
    });
    sessionStatus.value = 'ready';
  } catch {
    if (token === restoreToken && !detached) {
      sessionStatus.value = 'error';
    }
  }
}

watch(
  [() => props.projectId, () => auth.user?.userId ?? '', () => props.targetChapterNo],
  ([projectId, userId, targetChapterNo]) => {
    detached = false;
    sessionStatus.value = 'loading';
    chat.detach();
    void restoreSession(projectId, userId, targetChapterNo);
  },
  { immediate: true }
);

// 角色卡选项随项目权限校验返回：只在面板打开时按当前项目读取，避免带入其它项目的名称。
watch(
  [() => props.open, () => props.projectId],
  ([open, projectId]) => {
    if (!open || !projectId) {
      return;
    }
    void loadPersonaOptions(projectId);
  },
  { immediate: true }
);

function retrySession(): void {
  detached = false;
  chat.detach();
  void restoreSession(props.projectId, auth.user?.userId ?? '', props.targetChapterNo);
}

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
  if (writesLocked.value) {
    return;
  }
  const question = draft.value;
  draft.value = '';
  await chat.send(question);
}

async function retry() {
  if (writesLocked.value) {
    return;
  }
  if (chat.errorKind.value === 'outline') {
    await organize();
    return;
  }
  await chat.send('请继续刚才的讨论。');
}

async function organize() {
  if (writesLocked.value) {
    return;
  }
  const lastUser = [...messages.value].reverse().find((message) => message.role === 'user');
  await chat.organize(lastUser?.content ?? direction.value);
}

function adopt() {
  if (writesLocked.value) {
    return;
  }
  emit('adopt', {
    outlineText: editableOutline.value.trim(),
    // 目标以整理接口返回的为准：面板里的旧方向可能已与当前话题无关。
    goal: resolveAdoptGoal({ outlineGoal: chat.outlineGoal.value, messages: messages.value }),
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

.next-discussion-persona {
  margin-bottom: 0.7rem;
  padding-bottom: 0.6rem;
  border-bottom: 1px solid var(--aq-border);
}

.next-discussion-persona-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.next-discussion-persona-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  margin-top: 0.4rem;
}

.next-discussion-persona-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.15rem 0.45rem;
  border: 1px solid var(--aq-border-strong);
  border-radius: 6px;
  background: var(--aq-primary-soft);
  color: var(--aq-text);
  font-size: 0.76rem;
}

.next-discussion-persona-chip button {
  padding: 0;
  border: none;
  background: none;
  color: var(--aq-primary);
  cursor: pointer;
  font-size: 0.72rem;
  text-decoration: underline;
}

.next-discussion-persona-picker {
  margin-top: 0.45rem;
}

.next-discussion-persona-options {
  margin: 0.4rem 0 0;
  padding: 0;
  list-style: none;
  max-height: 9rem;
  overflow-y: auto;
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius-sm);
  background: var(--aq-surface-muted);
}

.next-discussion-persona-options li {
  padding: 0.25rem 0.5rem;
  font-size: 0.8rem;
}

.next-discussion-persona-options label {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  cursor: pointer;
}

.next-discussion-persona-note {
  margin: 0.35rem 0 0;
  color: var(--aq-text-muted);
  font-size: 0.74rem;
  line-height: 1.5;
}

.next-discussion-report {
  margin: 0.4rem 0 0;
  padding-top: 0.3rem;
  border-top: 1px dashed var(--aq-border);
  color: var(--aq-text-secondary);
  font-size: 0.74rem;
  line-height: 1.5;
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
