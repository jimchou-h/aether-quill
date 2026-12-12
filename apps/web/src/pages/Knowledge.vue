<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppModal from '../components/common/AppModal.vue';
import { confirmAction } from '../composables/useAppConfirm';
import { useAuthStore } from '../stores/auth';
import { buildLinkedPersonaCardMap, normalizeDocumentList } from '../utils/personaCardLink';
import {
  apiClient,
  type DocType,
  type DocumentItem,
  type ChunkItem,
  type DocumentVersionItem,
} from '../services/api';
import {
  presentError,
  presentErrorFromCaught,
  presentInfo,
  presentSuccess,
} from '../utils/pageFeedback';

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const projectId = computed(() => String(route.params.id || ''));

const documents = ref<DocumentItem[]>([]);
const loading = ref(false);
const submitting = ref(false);
const reindexingDocId = ref<string | null>(null);
const message = ref('');
const errorMessage = ref('');
const shortcutOrigin = ref<{ projectId: string; personaId: string } | null>(null);
const hasPersonaShortcut = computed(() => route.query.from === 'personas');
let pageEpoch = 0;
let documentLoadRequest = 0;

const showDocModal = ref(false);
const editingDocId = ref<string | null>(null);
const formTitle = ref('');
const formContent = ref('');
const formDocType = ref<DocType>('other');
const formPersonaId = ref<string>('');
const filterDocType = ref<DocType | ''>('');
const personas = ref<Array<{ id: string; name: string; status: string }>>([]);

const docTypeOptions: Array<{ value: DocType; label: string }> = [
  { value: 'persona_card', label: '角色卡' },
  { value: 'world_setting', label: '世界观' },
  { value: 'reference', label: '参考资料' },
  { value: 'lore', label: '设定 lore' },
  { value: 'other', label: '其他' },
];

const showPersonaLink = computed(() => formDocType.value === 'persona_card');

const orphanPersonaCards = computed(() =>
  documents.value.filter((doc) => (doc.docType ?? 'other') === 'persona_card' && !doc.personaId)
);

const filteredDocuments = computed(() => {
  if (!filterDocType.value) {
    return documents.value;
  }
  return documents.value.filter((doc) => (doc.docType ?? 'other') === filterDocType.value);
});

const docModalTitle = computed(() => (editingDocId.value ? '编辑文档' : '新建文档'));

const docModalSubtitle = computed(() => {
  if (editingDocId.value && shortcutOrigin.value)
    return '保存角色卡的标题和正文；内容变更会自动排队重新索引。';
  return editingDocId.value
    ? '修改标题、类型或正文后保存即可；内容变更会自动排队重新索引。'
    : '填写文档信息，创建后会自动排队分块索引供检索使用。';
});

const docModalSubmitLabel = computed(() => {
  if (submitting.value) {
    return editingDocId.value ? '保存中...' : '创建中...';
  }
  return editingDocId.value ? '保存修改' : '创建文档';
});

function docTypeLabel(value?: DocType): string {
  return docTypeOptions.find((o) => o.value === (value ?? 'other'))?.label ?? '其他';
}

function personaNameById(personaId?: string | null): string {
  if (!personaId) {
    return '';
  }
  return personas.value.find((p) => p.id === personaId)?.name ?? personaId.slice(0, 8);
}

const selectedDocId = ref<string | null>(null);
const selectedDoc = computed(() => documents.value.find((doc) => doc.id === selectedDocId.value));
let detailLoadRequest = 0;
const chunks = ref<ChunkItem[]>([]);
const versions = ref<DocumentVersionItem[]>([]);
const showChunks = ref(false);
const showVersions = ref(false);
const loadingDetails = ref(false);
const expandedDocIds = ref<Set<string>>(new Set());
const displayedChunkVersion = computed(() => {
  if (chunks.value.length === 0) return selectedDoc.value?.publishedIndexVersion ?? null;
  const versions = chunks.value.map((chunk) => chunk.metadata?.publishedIndexVersion);
  const first = versions[0];
  return typeof first === 'number' && versions.every((version) => version === first) ? first : null;
});

