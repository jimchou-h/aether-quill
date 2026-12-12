/**
 * Aether Quill API Client
 * Auto-generated from OpenAPI specification
 *
 * This client provides type-safe access to all API endpoints
 * using types generated from the OpenAPI specification.
 */

import axios, { AxiosInstance } from 'axios';
import type { ChapterUpsertRequest, paths, components } from '@aether-quill/shared-types';
import {
  resolveEffectiveStructuredMatchingText,
  resolveWorkbenchStructuredInfo,
} from '../utils/structured-matching';
import { readSseLines, readSseSegments, type SseDataLineHandler } from '../utils/sseStream';
import {
  parseRefinementStreamEvent,
  type ChapterRefinementCreateRequest,
  type ChapterRefinementCancelRequest,
  type ChapterRefinementResumeRequest,
  type ChapterRefinementDiscardRequest,
  type RefinementRunSummary,
  type RefinementRunView,
  type RefinementStreamEvent,
} from '../utils/chapterRefinement';

// Type helpers
type PathMethod<T extends keyof paths> = {
  [K in keyof paths[T]]: K extends 'parameters' ? never : K;
}[keyof paths[T]];

type RequestBody<T extends keyof paths, M extends PathMethod<T>> = paths[T][M] extends {
  requestBody?: { content: { 'application/json': infer R } };
}
  ? R
  : undefined;

type ResponseData<T extends keyof paths, M extends PathMethod<T>> = paths[T][M] extends {
  responses: { 200: { content: { 'application/json': infer R } } };
}
  ? R
  : paths[T][M] extends {
        responses: { 201: { content: { 'application/json': infer R } } };
      }
    ? R
    : unknown;

// SSE event types for generation streaming
export interface SseStartEvent {
  event: 'start';
  traceId: string;
  chapterNo: number;
}

export interface SseContentEvent {
  event: 'content';
  data: string;
  traceId: string;
}

export interface CitationItem {
  sourceType: string;
  sourceId: string;
  snippet: string;
}
export interface EvidenceSelectionReceipt {
  includedIds: string[];
  unavailableIds: string[];
  unknownIds: string[];
}

/** 检索命中的完整文档（角色卡回表等），与 orchestrator trace `full_documents` 对齐 */
export type RetrievalFullDocument = components['schemas']['RetrievalFullDocument'];

export interface ConsistencyNote {
  level: 'info' | 'warning' | 'block';
  message: string;
}

export interface SseEndEvent {
  event: 'end';
  traceId: string;
  citations: CitationItem[];
  consistencyNotes: ConsistencyNote[];
  usedRelationEvents?: UsedRelationEventItem[];
  finalText?: string;
  finalDraftText?: string;
  contentSafety?: ContentSafetyScanResult;
}

export interface SseErrorEvent {
  event: 'error';
  data: string;
  traceId: string;
}

export type GenerationPhase =
  | 'retrieving'
  | 'building_prompt'
  | 'waiting_llm'
  | 'generating'
  | 'checking'
  | 'content_safety_scan'
  | 'content_safety_rewrite';

export type AiTaskProgressEvent = components['schemas']['AiTaskProgressEvent'];
export type ContentSafetyScanResult = components['schemas']['ContentSafetyScanResult'];

export interface SsePhaseEvent {
  event: GenerationPhase | 'progress' | 'content_replace';
  traceId?: string;
  taskKey?: string;
  stage?: string;
  message?: string;
  currentStep?: number;
  totalSteps?: number;
  data?: string;
}

export type SseEvent =
  | SseStartEvent
  | SseContentEvent
  | SseEndEvent
  | SseErrorEvent
  | SsePhaseEvent;

export interface SseCallbacks {
  onStart?: (traceId: string, chapterNo: number) => void;
  onPhase?: (phase: GenerationPhase) => void;
  onProgress?: (event: AiTaskProgressEvent) => void;
  onContent?: (text: string) => void;
  onContentReplace?: (text: string) => void;
  onEnd?: (
    traceId: string,
    citations: CitationItem[],
    consistencyNotes: ConsistencyNote[],
    usedRelationEvents: UsedRelationEventItem[],
    meta?: {
      finalText?: string;
      completed?: boolean;
      contentSafety?: ContentSafetyScanResult;
      evidenceSelection?: EvidenceSelectionReceipt;
    }
  ) => void;
  onError?: (error: string) => void;
  /** 采纳的讨论来源已有部分失效，提示作者来源变化 */
  onSourcesChanged?: (message: string) => void;
}

export type SseStreamOptions = { signal?: AbortSignal };

export interface EditorChatHistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface EditorChatEndEvent {
  traceId: string;
  chapterNo?: number;
  completed: boolean;
  guidance: boolean;
}

export interface DiscussionPersonaCardReportItem {
  cardId: string;
  title?: string;
  status: 'included' | 'partial' | 'excluded';
  reason?: 'budget' | 'unavailable';
  chars: number;
}

export interface DiscussionReferenceChapterReportItem {
  chapterNo: number;
  title?: string;
  status: 'included' | 'partial' | 'excluded';
  reason?: 'budget' | 'unavailable' | 'excerpt';
  summaryStatus?: 'included' | 'partial' | 'missing' | 'stale' | 'budget';
  chars?: number;
}

export interface DiscussionHistoryMessage {
  role: 'user' | 'assistant';
  content: string;
  incomplete?: boolean;
  /** 本条回复实际带入的角色卡报告：仅用于展示，不随消息历史发给模型。 */
  personaCards?: DiscussionPersonaCardReportItem[];
  referenceChapters?: DiscussionReferenceChapterReportItem[];
}

export interface DiscussionEvidenceRef {
  chapterNo: number;
  field: 'openThreads' | 'characters';
  kind: 'open_thread' | 'character';
  fingerprint: string;
  hits: string[];
  contentVersion?: string;
  semantic?: boolean;
  outlineDigest?: string;
}

export interface NextChapterDiscussionTarget {
  targetChapterNo: number;
  outlineSummary: string;
  memoryCount: number;
}

export interface NextChapterDiscussionEndEvent {
  traceId: string;
  chapterNo?: number;
  completed: boolean;
  error?: string;
  /** 缺失表示无法确认本轮是否入模，界面须显示暂无结果。 */
  personaCards?: DiscussionPersonaCardReportItem[];
  referenceChapters?: DiscussionReferenceChapterReportItem[];
}

async function ensureAuthToken(): Promise<string> {
  const { useAuthStore } = await import('../stores/auth');
  await useAuthStore().ensureFreshSession();
  return localStorage.getItem('token') || '';
}

async function requestAuthorizedSse(
  url: string,
  init: { method: string; body?: string; signal?: AbortSignal },
  parseMode: 'segments' | 'lines',
  onDataLine: SseDataLineHandler
): Promise<void> {
  const token = await ensureAuthToken();
  const response = await fetch(url, {
    method: init.method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: init.body,
    signal: init.signal,
  });

  if (!response.ok) {
    if (response.status === 401) {
      redirectToLogin();
    }
    const errorBody = await response.text().catch(() => '');
    throw new Error(errorBody || `SSE request failed: ${response.statusText}`);
  }

  if (parseMode === 'lines') {
    await readSseLines(response, onDataLine, init.signal);
    return;
  }

  await readSseSegments(response, onDataLine, init.signal);
}

export interface ProjectWritingStats {
  totalCharCount: number;
  chapterCharCounts: Array<{ chapterNo: number; charCount: number }>;
  totalTokens: number | null;
  generationTotal: number;
  generationCompleted: number;
  generationFailed: number;
}

export interface ProjectTokenUsage {
  cutoff: string;
  capturedSince: string;
  page: number;
  pages: number;
  total: {
    attempts: number;
    input: { tokens?: number; covered: number };
    output: { tokens?: number; covered: number };
    cache: { tokens?: number; covered: number };
  };
  operations: Array<{
    operationId: string;
    createdAt: string;
    history?: { input: number; output: number; count: number };
    attempts: Array<{
      attemptId: string;
      phase: string;
      model: string;
      status?: string;
      chapterNo?: number;
      segmentNo?: number;
      operationType?: string;
      usage?: { inputTokens?: number; outputTokens?: number; cacheTokens?: number };
    }>;
    events: Array<{ eventId: string; phase: string; result: string; segmentNo?: number }>;
  }>;
}

/**
 * 安全读取 Vite 注入的环境变量。
 *
 * 在 Node（tsx --test）下 `import.meta.env` 不存在，直接取属性会抛错；此处统一降级，
 * 使本模块在无 Vite 环境也能被导入（便于对依赖它的 composable 做单测）。
 */
function readViteEnv(): {
  DEV?: boolean;
  VITE_API_BASE_URL?: unknown;
  VITE_RAG_ORCHESTRATOR_BASE_URL?: unknown;
} {
  const meta = import.meta as ImportMeta & {
    env?: { DEV?: boolean; VITE_API_BASE_URL?: unknown; VITE_RAG_ORCHESTRATOR_BASE_URL?: unknown };
  };
  return meta.env ?? {};
}

/** 开发默认相对路径，走 Vite proxy，支持 localhost / 局域网 IP 访问 */
function getApiBaseURL(): string {
  const env = readViteEnv();
  const configured = typeof env.VITE_API_BASE_URL === 'string' ? env.VITE_API_BASE_URL.trim() : '';
  if (configured) {
    return configured.replace(/\/$/, '');
  }
  if (env.DEV) {
    return '';
  }
  return 'http://localhost:3000';
}

// Create axios instance
const http: AxiosInstance = axios.create({
  baseURL: getApiBaseURL(),
  headers: {
    'Content-Type': 'application/json',
  },
});

function getRagOrchestratorBaseURL() {
  const env = readViteEnv();
  const configured =
    typeof env.VITE_RAG_ORCHESTRATOR_BASE_URL === 'string'
      ? env.VITE_RAG_ORCHESTRATOR_BASE_URL.trim()
      : '';
  if (configured) {
    return configured.replace(/\/$/, '');
  }

  if (env.DEV) {
    return '';
  }

  return 'http://localhost:3001';
}

function shouldSkipSessionRefresh(url: string): boolean {
  return url.includes('/api/auth/login') || url.includes('/api/auth/refresh');
}

function redirectToLogin() {
  // localStorage.removeItem('token');
  // localStorage.removeItem('refreshToken');
  // if (window.location.pathname !== '/login') {
  //   window.location.href = '/login';
  // }
}

