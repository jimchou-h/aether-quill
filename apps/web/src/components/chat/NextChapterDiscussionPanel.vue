<template>
  <a-modal
    :open="open"
    centered
    :width="1000"
    :z-index="zIndex"
    :footer="null"
    :closable="false"
    :mask-closable="false"
    :keyboard="!clearing"
    wrap-class-name="aq-discussion-modal"
    @cancel="emit('close')"
  >
    <template #title>
      <header class="next-discussion-header">
        <div class="next-discussion-heading">
          <strong>讨论下一章</strong>
          <span class="next-discussion-target">第 {{ targetChapterNo }} 章</span>
        </div>
        <div class="next-discussion-header-actions">
          <button
            type="button"
            class="aq-btn aq-btn-ghost next-discussion-clear"
            data-testid="discussion-clear"
            aria-label="清空讨论"
            :disabled="!canClearDiscussion"
            @click="clearDiscussion"
          >
            {{ clearing ? '清空中…' : '清空' }}
          </button>
          <button
            type="button"
            class="aq-btn aq-btn-ghost"
            data-testid="discussion-close"
            aria-label="收起讨论"
            :disabled="clearing"
            @click="emit('close')"
          >
            收起
          </button>
        </div>
      </header>
    </template>

    <section class="next-discussion-panel" data-testid="next-chapter-discussion-panel">
      <nav v-if="outlineDraft" class="next-discussion-views" aria-label="讨论与大纲">
        <button type="button" :aria-pressed="view === 'chat'" @click="view = 'chat'">讨论</button>
        <button type="button" :aria-pressed="view === 'outline'" @click="view = 'outline'">
          大纲草案
        </button>
      </nav>
      <p v-if="!sessionReady" class="next-discussion-note" role="status">
        {{
          sessionStatus === 'error'
            ? '旧会话读取失败，发送与整理已锁定，避免覆盖浏览器存档。'
            : targetError
              ? '目标章确认失败。可点击重新确认，或收起后重开；确认前不能发送。'
              : '正在确认目标章并恢复讨论…'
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

      <p v-if="clearError" class="next-discussion-error" role="alert">{{ clearError }}</p>
      <p v-if="error" class="next-discussion-error" role="alert" data-testid="discussion-error">
        {{ error }}<button type="button" :disabled="writesLocked" @click="retry">重试</button>
      </p>
      <p
        v-if="progressText"
        class="next-discussion-progress"
        role="status"
        data-testid="discussion-progress"
      >
        <span aria-hidden="true" class="next-discussion-progress-dot"></span>
        {{ progressText }}
      </p>

      <div v-show="view === 'chat'" class="next-discussion-conversation">
        <div
          ref="listEl"
          class="next-discussion-scroll discussion-scrollbar"
          @scroll="onChatScroll"
        >
          <div ref="messagesEl" class="next-discussion-messages" data-testid="discussion-messages">
            <div v-if="messages.length === 0" class="next-discussion-empty">
              <h2>下一章从哪里开始？</h2>
              <p>聊聊你想推进的人物、情节，或正在犹豫的走向。</p>
            </div>
            <article
              v-for="(message, index) in messages"
              :key="index"
              class="next-discussion-message"
              :class="[
                `next-discussion-message--${message.role}`,
                {
                  'is-incomplete': message.incomplete && (!streaming || index !== latestReplyIndex),
                },
              ]"
            >
              <div class="next-discussion-role">
                <span>{{ message.role === 'user' ? '作者' : '助手' }}</span>
                <span
                  v-if="message.incomplete && (!streaming || index !== latestReplyIndex)"
                  class="next-discussion-incomplete"
                  >未完成</span
                >
              </div>
              <DiscussionReplyMarkdown
                v-if="message.role === 'assistant' && message.content"
                :source="message.content"
                :animate="index === latestReplyIndex"
                :final="!streaming || index !== latestReplyIndex"
              />
              <MarkdownContent v-else :source="message.content" :throttle-ms="0">
                <template #empty><span>…</span></template>
              </MarkdownContent>
              <footer v-if="message.role === 'assistant'" class="next-discussion-sources">
                <span class="next-discussion-report" data-testid="discussion-reference-report">
                  章节 · {{ formatReferenceChapterReport(message.referenceChapters) }}
                </span>
                <span class="next-discussion-report" data-testid="discussion-persona-report">
                  角色卡 · {{ formatPersonaCardReport(message.personaCards) }}
                </span>
              </footer>
            </article>
          </div>
        </div>

        <footer class="next-discussion-composer">
          <div class="next-discussion-composer-inner">
            <div class="next-discussion-selectors">
              <DiscussionReferenceChapterPicker
                :project-id="projectId"
                :chapters="referenceOptions"
                :selected="chat.referenceChapterNos.value ?? []"
                :disabled="writesLocked"
                :open="referencePickerOpen"
                @update:open="setReferencePickerOpen"
                @update:selected="chat.setReferenceChapterNos"
              />
              <div class="discussion-picker">
                <div class="discussion-picker-heading">
                  <span class="aq-field-label">角色卡</span>
                  <button
                    type="button"
                    class="aq-btn aq-btn-secondary discussion-picker-trigger"
                    data-testid="discussion-persona-toggle"
                    :disabled="writesLocked"
                    :aria-expanded="personaPickerOpen"
                    aria-controls="discussion-persona-picker"
                    @click="togglePersonaPicker"
                  >
                    选择角色卡
                  </button>
                </div>
                <ul
                  v-if="selectedCards.length > 0"
                  class="discussion-picker-chips discussion-scrollbar"
                  data-testid="discussion-persona-selected"
                >
                  <li v-for="card in selectedCards" :key="card.id" class="discussion-picker-chip">
                    <span :title="card.title">{{ card.title }}</span>
                    <button
                      type="button"
                      :disabled="writesLocked"
                      :aria-label="`移除角色卡 ${card.title}`"
                      :data-testid="`discussion-persona-remove-${card.id}`"
                      @click="removePersonaCard(card.id)"
                    >
                      移除
                    </button>
                  </li>
                </ul>
                <p v-else class="discussion-picker-empty" data-testid="discussion-persona-empty">
                  未选角色卡
                </p>
                <div
                  v-if="personaPickerOpen"
                  id="discussion-persona-picker"
                  class="discussion-picker-popover"
                >
                  <input
                    v-model="personaKeyword"
                    class="aq-field-input"
                    data-testid="discussion-persona-search"
                    aria-label="搜索角色卡"
                    placeholder="搜索角色卡名称"
                    :disabled="writesLocked"
                  />
                  <p v-if="personaLoadError" class="discussion-picker-note">
                    角色卡读取失败，可收起后重开面板再试；不影响讨论与整理。
                  </p>
                  <p v-else-if="personaOptions.length === 0" class="discussion-picker-note">
                    当前项目还没有角色卡。
                  </p>
                  <p v-else-if="filteredPersonaOptions.length === 0" class="discussion-picker-note">
                    没有匹配的角色卡。
                  </p>
                  <ul
                    v-else
                    class="discussion-picker-list discussion-scrollbar"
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
                    class="discussion-picker-note"
                  >
                    最多勾选 {{ DISCUSSION_PERSONA_CARD_MAX_COUNT }} 张角色卡。
                  </p>
                </div>
              </div>
            </div>
            <div v-if="directionOpen" class="next-discussion-field aq-field-group">
              <label class="aq-field-label" for="discussion-direction-input">方向备注</label>
              <input
                id="discussion-direction-input"
                class="aq-field-input"
                :value="direction"
                :disabled="writesLocked"
                data-testid="discussion-direction"
                placeholder="例如：揭晓留到下一章"
                @input="onDirectionInput"
              />
            </div>
            <div class="aq-field-group">
              <textarea
                id="discussion-input-field"
                ref="messageInputEl"
                v-model="draft"
                class="aq-field-textarea discussion-scrollbar"
                data-testid="discussion-input"
                aria-label="讨论消息"
                rows="2"
                placeholder="说说你对下一章的想法…"
                :disabled="streaming || clearing"
                @keydown.enter.exact="onComposerEnter"
              ></textarea>
            </div>
            <div class="next-discussion-actions">
              <button
                type="button"
                class="aq-btn aq-btn-ghost next-discussion-direction-toggle"
                :aria-expanded="directionOpen"
                :disabled="writesLocked"
                @click="directionOpen = !directionOpen"
              >
                {{ directionOpen ? '收起方向' : '方向备注' }}
              </button>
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
          </div>
        </footer>
      </div>

      <section
        v-if="outlineDraft"
        v-show="view === 'outline'"
        class="next-discussion-outline discussion-scrollbar"
        data-testid="discussion-outline"
      >
        <p class="next-discussion-report" data-testid="discussion-outline-persona-report">
          当前草案带入角色卡：{{ formatPersonaCardReport(outlinePersonaCards) }}
        </p>
        <p class="next-discussion-report" data-testid="discussion-outline-reference-report">
          当前草案带入章节：{{ formatReferenceChapterReport(chat.outlineReferenceChapters.value) }}
        </p>
        <div class="aq-field-group">
          <label class="aq-field-label" for="discussion-outline-field">章节大纲草案</label>
          <textarea
            id="discussion-outline-field"
            :value="editableOutline"
            class="aq-field-textarea discussion-scrollbar"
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
  </a-modal>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';

import { apiClient } from '../../services/api';
import DiscussionReferenceChapterPicker from './DiscussionReferenceChapterPicker.vue';
import MarkdownContent from '../common/MarkdownContent.vue';
import DiscussionReplyMarkdown from './DiscussionReplyMarkdown.vue';
import { confirmAction } from '../../composables/useAppConfirm';
import { useAuthStore } from '../../stores/auth';
import {
  useNextChapterDiscussion,
  type NextChapterDiscussionSnapshot,
} from '../../composables/useNextChapterDiscussion';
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
import { formatReferenceChapterReport } from '../../utils/discussionReferenceChapters';
import {
  canApplyDiscussionRestore,
  isDiscussionWriteReady,
  shouldPersistDiscussionSnapshot,
  type DiscussionSessionStatus,
} from '../../utils/discussionTarget';

const props = defineProps<{
  projectId: string;
  targetChapterNo: number;
  chapters: ReadonlyArray<{
    chapterNo: number;
    title: string;
    summary?: string;
    summaryStale?: boolean;
  }>;
  open: boolean;
  zIndex: number;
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
const messageInputEl = ref<HTMLTextAreaElement | null>(null);
const listEl = ref<HTMLElement | null>(null);
const messagesEl = ref<HTMLElement | null>(null);
const view = ref<'chat' | 'outline'>('chat');
const directionOpen = ref(false);
const clearConfirmOpen = ref(false);
const clearing = ref(false);
const clearError = ref('');
let followLatest = true;
let lastScrollTop = 0;
/** 旧会话恢复完成前，任何发送/整理/采纳与存档写入都必须等待。 */
const sessionStatus = ref<DiscussionSessionStatus>('idle');
const sessionReady = computed(() =>
  isDiscussionWriteReady(sessionStatus.value, props.targetPending)
);
const writesLocked = computed(() => !sessionReady.value || clearing.value);
let savedKey = '';
let detached = false;
let restoreToken = 0;
let personaLoadToken = 0;
const personaOptions = ref<DiscussionPersonaCardOption[]>([]);
const personaLoadError = ref(false);
const personaPickerOpen = ref(false);
const personaKeyword = ref('');
const referencePickerOpen = ref(false);
const referenceOptions = computed(() => {
  const options = props.chapters.filter(
    ({ chapterNo }) => chapterNo > 0 && chapterNo < props.targetChapterNo
  );
  const previousChapterNo = props.targetChapterNo - 1;
  // The acknowledged next chapter establishes that the predecessor exists even if the workspace list is stale.
  if (
    !props.targetPending &&
    previousChapterNo > 0 &&
    !options.some(({ chapterNo }) => chapterNo === previousChapterNo)
  ) {
    options.push({ chapterNo: previousChapterNo, title: '' });
  }
  return options.sort((a, b) => b.chapterNo - a.chapterNo);
});

function setReferencePickerOpen(open: boolean) {
  referencePickerOpen.value = open;
  if (open) personaPickerOpen.value = false;
}

function togglePersonaPicker() {
  personaPickerOpen.value = !personaPickerOpen.value;
  if (personaPickerOpen.value) referencePickerOpen.value = false;
}

function persistSnapshot(key: string, snapshot: NextChapterDiscussionSnapshot): Promise<void> {
  const { selectedPersonaCardIds, ...session } = snapshot;
  return storage.save({
    key,
    ...session,
    ...(selectedPersonaCardIds?.length
      ? { selectedPersonaCardIds: [...selectedPersonaCardIds] }
      : {}),
    updatedAt: new Date().toISOString(),
  });
}

const chat = useNextChapterDiscussion({
  projectId: () => props.projectId,
  targetChapterNo: () => props.targetChapterNo,
  api: apiClient,
  onSnapshot: (snapshot) => {
    const userId = auth.user?.userId ?? '';
    // 账号、目标章或旧会话任一未就绪都不写存档，避免读取中的快照覆盖原记录。
    if (
      clearing.value ||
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
    // 普通讨论可在存档不可用时继续，主动清空则必须等写入成功。
    void persistSnapshot(key, snapshot).catch(() => undefined);
  },
});

const messages = computed(() => chat.messages.value);
const streaming = computed(() => chat.streaming.value);
const organizing = computed(() => chat.organizing.value);
const latestReplyIndex = chat.latestReplyIndex;
const progressText = computed(() => {
  if (organizing.value) return '正在整理大纲…';
  switch (chat.replyStage.value) {
    case 'waiting':
      return '正在准备回复…';
    case 'thinking':
      return '模型正在思考…';
    case 'replying':
      return '正在回复…';
    default:
      return '';
  }
});
const error = computed(() => chat.error.value);
const direction = computed(() => chat.selectedDirection.value);
const selectedCardIds = computed(() => [...chat.selectedPersonaCardIds.value]);
const outlinePersonaCards = computed(() => chat.outlinePersonaCards.value);
const outlineDraft = computed(() => chat.outlineDraft.value);
const editableOutline = computed(() => chat.editedOutline.value);
const canClearDiscussion = computed(
  () =>
    !writesLocked.value &&
    !clearConfirmOpen.value &&
    Boolean(
      messages.value.length ||
      draft.value.trim() ||
      direction.value.trim() ||
      outlineDraft.value ||
      editableOutline.value
    )
);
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
  if (!userId || props.targetPending) {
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
      // A confirmed next chapter greater than 1 has a saved predecessor.
      referenceChapterNos:
        restored?.referenceChapterNos ?? (targetChapterNo > 1 ? [targetChapterNo - 1] : []),
      outlineReferenceChapters: restored?.outlineReferenceChapters,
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
  [
    () => props.projectId,
    () => auth.user?.userId ?? '',
    () => props.targetChapterNo,
    () => props.targetPending,
  ],
  ([projectId, userId, targetChapterNo]) => {
    detached = false;
    sessionStatus.value = 'loading';
    chat.detach();
    clearError.value = '';
    view.value = 'chat';
    followLatest = true;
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

function onChatScroll() {
  const list = listEl.value;
  if (!list || view.value !== 'chat') return;
  if (list.scrollHeight - list.clientHeight - list.scrollTop < 48) {
    followLatest = true;
  } else if (list.scrollTop < lastScrollTop) {
    followLatest = false;
  }
  lastScrollTop = list.scrollTop;
}

watch(
  [listEl, messagesEl],
  ([list, content], _, onCleanup) => {
    if (!list || !content) return;
    const observer = new ResizeObserver(() => {
      if (view.value !== 'chat' || !followLatest) return;
      list.scrollTop = list.scrollHeight;
      lastScrollTop = list.scrollTop;
    });
    observer.observe(list);
    observer.observe(content);
    onCleanup(() => observer.disconnect());
  },
  { flush: 'post' }
);

function onOutlineInput(event: Event) {
  chat.setEditedOutline((event.target as HTMLTextAreaElement).value);
}

function onDirectionInput(event: Event) {
  chat.setDirection((event.target as HTMLInputElement).value);
}

async function clearDiscussion(event: MouseEvent) {
  if (!canClearDiscussion.value) return;

  const key = savedKey;
  const token = restoreToken;
  const trigger = event.currentTarget as HTMLButtonElement;
  const isCurrent = () => !detached && token === restoreToken && key === savedKey;
  let cleared = false;
  clearConfirmOpen.value = true;
  clearError.value = '';
  try {
    const confirmed = await confirmAction({
      title: '清空本章讨论？',
      content: `这会清空第 ${props.targetChapterNo} 章的聊天记录、未发送的输入、方向备注和未采纳的草案。已选参考章节和角色卡会保留。`,
      okText: '清空讨论',
      danger: true,
      zIndex: props.zIndex + 10,
      afterClose: () => {
        if (isCurrent()) (cleared ? messageInputEl.value : trigger)?.focus({ preventScroll: true });
      },
    });
    if (!confirmed || !isCurrent() || writesLocked.value) return;

    clearing.value = true;
    cleared = await chat.clearDiscussion((snapshot) => persistSnapshot(key, snapshot));
    if (!cleared || !isCurrent()) return;

    draft.value = '';
    directionOpen.value = false;
    referencePickerOpen.value = false;
    personaPickerOpen.value = false;
    followLatest = true;
    view.value = 'chat';
  } catch {
    if (isCurrent()) clearError.value = '清空失败，原讨论已保留。请重试。';
  } finally {
    clearing.value = false;
    clearConfirmOpen.value = false;
    await nextTick();
    if (cleared && isCurrent()) messageInputEl.value?.focus({ preventScroll: true });
  }
}

async function submit() {
  const question = draft.value.trim();
  if (writesLocked.value || !question || streaming.value) {
    return;
  }
  draft.value = '';
  referencePickerOpen.value = false;
  personaPickerOpen.value = false;
  followLatest = true;
  await chat.send(question);
}

function onComposerEnter(event: KeyboardEvent) {
  if (!event.isComposing) {
    event.preventDefault();
    void submit();
  }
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
  if (await chat.organize(lastUser?.content ?? direction.value)) {
    view.value = 'outline';
  }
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
  chat.detach();
});
</script>

<style scoped>
:global(.aq-discussion-modal .ant-modal) {
  max-width: calc(100% - 24px);
}

:global(.aq-discussion-modal .ant-modal-content) {
  padding: 0;
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius);
  overflow: hidden;
}

:global(.aq-discussion-modal .ant-modal-header) {
  padding: 0;
  margin: 0;
}

.next-discussion-panel {
  display: flex;
  flex-direction: column;
  height: min(730px, calc(100dvh - 102px));
  background: var(--aq-surface);
  color: var(--aq-text);
  font-family: var(--aq-font);
}

.next-discussion-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.95rem clamp(1rem, 3vw, 1.75rem);
  border-bottom: 1px solid var(--aq-border);
  background: var(--aq-surface);
  color: var(--aq-text);
}

.next-discussion-heading {
  display: flex;
  align-items: baseline;
  gap: 0.75rem;
  min-width: 0;
}

.next-discussion-header-actions {
  display: flex;
  align-items: center;
  flex-shrink: 0;
  gap: var(--aq-space-xs);
}

.next-discussion-header-actions .aq-btn {
  padding-inline: 0.55rem;
}

.next-discussion-clear:hover:not(:disabled) {
  background: var(--aq-danger-soft);
  color: var(--aq-danger);
}

.next-discussion-header strong {
  font-family: var(--aq-font-display, Georgia, serif);
  font-size: 1.22rem;
  font-weight: 600;
}

.next-discussion-target {
  padding: 0.18rem 0.52rem;
  border-radius: 6px;
  background: var(--aq-primary-soft);
  color: var(--aq-primary-hover);
  font-size: 0.76rem;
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

.next-discussion-progress {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin: 0;
  padding: 0.45rem clamp(1rem, 3vw, 1.75rem);
  border-bottom: 1px solid var(--aq-border);
  color: var(--aq-primary-hover);
  background: var(--aq-primary-soft);
  font-size: 0.8rem;
}

.next-discussion-progress-dot {
  width: 0.4rem;
  height: 0.4rem;
  border-radius: 50%;
  background: var(--aq-primary);
  animation: discussion-progress-pulse 1.4s ease-in-out infinite alternate;
}

@keyframes discussion-progress-pulse {
  to {
    opacity: 0.35;
  }
}

.next-discussion-views {
  display: flex;
  gap: 1.1rem;
  flex-shrink: 0;
  padding-inline: clamp(1rem, 3vw, 1.75rem);
  border-bottom: 1px solid var(--aq-border);
}

.next-discussion-views button {
  padding: 0.65rem 0.12rem 0.55rem;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--aq-text-secondary);
  cursor: pointer;
  font-size: 0.88rem;
}

.next-discussion-views button[aria-pressed='true'] {
  border-bottom-color: var(--aq-primary);
  color: var(--aq-primary-hover);
  font-weight: 600;
}

.next-discussion-conversation {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}

.next-discussion-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-anchor: none;
  overscroll-behavior: contain;
  background: var(--aq-bg);
}

.next-discussion-messages {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 1rem;
  max-width: 50rem;
  min-height: 100%;
  margin-inline: auto;
  padding: clamp(0.85rem, 3vw, 1.75rem);
}

.next-discussion-empty {
  margin: auto;
  padding: 0.8rem;
  text-align: center;
}

.next-discussion-empty h2 {
  margin: 0 0 0.45rem;
  color: var(--aq-text);
  font-family: var(--aq-font-display);
  font-size: clamp(1.15rem, 2.8vw, 1.55rem);
}

.next-discussion-empty p {
  margin: 0;
  color: var(--aq-text-secondary);
  font-size: 0.85rem;
  line-height: 1.6;
}

.next-discussion-message {
  align-self: flex-start;
  box-sizing: border-box;
  flex-shrink: 0;
  max-width: 94%;
  padding: 0.85rem 1rem;
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius-sm);
  background: var(--aq-surface);
  font-size: 0.92rem;
  line-height: 1.75;
  overflow-wrap: anywhere;
}