const CONTENT_PREVIEW_LIMIT = 2000;

function isExpanded(docId: string): boolean {
  return expandedDocIds.value.has(docId);
}

function toggleDocExpand(docId: string) {
  const next = new Set(expandedDocIds.value);
  if (next.has(docId)) {
    next.delete(docId);
  } else {
    next.add(docId);
  }
  expandedDocIds.value = next;
}

function previewContent(content?: string): string {
  const text = content?.trim() || '（无内容）';
  if (text.length <= CONTENT_PREVIEW_LIMIT) {
    return text;
  }
  return `${text.slice(0, CONTENT_PREVIEW_LIMIT)}…`;
}

function resetDocForm() {
  shortcutOrigin.value = null;
  editingDocId.value = null;
  formTitle.value = '';
  formContent.value = '';
  formDocType.value = 'other';
  formPersonaId.value = '';
}

function openCreateModal() {
  errorMessage.value = '';
  resetDocForm();
  showDocModal.value = true;
}

function openEditModal(doc: DocumentItem) {
  errorMessage.value = '';
  editingDocId.value = doc.id;
  formTitle.value = doc.title;
  formContent.value = doc.content;
  formDocType.value = doc.docType ?? 'other';
  formPersonaId.value = doc.personaId ?? '';
  showDocModal.value = true;
}

function returnToPersona(origin: { projectId: string; personaId: string }) {
  return router.replace({
    name: 'personas',
    params: { id: origin.projectId },
    query: { personaId: origin.personaId },
  });
}

function closeDocModal() {
  if (submitting.value) {
    return;
  }
  const origin = shortcutOrigin.value;
  showDocModal.value = false;
  resetDocForm();
  if (origin?.projectId === projectId.value) void returnToPersona(origin);
}

function openPersonaShortcut(id: string, personaListAvailable: boolean) {
  const { personaId, documentId } = route.query;
  if (!personaListAvailable) {
    errorMessage.value = presentError('无法确认角色卡与人物的关联，请重试');
    return;
  }
  if (
    typeof personaId !== 'string' ||
    !personas.value.some((persona) => persona.id === personaId) ||
    (documentId !== undefined && (typeof documentId !== 'string' || !documentId.trim()))
  ) {
    errorMessage.value = presentError('当前项目无法找到该角色卡对应的人物');
    return;
  }

  const linkedId = documentId ?? buildLinkedPersonaCardMap(documents.value).get(personaId)?.id;
  if (linkedId) {
    const doc = documents.value.find(
      (item) =>
        item.id === linkedId &&
        item.docType === 'persona_card' &&
        item.personaId === personaId &&
        typeof item.content === 'string'
    );
    if (!doc) {
      errorMessage.value = presentError('无法确认角色卡与人物的关联，请重试');
      return;
    }
    openEditModal(doc);
  } else {
    openCreateModal();
    formDocType.value = 'persona_card';
    formPersonaId.value = personaId;
  }
  shortcutOrigin.value = { projectId: id, personaId };
  const query = { ...route.query };
  delete query.from;
  delete query.personaId;
  delete query.documentId;
  void router.replace({ query });
}

async function loadDocuments() {
  const id = projectId.value;
  const epoch = pageEpoch;
  const request = ++documentLoadRequest;
  const current = () =>
    epoch === pageEpoch && request === documentLoadRequest && id === projectId.value;
  loading.value = true;
  errorMessage.value = '';
  try {
    const [response, personaList] = await Promise.all([
      apiClient.documents.list(id),
      apiClient.getPersonas(id).catch(() => null),
    ]);
    if (!current()) return;
    personas.value = Array.isArray(personaList) ? personaList : [];
    if (hasPersonaShortcut.value) {
      const loaded = normalizeDocumentList(response) as DocumentItem[] | null;
      if (!loaded || loaded.some((doc) => doc.projectId !== id)) {
        throw new Error('文档列表无法核对，请重试');
      }
      documents.value = loaded;
      openPersonaShortcut(id, Array.isArray(personaList));
    } else {
      documents.value = Array.isArray(response)
        ? response
        : ((response as { data?: DocumentItem[] })?.data ?? []);
    }
  } catch (error) {
    if (current()) errorMessage.value = presentErrorFromCaught(error, '加载文档失败');
  } finally {
    if (current()) loading.value = false;
  }
}