// Request interceptor for auth
http.interceptors.request.use(async (config) => {
  const requestUrl = config.url || '';
  if (!shouldSkipSessionRefresh(requestUrl)) {
    const { useAuthStore } = await import('../stores/auth');
    await useAuthStore().ensureFreshSession();
  }

  const token = localStorage.getItem('token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Response interceptor for unified response format
http.interceptors.response.use(
  (response) => {
    // 统一响应格式：{ code, msg, data }
    const data = response.data;
    if (data && typeof data === 'object' && 'code' in data) {
      if (data.code === 0) {
        // 成功响应，直接返回 data 字段
        response.data = data.data;
      } else {
        // 错误响应，抛出错误
        const failure = new Error(data.msg || 'Request failed') as Error & { code?: number };
        if (typeof data.code === 'number') {
          failure.code = data.code;
        }
        throw failure;
      }
    }
    return response;
  },
  (error) => {
    // 处理错误响应：优先展示服务端可读 msg/message，避免裸「Request failed with status code 400」
    if (error.response?.data) {
      const data = error.response.data;
      if (data && typeof data === 'object') {
        const record = data as Record<string, unknown>;
        const serverMessage =
          (typeof record.msg === 'string' && record.msg.trim()) ||
          (typeof record.message === 'string' && record.message.trim()) ||
          (typeof record.error === 'string' && record.error.trim()) ||
          '';
        if (serverMessage) {
          error.message = serverMessage;
        }
        if (typeof record.code === 'number' && Number.isInteger(record.code)) {
          error.code = record.code;
        }
      } else if (typeof data === 'string' && data.trim()) {
        error.message = data.trim();
      }
    }
    if (
      typeof error.message === 'string' &&
      /^Request failed with status code \d+$/i.test(error.message.trim())
    ) {
      const status = error.response?.status;
      error.message =
        status != null
          ? `请求失败（HTTP ${status}），请查看服务端日志或稍后重试`
          : '请求失败，请稍后重试';
    }
    if (error.response?.status === 401) {
      void import('../utils/pageFeedback').then(({ presentError }) => {
        presentError('登录已过期，请重新登录');
      });
      redirectToLogin();
    }
    throw error;
  }
);

export interface SegmentReviewChange {
  subject: string;
  field: string;
  value: string;
  evidence: string;
  timeline?: string;
}
export interface SegmentReviewSession {
  id: string;
  revision: number;
  status: 'waiting' | 'generating' | 'complete' | 'cancelled' | 'failed' | 'applied';
  canRetry?: boolean;
  chapter?: ChapterItem;
  postprocessWarning?: string;
  baseUpdatedAt: string;
  operationId: string;
  confirmed: string[];
  pending: string;
  pendingOriginal?: string;
  chapterOriginal?: string;
  completedDraft?: string;
  segmentTotal: number;
  changes: SegmentReviewChange[];
  stateKnown: boolean;
  inheritedState: string;
  timelineOptions?: Array<{ id: string; label: string }>;
}
export interface SegmentReviewRequest {
  action: 'start' | 'continue' | 'rewrite' | 'cancel' | 'cancel-start' | 'apply' | 'retry';
  revision?: number;
  clientRequestId?: string;
  startRequestId?: string;
  instruction?: string;
  sessionId?: string;
  text?: string;
  expectedIndex?: number;
  stateUnknown?: boolean;
  appearingCharacters?: string[];
  changes?: SegmentReviewChange[];
}

export interface SegmentReviewPreview {
  pendingOriginal: string;
  segmentIndex: number;
  segmentTotal: number;
  operationId: string;
}

// Legacy API methods for backward compatibility
export const apiClient = {
  async getSegmentReview(projectId: string, chapterNo: number) {
    const response = await http.get(
      `/api/projects/${encodeURIComponent(projectId)}/knowledge/chapters/${chapterNo}/optimize/segment-review`
    );
    return this.unwrapPayload<SegmentReviewSession | null>(response.data);
  },
  async segmentReview(
    projectId: string,
    chapterNo: number,
    payload: SegmentReviewRequest,
    options?: { signal?: AbortSignal; timeout?: number }
  ) {
    const response = await http.post(
      `/api/projects/${encodeURIComponent(projectId)}/knowledge/chapters/${chapterNo}/optimize/segment-review`,
      payload,
      options
    );
    return this.unwrapPayload<SegmentReviewSession | { single: true }>(response.data);
  },
  async streamSegmentReview(
    projectId: string,
    chapterNo: number,
    payload: SegmentReviewRequest,
    callbacks: {
      onSegmentStart: (preview: SegmentReviewPreview) => void;
      onContent: (text: string) => void;
      onStage: (stage: 'draft' | 'continuity') => void;
    },
    signal: AbortSignal
  ) {
    let result: SegmentReviewSession | { single: true } | undefined;
    const url = `${getApiBaseURL()}/api/projects/${encodeURIComponent(projectId)}/knowledge/chapters/${chapterNo}/optimize/segment-review/stream`;
    await requestAuthorizedSse(
      url,
      { method: 'POST', body: JSON.stringify(payload), signal },
      'segments',
      (data) => {
        const event = JSON.parse(data) as
          | ({ event: 'segment_start' } & SegmentReviewPreview)
          | { event: 'stage'; stage: 'draft' | 'continuity' }
          | { event: 'content' | 'error'; data: string }
          | { event: 'end'; data: SegmentReviewSession | { single: true } };
        switch (event.event) {
          case 'segment_start':
            callbacks.onSegmentStart(event);
            break;
          case 'content':
            callbacks.onContent(event.data);
            break;
          case 'stage':
            callbacks.onStage(event.stage);
            break;
          case 'end':
            result = event.data;
            return true;
          case 'error':
            throw new Error(event.data);
        }
      }
    );
    if (!result) throw new Error('逐段改写连接已断开，可重新打开以恢复进度');
    return result;
  },
  async getAuthorOperationUsage(projectId: string, operationId: string) {
    const response = await http.get(
      `/api/projects/${encodeURIComponent(projectId)}/author-operations/${encodeURIComponent(operationId)}/usage`
    );
    return this.unwrapPayload<NonNullable<SummaryJob['operationUsage']> | null>(response.data);
  },
  unwrapPayload<T>(result: unknown): T {
    if (
      result &&
      typeof result === 'object' &&
      'data' in result &&
      (result as { data?: unknown }).data !== undefined
    ) {
      return (result as { data: T }).data;
    }
    return result as T;
  },

  // Compatibility methods
  async getProjects() {
    const result = await this.projects.list();
    return this.unwrapPayload<ProjectItem[]>(result);
  },

  async createProject(payload: { name: string; description: string }) {
    const result = await this.projects.create(payload);
    return this.unwrapPayload<ProjectItem>(result);
  },

  async deleteProject(projectId: string) {
    const result = await this.projects.delete(projectId);
    return this.unwrapPayload<{ id: string }>(result);
  },

  async getWorkspace(projectId: string) {
    const response = await http.get(`/api/projects/${projectId}/workspace`);
    return this.unwrapPayload<{
      project: ProjectItem;
      settings: ProjectSettings;
      personas: PersonaItem[];
      knowledge: KnowledgeItem;
      identityRelations: components['schemas']['PersonaIdentityRelation'][];
      latestIndexJob: IndexJob | null;
      latestSummaryJob: SummaryJob | null;
    }>(response.data);
  },

  async getProjectExport(projectId: string) {
    const response = await http.get(`/api/projects/${projectId}/export`);
    return this.unwrapPayload<ProjectExportBundle>(response.data);
  },

  async getWriteContextReadiness(projectId: string, chapterNo: number) {
    const response = await http.get(`/api/projects/${projectId}/write-context-readiness`, {
      params: { chapterNo },
    });
    return this.unwrapPayload<WriteContextReadiness>(response.data);
  },

  async getSettings(projectId: string) {
    const response = await http.get(`/api/projects/${projectId}/settings`);
    const payload = this.unwrapPayload<ProjectSettings>(response.data);
    if (!Array.isArray(payload.contentSafetyCustomRules)) {
      payload.contentSafetyCustomRules = [];
    }
    if (!Array.isArray(payload.chapterReviewRules)) {
      payload.chapterReviewRules = [];
    }
    return payload;
  },

  async getProjectStats(projectId: string) {
    const response = await http.get(`/api/projects/${projectId}/stats`);
    return this.unwrapPayload<ProjectWritingStats>(response.data);
  },

  async getProjectTokenUsage(projectId: string, page = 1, cutoff?: string) {
    const response = await http.get(`/api/projects/${projectId}/token-usage`, {
      params: { page, cutoff },
    });
    return this.unwrapPayload<ProjectTokenUsage>(response.data);
  },

  async updateSettings(projectId: string, payload: components['schemas']['ProjectSettingsUpdate']) {
    const response = await http.put(`/api/projects/${projectId}/settings`, payload);
    const data = this.unwrapPayload<ProjectSettings>(response.data);
    if (!Array.isArray(data.contentSafetyCustomRules)) {
      data.contentSafetyCustomRules = [];
    }
    if (!Array.isArray(data.chapterReviewRules)) {
      data.chapterReviewRules = [];
    }
    return data;
  },

  async getPersonas(projectId: string) {
    const response = await http.get(`/api/projects/${projectId}/personas`);
    return this.unwrapPayload<PersonaItem[]>(response.data);
  },

  async createPersona(
    projectId: string,
    payload: { name: string; profile: string; state?: string }
  ) {
    const response = await http.post(`/api/projects/${projectId}/personas`, payload);
    return this.unwrapPayload<PersonaItem>(response.data);
  },

  async publishPersona(projectId: string, personaId: string) {
    const response = await http.post(`/api/projects/${projectId}/personas/${personaId}/publish`);
    return this.unwrapPayload<PersonaItem>(response.data);
  },

  async updatePersona(
    projectId: string,
    personaId: string,
    payload: { name?: string; profile?: string; state?: string }
  ) {
    const response = await http.put(`/api/projects/${projectId}/personas/${personaId}`, payload);
    return this.unwrapPayload<PersonaItem>(response.data);
  },

  async deletePersona(projectId: string, personaId: string) {
    const response = await http.delete(`/api/projects/${projectId}/personas/${personaId}`);
    return this.unwrapPayload<{ id: string }>(response.data);
  },

  async getKnowledge(projectId: string) {
    const response = await http.get(`/api/projects/${projectId}/knowledge`);
    return this.unwrapPayload<KnowledgeItem>(response.data);
  },

  async listChapterVersions(projectId: string, chapterNo: number) {
    const response = await http.get(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/versions`
    );
    return this.unwrapPayload<
      Array<{ id: string; title: string; source: string; createdAt: string }>
    >(response.data);
  },

  async getChapterVersion(projectId: string, chapterNo: number, versionId: string) {
    const response = await http.get(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/versions/${encodeURIComponent(versionId)}`
    );
    return this.unwrapPayload<{
      id: string;
      title: string;
      content: string;
      source: string;
      createdAt: string;
    }>(response.data);
  },

  async restoreChapterVersion(
    projectId: string,
    chapterNo: number,
    versionId: string,
    expectedEditBasis: { title: string; contentHash: string }
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/versions/${encodeURIComponent(versionId)}/restore`,
      { expectedEditBasis }
    );
    return this.unwrapPayload<ChapterUpsertResult>(response.data);
  },

  async updateOutline(projectId: string, payload: { outlineSummary: string }) {
    const response = await http.put(`/api/projects/${projectId}/knowledge/outline`, payload);
    return this.unwrapPayload<KnowledgeItem>(response.data);
  },

  async upsertChapter(projectId: string, payload: ChapterUpsertRequest) {
    const response = await http.post(`/api/projects/${projectId}/knowledge/chapters`, payload);
    return this.unwrapPayload<ChapterUpsertResult>(response.data);
  },

  async setChapterLock(projectId: string, chapterNo: number, isLocked: boolean) {
    const response = await http.patch(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/lock`,
      { isLocked }
    );
    return this.unwrapPayload<ChapterItem>(response.data);
  },

  async chapterAfterSaveSSE(
    projectId: string,
    chapterNo: number,
    actions: Array<'persona' | 'relationEvents' | 'structuredInfo'>,
    callbacks: {
      onProgress?: (event: { event: string; action: string; status: string }) => void;
      onDone?: (result: { completed: boolean }) => void;
      onError?: (message: string) => void;
    },
    options?: SseStreamOptions & { expectedContentHash?: string; operationId?: string }
  ): Promise<void> {
    await requestAuthorizedSse(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/after-save`,
      {
        method: 'PUT',
        body: JSON.stringify({
          actions,
          expectedContentHash: options?.expectedContentHash,
          operationId: options?.operationId,
        }),
        signal: options?.signal,
      },
      'lines',
      (dataLine) => {
        try {
          const data = JSON.parse(dataLine) as {
            event: string;
            action?: string;
            status?: string;
            message?: string;
            completed?: boolean;
          };
          if (data.event === 'progress' && data.action && data.status) {
            callbacks.onProgress?.({
              event: data.event,
              action: data.action,
              status: data.status,
            });
          } else if (data.event === 'done') {
            callbacks.onDone?.({ completed: data.completed !== false });
          } else if (data.event === 'error') {
            callbacks.onError?.(data.message || 'after-save failed');
          }
        } catch {
          // ignore malformed SSE
        }
      }
    );
  },

  async previewRetrieval(
    projectId: string,
    body: {
      prompt?: string;
      chapterNo?: number;
      useStructuredKb?: boolean;
      projectCtx: {
        outlineSummary: string;
        personaProfile: string;
        chapters: Array<{
          chapterNo: number;
          title: string;
          summary: string;
          content?: string;
          contentTail?: string;
          contentHash?: string;
          structuredMatchingText?: string;
        }>;
        knowledgeDocuments?: Array<{
          id: string;
          title: string;
          content: string;
          docType?: string;
          personaId?: string | null;
        }>;
        chapterSummaryPromptCount?: number;
        chapterSummaryMemoryCount?: number;
        priorChapterTailChars?: number;
        contextExcerptMaxChars?: number;
        outlineMaxChars?: number;
        personaProfileMaxChars?: number;
        relationMemoMaxChars?: number;
        personas?: ReturnType<typeof buildPersonasContextPayload>;
      };
      extraContext?: Record<string, unknown>;
    }
  ): Promise<PreviewRetrievalResult> {
    const response = await http.post('/api/preview-retrieval', { projectId, ...body });
    return this.unwrapPayload<PreviewRetrievalResult>(response.data);
  },

  async insertChapter(
    projectId: string,
    payload: { chapterNo: number; title: string; content: string }
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/insert`,
      payload
    );
    return this.unwrapPayload<ChapterUpsertResult>(response.data);
  },

  async deleteChapter(projectId: string, chapterNo: number) {
    const response = await http.delete(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}`
    );
    return this.unwrapPayload<{ id: number }>(response.data);
  },

  async renumberChapters(projectId: string) {
    const response = await http.post(`/api/projects/${projectId}/knowledge/chapters/renumber`);
    return this.unwrapPayload<{ renumberedCount: number }>(response.data);
  },

  async parseChapterStructuredInfo(
    projectId: string,
    chapterNo: number,
    payload: {
      mode: 'workbench' | 'chapter';
      goal?: string;
      pov?: string;
      mustInclude?: string[];
      avoid?: string[];
    }
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/structured-info/parse`,
      payload
    );
    return this.unwrapPayload<StructuredInfoParseResult>(response.data);
  },

  async createChapterSummaryJob(
    projectId: string,
    chapterNo: number,
    payload: {
      confirmReplace?: boolean;
      expectedVersion?: string;
      expectedChapterUpdatedAt?: string;
    } = {}
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/summarize`,
      payload
    );
    return this.unwrapPayload<SummaryJob>(response.data);
  },

  async createBatchSummaryJob(projectId: string, payload: { chapterNos?: number[] } = {}) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/summarize`,
      payload
    );
    return this.unwrapPayload<SummaryJob>(response.data);
  },

  async rebuildChapterSummaryMemory(
    projectId: string,
    payload: { chapterNos?: number[]; source?: 'existing' | 'content_fallback' } = {}
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/rebuild-summary-memory`,
      payload
    );
    return this.unwrapPayload<ChapterSummaryMemoryRebuildResult>(response.data);
  },

  async getSummaryJob(projectId: string, jobId: string) {
    const response = await http.get(`/api/projects/${projectId}/knowledge/summarize/${jobId}`);
    return this.unwrapPayload<SummaryJob>(response.data);
  },

  async generateChapterRelationEvents(projectId: string, chapterNo: number) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/relation-events/generate`
    );
    return this.unwrapPayload<ChapterRelationEventGenerateResult>(response.data);
  },

  async getRelationEvents(
    projectId: string,
    params: {
      counterparty?: string;
      chapterNo?: number;
      keyword?: string;
      appearingCharacters?: string[];
    } = {}
  ) {
    const response = await http.get(`/api/projects/${projectId}/relation-events`, {
      params: {
        ...params,
        appearingCharacters: params.appearingCharacters?.join(','),
      },
    });
    return this.unwrapPayload<RelationEventItem[]>(response.data);
  },

  async createRelationEvent(projectId: string, payload: RelationEventInput) {
    const response = await http.post(`/api/projects/${projectId}/relation-events`, payload);
    return this.unwrapPayload<RelationEventItem>(response.data);
  },

  async updateRelationEvent(projectId: string, eventId: string, payload: RelationEventInput) {
    const response = await http.put(
      `/api/projects/${projectId}/relation-events/${eventId}`,
      payload
    );
    return this.unwrapPayload<RelationEventItem>(response.data);
  },

  async deleteRelationEvent(projectId: string, eventId: string) {
    const response = await http.delete(`/api/projects/${projectId}/relation-events/${eventId}`);
    return this.unwrapPayload<{ id: string }>(response.data);
  },

  async listWritingStyleSamples(projectId: string) {
    const response = await http.get(`/api/projects/${projectId}/writing-style-samples`);
    return this.unwrapPayload<WritingStyleSample[]>(response.data);
  },

  async createWritingStyleSample(projectId: string, payload: WritingStyleSampleInput) {
    const response = await http.post(`/api/projects/${projectId}/writing-style-samples`, payload);
    return this.unwrapPayload<WritingStyleSample>(response.data);
  },

  async updateWritingStyleSample(
    projectId: string,
    sampleId: string,
    payload: WritingStyleSamplePatch
  ) {
    const response = await http.patch(
      `/api/projects/${projectId}/writing-style-samples/${sampleId}`,
      payload
    );
    return this.unwrapPayload<WritingStyleSample>(response.data);
  },

  async deleteWritingStyleSample(projectId: string, sampleId: string) {
    const response = await http.delete(
      `/api/projects/${projectId}/writing-style-samples/${sampleId}`
    );
    return this.unwrapPayload<{ id: string }>(response.data);
  },

  async getWritingStyleGuide(projectId: string) {
    const response = await http.get(`/api/projects/${projectId}/writing-style-guide`);
    return this.unwrapPayload<ProjectWritingStyleGuide>(response.data);
  },

  async saveWritingStyleGuide(projectId: string, payload: WritingStyleGuideUpdate) {
    const response = await http.put(`/api/projects/${projectId}/writing-style-guide`, payload);
    return this.unwrapPayload<ProjectWritingStyleGuide>(response.data);
  },

  async extractWritingStyleGuide(
    projectId: string,
    chapterNos: number[],
    chapterVersions?: Array<{ chapterNo: number; contentHash?: string; updatedAt?: string }>
  ) {
    const response = await http.post(`/api/projects/${projectId}/writing-style-guide/extract`, {
      chapterNos,
      ...(chapterVersions?.length ? { chapterVersions } : {}),
    });
    return this.unwrapPayload<WritingStyleGuideExtractResult>(response.data);
  },

  // Auth API
  auth: {
    async login(
      payload: RequestBody<'/api/auth/login', 'post'>
    ): Promise<ResponseData<'/api/auth/login', 'post'>> {
      const response = await http.post('/api/auth/login', payload);
      return response.data;
    },

    async me(): Promise<ResponseData<'/api/auth/me', 'get'>> {
      const response = await http.get('/api/auth/me');
      return response.data;
    },

    async refresh(payload: { refreshToken: string }): Promise<{
      accessToken: string;
      refreshToken: string;
    }> {
      const response = await http.post('/api/auth/refresh', payload);
      return response.data;
    },
  },

  async getGenerationPreferences(): Promise<components['schemas']['UserGenerationPreferences']> {
    const response = await http.get('/api/auth/generation-preferences');
    return this.unwrapPayload<components['schemas']['UserGenerationPreferences']>(response.data);
  },

  async updateGenerationPreferences(
    payload: components['schemas']['UserGenerationPreferencesUpdate']
  ): Promise<components['schemas']['UserGenerationPreferences']> {
    const response = await http.put('/api/auth/generation-preferences', payload);
    return this.unwrapPayload<components['schemas']['UserGenerationPreferences']>(response.data);
  },

  // Projects API
  projects: {
    async list(): Promise<ResponseData<'/api/projects', 'get'>> {
      const response = await http.get('/api/projects');
      return response.data;
    },

    async create(
      payload: RequestBody<'/api/projects', 'post'>
    ): Promise<ResponseData<'/api/projects', 'post'>> {
      const response = await http.post('/api/projects', payload);
      return response.data;
    },

    async get(id: string): Promise<ResponseData<'/api/projects/{id}', 'get'>> {
      const response = await http.get(`/api/projects/${id}`);
      return response.data;
    },

    async update(
      id: string,
      payload: RequestBody<'/api/projects/{id}', 'patch'>
    ): Promise<ResponseData<'/api/projects/{id}', 'patch'>> {
      const response = await http.patch(`/api/projects/${id}`, payload);
      return response.data;
    },

    async delete(id: string): Promise<ResponseData<'/api/projects/{id}', 'delete'>> {
      const response = await http.delete(`/api/projects/${id}`);
      return response.data;
    },
  },

  // Documents API
  documents: {
    async list(projectId: string): Promise<ResponseData<'/api/projects/{id}/documents', 'get'>> {
      const response = await http.get(`/api/projects/${projectId}/documents`);
      return response.data;
    },

    async create(
      projectId: string,
      payload: RequestBody<'/api/projects/{id}/documents', 'post'>
    ): Promise<ResponseData<'/api/projects/{id}/documents', 'post'>> {
      const response = await http.post(`/api/projects/${projectId}/documents`, payload);
      return response.data;
    },

    async reindex(id: string): Promise<ResponseData<'/api/documents/{id}/reindex', 'post'>> {
      const response = await http.post(`/api/documents/${id}/reindex`);
      return response.data;
    },

    async getChunks(id: string): Promise<ResponseData<'/api/documents/{id}/chunks', 'get'>> {
      const response = await http.get(`/api/documents/${id}/chunks`);
      return response.data;
    },

    async batchGet(
      projectId: string,
      documentIds: string[]
    ): Promise<ResponseData<'/api/documents/batch-get', 'post'>> {
      const response = await http.post('/api/documents/batch-get', { projectId, documentIds });
      return response.data;
    },
  },

  // Prompt Config API
  promptConfig: {
    async get(projectId: string): Promise<ResponseData<'/api/projects/{id}/prompt-config', 'get'>> {
      const response = await http.get(`/api/projects/${projectId}/prompt-config`);
      return response.data;
    },

    async update(
      projectId: string,
      payload: RequestBody<'/api/projects/{id}/prompt-config', 'put'>
    ): Promise<ResponseData<'/api/projects/{id}/prompt-config', 'put'>> {
      const response = await http.put(`/api/projects/${projectId}/prompt-config`, payload);
      return response.data;
    },

    async publish(
      projectId: string,
      payload?: { systemPromptText?: string }
    ): Promise<ResponseData<'/api/projects/{id}/prompt-config/publish', 'post'>> {
      const response = await http.post(
        `/api/projects/${projectId}/prompt-config/publish`,
        payload ?? {}
      );
      return response.data;
    },

    async rollback(
      projectId: string,
      payload: RequestBody<'/api/projects/{id}/prompt-config/rollback', 'post'>
    ): Promise<ResponseData<'/api/projects/{id}/prompt-config/rollback', 'post'>> {
      const response = await http.post(
        `/api/projects/${projectId}/prompt-config/rollback`,
        payload
      );
      return response.data;
    },
  },

  taskPrompts: {
    async list(projectId: string): Promise<TaskPromptListItem[]> {
      const response = await http.get(`/api/projects/${projectId}/task-prompts`);
      return apiClient.unwrapPayload<TaskPromptListItem[]>(response.data);
    },

    async get(projectId: string, templateKey: string): Promise<TaskPromptListItem> {
      const encodedKey = encodeURIComponent(templateKey);
      const response = await http.get(`/api/projects/${projectId}/task-prompts/${encodedKey}`);
      return apiClient.unwrapPayload<TaskPromptListItem>(response.data);
    },

    async saveDraft(
      projectId: string,
      templateKey: string,
      draftText: string
    ): Promise<TaskPromptListItem> {
      const encodedKey = encodeURIComponent(templateKey);
      const response = await http.put(`/api/projects/${projectId}/task-prompts/${encodedKey}`, {
        draftText,
      });
      return apiClient.unwrapPayload<TaskPromptListItem>(response.data);
    },

    async publish(projectId: string, templateKey: string): Promise<TaskPromptPublishResult> {
      const encodedKey = encodeURIComponent(templateKey);
      const response = await http.post(
        `/api/projects/${projectId}/task-prompts/${encodedKey}/publish`
      );
      return apiClient.unwrapPayload<TaskPromptPublishResult>(response.data);
    },

    async rollback(
      projectId: string,
      templateKey: string,
      payload?: { targetVersion?: number }
    ): Promise<TaskPromptRollbackResult> {
      const encodedKey = encodeURIComponent(templateKey);
      const response = await http.post(
        `/api/projects/${projectId}/task-prompts/${encodedKey}/rollback`,
        payload ?? {}
      );
      return apiClient.unwrapPayload<TaskPromptRollbackResult>(response.data);
    },
  },

  // Prompt Templates API (for version history)
  async listPromptTemplates(projectId: string) {
    const response = await http.get(`/api/projects/${projectId}/prompt-templates`);
    return response.data;
  },

  async getTemplateVersions(projectId: string, templateId: string) {
    const response = await http.get(
      `/api/projects/${projectId}/prompt-templates/${templateId}/versions`
    );
    return response.data;
  },

  async syncProjectContext(
    projectId: string,
    options: {
      chapterNo?: number;
      selectedEventIds?: string[];
    } = {}
  ) {
    const workspace = await this.getWorkspace(projectId);
    const promptConfigRes = await http.get(`/api/projects/${projectId}/prompt-config`);
    const promptConfig = this.unwrapPayload<{ systemPromptText?: string }>(promptConfigRes.data);
    const resolvedSystemPromptText =
      (typeof promptConfig?.systemPromptText === 'string' &&
        promptConfig.systemPromptText.trim()) ||
      workspace.settings.systemPromptText;
    const activePersona =
      workspace.personas.find((persona) => persona.id === workspace.settings.activePersonaId) ||
      workspace.personas.find((persona) => persona.status === 'published') ||
      null;

    const selectedEvents = options.selectedEventIds?.length
      ? await this.resolveSelectedRelationEvents(projectId, options.selectedEventIds)
      : [];

    const docRes = await http.get(`/api/projects/${projectId}/documents`);
    const docList = this.unwrapPayload<DocumentItem[]>(docRes.data);

    const ragBaseURL = getRagOrchestratorBaseURL();
    const contextUrl = ragBaseURL
      ? `${ragBaseURL}/api/projects/${projectId}/context`
      : `/api/projects/${projectId}/context`;
    const priorChapterNo = (options.chapterNo ?? 1) - 1;
    const tailChars = workspace.settings.priorChapterTailChars ?? 800;

    const response = await fetch(contextUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        systemPromptText: resolvedSystemPromptText,
        personaProfile: activePersona
          ? buildGenerationPersonaProfile(activePersona)
          : '未配置人物设定',
        outlineSummary: workspace.knowledge.outlineSummary,
        chapters: (() => {
          const byNo = new Map<
            number,
            {
              chapterNo: number;
              title: string;
              summary: string;
              contentTail?: string;
              structuredMatchingText?: string;
              contentHash?: string;
              updatedAt?: string;
            }
          >();
          for (const chapter of workspace.knowledge.chapters) {
            const structured = resolveWorkbenchStructuredInfo(
              chapter.chapterNo,
              workspace.knowledge.chapters,
              workspace.knowledge.workbenchStructuredByChapter
            );
            byNo.set(chapter.chapterNo, {
              chapterNo: chapter.chapterNo,
              title: chapter.title,
              summary: chapter.summary || chapter.content.slice(0, 160),
              ...(chapter.chapterNo === priorChapterNo && tailChars > 0
                ? { contentTail: chapter.content.trim().slice(-tailChars) }
                : {}),
              structuredMatchingText: resolveEffectiveStructuredMatchingText(structured),
              ...(chapter.contentHash ? { contentHash: chapter.contentHash } : {}),
              ...(chapter.updatedAt ? { updatedAt: chapter.updatedAt } : {}),
            });
          }
          for (const [key, draft] of Object.entries(
            workspace.knowledge.workbenchStructuredByChapter ?? {}
          )) {
            const chapterNo = Number(key);
            if (!Number.isFinite(chapterNo) || chapterNo <= 0 || byNo.has(chapterNo)) {
              continue;
            }
            byNo.set(chapterNo, {
              chapterNo,
              title: `第${chapterNo}章`,
              summary: '',
              structuredMatchingText: resolveEffectiveStructuredMatchingText(draft),
            });
          }
          return [...byNo.values()].sort((a, b) => a.chapterNo - b.chapterNo);
        })(),
        knowledgeDocuments: docList.map((doc) => ({
          docType: doc.docType ?? 'other',
          id: doc.id,
          title: doc.title,
          content: doc.content,
          personaId: doc.personaId ?? null,
        })),
        chapterSummaryPromptCount: workspace.settings.chapterSummaryPromptCount,
        chapterSummaryMemoryCount:
          (workspace.settings as { chapterSummaryMemoryCount?: number })
            .chapterSummaryMemoryCount ?? 3,
        priorChapterTailChars: tailChars,
        contextExcerptMaxChars:
          (workspace.settings as { contextExcerptMaxChars?: number }).contextExcerptMaxChars ?? 400,
        outlineMaxChars:
          (workspace.settings as { outlineMaxChars?: number }).outlineMaxChars ?? 4000,
        personaProfileMaxChars:
          (workspace.settings as { personaProfileMaxChars?: number }).personaProfileMaxChars ??
          2000,
        relationMemoMaxChars:
          (workspace.settings as { relationMemoMaxChars?: number }).relationMemoMaxChars ?? 2000,
        generationTemperature: workspace.settings.generationTemperature,
        generationWritingModel: workspace.settings.generationWritingModel ?? null,
        generationUtilityModel: workspace.settings.generationUtilityModel ?? null,
        writingGenerationTemperature: workspace.settings.writingGenerationTemperature ?? null,
        contentSafetyScanEnabled: workspace.settings.contentSafetyScanEnabled !== false,
        contentSafetyCustomRules: Array.isArray(workspace.settings.contentSafetyCustomRules)
          ? workspace.settings.contentSafetyCustomRules
          : [],
        selectedRelationMemory: buildRelationMemoryBlock(selectedEvents),
        usedRelationEvents: selectedEvents,
        personas: buildPersonasContextPayload(workspace.personas),
        writingStyleGuide: workspace.settings.writingStyleGuide,
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw new Error(errorBody || '同步项目上下文失败');
    }
  },

  async resolveSelectedRelationEvents(projectId: string, selectedEventIds: string[]) {
    const events = await this.getRelationEvents(projectId);
    const eventMap = new Map(events.map((event) => [event.id, event]));
    const resolved: UsedRelationEventItem[] = [];

    for (const eventId of [...new Set(selectedEventIds)]) {
      const event = eventMap.get(eventId);
      if (!event) {
        throw new Error(`未找到可用关系事件: ${eventId}`);
      }
      resolved.push({
        id: event.id,
        protagonist: event.protagonist,
        counterparty: event.counterparty,
        summary: event.summary,
        evidenceSnippet: event.evidenceSnippet,
        chapterNo: event.chapterNo,
      });
    }

    return resolved;
  },

  // SSE streaming generation for writing workbench
  async generateWriteOutlineSSE(
    projectId: string,
    task: {
      chapterNo: number;
      goal: string;
      pov: string;
      mustInclude: string[];
      avoid: string[];
      targetWords?: number;
      appearingCharacters?: string[];
      selectedEventIds?: string[];
      selectedEvidenceIds?: string[];
      operationId?: string;
    },
    callbacks: {
      onStart?: (event: WriteChapterOutlineStartEvent) => void;
      onContent?: (text: string) => void;
      onEnd?: (result: WriteChapterOutlineResult) => void;
      onError?: (message: string) => void;
    },
    options?: SseStreamOptions
  ): Promise<void> {
    const baseURL = getApiBaseURL();
    const url = `${baseURL}/api/projects/${projectId}/write/outline`;

    await requestAuthorizedSse(
      url,
      {
        method: 'POST',
        body: JSON.stringify(task),
        signal: options?.signal,
      },
      'segments',
      (dataPart) => {
        try {
          const event = JSON.parse(dataPart) as {
            event?: 'start' | 'content' | 'end' | 'error';
            data?: string;
            traceId?: string;
            chapterNo?: number;
            outlineId?: string;
            outlineText?: string;
            evidenceSelection?: EvidenceSelectionReceipt;
            basis?: WriteChapterOutlineBasis;
          };
          switch (event.event) {
            case 'start':
              callbacks.onStart?.({
                traceId: event.traceId || '',
                chapterNo: event.chapterNo ?? task.chapterNo,
                outlineId: event.outlineId || '',
                basis:
                  event.basis ??
                  ({
                    usedPersonaId: null,
                    outlineUsed: false,
                    recentChapterCount: 0,
                    usedRelationEvents: [],
                  } as WriteChapterOutlineBasis),
              });
              break;
            case 'content':
              callbacks.onContent?.((event.data || '').replace(/\\n/g, '\n'));
              break;
            case 'end':
              callbacks.onEnd?.({
                traceId: event.traceId || '',
                outlineText: (event.outlineText || '').trim(),
                outlineId: event.outlineId || '',
                evidenceSelection: event.evidenceSelection,
                basis:
                  event.basis ??
                  ({
                    usedPersonaId: null,
                    outlineUsed: false,
                    recentChapterCount: 0,
                    usedRelationEvents: [],
                  } as WriteChapterOutlineBasis),
              });
              break;
            case 'error':
              callbacks.onError?.(event.data || '生成章节大纲失败');
              break;
          }
        } catch {
          // skip malformed SSE lines
        }
      }
    );
  },

  async streamEditorChat(
    projectId: string,
    payload: {
      question: string;
      history?: EditorChatHistoryMessage[];
      currentChapterNo?: number;
    },
    callbacks: {
      onContent?: (text: string) => void;
      onEnd?: (event: EditorChatEndEvent) => void;
      onError?: (message: string) => void;
    },
    options?: SseStreamOptions
  ): Promise<void> {
    const baseURL = getApiBaseURL();
    const url = `${baseURL}/api/projects/${projectId}/editor-chat/stream`;

    await requestAuthorizedSse(
      url,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: options?.signal,
      },
      'segments',
      (dataPart) => {
        try {
          const event = JSON.parse(dataPart) as {
            event?: 'start' | 'content' | 'end' | 'error';
            data?: string;
            traceId?: string;
            chapterNo?: number;
            completed?: boolean;
            guidance?: boolean;
            error?: string;
          };
          switch (event.event) {
            case 'content':
              callbacks.onContent?.((event.data || '').replace(/\\n/g, '\n'));
              break;
            case 'end':
              callbacks.onEnd?.({
                traceId: event.traceId || '',
                chapterNo: event.chapterNo,
                completed: event.completed === true,
                guidance: event.guidance === true,
              });
              break;
            case 'error':
              callbacks.onError?.(event.data || event.error || '编辑对话请求失败');
              break;
          }
        } catch {
          // skip malformed SSE lines
        }
      }
    );
  },

  async getNextChapterDiscussionTarget(projectId: string) {
    const response = await http.get(`/api/projects/${projectId}/next-chapter-discussion/target`);
    return this.unwrapPayload<NextChapterDiscussionTarget>(response.data);
  },

  /** 角色卡选择器数据源：经项目鉴权后只返回标识与名称，不含卡片内容。 */
  async listNextChapterPersonaCards(projectId: string) {
    const response = await http.get(
      `/api/projects/${projectId}/next-chapter-discussion/persona-cards`
    );
    return this.unwrapPayload<{ cards: Array<{ id: string; title: string }> }>(response.data);
  },

  async streamNextChapterDiscussion(
    projectId: string,
    payload: {
      question: string;
      targetChapterNo: number;
      history?: DiscussionHistoryMessage[];
      selectedDirection?: string;
      personaCardIds?: string[];
      referenceChapterNos?: number[];
    },
    callbacks: {
      onContent?: (text: string) => void;
      onThinking?: () => void;
      onEnd?: (event: NextChapterDiscussionEndEvent) => void;
      onError?: (message: string) => void;
    },
    options?: SseStreamOptions
  ): Promise<void> {
    const baseURL = getApiBaseURL();
    await requestAuthorizedSse(
      `${baseURL}/api/projects/${projectId}/next-chapter-discussion/stream`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: options?.signal,
      },
      'segments',
      (dataPart) => {
        try {
          const event = JSON.parse(dataPart) as {
            event?: 'start' | 'stage' | 'content' | 'end' | 'error';
            stage?: string;
            data?: string;
            traceId?: string;
            chapterNo?: number;
            completed?: boolean;
            error?: string;
            personaCards?: DiscussionPersonaCardReportItem[];
            referenceChapters?: DiscussionReferenceChapterReportItem[];
          };
          switch (event.event) {
            case 'stage':
              if (event.stage === 'thinking') callbacks.onThinking?.();
              break;
            case 'content':
              callbacks.onContent?.(event.data || '');
              break;
            case 'end':
              callbacks.onEnd?.({
                traceId: event.traceId || '',
                chapterNo: event.chapterNo,
                completed: event.completed === true,
                ...(event.error ? { error: event.error } : {}),
                ...(Array.isArray(event.personaCards) ? { personaCards: event.personaCards } : {}),
                ...(Array.isArray(event.referenceChapters)
                  ? { referenceChapters: event.referenceChapters }
                  : {}),
              });
              break;
            case 'error':
              callbacks.onError?.(event.data || event.error || '讨论请求失败');
              break;
          }
        } catch {
          // skip malformed SSE lines
        }
      }
    );
  },

  async organizeNextChapterOutline(
    projectId: string,
    payload: {
      question: string;
      targetChapterNo: number;
      history?: DiscussionHistoryMessage[];
      selectedDirection?: string;
      personaCardIds?: string[];
      referenceChapterNos?: number[];
    }
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/next-chapter-discussion/outline`,
      payload
    );
    return this.unwrapPayload<{
      outlineText: string;
      goal: string;
      evidenceRefs: DiscussionEvidenceRef[];
      traceId?: string;
      completed?: boolean;
      personaCards?: DiscussionPersonaCardReportItem[];
      referenceChapters?: DiscussionReferenceChapterReportItem[];
    }>(response.data);
  },

  async adoptDiscussionOutline(
    projectId: string,
    payload: {
      targetChapterNo: number;
      outlineText: string;
      goal: string;
      evidenceRefs: DiscussionEvidenceRef[];
      overwrite?: boolean;
    }
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/next-chapter-discussion/adopt`,
      payload
    );
    return this.unwrapPayload<{
      targetChapterNo: number;
      outlineId: string;
      evidenceRefs: DiscussionEvidenceRef[];
    }>(response.data);
  },

  async updateChapterSummary(
    projectId: string,
    chapterNo: number,
    payload: {
      plot?: string;
      characters?: string;
      openThreads?: string;
      summary?: string;
      expectedVersion?: string;
      expectedChapterUpdatedAt?: string;
    }
  ) {
    const response = await http.put(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/summary`,
      payload
    );
    return this.unwrapPayload<{
      chapterNo: number;
      summary: string;
      summarySource: 'manual';
      summaryVersion: string;
      reindexStarted: boolean;
    }>(response.data);
  },

  async generateDraftSSE(
    projectId: string,
    task: {
      chapterNo: number;
      goal: string;
      pov: string;
      mustInclude: string[];
      avoid: string[];
      targetWords?: number;
      appearingCharacters?: string[];
      selectedEventIds?: string[];
    },
    outline: {
      confirmedOutlineText: string;
      outlineId?: string;
      outlineTraceId?: string;
      operationId?: string;
    },
    citations: CitationItem[],
    callbacks: SseCallbacks,
    options?: SseStreamOptions,
    discussionSources?: DiscussionEvidenceRef[],
    fromDiscussion = false
  ): Promise<void> {
    const useProjectApi = fromDiscussion;
    if (!useProjectApi) {
      await this.syncProjectContext(projectId, {
        chapterNo: task.chapterNo,
        selectedEventIds: task.selectedEventIds,
      });
    }

    const ragBaseURL = getRagOrchestratorBaseURL();
    const draftUrl = useProjectApi
      ? `/api/projects/${projectId}/discussion/generate-draft/stream`
      : ragBaseURL
        ? `${ragBaseURL}/api/generate/draft`
        : '/api/generate/draft';

    await requestAuthorizedSse(
      draftUrl,
      {
        method: 'POST',
        body: JSON.stringify({
          projectId,
          task,
          citations,
          operationId: outline.operationId,
          operationType: 'new-chapter',
          phase: 'draft',
          confirmedOutlineText: outline.confirmedOutlineText,
          outlineId: outline.outlineId,
          outlineTraceId: outline.outlineTraceId,
          discussionSources: discussionSources ?? [],
          selectedEventIds: task.selectedEventIds,
        }),
        signal: options?.signal,
      },
      'lines',
      (dataLine) => {
        try {
          const data = JSON.parse(dataLine) as {
            event: string;
            traceId?: string;
            chapterNo?: number;
            data?: string;
            citations?: CitationItem[];
            consistencyNotes?: ConsistencyNote[];
            usedRelationEvents?: UsedRelationEventItem[];
            finalText?: string;
            evidenceSelection?: EvidenceSelectionReceipt;
            completed?: boolean;
            contentSafety?: ContentSafetyScanResult;
            taskKey?: string;
            stage?: string;
            message?: string;
            currentStep?: number;
            totalSteps?: number;
          };
          switch (data.event) {
            case 'start':
              callbacks.onStart?.(data.traceId ?? '', data.chapterNo ?? 0);
              break;
            case 'retrieving':
            case 'building_prompt':
            case 'waiting_llm':
            case 'generating':
            case 'checking':
            case 'content_safety_scan':
            case 'content_safety_rewrite':
              callbacks.onPhase?.(data.event as GenerationPhase);
              break;
            case 'progress':
              if (data.traceId && data.taskKey && data.stage && data.message) {
                callbacks.onProgress?.({
                  traceId: data.traceId,
                  taskKey: data.taskKey,
                  stage: data.stage,
                  message: data.message,
                  currentStep: data.currentStep,
                  totalSteps: data.totalSteps,
                });
              }
              break;
            case 'sources_changed':
              callbacks.onSourcesChanged?.(data.data || '部分讨论来源已变化');
              break;
            case 'content_replace':
              callbacks.onContentReplace?.((data.data || '').replace(/\\n/g, '\n'));
              break;
            case 'content':
              callbacks.onContent?.((data.data ?? '').replace(/\\n/g, '\n'));
              break;
            case 'end':
              callbacks.onEnd?.(
                data.traceId ?? '',
                data.citations ?? [],
                data.consistencyNotes ?? [],
                data.usedRelationEvents || [],
                {
                  finalText: data.finalText,
                  evidenceSelection: data.evidenceSelection,
                  completed: data.completed,
                  contentSafety: data.contentSafety,
                }
              );
              break;
            case 'error':
              callbacks.onError?.(data.data ?? '生成失败');
              break;
          }
        } catch {
          // skip malformed SSE lines
        }
      }
    );
  },

  async optimizeChapterPlanSSE(
    projectId: string,
    chapterNo: number,
    payload: ChapterOptimizationPlanRequest,
    callbacks: ChapterOptimizePlanCallbacks,
    options?: SseStreamOptions
  ): Promise<void> {
    const url = `${getApiBaseURL()}/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/plan`;
    await requestAuthorizedSse(
      url,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: options?.signal,
      },
      'segments',
      (dataPart) => {
        try {
          const event = JSON.parse(dataPart) as ChapterOptimizePlanSseEvent;
          switch (event.event) {
            case 'start':
              callbacks.onStart?.(event);
              break;
            case 'stage':
              if (event.stage) {
                callbacks.onStage?.({
                  stage: event.stage,
                  segmentIndex: event.segmentIndex,
                  segmentTotal: event.segmentTotal,
                  retryCount: event.retryCount,
                });
              }
              break;
            case 'content':
              callbacks.onContent?.((event.data ?? '').replace(/\\n/g, '\n'));
              break;
            case 'end':
              callbacks.onEnd?.({
                traceId: event.traceId ?? '',
                planText: event.planText?.trim() ?? '',
                planId: event.planId ?? '',
                basis: event.basis ?? EMPTY_OPTIMIZATION_BASIS,
                optimizationMode: event.optimizationMode,
                segmentTotal: event.segmentTotal,
                strategyLabel: event.strategyLabel,
                segmentDiagnoses: event.segmentDiagnoses,
              });
              break;
            case 'error':
              callbacks.onError?.(event.data ?? '生成文笔优化方案失败');
              break;
          }
        } catch {
          // 忽略不完整 SSE 分片
        }
      }
    );
  },

  async optimizeChapterDraftSSE(
    projectId: string,
    chapterNo: number,
    payload: ChapterOptimizationDraftRequest,
    callbacks: ChapterOptimizeDraftCallbacks,
    options?: SseStreamOptions
  ): Promise<void> {
    const url = `${getApiBaseURL()}/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/draft`;
    await requestAuthorizedSse(
      url,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: options?.signal,
      },
      'segments',
      (dataPart) => {
        try {
          const event = JSON.parse(dataPart) as ChapterOptimizeDraftSseEvent;
          switch (event.event) {
            case 'start':
              callbacks.onStart?.({
                traceId: event.traceId ?? '',
                chapterNo: event.chapterNo ?? chapterNo,
                strategyLabel: event.strategyLabel,
                segmentTotal: event.segmentTotal,
              });
              break;
            case 'stage':
              if (event.stage) {
                callbacks.onStage?.({
                  stage: event.stage,
                  segmentIndex: event.segmentIndex,
                  segmentTotal: event.segmentTotal,
                });
              }
              break;
            case 'progress':
              if (event.taskKey && event.stage && event.message) {
                callbacks.onProgress?.({
                  traceId: event.traceId ?? '',
                  taskKey: event.taskKey,
                  stage: event.stage,
                  message: event.message,
                });
              }
              break;
            case 'content':
              callbacks.onContent?.((event.data ?? '').replace(/\\n/g, '\n'));
              break;
            case 'content_replace':
              callbacks.onContentReplace?.((event.data ?? '').replace(/\\n/g, '\n'));
              break;
            case 'end':
              callbacks.onEnd?.({
                traceId: event.traceId ?? '',
                finalDraftText: event.finalDraftText,
                contentSafety: event.contentSafety,
                operationUsage: event.operationUsage,
              });
              break;
            case 'error':
              callbacks.onError?.(event.data ?? '生成文笔优化正文失败', event.operationUsage);
              break;
          }
        } catch {
          // 忽略不完整 SSE 分片
        }
      }
    );
  },

  async optimizeChapterReviewSSE(
    projectId: string,
    chapterNo: number,
    payload: ChapterOptimizationReviewRequest,
    callbacks: {
      onStart?: (event: { traceId: string; chapterNo: number }) => void;
      onStage?: (event: { stage: ChapterOptimizeStage }) => void;
      onContent?: (text: string) => void;
      onEnd?: (event: { traceId: string; reviewText: string; hasMaterialGaps: boolean }) => void;
      onError?: (message: string) => void;
    },
    options?: SseStreamOptions
  ): Promise<void> {
    const url = `${getApiBaseURL()}/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/review`;
    await requestAuthorizedSse(
      url,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: options?.signal,
      },
      'segments',
      (dataPart) => {
        try {
          const event = JSON.parse(dataPart) as {
            event?: 'start' | 'stage' | 'content' | 'end' | 'error';
            data?: string;
            traceId?: string;
            chapterNo?: number;
            stage?: ChapterOptimizeStage;
            reviewText?: string;
            hasMaterialGaps?: boolean;
          };
          switch (event.event) {
            case 'start':
              callbacks.onStart?.({
                traceId: event.traceId ?? '',
                chapterNo: event.chapterNo ?? chapterNo,
              });
              break;
            case 'stage':
              if (event.stage) {
                callbacks.onStage?.({ stage: event.stage });
              }
              break;
            case 'content':
              callbacks.onContent?.((event.data ?? '').replace(/\\n/g, '\n'));
              break;
            case 'end':
              callbacks.onEnd?.({
                traceId: event.traceId ?? '',
                reviewText: event.reviewText?.trim() ?? '',
                hasMaterialGaps: event.hasMaterialGaps === true,
              });
              break;
            case 'error':
              callbacks.onError?.(event.data ?? '冻结验收失败');
              break;
          }
        } catch {
          // 忽略不完整 SSE 分片
        }
      }
    );
  },

  async optimizeChapterContinuityReviewSSE(
    projectId: string,
    chapterNo: number,
    payload: ChapterOptimizationContinuityReviewRequest,
    callbacks: {
      onStart?: (event: { traceId: string; chapterNo: number }) => void;
      onStage?: (event: { stage: ChapterOptimizeStage }) => void;
      onContent?: (text: string) => void;
      onEnd?: (event: { traceId: string; reviewText: string; hasMaterialGaps: boolean }) => void;
      onError?: (message: string) => void;
    },
    options?: SseStreamOptions
  ): Promise<void> {
    const url = `${getApiBaseURL()}/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/continuity-review`;
    await requestAuthorizedSse(
      url,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: options?.signal,
      },
      'segments',
      (dataPart) => {
        try {
          const event = JSON.parse(dataPart) as {
            event?: 'start' | 'stage' | 'content' | 'end' | 'error';
            data?: string;
            traceId?: string;
            chapterNo?: number;
            stage?: ChapterOptimizeStage;
            reviewText?: string;
            hasMaterialGaps?: boolean;
          };
          switch (event.event) {
            case 'start':
              callbacks.onStart?.({
                traceId: event.traceId ?? '',
                chapterNo: event.chapterNo ?? chapterNo,
              });
              break;
            case 'stage':
              if (event.stage) {
                callbacks.onStage?.({ stage: event.stage });
              }
              break;
            case 'content':
              callbacks.onContent?.((event.data ?? '').replace(/\\n/g, '\n'));
              break;
            case 'end':
              callbacks.onEnd?.({
                traceId: event.traceId ?? '',
                reviewText: event.reviewText?.trim() ?? '',
                hasMaterialGaps: event.hasMaterialGaps === true,
              });
              break;
            case 'error':
              callbacks.onError?.(event.data ?? '连续性自检失败');
              break;
          }
        } catch {
          // 忽略不完整 SSE 分片
        }
      }
    );
  },

  async applyChapterOptimization(
    projectId: string,
    chapterNo: number,
    payload: ChapterOptimizationApplyRequest
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/apply`,
      payload
    );
    return this.unwrapPayload<{ chapter: ChapterItem }>(response.data);
  },

  async optimizeWorkbenchDraftSSE(
    projectId: string,
    chapterNo: number,
    payload: ChapterOptimizeWorkbenchDraftRequest,
    callbacks: ChapterOptimizeDraftCallbacks,
    options?: SseStreamOptions
  ): Promise<void> {
    const url = `${getApiBaseURL()}/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/workbench/draft`;
    await requestAuthorizedSse(
      url,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: options?.signal,
      },
      'segments',
      (dataPart) => {
        try {
          const event = JSON.parse(dataPart) as ChapterOptimizeDraftSseEvent & {
            draftText?: string;
            spanText?: string;
          };
          switch (event.event) {
            case 'start':
              callbacks.onStart?.({
                traceId: event.traceId ?? '',
                chapterNo: event.chapterNo ?? chapterNo,
                strategyLabel: event.strategyLabel,
              });
              break;
            case 'stage':
              if (event.stage) {
                callbacks.onStage?.({
                  stage: event.stage,
                  segmentIndex: event.segmentIndex,
                  segmentTotal: event.segmentTotal,
                });
              }
              break;
            case 'progress':
              if (event.taskKey && event.stage && event.message) {
                callbacks.onProgress?.({
                  traceId: event.traceId ?? '',
                  taskKey: event.taskKey,
                  stage: event.stage,
                  message: event.message,
                });
              }
              break;
            case 'content':
              callbacks.onContent?.((event.data ?? '').replace(/\\n/g, '\n'));
              break;
            case 'content_replace':
              callbacks.onContentReplace?.((event.data ?? '').replace(/\\n/g, '\n'));
              break;
            case 'end':
              callbacks.onEnd?.({
                traceId: event.traceId ?? '',
                finalDraftText: event.finalDraftText ?? event.draftText ?? event.spanText,
                contentSafety: event.contentSafety,
              });
              break;
            case 'error':
              callbacks.onError?.(event.data ?? '按场成稿生成失败');
              break;
          }
        } catch {
          // 忽略不完整 SSE 分片
        }
      }
    );
  },

  async optimizeWorkbenchPlanSSE(
    projectId: string,
    chapterNo: number,
    payload: ChapterOptimizeWorkbenchPlanRequest,
    callbacks: ChapterOptimizeWorkbenchPlanCallbacks,
    options?: SseStreamOptions
  ): Promise<void> {
    const url = `${getApiBaseURL()}/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/workbench/plan`;
    await requestAuthorizedSse(
      url,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: options?.signal,
      },
      'segments',
      (dataPart) => {
        try {
          const event = JSON.parse(dataPart) as ChapterOptimizePlanSseEvent;
          switch (event.event) {
            case 'start':
              callbacks.onStart?.({
                traceId: event.traceId ?? '',
                chapterNo: event.chapterNo ?? chapterNo,
              });
              break;
            case 'stage':
              if (event.stage) {
                callbacks.onStage?.({
                  stage: event.stage,
                  segmentIndex: event.segmentIndex,
                  segmentTotal: event.segmentTotal,
                });
              }
              break;
            case 'content':
              callbacks.onContent?.((event.data ?? '').replace(/\\n/g, '\n'));
              break;
            case 'end':
              callbacks.onEnd?.({
                traceId: event.traceId ?? '',
                planText: event.planText?.trim() ?? '',
              });
              break;
            case 'error':
              callbacks.onError?.(event.data ?? '生成创编方案失败');
              break;
          }
        } catch {
          // 忽略不完整 SSE 分片
        }
      }
    );
  },

  async reviewWorkbenchRange(
    projectId: string,
    chapterNo: number,
    payload: ChapterOptimizeWorkbenchReviewRequest
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/workbench/review`,
      payload
    );
    return this.unwrapPayload<ChapterOptimizeWorkbenchReviewResult>(response.data);
  },

  async reviewChapterAiReview(
    projectId: string,
    chapterNo: number,
    payload: ChapterAiReviewRequest
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/ai-review`,
      payload
    );
    return this.unwrapPayload<ChapterAiReviewResult>(response.data);
  },

  async fixChapterAiReview(
    projectId: string,
    chapterNo: number,
    payload: ChapterAiReviewFixRequest
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/ai-review/fix`,
      payload
    );
    return this.unwrapPayload<ChapterAiReviewFixResult>(response.data);
  },

  async optimizeWorkbenchFixSpanSSE(
    projectId: string,
    chapterNo: number,
    payload: ChapterOptimizeWorkbenchFixSpanRequest,
    callbacks: ChapterOptimizeDraftCallbacks,
    options?: SseStreamOptions
  ): Promise<void> {
    const url = `${getApiBaseURL()}/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/workbench/fix-span`;
    await requestAuthorizedSse(
      url,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: options?.signal,
      },
      'segments',
      (dataPart) => {
        try {
          const event = JSON.parse(dataPart) as ChapterOptimizeDraftSseEvent & {
            draftText?: string;
            spanText?: string;
          };
          switch (event.event) {
            case 'start':
              callbacks.onStart?.({
                traceId: event.traceId ?? '',
                chapterNo: event.chapterNo ?? chapterNo,
                strategyLabel: event.strategyLabel,
              });
              break;
            case 'stage':
              if (event.stage) {
                callbacks.onStage?.({
                  stage: event.stage,
                  segmentIndex: event.segmentIndex,
                  segmentTotal: event.segmentTotal,
                });
              }
              break;
            case 'progress':
              if (event.taskKey && event.stage && event.message) {
                callbacks.onProgress?.({
                  traceId: event.traceId ?? '',
                  taskKey: event.taskKey,
                  stage: event.stage,
                  message: event.message,
                });
              }
              break;
            case 'content':
              callbacks.onContent?.((event.data ?? '').replace(/\\n/g, '\n'));
              break;
            case 'content_replace':
              callbacks.onContentReplace?.((event.data ?? '').replace(/\\n/g, '\n'));
              break;
            case 'end':
              callbacks.onEnd?.({
                traceId: event.traceId ?? '',
                finalDraftText: event.finalDraftText ?? event.draftText ?? event.spanText,
                contentSafety: event.contentSafety,
              });
              break;
            case 'error':
              callbacks.onError?.(event.data ?? '点句修复失败');
              break;
          }
        } catch {
          // 忽略不完整 SSE 分片
        }
      }
    );
  },

  async createChapterRefinementRun(
    projectId: string,
    chapterNo: number,
    payload: ChapterRefinementCreateRequest
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/refinement/runs`,
      payload
    );
    return this.unwrapPayload<RefinementRunSummary>(response.data);
  },

  async listChapterRefinementRuns(projectId: string, chapterNo: number, limit?: number) {
    const response = await http.get(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/refinement/runs`,
      { params: limit ? { limit } : undefined }
    );
    return this.unwrapPayload<RefinementRunSummary[]>(response.data);
  },

  async getChapterRefinementRun(projectId: string, chapterNo: number, runId: string) {
    const response = await http.get(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/refinement/runs/${encodeURIComponent(runId)}`
    );
    return this.unwrapPayload<RefinementRunView>(response.data);
  },

  /** 5.1：显式中止当前执行尝试（幂等）；后台 run 保存最后 checkpoint。 */
  async cancelChapterRefinementRun(
    projectId: string,
    chapterNo: number,
    runId: string,
    payload: ChapterRefinementCancelRequest
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/refinement/runs/${encodeURIComponent(runId)}/cancel`,
      payload
    );
    return this.unwrapPayload<RefinementRunSummary>(response.data);
  },

  /** 5.1：从 checkpoint 继续（另开执行尝试，CAS revision）。 */
  async resumeChapterRefinementRun(
    projectId: string,
    chapterNo: number,
    runId: string,
    payload: ChapterRefinementResumeRequest
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/refinement/runs/${encodeURIComponent(runId)}/resume`,
      payload
    );
    return this.unwrapPayload<RefinementRunSummary>(response.data);
  },

  /** 5.1：放弃运行并清理候选材料（幂等）；不触碰章节正文。 */
  async discardChapterRefinementRun(
    projectId: string,
    chapterNo: number,
    runId: string,
    payload: ChapterRefinementDiscardRequest
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/refinement/runs/${encodeURIComponent(runId)}/discard`,
      payload
    );
    return this.unwrapPayload<RefinementRunSummary>(response.data);
  },

  /**
   * 观察精修 run。SSE 只做观察：中断订阅不取消后台执行，重连会先收到权威快照。
   */
  async observeChapterRefinementRunSSE(
    projectId: string,
    chapterNo: number,
    runId: string,
    onEvent: (event: RefinementStreamEvent) => void,
    options?: SseStreamOptions
  ): Promise<void> {
    const url = `${getApiBaseURL()}/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/refinement/runs/${encodeURIComponent(runId)}/events`;
    await requestAuthorizedSse(
      url,
      { method: 'GET', signal: options?.signal },
      'segments',
      (dataPart) => {
        const event = parseRefinementStreamEvent(dataPart);
        if (event) {
          onEvent(event);
        }
      }
    );
  },

  async autoLoopChapterSSE(
    projectId: string,
    chapterNo: number,
    payload: ChapterAutoLoopRequest,
    callbacks: ChapterAutoLoopCallbacks,
    options?: SseStreamOptions
  ): Promise<void> {
    const url = `${getApiBaseURL()}/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/auto-loop`;
    await requestAuthorizedSse(
      url,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: options?.signal,
      },
      'segments',
      (dataPart) => {
        try {
          const event = JSON.parse(dataPart) as ChapterAutoLoopSseEvent;
          switch (event.event) {
            case 'start':
              callbacks.onStart?.({
                traceId: event.traceId ?? '',
                chapterNo: event.chapterNo ?? chapterNo,
                roundBudget: event.roundBudget ?? 0,
                baseUpdatedAt: event.baseUpdatedAt ?? '',
              });
              break;
            case 'stage':
              if (event.stage) {
                callbacks.onStage?.({
                  stage: event.stage,
                  roundIndex: event.roundIndex,
                  paragraphIndex: event.paragraphIndex,
                  segmentIndex: event.segmentIndex,
                  segmentTotal: event.segmentTotal,
                  windowIndex: event.windowIndex,
                  windowTotal: event.windowTotal,
                });
              }
              break;
            case 'progress':
              if (event.taskKey && event.stage && event.message) {
                callbacks.onProgress?.({
                  traceId: event.traceId ?? '',
                  taskKey: event.taskKey,
                  stage: event.stage,
                  message: event.message,
                });
              }
              break;
            case 'loop_window_start':
              callbacks.onWindowStart?.({
                windowIndex: event.windowIndex ?? 1,
                windowTotal: event.windowTotal ?? 1,
              });
              break;
            case 'loop_round_start':
              callbacks.onRoundStart?.({
                roundIndex: event.roundIndex ?? 1,
                roundBudget: event.roundBudget ?? 0,
                paragraphCount: event.paragraphCount ?? 0,
              });
              break;
            case 'loop_plan_items':
              callbacks.onPlanItems?.({
                roundIndex: event.roundIndex ?? 1,
                items: event.items ?? [],
                targetCount: event.targetCount ?? 0,
                unlocatableCount: event.unlocatableCount ?? 0,
                deferredCount: event.deferredCount ?? 0,
                discardedCount: event.discardedCount ?? 0,
              });
              break;
            case 'loop_item_status':
              if (event.item) {
                callbacks.onItemStatus?.({
                  roundIndex: event.roundIndex ?? 1,
                  item: event.item,
                });
              }
              break;
            case 'loop_round_end':
              if (event.round) {
                const windowIndex = event.round.windowIndex ?? event.windowIndex;
                const windowTotal = event.round.windowTotal ?? event.windowTotal;
                callbacks.onRoundEnd?.({
                  roundIndex: event.roundIndex ?? event.round.roundIndex,
                  round: {
                    ...event.round,
                    ...(windowIndex ? { windowIndex } : {}),
                    ...(windowTotal ? { windowTotal } : {}),
                  },
                  windowIndex,
                  windowTotal,
                });
              }
              break;
            case 'loop_prompt_lab_call':
              if (event.call) {
                callbacks.onPromptLabCall?.(event.call);
              }
              break;
            case 'end':
              callbacks.onEnd?.({
                traceId: event.traceId ?? '',
                finalDraftText: event.finalDraftText ?? '',
                stoppedReason: event.stoppedReason ?? 'budget',
                roundCount: event.roundCount ?? 0,
                baseUpdatedAt: event.baseUpdatedAt ?? '',
                resumable: event.resumable === true,
                resumeStage: event.resumeStage,
                resumeRoundIndex: event.resumeRoundIndex,
                resumeSegmentIndex: event.resumeSegmentIndex,
                resumeSegmentTotal: event.resumeSegmentTotal,
                resumeWindowIndex: event.resumeWindowIndex,
                resumeWindowTotal: event.resumeWindowTotal,
              });
              break;
            case 'error':
              callbacks.onError?.(event.data ?? '章节自动优化失败');
              break;
          }
        } catch {
          // 忽略不完整 SSE 分片
        }
      }
    );
  },

  async getChapterAutoLoopSession(projectId: string, chapterNo: number) {
    const response = await http.get(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/auto-loop/session`
    );
    return this.unwrapPayload<ChapterAutoLoopSession | null>(response.data);
  },

  async getAutoLoopPromptLabCall(projectId: string, chapterNo: number, callId: string) {
    const response = await http.get(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/auto-loop/prompt-lab/calls/${encodeURIComponent(callId)}`
    );
    return this.unwrapPayload<AutoLoopPromptLabCall>(response.data);
  },

  async replayAutoLoopPromptLab(
    projectId: string,
    chapterNo: number,
    payload: { callId: string; taskPromptText: string; projectSystemPromptText?: string }
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/auto-loop/prompt-lab/replay`,
      payload
    );
    return this.unwrapPayload<{ output: string }>(response.data);
  },

  async adviseAutoLoopPromptLab(
    projectId: string,
    chapterNo: number,
    payload: {
      callId: string;
      taskPromptText: string;
      projectSystemText?: string;
      message: string;
      latestReplayOutput?: string;
      history?: Array<{ role: 'user' | 'assistant'; content: string }>;
    }
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/${chapterNo}/optimize/auto-loop/prompt-lab/advise`,
      payload
    );
    return this.unwrapPayload<{
      suggestedLayer: 'project_system' | 'diagnose';
      suggestedText: string;
      rationale?: string;
    }>(response.data);
  },

  async exportProjectChaptersTxt(projectId: string): Promise<Blob> {
    const { useAuthStore } = await import('../stores/auth');
    await useAuthStore().ensureFreshSession();

    const token = localStorage.getItem('token');
    const baseURL = getApiBaseURL();
    const url = `${baseURL}/api/projects/${projectId}/knowledge/chapters/export?format=txt`;

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!response.ok) {
      if (response.status === 401) {
        redirectToLogin();
      }
      const errorBody = await response.text().catch(() => '');
      throw new Error(errorBody || `导出章节失败: ${response.statusText}`);
    }

    return response.blob();
  },

  async importChapterPreview(projectId: string, content: string) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/import/preview`,
      { content }
    );
    return this.unwrapPayload<{
      totalChars: number;
      detectedCount: number;
      chapters: Array<{
        chapterNo: number;
        title: string;
        contentLength: number;
        contentPreview: string;
      }>;
    }>(response.data);
  },

  async importChapterConfirm(
    projectId: string,
    content: string,
    options?: { chapterNos?: number[]; autoExtractRelationEvents?: boolean }
  ) {
    const response = await http.post(
      `/api/projects/${projectId}/knowledge/chapters/import/confirm`,
      {
        content,
        chapterNos: options?.chapterNos,
        autoExtractRelationEvents: options?.autoExtractRelationEvents,
      }
    );
    return this.unwrapPayload<{
      importedCount: number;
      chapters: ChapterItem[];
      personaBootstrap: ChapterImportPersonaBootstrap;
    }>(response.data);
  },

  // Document helper methods
  async getDocument(id: string) {
    const response = await http.get(`/api/documents/${id}`);
    return response.data;
  },

  async updateDocument(
    id: string,
    payload: { title?: string; content?: string; docType?: DocType; personaId?: string | null }
  ) {
    const response = await http.put(`/api/documents/${id}`, payload);
    return response.data;
  },

  async deleteDocument(id: string) {
    await http.delete(`/api/documents/${id}`);
  },

  async getDocumentVersions(id: string) {
    const response = await http.get(`/api/documents/${id}/versions`);
    return response.data;
  },
};