.next-discussion-message--user {
  align-self: flex-end;
  max-width: 82%;
  background: var(--aq-primary-soft);
}

.next-discussion-message.is-incomplete {
  opacity: 0.72;
  border-style: dashed;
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
  margin: 0;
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
  padding: 0.65rem clamp(0.8rem, 3vw, 1.75rem) 0.85rem;
  border-top: 1px solid var(--aq-border);
  background: var(--aq-surface);
}

.next-discussion-composer-inner {
  max-width: 46.5rem;
  margin-inline: auto;
}

.next-discussion-composer-inner > .aq-field-group {
  margin-bottom: 0;
}

.next-discussion-composer-inner > .next-discussion-field {
  margin-bottom: 0.75rem;
}

.next-discussion-composer-inner textarea {
  min-height: 3.5rem;
  max-height: 6.5rem;
  resize: vertical;
}

.next-discussion-selectors {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: clamp(0.5rem, 2vw, 1rem);
  margin-bottom: 0.65rem;
}

.next-discussion-selectors :deep(.discussion-picker) {
  --discussion-selection-height: 3rem;
  position: relative;
  min-width: 0;
}

.next-discussion-selectors :deep(.discussion-picker-heading) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.35rem;
}

.next-discussion-selectors :deep(.discussion-picker-trigger) {
  gap: 0.5rem;
  padding: 0.3rem 0.55rem;
  border-color: var(--aq-border);
  color: var(--aq-primary-hover);
  font-size: 0.78rem;
}