async function handleSubmitDoc() {
  const id = projectId.value;
  const epoch = pageEpoch;
  const origin = shortcutOrigin.value;
  const current = () => epoch === pageEpoch && projectId.value === id;
  if (submitting.value || (origin && origin.projectId !== id)) return;
  if (!formTitle.value.trim()) {
    errorMessage.value = presentError('请填写文档标题');
    return;
  }

  if (formDocType.value === 'persona_card' && !formPersonaId.value) {
    const confirmed = await confirmAction({
      title: '未关联人物',
      content:
        '角色卡尚未关联人物。生成时将无法按人物 ID 精确注入静态卡，建议先选择关联人物。仍要保存吗？',
      okText: '仍要保存',
    });
    if (!confirmed || !current()) {
      return;
    }
  }

  const personaPayload =
    formDocType.value === 'persona_card'
      ? { personaId: formPersonaId.value.trim() || null }
      : { personaId: null };

  submitting.value = true;
  errorMessage.value = '';
  message.value = '';
  const documentId = editingDocId.value;
  try {
    if (documentId) {
      await apiClient.updateDocument(documentId, {
        title: formTitle.value.trim() || undefined,
        content: formContent.value || undefined,
        docType: formDocType.value,
        ...personaPayload,
      });
    } else {
      await apiClient.documents.create(id, {
        title: formTitle.value.trim(),
        content: formContent.value,
        docType: formDocType.value,
        ...personaPayload,
      });
    }
    if (!current()) return;
    message.value = presentSuccess(documentId ? '文档已更新' : '文档已创建');
    showDocModal.value = false;
    resetDocForm();
    if (origin) {
      await returnToPersona(origin);
    } else {
      await loadDocuments();
    }
  } catch (error) {
    if (current()) {
      errorMessage.value = presentErrorFromCaught(
        error,
        documentId ? '更新文档失败' : '创建文档失败'
      );
    }
  } finally {
    if (current()) submitting.value = false;
  }
}

async function handleDelete(doc: DocumentItem) {
  const confirmed = await confirmAction({
    title: '删除文档',
    content: `确定删除「${doc.title}」？此操作不可撤销。`,
    okText: '删除',
    danger: true,
  });
  if (!confirmed) {
    return;
  }

  errorMessage.value = '';
  message.value = '';
  try {
    await apiClient.deleteDocument(doc.id);
    message.value = presentSuccess('文档已删除');
    if (selectedDocId.value === doc.id) {
      selectedDocId.value = null;
      resetDetails();
    }
    await loadDocuments();
  } catch (error) {
    errorMessage.value = presentErrorFromCaught(error, '删除文档失败');
  }
}

async function handleReindex(doc: DocumentItem) {
  if (reindexingDocId.value !== null) return;
  const epoch = pageEpoch;
  reindexingDocId.value = doc.id;
  errorMessage.value = '';
  message.value = '';
  try {
    await apiClient.documents.reindex(doc.id);
    if (epoch !== pageEpoch) return;
    message.value = presentInfo('索引任务已提交');
    await loadDocuments();
  } catch (error) {
    if (epoch === pageEpoch) {
      errorMessage.value = presentErrorFromCaught(error, '启动索引失败');
    }
  } finally {
    if (epoch === pageEpoch) reindexingDocId.value = null;
  }
}

function resetDetails() {
  detailLoadRequest++;
  showChunks.value = false;
  showVersions.value = false;
  loadingDetails.value = false;
  chunks.value = [];
  versions.value = [];
}

function viewDetails(doc: DocumentItem) {
  selectedDocId.value = doc.id;
  resetDetails();
}

