<script setup lang="ts">
import { onUnmounted, ref, watch } from 'vue';
import { apiClient, type ChapterItem } from '../../services/api';
import { confirmAction } from '../../composables/useAppConfirm';

const props = defineProps<{
  projectId: string;
  chapterNo: number;
  chapterId?: string;
  currentTitle: string;
  currentContent: string;
  currentHash?: string;
}>();
const emit = defineEmits<{ close: []; restored: [chapter: ChapterItem] }>();
type Metadata = { id: string; title: string; source: string; createdAt: string };
const versions = ref<Metadata[]>([]);
const selected = ref('');
const content = ref('');
const compared = ref('');
const comparedContent = ref('');
const restoring = ref(false);
const status = ref('');
const error = ref('');
const loading = ref(false);
let request = 0;
let mounted = true;
onUnmounted(() => {
  mounted = false;
});
watch(
  () => [props.projectId, props.chapterNo, props.chapterId] as const,
  async ([projectId, chapterNo]) => {
    const token = ++request;
    loading.value = true;
    error.value = '';
    selected.value = '';
    content.value = '';
    try {
      const data = await apiClient.listChapterVersions(projectId, chapterNo);
      if (token === request) versions.value = data;
    } catch {
      if (token === request) error.value = '历史版本加载失败，请重试。';
    } finally {
      if (token === request) loading.value = false;
    }
  },
  { immediate: true }
);
watch(selected, async (id) => {
  if (!id) return;
  const token = ++request;
  loading.value = true;
  error.value = '';
  try {
    const version = await apiClient.getChapterVersion(props.projectId, props.chapterNo, id);
    if (token === request) content.value = version.content;
  } catch {
    if (token === request) error.value = '版本正文加载失败，请重新选择。';
  } finally {
    if (token === request) loading.value = false;
  }
});
let compareRequest = 0;
watch(compared, async (id) => {
  const token = ++compareRequest;
  comparedContent.value = '';
  if (!id) return;
  try {
    const version = await apiClient.getChapterVersion(props.projectId, props.chapterNo, id);
    if (token === compareRequest) comparedContent.value = version.content;
  } catch {
    if (token === compareRequest) error.value = '对照版本加载失败，请重新选择。';
  }
});
async function restore() {
  if (!selected.value || restoring.value) return;
  const { projectId, chapterNo, chapterId, currentTitle, currentContent, currentHash } = props;
  const versionId = selected.value;
  const sameScope = () =>
    mounted &&
    props.projectId === projectId &&
    (chapterId ? props.chapterId === chapterId : props.chapterNo === chapterNo);
  restoring.value = true;
  error.value = '';
  try {
    const confirmed = await confirmAction({
      title: '恢复章节版本',
      content: '确认用所选历史版本覆盖当前已保存正文？',
      okText: '恢复',
      cancelText: '取消',
      zIndex: 1100,
    });
    if (!confirmed || !sameScope()) return;
    let hash = currentHash;
    if (!hash) {
      const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(currentContent)
      );
      hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
        ''
      );
    }
    const chapter = await apiClient.restoreChapterVersion(projectId, chapterNo, versionId, {
      title: currentTitle,
      contentHash: hash,
      chapterId,
    });
    if (!sameScope()) return;
    emit('restored', chapter);
    status.value = '恢复成功。';
  } catch {
    if (sameScope()) error.value = '恢复失败。当前章节可能已在其他位置更新，请刷新后重试。';
  } finally {
    restoring.value = false;
  }
}
</script>

<template>
  <div class="history-overlay" @click.self="$emit('close')">
    <section class="history-dialog" role="dialog" aria-modal="true" aria-labelledby="history-title">
      <h2 id="history-title">第 {{ chapterNo }} 章保存历史</h2>
      <button type="button" @click="$emit('close')">关闭</button>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-if="status" role="status">{{ status }}</p>
      <p v-if="loading">加载中…</p>
      <label
        >选择历史版本
        <select v-model="selected" :disabled="restoring">
          <option value="">请选择</option>
          <option v-for="version in versions" :key="version.id" :value="version.id">
            {{ version.createdAt }} · {{ version.title }} · {{ version.source }}
          </option>
        </select>
      </label>
      <button type="button" :disabled="!selected || loading || restoring" @click="restore">
        恢复所选历史版本
      </button>
      <p v-if="!loading && !versions.length">暂无保存历史。</p>
      <div class="history-columns">
        <label>历史正文（可选择并复制）<textarea readonly :value="content" /></label>
        <label
          >对照版本
          <select v-model="compared">
            <option value="">当前正文 · {{ currentTitle }}</option>
            <option v-for="version in versions" :key="version.id" :value="version.id">
              {{ version.createdAt }} · {{ version.title }} · {{ version.source }}
            </option>
          </select>
          <textarea
            aria-label="对照正文"
            readonly
            :value="compared ? comparedContent : currentContent"
          />
        </label>
      </div>
    </section>
  </div>
</template>

<style scoped>
.history-overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  background: #0008;
  display: grid;
  place-items: center;
}
.history-dialog {
  background: white;
  color: #222;
  padding: 1.5rem;
  width: min(90vw, 1000px);
  max-height: 90vh;
  overflow: auto;
}
.history-columns {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
  gap: 1rem;
  margin-top: 1rem;
}
label {
  display: grid;
  gap: 0.5rem;
}
textarea {
  width: 100%;
  min-height: 45vh;
  resize: vertical;
}
</style>