.next-discussion-selectors :deep(.discussion-picker-trigger[aria-expanded='true']) {
  border-color: var(--aq-primary);
  background: var(--aq-primary-soft);
}

.next-discussion-selectors :deep(.discussion-picker-trigger::after) {
  content: '';
  width: 0.35rem;
  height: 0.35rem;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: translateY(0.08rem) rotate(225deg);
}

.next-discussion-selectors :deep(.discussion-picker-trigger[aria-expanded='true']::after) {
  transform: translateY(-0.08rem) rotate(45deg);
}

.next-discussion-selectors :deep(:is(.discussion-picker-chips, .discussion-picker-empty)) {
  box-sizing: border-box;
  block-size: var(--discussion-selection-height);
  margin: 0.35rem 0 0;
}

.next-discussion-selectors :deep(.discussion-picker-chips) {
  display: flex;
  flex-wrap: wrap;
  align-content: flex-start;
  gap: 0.2rem 0.3rem;
  padding: 0.125rem 0.2rem 0.125rem 0;
  list-style: none;
  overflow-y: auto;
  scrollbar-gutter: stable;
}

.next-discussion-selectors :deep(.discussion-picker-chip) {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  max-width: 100%;
  padding: 0.1rem 0.4rem;
  border-radius: var(--aq-radius-xs);
  background: var(--aq-primary-soft);
  color: var(--aq-text);
  font-size: 0.76rem;
  line-height: 1.4;
}