async function loadChunks(doc: DocumentItem) {
  const request = ++detailLoadRequest;
  loadingDetails.value = true;
  showVersions.value = false;
  showChunks.value = true;
  try {
    const response = (await apiClient.documents.getChunks(doc.id)) as
      | ChunkItem[]
      | { data?: ChunkItem[] };
    if (request !== detailLoadRequest) return;
    chunks.value = Array.isArray(response) ? response : (response?.data ?? []);
  } catch (error) {
    if (request !== detailLoadRequest) return;
    errorMessage.value = presentErrorFromCaught(error, '加载分块失败');
    chunks.value = [];
  } finally {
    if (request === detailLoadRequest) loadingDetails.value = false;
  }
}

async function loadVersions(doc: DocumentItem) {
  const request = ++detailLoadRequest;
  loadingDetails.value = true;
  showChunks.value = false;
  showVersions.value = true;
  try {
    const response = (await apiClient.getDocumentVersions(doc.id)) as
      | DocumentVersionItem[]
      | { data?: DocumentVersionItem[] };
    if (request !== detailLoadRequest) return;
    versions.value = Array.isArray(response) ? response : (response?.data ?? []);
  } catch (error) {
    if (request !== detailLoadRequest) return;
    errorMessage.value = presentErrorFromCaught(error, '加载版本历史失败');
    versions.value = [];
  } finally {
    if (request === detailLoadRequest) loadingDetails.value = false;
  }
}

function getStatusClass(status: string) {
  switch (status) {
    case 'completed':
      return 'status-ok';
    case 'indexing':
      return 'status-running';
    case 'failed':
      return 'status-error';
    case 'stale':
      return 'status-stale';
    default:
      return 'status-pending';
  }
}

function indexStatusLabel(status: string) {
  switch (status) {
    case 'completed':
      return '已索引';
    case 'indexing':
      return '索引中';
    case 'failed':
      return '索引失败';
    case 'stale':
      return '索引过期';
    default:
      return '待索引';
  }
}

function resetProjectView() {
  pageEpoch++;
  documents.value = [];
  personas.value = [];
  selectedDocId.value = null;
  resetDetails();
  showDocModal.value = false;
  submitting.value = false;
  reindexingDocId.value = null;
  message.value = '';
  resetDocForm();
  if (auth.isAuthenticated) void loadDocuments();
}

watch(projectId, resetProjectView, { immediate: true });
watch(
  () => auth.user?.userId,
  (actor, previous) => {
    if (previous && actor !== previous) resetProjectView();
  },
  { flush: 'sync' }
);
watch(
  () => route.fullPath,
  () => {
    if (route.name === 'knowledge' && hasPersonaShortcut.value && !loading.value) {
      void loadDocuments();
    }
  }
);
onBeforeUnmount(() => {
  pageEpoch++;
  detailLoadRequest++;
});
</script>