// Export types from shared-types for convenience
export type { components, paths };

// Common types
export type User = components['schemas']['User'];
export type Project = components['schemas']['Project'];
export type Document = components['schemas']['Document'];
export type Chunk = components['schemas']['Chunk'];
export type GenerationTrace = components['schemas']['GenerationTrace'];
export type PromptConfig = components['schemas']['PromptConfig'];
export type Envelope<T = unknown> = components['schemas']['Envelope'] & { data: T };

// Legacy types for backward compatibility
export interface ProjectItem {
  id: string;
  name: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
}

export type DocType = 'persona_card' | 'world_setting' | 'reference' | 'lore' | 'other';

export interface DocumentItem {
  id: string;
  projectId: string;
  title: string;
  content: string;
  docType?: DocType;
  personaId?: string | null;
  indexStatus: 'pending' | 'indexing' | 'completed' | 'failed' | 'stale';
  version: number;
  publishedIndexVersion?: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChapterPendingAction {
  type: 'persona' | 'relationEvents' | 'structuredInfo';
  label: string;
  estimatedTokens: number;
}

export interface ChapterUpsertResult extends ChapterItem {
  contentChanged?: boolean;
  pendingActions?: ChapterPendingAction[];
}

export interface WriteContextReadiness {
  chapterNo: number;
  priorChapterExists: boolean;
  priorChaptersMissingSummary: number[];
  priorChapterMissingPersonaStates?: string[];
  recommendedActions: Array<'batch_summarize'>;
}

export interface PreviewRetrievalItem {
  id: string;
  pool:
    | 'prior_chapter_tail'
    | 'persona_snapshots'
    | 'persona_card'
    | 'other_docs'
    | 'recent_chapters'
    | 'memory_chapters';
  title: string;
  preview: string;
  score?: number;
  selected: boolean;
  meta?: Record<string, unknown>;
}

export interface PreviewRetrievalResult {
  items: PreviewRetrievalItem[];
  tokenBudget: number;
  tokenUsed: number;
  query: string;
}

export interface ChunkItem {
  id: string;
  documentId: string;
  content: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface DocumentVersionItem {
  version: number;
  title: string;
  content: string;
  createdAt: string;
}

export type ProjectSettings = components['schemas']['ProjectSettings'];
export type ProjectContentSafetyRule = components['schemas']['ProjectContentSafetyRule'];

export interface PersonaChapterStateRecord {
  chapterNo: number;
  appeared: boolean;
  snapshot: PersonaSnapshot;
  summaryLine: string;
  sourceContentHash?: string;
  updatedAt: string;
}

export interface PersonaSnapshot {
  clothing?: string;
  appearance?: string;
  status?: string;
  location?: string;
  possessions?: string;
}

export interface PersonaItem {
  id: string;
  name: string;
  profile: string;
  state: string;
  status: 'draft' | 'published';
  relationEventIds: string[];
  appearedChapterNos: number[];
  lastAppearedChapterNo: number | null;
  chapterStates?: PersonaChapterStateRecord[];
  createdAt: string;
  updatedAt: string;
}

export function buildPersonasContextPayload(personas: PersonaItem[]) {
  return personas.map((persona) => ({
    id: persona.id,
    name: persona.name,
    profile: persona.profile,
    state: persona.state,
    status: persona.status,
    chapterStates: persona.chapterStates,
  }));
}

export function buildGenerationPersonaProfile(persona: PersonaItem): string {
  const profile = `${persona.name}\n人物设定：${persona.profile}`;
  return persona.chapterStates?.length ? profile : `${profile}\n当前状态：${persona.state}`;
}

export type ChapterSummarySource = 'llm' | 'fallback' | 'manual';

export interface ChapterItem {
  chapterNo: number;
  title: string;
  content: string;
  summary: string;
  contentHash?: string;
  summarySource?: ChapterSummarySource;
  summaryUpdatedAt?: string;
  summaryStale?: boolean;
  updatedAt: string;
  structuredInfo?: ChapterStructuredInfo;
  isLocked?: boolean;
}

export interface ChapterStructuredInfo {
  matchingText: string;
  keywords?: string[];
  personaKeywordSupplements?: string[];
  narrativeSummary?: string;
  parseSource?: 'workbench' | 'chapter';
  parsedAt?: string;
  lastError?: string;
}

export interface StructuredInfoParseResult {
  chapter: ChapterItem;
  structuredInfo?: ChapterStructuredInfo;
}

export const DEFAULT_CHAPTER_OPTIMIZE_SEGMENT_CHAR_SIZE = 3000;

export interface ChapterOptimizationBasis {
  usedPersonaId: string | null;
  outlineUsed: boolean;
  chapterSummaryCount: number;
  usedRelationEvents: UsedRelationEventItem[];
}

const EMPTY_OPTIMIZATION_BASIS: ChapterOptimizationBasis = {
  usedPersonaId: null,
  outlineUsed: false,
  chapterSummaryCount: 0,
  usedRelationEvents: [],
};

export interface ChapterOptimizationPlanRequest {
  instruction: string;
  currentPlanText?: string;
  revisionFeedback?: string;
  appearingCharacters?: string[];
  selectedEventIds?: string[];
  existingSegmentDiagnoses?: string[];
  resumeFromSegmentIndex?: number;
}

export interface ChapterOptimizationDraftRequest {
  instruction: string;
  planText?: string;
  rewriteMode?: 'from-plan' | 'direct';
  planId?: string;
  appearingCharacters?: string[];
  selectedEventIds?: string[];
  segmentDiagnoses?: string[];
  sourceText?: string;
  reviewGaps?: string;
}

export interface ChapterOptimizationReviewRequest {
  instruction: string;
  planText: string;
  draftText: string;
  planId?: string;
  appearingCharacters?: string[];
  selectedEventIds?: string[];
}

export interface ChapterOptimizationContinuityReviewRequest {
  planText: string;
  draftText: string;
  planId?: string;
  appearingCharacters?: string[];
  selectedEventIds?: string[];
}

export interface ChapterOptimizationApplyRequest {
  draftText: string;
  expectedChapterUpdatedAt: string;
  planId?: string;
  preserveSummary?: boolean;
}

export type ChapterOptimizeWorkbenchProfile = 'sex' | 'prose';
export type ChapterOptimizeWorkbenchDraftMode = 'direct' | 'from-plan';

export interface ChapterOptimizeWorkbenchDraftRequest {
  operationId?: string;
  instruction: string;
  profile: ChapterOptimizeWorkbenchProfile;
  mode?: ChapterOptimizeWorkbenchDraftMode;
  planText?: string;
  startOffset: number;
  endOffset: number;
  baseUpdatedAt: string;
  sourceText: string;
  appearingCharacters?: string[];
}

export interface ChapterOptimizeWorkbenchPlanRequest {
  operationId?: string;
  instruction: string;
  profile?: ChapterOptimizeWorkbenchProfile;
  startOffset: number;
  endOffset: number;
  baseUpdatedAt: string;
  sourceText: string;
  appearingCharacters?: string[];
}

export interface ChapterOptimizeWorkbenchReviewRequest {
  operationId?: string;
  profile: ChapterOptimizeWorkbenchProfile;
  rangeText: string;
  instruction?: string;
  appearingCharacters?: string[];
}

export interface ChapterOptimizeWorkbenchFixSpanRequest {
  operationId?: string;
  spanText: string;
  instruction: string;
  profile: ChapterOptimizeWorkbenchProfile;
  beforeContext?: string;
  afterContext?: string;
  appearingCharacters?: string[];
}

export interface ChapterOptimizeWorkbenchReviewResult {
  items: Array<{
    id: string;
    kind: string;
    severity?: string;
    anchorQuote: string;
    issue: string;
    instruction: string;
  }>;
  traceId?: string;
}

export interface ChapterAiReviewRequest {
  draftText: string;
  appearingCharacters?: string[];
}

export interface ChapterAiReviewFinding {
  findingId: string;
  ruleId: string;
  ruleText: string;
  ruleSignature: string;
  paragraph: number;
  quote: string;
  startOffset: number;
  endOffset: number;
  reason: string;
  instruction: string;
  confidence: 'high';
  beforeContext: string;
  afterContext: string;
}

export interface ChapterAiReviewUnverifiedItem {
  ruleId: string;
  ruleText: string;
  quote: string;
  paragraph?: number | null;
  reason: string;
}

export interface ChapterAiReviewResult {
  traceId: string;
  rulesVersion: string;
  findings: ChapterAiReviewFinding[];
  unverified: ChapterAiReviewUnverifiedItem[];
}

export interface ChapterAiReviewFixSelection {
  findingId: string;
  ruleId: string;
  quote: string;
  startOffset: number;
  endOffset: number;
  reason?: string;
  instruction?: string;
}

export interface ChapterAiReviewFixRequest {
  draftText: string;
  rulesVersion: string;
  items: ChapterAiReviewFixSelection[];
}

export interface ChapterAiReviewFixApplied {
  findingId: string;
  startOffset: number;
  endOffset: number;
  replacement: string;
}

export interface ChapterAiReviewFixResult {
  traceId: string;
  rulesVersion: string;
  draftText: string;
  applied: ChapterAiReviewFixApplied[];
}

export interface ChapterOptimizationPlanResult {
  planText: string;
  planId: string;
  traceId: string;
  basis: ChapterOptimizationBasis;
  optimizationMode?: 'single' | 'segmented';
  segmentTotal?: number;
  strategyLabel?: string;
  segmentDiagnoses?: string[];
}

export type ChapterOptimizeStage =
  | 'syncing_context'
  | 'retrieving'
  | 'preparing_plot_context'
  | 'waiting_llm'
  | 'segment_diagnosis'
  | 'plan_synthesis'
  | 'draft_segment'
  | 'merge_validation'
  | 'content_safety_scan'
  | 'content_safety_rewrite'
  | 'frozen_review'
  | 'continuity_review';

interface ChapterOptimizePlanSseEvent {
  event?: 'start' | 'stage' | 'content' | 'end' | 'error';
  data?: string;
  traceId?: string;
  chapterNo?: number;
  planId?: string;
  planText?: string;
  basis?: ChapterOptimizationBasis;
  optimizationMode?: 'single' | 'segmented';
  segmentTotal?: number;
  strategyLabel?: string;
  inputChapterChars?: number;
  segmentDiagnoses?: string[];
  stage?: ChapterOptimizeStage;
  segmentIndex?: number;
  retryCount?: number;
}

interface ChapterOptimizeDraftSseEvent {
  event?: 'start' | 'stage' | 'progress' | 'content' | 'content_replace' | 'end' | 'error';
  data?: string;
  traceId?: string;
  chapterNo?: number;
  strategyLabel?: string;
  stage?: ChapterOptimizeStage;
  segmentIndex?: number;
  segmentTotal?: number;
  taskKey?: string;
  message?: string;
  finalDraftText?: string;
  contentSafety?: ContentSafetyScanResult;
  operationUsage?: SummaryJob['operationUsage'];
}

export interface ChapterOptimizePlanCallbacks {
  onStart?: (event: ChapterOptimizePlanSseEvent) => void;
  onStage?: (event: {
    stage: ChapterOptimizeStage;
    segmentIndex?: number;
    segmentTotal?: number;
    retryCount?: number;
  }) => void;
  onContent?: (text: string) => void;
  onEnd?: (result: ChapterOptimizationPlanResult) => void;
  onError?: (message: string) => void;
}

export interface ChapterOptimizeDraftCallbacks {
  onStart?: (event: {
    traceId: string;
    chapterNo: number;
    strategyLabel?: string;
    segmentTotal?: number;
  }) => void;
  onStage?: (event: {
    stage: ChapterOptimizeStage;
    segmentIndex?: number;
    segmentTotal?: number;
  }) => void;
  onProgress?: (event: AiTaskProgressEvent) => void;
  onContent?: (text: string) => void;
  onContentReplace?: (text: string) => void;
  onEnd?: (event: {
    traceId: string;
    finalDraftText?: string;
    contentSafety?: ContentSafetyScanResult;
    operationUsage?: SummaryJob['operationUsage'];
  }) => void;
  onError?: (message: string, operationUsage?: SummaryJob['operationUsage']) => void;
}

export interface ChapterOptimizeWorkbenchPlanCallbacks {
  onStart?: (event: { traceId: string; chapterNo: number }) => void;
  onStage?: (event: {
    stage: ChapterOptimizeStage;
    segmentIndex?: number;
    segmentTotal?: number;
  }) => void;
  onContent?: (text: string) => void;
  onEnd?: (event: { traceId: string; planText: string }) => void;
  onError?: (message: string) => void;
}

export type ChapterAutoLoopSeverity = 'high' | 'medium' | 'low';

export type ChapterAutoLoopItemStatus =
  | 'pending'
  | 'applied'
  | 'relocated'
  | 'deleted'
  | 'skipped_unlocatable'
  | 'deferred'
  | 'rolled_back'
  | 'failed';

export interface ChapterAutoLoopItem {
  id: string;
  paragraphIndex: number;
  anchorQuote: string;
  severity: ChapterAutoLoopSeverity;
  issue: string;
  instruction: string;
  status: ChapterAutoLoopItemStatus;
  resolvedParagraphIndex?: number;
  note?: string;
  promptLabCallId?: string;
}

export interface ChapterAutoLoopRound {
  roundIndex: number;
  draft: string;
  items: ChapterAutoLoopItem[];
  appliedCount: number;
  rolledBackCount: number;
  unlocatableCount: number;
  deferredCount: number;
  discardedCount: number;
  converged: boolean;
  rolledBack: boolean;
  rollbackReason?: string;
  windowIndex?: number;
  windowTotal?: number;
  promptLabCallId?: string;
}

export type AutoLoopPromptLabKind = 'diagnose' | 'rewrite';

export interface AutoLoopPromptLabCall {
  id: string;
  kind: AutoLoopPromptLabKind;
  templateKey: string;
  roundIndex: number;
  windowIndex?: number;
  windowTotal?: number;
  paragraphIndex?: number;
  userPrompt: string;
  taskPromptText: string;
  output: string;
  frozenRetrievedEvidence: string;
  createdAt: string;
}

export type ChapterAutoLoopStoppedReason =
  | 'converged'
  | 'budget'
  | 'aborted'
  | 'round_rolled_back'
  | 'plan_parse_failed';

export interface ChapterAutoLoopSession {
  projectId: string;
  chapterNo: number;
  instruction: string;
  roundBudget: number;
  baseUpdatedAt: string;
  storedContent: string;
  rounds: ChapterAutoLoopRound[];
  finalDraft: string;
  stoppedReason: ChapterAutoLoopStoppedReason;
  errorMessage?: string;
  resumable?: boolean;
  resumeStage?: 'diagnose' | 'rewrite';
  resumeRoundIndex?: number;
  resumeSegmentIndex?: number;
  resumeSegmentTotal?: number;
  resumeWindowIndex?: number;
  resumeWindowTotal?: number;
  inProgressItems?: ChapterAutoLoopItem[];
  promptLabCalls?: AutoLoopPromptLabCall[];
  createdAt: string;
  updatedAt: string;
}

export interface ChapterAutoLoopRequest {
  instruction: string;
  roundBudget?: number;
  appearingCharacters?: string[];
  resume?: boolean;
}

export type ChapterAutoLoopStage =
  | 'syncing_context'
  | 'loop_diagnose'
  | 'loop_segment_rewrite'
  | 'loop_round_gate';

interface ChapterAutoLoopSseEvent {
  event?:
    | 'start'
    | 'stage'
    | 'progress'
    | 'loop_round_start'
    | 'loop_window_start'
    | 'loop_plan_items'
    | 'loop_item_status'
    | 'loop_round_end'
    | 'loop_prompt_lab_call'
    | 'end'
    | 'error';
  data?: string;
  traceId?: string;
  chapterNo?: number;
  roundBudget?: number;
  baseUpdatedAt?: string;
  stage?: ChapterAutoLoopStage;
  roundIndex?: number;
  paragraphIndex?: number;
  segmentIndex?: number;
  segmentTotal?: number;
  windowIndex?: number;
  windowTotal?: number;
  paragraphCount?: number;
  taskKey?: string;
  message?: string;
  items?: ChapterAutoLoopItem[];
  targetCount?: number;
  unlocatableCount?: number;
  deferredCount?: number;
  discardedCount?: number;
  item?: ChapterAutoLoopItem;
  round?: ChapterAutoLoopRound;
  call?: AutoLoopPromptLabCall;
  finalDraftText?: string;
  stoppedReason?: ChapterAutoLoopStoppedReason;
  roundCount?: number;
  resumable?: boolean;
  resumeStage?: 'diagnose' | 'rewrite';
  resumeRoundIndex?: number;
  resumeSegmentIndex?: number;
  resumeSegmentTotal?: number;
  resumeWindowIndex?: number;
  resumeWindowTotal?: number;
}

export interface ChapterAutoLoopCallbacks {
  onStart?: (event: {
    traceId: string;
    chapterNo: number;
    roundBudget: number;
    baseUpdatedAt: string;
  }) => void;
  onStage?: (event: {
    stage: ChapterAutoLoopStage;
    roundIndex?: number;
    paragraphIndex?: number;
    segmentIndex?: number;
    segmentTotal?: number;
    windowIndex?: number;
    windowTotal?: number;
  }) => void;
  onProgress?: (event: AiTaskProgressEvent) => void;
  onWindowStart?: (event: { windowIndex: number; windowTotal: number }) => void;
  onRoundStart?: (event: {
    roundIndex: number;
    roundBudget: number;
    paragraphCount: number;
  }) => void;
  onPlanItems?: (event: {
    roundIndex: number;
    items: ChapterAutoLoopItem[];
    targetCount: number;
    unlocatableCount: number;
    deferredCount: number;
    discardedCount: number;
  }) => void;
  onItemStatus?: (event: { roundIndex: number; item: ChapterAutoLoopItem }) => void;
  onRoundEnd?: (event: {
    roundIndex: number;
    round: ChapterAutoLoopRound;
    windowIndex?: number;
    windowTotal?: number;
  }) => void;
  onPromptLabCall?: (call: AutoLoopPromptLabCall) => void;
  onEnd?: (event: {
    traceId: string;
    finalDraftText: string;
    stoppedReason: ChapterAutoLoopStoppedReason;
    roundCount: number;
    baseUpdatedAt: string;
    resumable?: boolean;
    resumeStage?: 'diagnose' | 'rewrite';
    resumeRoundIndex?: number;
    resumeSegmentIndex?: number;
    resumeSegmentTotal?: number;
    resumeWindowIndex?: number;
    resumeWindowTotal?: number;
  }) => void;
  onError?: (message: string) => void;
}

export function formatChapterOptimizeStageLabel(
  stage: ChapterOptimizeStage,
  segmentIndex?: number,
  segmentTotal?: number,
  retryCount?: number
): string {
  const retry = retryCount ? `（重试 ${retryCount}）` : '';
  switch (stage) {
    case 'syncing_context':
      return '正在同步项目上下文…';
    case 'retrieving':
      return '正在检索相关知识…';
    case 'preparing_plot_context':
      return '正在梳理本章情节';
    case 'waiting_llm':
      return '正在等待模型开始生成…';
    case 'segment_diagnosis':
      return segmentIndex && segmentTotal
        ? `分段诊断 ${segmentIndex}/${segmentTotal}${retry}`
        : `分段诊断${retry}`;
    case 'plan_synthesis':
      return `方案汇总${retry}`;
    case 'frozen_review':
      return `对照合同验收${retry}`;
    case 'continuity_review':
      return `连续性自检${retry}`;
    case 'draft_segment':
      return segmentIndex && segmentTotal
        ? `正文生成 ${segmentIndex}/${segmentTotal}`
        : '正文生成中';
    case 'merge_validation':
      return '正文完整性校验';
    case 'content_safety_scan':
      return '内容安全扫描';
    case 'content_safety_rewrite':
      return '命中内容修复';
  }
}

export interface WriteChapterOutlineBasis {
  usedPersonaId: string | null;
  outlineUsed: boolean;
  recentChapterCount: number;
  usedRelationEvents: UsedRelationEventItem[];
}

export interface WriteChapterOutlineResult {
  evidenceSelection?: EvidenceSelectionReceipt;
  outlineText: string;
  outlineId: string;
  traceId: string;
  basis: WriteChapterOutlineBasis;
}

export interface WriteChapterOutlineStartEvent {
  traceId: string;
  chapterNo: number;
  outlineId: string;
  basis: WriteChapterOutlineBasis;
}

export interface KnowledgeItem {
  outlineSummary: string;
  chapters: ChapterItem[];
  workbenchStructuredByChapter?: Record<string, ChapterStructuredInfo>;
  indexVersion: number;
  lastIndexedAt: string | null;
}

export interface IndexJob {
  id: string;
  projectId: string;
  mode: 'full' | 'incremental';
  status: 'processing' | 'completed' | 'failed';
  totalChapters: number;
  processedChapters: number;
  createdAt: string;
  completedAt: string | null;
  errorMessage: string | null;
}

export interface SummaryJob {
  id: string;
  projectId: string;
  scope: 'single' | 'batch';
  chapterNo: number | null;
  status: 'processing' | 'completed' | 'failed';
  totalChapters: number;
  processedChapters: number;
  chapterNos: number[];
  summaries: Array<{
    chapterNo: number;
    summary: string;
    summarySource: ChapterSummarySource;
    skipped?: boolean;
    reason?: string;
  }>;
  operationUsage?: {
    attempts: number;
    input: { tokens?: number; covered: number };
    output: { tokens?: number; covered: number };
    cache: { tokens?: number; covered: number };
  };
  createdAt: string;
  completedAt: string | null;
  errorMessage: string | null;
}

export interface ChapterSummaryMemoryRebuildResult {
  source: 'existing' | 'content_fallback';
  total: number;
  indexed: number;
  failed: number;
  skipped: number;
  chapters: Array<{
    chapterNo: number;
    status: 'indexed' | 'skipped' | 'failed';
    summaryChars?: number;
    summarySource?: ChapterSummarySource;
    error?: string;
  }>;
}

export interface ChapterRelationEventGenerateResult {
  chapterNo: number;
  removedCount: number;
  createdCount: number;
  skippedCount: number;
  events: RelationEventItem[];
}

export interface ProjectExportBundle {
  project: ProjectItem;
  exportedAt: string;
  settings: {
    systemPromptText: string;
    activePersonaId: string | null;
    personas: PersonaItem[];
  };
  summary: {
    outlineSummary: string;
    chapterCount: number;
    chapters: Array<{ chapterNo: number; title: string; summary: string; updatedAt: string }>;
  };
}

export interface PromptTemplateItem {
  id: string;
  projectId: string;
  name: string;
  category: string;
  content: string;
  version: number;
  isPublished: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PromptConfigVersionItem {
  version: number;
  content: string;
  createdAt: string;
  isPublished: boolean;
}

export interface TaskPromptListItem {
  templateKey: string;
  name: string;
  defaultText: string;
  draftText: string;
  publishedText: string;
  version: number;
  hasCustomDraft: boolean;
  hasCustomPublished: boolean;
  updatedAt?: string;
}

export interface TaskPromptPublishResult {
  templateKey: string;
  version: number;
  publishedAt: string;
}

export interface TaskPromptRollbackResult {
  templateKey: string;
  version: number;
  rolledBackAt: string;
}

export type PersonaIdentityRelationItem = components['schemas']['PersonaIdentityRelation'];
export type ProjectWorkspaceSnapshot = components['schemas']['ProjectWorkspaceSnapshot'];

export interface RelationEventItem {
  id: string;
  projectId: string;
  protagonist: string;
  counterparty: string;
  actors: string[];
  summary: string;
  evidenceSnippet?: string;
  chapterNo: number | null;
  protagonistPersonaId: string | null;
  counterpartyPersonaId: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
}

export interface ChapterImportPersonaBootstrap {
  createdPersonaCount: number;
  createdRelationEventCount: number;
  suspectedNameConflicts: string[];
  createdPersonas: Array<{ id: string; name: string }>;
}

export interface RelationEventInput {
  protagonist?: string;
  counterparty: string;
  actors?: string[];
  summary: string;
  evidenceSnippet?: string;
  chapterNo?: number | null;
}

export type WritingStyleSampleSceneType = 'dialogue' | 'action' | 'intimate' | 'atmosphere';

export interface WritingStyleSample {
  id: string;
  text: string;
  sceneType: WritingStyleSampleSceneType;
  sourceChapterNo?: number;
  label?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WritingStyleSampleInput {
  text: string;
  sceneType: WritingStyleSampleSceneType;
  sourceChapterNo?: number | null;
  label?: string;
}

export interface WritingStyleSamplePatch {
  text?: string;
  sceneType?: WritingStyleSampleSceneType;
  sourceChapterNo?: number | null;
  label?: string;
}

export type WritingStyleGuideScope = components['schemas']['WritingStyleGuideScope'];
export type WritingStyleGuideEvidence = components['schemas']['WritingStyleGuideEvidence'];
export type WritingStyleGuideEntry = components['schemas']['WritingStyleGuideEntry'];
export type ProjectWritingStyleGuide = components['schemas']['ProjectWritingStyleGuide'];
export type WritingStyleGuideUpdate = components['schemas']['WritingStyleGuideUpdate'];
export type WritingStyleGuideSuggestion = components['schemas']['WritingStyleGuideSuggestion'];
export type WritingStyleGuideExtractResult =
  components['schemas']['WritingStyleGuideExtractResult'];

export interface UsedRelationEventItem {
  id: string;
  protagonist: string;
  counterparty: string;
  summary: string;
  evidenceSnippet?: string;
  chapterNo?: number | null;
}

function buildRelationMemoryBlock(events: UsedRelationEventItem[]): string {
  if (events.length === 0) {
    return '';
  }

  const lines = events.map((event, index) => {
    const chapterLabel =
      typeof event.chapterNo === 'number' && event.chapterNo > 0
        ? `第${event.chapterNo}章`
        : '章节未标注';
    const pair = `${event.protagonist}-${event.counterparty}`;
    let line = `${index + 1}. [${chapterLabel}][${pair}] ${event.summary}`;
    if (event.evidenceSnippet?.trim()) {
      line += `\n   证据：${event.evidenceSnippet.trim()}`;
    }
    return line;
  });

  return [
    '【用户选择的关系事件（既定事实）】',
    lines.join('\n'),
    '',
    '【执行约束】',
    '- 上述事件视为已发生事实，不得无因否定',
    '- 如需关系反转，必须写出过渡情节',
  ].join('\n');
}