.next-discussion-selectors :deep(.discussion-picker-chip span) {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.next-discussion-selectors :deep(.discussion-picker-chip button) {
  flex-shrink: 0;
  padding: 0;
  border: none;
  background: none;
  color: var(--aq-primary-hover);
  cursor: pointer;
  font-size: 0.72rem;
}

.next-discussion-selectors :deep(.discussion-picker-chip button:hover:not(:disabled)) {
  text-decoration: underline;
}

.next-discussion-selectors :deep(.discussion-picker-popover) {
  position: absolute;
  inset-inline: 0;
  bottom: calc(100% + 0.45rem);
  z-index: 1;
  padding: 0.65rem;
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius);
  background: var(--aq-surface-elevated);
  box-shadow: var(--aq-shadow-lg);
}

.next-discussion-selectors :deep(.discussion-picker-popover .aq-field-input) {
  box-sizing: border-box;
  padding: 0.45rem 0.65rem;
  border-color: var(--aq-border);
  background: var(--aq-surface-muted);
  font-size: 0.85rem;
}

.next-discussion-selectors :deep(.discussion-picker-list) {
  max-block-size: min(11.5rem, 22dvh);
  margin: 0.45rem 0 0;
  padding: 0 0.15rem 0 0;
  list-style: none;
  overflow-y: auto;
  scrollbar-gutter: stable;
}