<template>
  <div class="knowledge-page">
    <header class="page-header">
      <div>
        <h2 class="page-title">知识库</h2>
        <p class="page-subtitle">
          保存文档后自动排队索引。索引失败或过期时可在列表重试，也可从文档详情手动重建。
        </p>
      </div>
    </header>

    <p v-if="errorMessage" class="message message-error">{{ errorMessage }}</p>
    <button
      v-if="hasPersonaShortcut && errorMessage && !loading"
      class="secondary-button"
      type="button"
      @click="loadDocuments"
    >
      重试关联角色卡
    </button>
    <p v-if="message" class="message message-ok">{{ message }}</p>

    <section class="panel">
      <div class="panel-header">
        <h3 class="panel-title">文档列表</h3>
        <div class="panel-header-actions">
          <label class="filter-label" for="doc-type-filter">类型筛选</label>
          <select id="doc-type-filter" v-model="filterDocType" class="field-input filter-select">
            <option value="">全部类型</option>
            <option v-for="opt in docTypeOptions" :key="opt.value" :value="opt.value">
              {{ opt.label }}
            </option>
          </select>
          <button class="primary-button" type="button" @click="openCreateModal">新建文档</button>
        </div>
      </div>

      <p v-if="loading" class="message">正在加载文档...</p>
      <p v-if="!loading && orphanPersonaCards.length > 0" class="message message-warn">
        有
        {{ orphanPersonaCards.length }} 张角色卡尚未关联人物；生成时可能无法按人物精确注入静态设定。
      </p>

      <div v-if="!loading && documents.length === 0" class="empty-state">
        <p>暂无文档，点击「新建文档」开始添加。</p>
      </div>

      <div v-else-if="!loading && filteredDocuments.length === 0" class="empty-state">
        <p>当前筛选条件下暂无文档。</p>
      </div>

      <div v-else-if="!loading" class="doc-list">
        <article v-for="doc in filteredDocuments" :key="doc.id" class="doc-card">
          <header class="doc-header">
            <div class="doc-info">
              <h4 class="doc-title">{{ doc.title }}</h4>
              <div class="doc-meta">
                <span class="doc-type-tag">{{ docTypeLabel(doc.docType) }}</span>
                <span
                  v-if="(doc.docType ?? 'other') === 'persona_card'"
                  class="doc-type-tag"
                  :class="doc.personaId ? 'persona-linked' : 'persona-orphan'"
                >
                  {{ doc.personaId ? `关联：${personaNameById(doc.personaId)}` : '未关联人物' }}
                </span>
                <span class="doc-version">v{{ doc.version }}</span>
                <span :class="['doc-status', getStatusClass(doc.indexStatus)]">
                  {{ indexStatusLabel(doc.indexStatus) }}
                </span>
                <span class="doc-date">{{ new Date(doc.updatedAt).toLocaleDateString() }}</span>
              </div>
            </div>
            <button
              class="action-button expand-button"
              type="button"
              @click="toggleDocExpand(doc.id)"
            >
              {{ isExpanded(doc.id) ? '收起预览' : '展开预览' }}
            </button>
          </header>

          <p v-if="!isExpanded(doc.id)" class="doc-content-preview">
            {{ doc.content?.slice(0, 120) || '无内容' }}
          </p>
          <pre v-else class="doc-content-expanded">{{ previewContent(doc.content) }}</pre>

          <div class="doc-actions">
            <button class="action-button" type="button" title="详情" @click="viewDetails(doc)">
              详情
            </button>
            <button class="action-button" type="button" title="编辑" @click="openEditModal(doc)">
              编辑
            </button>
            <button
              v-if="doc.indexStatus === 'failed' || doc.indexStatus === 'stale'"
              class="action-button"
              type="button"
              :disabled="reindexingDocId !== null"
              @click="handleReindex(doc)"
            >
              {{ reindexingDocId === doc.id ? '提交中…' : '重试索引' }}
            </button>
            <button
              class="action-button action-danger"
              type="button"
              title="删除"
              @click="handleDelete(doc)"
            >
              删除
            </button>
          </div>
        </article>
      </div>
    </section>

    <section v-if="selectedDoc" class="panel">
      <div class="panel-header">
        <h3 class="panel-title">文档详情：{{ selectedDoc.title }}</h3>
        <div class="panel-header-actions">
          <button class="secondary-button" type="button" @click="loadChunks(selectedDoc)">
            查看 Chunks
          </button>
          <button class="secondary-button" type="button" @click="loadVersions(selectedDoc)">
            查看版本历史
          </button>
          <button
            class="secondary-button"
            type="button"
            :disabled="reindexingDocId !== null"
            @click="handleReindex(selectedDoc)"
          >
            {{ reindexingDocId === selectedDoc.id ? '提交中…' : '手动重建' }}
          </button>
        </div>
      </div>

      <div v-if="loadingDetails" class="message">加载中...</div>

      <p v-if="showChunks && !loadingDetails" class="chunk-meta">
        当前文档版本：v{{ selectedDoc.version }} · 索引状态：{{
          indexStatusLabel(selectedDoc.indexStatus)
        }}
        · 已发布分块版本：{{ displayedChunkVersion == null ? '未知' : `v${displayedChunkVersion}` }}
      </p>

      <div v-if="showChunks && !loadingDetails && chunks.length > 0" class="detail-section">
        <h4>Chunks（{{ chunks.length }}）</h4>
        <div v-for="chunk in chunks" :key="chunk.id" class="chunk-card">
          <p class="chunk-content">{{ chunk.content }}</p>
          <p class="chunk-meta">ID: {{ chunk.id }}</p>
        </div>
      </div>

      <div v-if="showVersions && !loadingDetails && versions.length > 0" class="detail-section">
        <h4>版本历史（{{ versions.length }}）</h4>
        <div v-for="ver in versions" :key="ver.version" class="version-card">
          <div class="version-header">
            <strong>v{{ ver.version }}</strong>
            <span>{{ new Date(ver.createdAt).toLocaleString() }}</span>
          </div>
          <p class="version-title">{{ ver.title }}</p>
          <p class="version-content">
            {{ ver.content?.slice(0, 200) }}{{ ver.content?.length > 200 ? '...' : '' }}
          </p>
        </div>
      </div>

      <div v-if="showChunks && chunks.length === 0 && !loadingDetails" class="empty-state">
        <p>该文档尚无已发布分块。</p>
      </div>
    </section>

    <AppModal
      :open="showDocModal"
      :title="docModalTitle"
      :subtitle="docModalSubtitle"
      title-id="doc-form-title"
      :width="720"
      @close="closeDocModal"
    >
      <div class="modal-form">
        <p v-if="shortcutOrigin && errorMessage" class="message message-error">
          {{ errorMessage }}
        </p>
        <div class="field-group">
          <label class="field-label" for="doc-form-title-input">文档标题</label>
          <input
            id="doc-form-title-input"
            v-model="formTitle"
            class="field-input"
            placeholder="文档标题"
          />
        </div>
        <div class="field-group">
          <label class="field-label" for="doc-form-type">文档类型</label>
          <select
            id="doc-form-type"
            v-model="formDocType"
            class="field-input"
            :disabled="Boolean(shortcutOrigin)"
          >
            <option v-for="opt in docTypeOptions" :key="opt.value" :value="opt.value">
              {{ opt.label }}
            </option>
          </select>
        </div>
        <div v-if="showPersonaLink" class="field-group">
          <label class="field-label" for="doc-form-persona">关联人物</label>
          <select
            id="doc-form-persona"
            v-model="formPersonaId"
            class="field-input"
            :disabled="Boolean(shortcutOrigin)"
          >
            <option value="">不关联（孤儿卡）</option>
            <option v-for="persona in personas" :key="persona.id" :value="persona.id">
              {{ persona.name }}（{{ persona.status === 'published' ? '已发布' : '草稿' }}）
            </option>
          </select>
          <p class="field-hint">
            角色卡应关联人物页中的动态设定；静态正文保存在知识库，状态轮转在人物页维护。
          </p>
        </div>
        <div class="field-group">
          <label class="field-label" for="doc-form-content">文档内容</label>
          <textarea
            id="doc-form-content"
            v-model="formContent"
            class="field-textarea field-textarea-large"
            placeholder="粘贴或输入文档内容"
          />
        </div>
      </div>

      <template #footer>
        <button
          class="secondary-button"
          type="button"
          :disabled="submitting"
          @click="closeDocModal"
        >
          取消
        </button>
        <button
          class="primary-button"
          type="button"
          :disabled="submitting"
          @click="handleSubmitDoc"
        >
          {{ docModalSubmitLabel }}
        </button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.knowledge-page {
  max-width: 1100px;
  margin: 0 auto;
  padding: 0.25rem 0 1.5rem;
}