.next-discussion-selectors :deep(.discussion-picker-list li + li) {
  margin-top: 0.15rem;
}

.next-discussion-selectors :deep(.discussion-picker-list label) {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  padding: 0.45rem 0.55rem;
  border-radius: var(--aq-radius-xs);
  font-size: 0.84rem;
  line-height: 1.4;
  overflow-wrap: anywhere;
  cursor: pointer;
}

.next-discussion-selectors :deep(.discussion-picker-list label:hover) {
  background: var(--aq-surface-muted);
}

.next-discussion-selectors :deep(.discussion-picker-list label:has(input:checked)) {
  background: var(--aq-primary-soft);
  color: var(--aq-primary-hover);
}

.next-discussion-selectors :deep(.discussion-picker-list input) {
  flex: none;
  width: 0.95rem;
  height: 0.95rem;
  accent-color: var(--aq-primary-hover);
}

.next-discussion-selectors :deep(.discussion-picker-empty),
.next-discussion-selectors :deep(.discussion-picker-note) {
  padding: 0.15rem 0;
  color: var(--aq-text-secondary);
  font-size: 0.74rem;
  line-height: 1.5;
}

.next-discussion-selectors :deep(.discussion-picker-note) {
  margin: 0.35rem 0 0;
}

.next-discussion-panel :deep(.discussion-scrollbar) {
  --discussion-scroll-thumb: color-mix(in srgb, var(--aq-primary-hover) 42%, var(--aq-surface));
  overscroll-behavior: contain;
}

.next-discussion-panel :deep(.discussion-scrollbar::-webkit-scrollbar) {
  width: 8px;
  height: 8px;
}

.next-discussion-panel :deep(.discussion-scrollbar::-webkit-scrollbar-thumb) {
  border: 2px solid transparent;
  border-radius: 999px;
  background: var(--discussion-scroll-thumb) padding-box;
}

.next-discussion-panel :deep(.discussion-scrollbar::-webkit-scrollbar-thumb:hover) {
  background-color: var(--aq-primary);
}

@supports not selector(::-webkit-scrollbar) {
  .next-discussion-panel :deep(.discussion-scrollbar) {
    scrollbar-width: thin;
    scrollbar-color: var(--discussion-scroll-thumb) transparent;
  }
}

.next-discussion-report {
  margin: 0.4rem 0 0;
  padding-top: 0.3rem;
  color: var(--aq-text-secondary);
  font-size: 0.74rem;
  line-height: 1.5;
}

.next-discussion-sources {
  display: flex;
  flex-wrap: wrap;
  gap: 0 1rem;
  border-top: 1px solid var(--aq-border);
}

.next-discussion-actions {
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 0.4rem;
  margin-top: 0.55rem;
}

.next-discussion-direction-toggle {
  margin-right: auto;
}

.next-discussion-outline {
  display: flex;
  flex: 1;
  flex-direction: column;
  box-sizing: border-box;
  width: 100%;
  max-width: 50rem;
  min-height: 0;
  margin-inline: auto;
  padding: clamp(0.85rem, 3vw, 1.75rem);
  overflow-y: auto;
}

.next-discussion-outline > .aq-field-group {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  margin: 0.75rem 0 0;
}

.next-discussion-outline textarea {
  flex: 1;
  min-height: 0;
  resize: none;
  line-height: 1.75;
}

@media (max-width: 540px) {
  :global(.aq-discussion-modal .ant-modal) {
    max-width: calc(100% - 12px);
    margin-inline: auto;
  }

  .next-discussion-panel {
    height: calc(100dvh - 88px);
  }

  .next-discussion-header {
    padding: 0.75rem 0.85rem;
  }

  .next-discussion-selectors :deep(.discussion-picker) {
    position: static;
  }

  .next-discussion-selectors :deep(.discussion-picker-heading .aq-field-label) {
    font-size: 0.8rem;
  }

  .next-discussion-message {
    padding: 0.65rem 0.75rem;
    max-width: 100%;
  }

  .next-discussion-message--user {
    max-width: 86%;
  }
}

@media (prefers-reduced-motion: reduce) {
  .next-discussion-progress-dot {
    animation: none;
  }
  :global(.aq-discussion-modal .ant-modal) {
    animation-duration: 0s !important;
    transition-duration: 0s !important;
  }
}
</style>