.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  flex-wrap: wrap;
  margin-bottom: 1rem;
}

.panel-header-actions {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  flex-wrap: wrap;
}

.filter-label {
  font-size: 0.8125rem;
  font-weight: 500;
  color: var(--aq-text-secondary);
  white-space: nowrap;
}

.filter-select {
  width: auto;
  min-width: 9.5rem;
  margin: 0;
}

.modal-form {
  display: flex;
  flex-direction: column;
}

.modal-form .field-group:last-child {
  margin-bottom: 0;
}

.field-textarea-large {
  min-height: 220px;
}

.doc-list {
  display: grid;
  gap: 0.75rem;
}

.doc-card {
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius-xs);
  overflow: hidden;
  background: var(--aq-surface);
}

.doc-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.85rem 0.85rem 0.5rem;
}

.doc-info {
  flex: 1;
  min-width: 0;
}

.doc-title {
  font-size: 1rem;
  font-weight: 600;
  margin: 0 0 0.4rem;
  color: var(--aq-text);
}

.doc-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
  font-size: 0.8rem;
  color: var(--aq-text-secondary);
}

.doc-type-tag {
  padding: 0.1rem 0.45rem;
  border-radius: 999px;
  background: var(--aq-primary-soft);
  color: var(--aq-primary-hover);
  font-weight: 500;
}

.doc-type-tag.persona-linked {
  background: #ecfdf3;
  color: #027a48;
}

.doc-type-tag.persona-orphan {
  background: #fffaeb;
  color: #b54708;
}

.message-warn {
  color: #b54708;
  background: #fffaeb;
  border: 1px solid #fedf89;
  border-radius: var(--aq-radius-xs);
  padding: 0.55rem 0.75rem;
}

.field-hint {
  margin: 0.35rem 0 0;
  font-size: 0.78rem;
  color: var(--aq-text-secondary, #6b7280);
  line-height: 1.45;
}

.doc-version {
  background: var(--aq-bg-subtle);
  padding: 0.1rem 0.4rem;
  border-radius: 3px;
}

.doc-status {
  padding: 0.1rem 0.4rem;
  border-radius: 3px;
}

.status-ok {
  background: #d1fae5;
  color: #065f46;
}

.status-running {
  background: #dbeafe;
  color: #1e40af;
}

.status-error {
  background: #fee2e2;
  color: #991b1b;
}

.status-pending {
  background: #f3f4f6;
  color: #6b7280;
}

.status-stale {
  background: #fef3c7;
  color: #92400e;
}

.doc-content-preview {
  margin: 0;
  padding: 0 0.85rem 0.65rem;
  font-size: 0.85rem;
  color: var(--aq-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.doc-content-expanded {
  margin: 0 0.85rem 0.65rem;
  padding: 0.75rem;
  border-radius: var(--aq-radius-xs);
  background: var(--aq-surface-muted);
  border: 1px solid var(--aq-border);
  font-size: 0.85rem;
  line-height: 1.65;
  color: var(--aq-text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 360px;
  overflow-y: auto;
  font-family: inherit;
}

.expand-button {
  flex-shrink: 0;
}

.doc-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  padding: 0.55rem 0.85rem;
  background: var(--aq-surface-muted);
  border-top: 1px solid var(--aq-border);
}

.detail-section {
  margin-top: 0.75rem;
}

.detail-section h4 {
  margin-bottom: 0.5rem;
}

.chunk-card,
.version-card {
  border: 1px solid var(--aq-border);
  border-radius: var(--aq-radius-xs);
  padding: 0.6rem;
  margin-bottom: 0.5rem;
  background: var(--aq-surface-muted);
}

.chunk-content {
  font-size: 0.85rem;
  color: var(--aq-text-secondary);
  margin-bottom: 0.25rem;
}

.chunk-meta {
  font-size: 0.75rem;
  color: var(--aq-text-muted);
}

.version-header {
  display: flex;
  gap: 0.75rem;
  font-size: 0.85rem;
  margin-bottom: 0.25rem;
}

.version-title {
  font-weight: 600;
  font-size: 0.9rem;
  margin-bottom: 0.25rem;
}

.version-content {
  font-size: 0.85rem;
  color: var(--aq-text-secondary);
}

@media (max-width: 640px) {
  .panel-header-actions {
    width: 100%;
  }

  .filter-select {
    flex: 1;
    min-width: 0;
  }

  .panel-header-actions .primary-button {
    width: 100%;
  }
}
</style>
