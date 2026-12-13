import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  OnModuleInit,
  ServiceUnavailableException,
  forwardRef,
} from '@nestjs/common';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { Prisma } from '@prisma/client';
import { captureChapterHistory } from './chapter-history.util';
import { ChapterSegmentReview, type SegmentReviewView } from './chapter-segment-review';
import {
  REVIEW_CANCELLED_BEFORE_START,
  type ReviewKey,
  type ReviewScope,
} from './chapter-review-session.repository';
import {
  createSegmentReviewRepository,
  segmentReviewStartKey,
  toSegmentReviewView,
  type PersistedSegmentReviewCheckpoint,
  type SegmentReviewCallbacks,
  type SegmentReviewRecord,
  type SegmentReviewRepository,
  type SegmentReviewRuntimeCheckpoint,
  type SegmentReviewSnapshot,
} from './chapter-segment-review.repository';
import { runReviewAttempt, cancelReviewAttempt } from './chapter-review-attempt';
import { dirname, join, resolve } from 'node:path';
import axios from 'axios';
import {
  CHAPTER_REVIEW_RULES_MAX,
  chapterSummaryFingerprint,
  computeChapterReviewRulesVersion,
  discussionContentVersion,
  chapterSummaryPredatesContent,
  formatChapterSummaryTemplate,
  parseChapterSummaryTemplate,
  emptyWritingStyleGuide,
  GENERATION_MODEL_ID_MAX_LENGTH,
  mergeContentSafetyRules,
  normalizeGenerationModelId,
  resolveProjectUsageSigningSecret,
  resolveWritingGenerationTemperatureOverride,
  sanitizeProjectChapterReviewRules,
  sanitizeProjectContentSafetyRules,
  sanitizeWritingStyleGuide,
  selectEnabledChapterReviewRules,
  validateChapterSummaryTemplate,
  validateProjectChapterReviewRulesInput,
  validateProjectContentSafetyRulesInput,
  validateWritingStyleGuideInput,
  WRITING_STYLE_GUIDE_EXTRACT_MAX_TOTAL_CHARS,
  type ProjectChapterReviewRule,
  type ProjectContentSafetyRule,
  type ProjectWritingStyleGuide,
  type DiscussionSemanticHit,
  type WritingStyleGuideEntry,
  type WritingStyleGuideEvidence,
} from '@aether-quill/config';
import {
  assertWritingStyleGuideExtractRequest,
  buildFrozenWritingStyleGuide,
  buildWritingStyleGuideExtractUserPrompt,
  parseWritingStyleGuideSuggestions,
  WRITING_STYLE_GUIDE_EXTRACT_TEMPLATE_KEY,
  type WritingStyleGuideChapterSnapshot,
  type WritingStyleGuideSuggestion,
  type WritingStyleGuideUnverifiedItem,
} from './writing-style-guide.util';
import {
  runContentSafetyPipeline,
  formatContentSafetyBlockMessage,
  toContentSafetyScanPayload,
  type ContentSafetyProgressStage,
} from './content-safety.pipeline';
import {
  buildFallbackChapterSummary,
  mergeRefinedChapterSummaryFields,
  normalizeLlmChapterSummary,
  resolveChapterSummaryOnContentWrite,
  resolveChapterSummaryOnOptimizeApply,
  type ChapterSummarySource,
} from './chapter-summary.util';
import {
  isRetryableChapterSummaryIndexError,
  resolveChapterSummaryIndexDelayMs,
  resolveChapterSummaryIndexMaxRetries,
  resolveChapterSummaryIndexRetryBaseMs,
  resolveChapterSummaryIndexRetryDelayMs,
  sleep,
} from './chapter-summary-index.util';
import {
  parseChapterPersonaStatesFromModelContent,
  parseExtractedPersonaState,
  normalizeExtractedPersonaSnapshot,
} from './persona-state.util';
import {
  buildSummaryLineFromSnapshot,
  isPersonaSnapshotCurrent,
  normalizePersonaSnapshot,
  resolvePersonaSnapshotAsOfChapter,
  snapshotFromLegacyState,
  upsertPersonaChapterState,
  type PersonaChapterStateRecord,
  type PersonaSnapshot,
} from './persona-snapshot.util';
import {
  normalizePersonaUpdateInput,
  resolveActivePersonaIdAfterDelete,
} from './persona-management.util';
import {
  addChapterAppearance,
  buildAbsentPersonaConsistencyNotes,
  clearPersonaFromRelationEvents,
  computeLastAppearedChapterNo,
  createEmptyPersonaGraphFields,
  detectAbsentPersonaWarnings,
  findSimilarPersonaNameConflicts,
  IMPORT_AUTO_PERSONA_MIN_CHAPTER_COUNT,
  linkRelationEventToPersonas,
  normalizePersonaGraphFields,
  personaAppearsInChapterContent,
  rebuildPersonaAppearancesFromChapters,
  removeChapterFromAppearances,
  unlinkRelationEventFromPersonas,
  updateAppearancesForChapter,
  countChapterAppearancesForName,
} from './persona-graph.util';
import {
  isPersonaKeywordSupplementEnabled,
  resolveStructuredMatchingTextForSync,
  supplementPersonaKeywordsFromSource,
} from './persona-keyword-supplement';
import {
  buildRelationMemoryBlock,
  matchesRelationEventFilters,
  normalizeRelationEventDedupeKey,
  normalizeSelectedEventIds,
  parseExtractedRelationEventCandidates,
  resolveRelationEventActors,
  softDeleteChapterRelationEvents,
  RELATION_EVENT_SELECTED_MAX_COUNT,
  RELATION_EVENT_SUMMARY_MAX_LENGTH,
} from './relation-event.util';
import {
  buildIdentityRelationMemoryBlock,
  mergeIdentityRelationCandidates,
  parseExtractedIdentityRelationCandidates,
  type PersonaIdentityRelationRecord,
} from './identity-relation.util';
import type { ChapterStructuredInfoPersisted } from './persisted-workspace.types';
import { DocumentsService } from '../documents/documents.service';
import { PromptTemplatesService } from '../prompt-templates/prompt-templates.service';
import { TaskPromptsService } from '../task-prompts/task-prompts.service';
import { AuthService } from '../auth/auth.service';
import { ragGatewayRequestOptions } from '../auth/rag-gateway-auth';
import { buildChaptersExportFilename, buildChaptersTxtExport } from './chapter-export.util';
import { resolveUpstreamFailureMessage } from './orchestrator-error.util';
import { createUtf8StreamDecoder } from '../../common/utf8-stream-decoder';
import { previewChapterImport, parseNovelContent } from './chapter-import.util';
import {
  ContinuityStateStore,
  ContinuityStateStreamFilter,
  CONTINUITY_STATE_FIELD_LABELS,
  recoverContinuityStateTail,
  repairMissingContinuityTimelines,
  validateContinuityStateTail,
  type ContinuityStateChange,
} from './direct-rewrite-continuity-state';
import {
  CHAPTER_OPTIMIZE_DRAFT_TEMPLATE_KEY,
  CHAPTER_OPTIMIZE_DIRECT_DRAFT_TEMPLATE_KEY,
  CHAPTER_OPTIMIZE_DIRECT_DRAFT_SYSTEM_PROMPT,
  CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY,
  CHAPTER_OPTIMIZE_MAX_MAX_TOKENS,
  CHAPTER_OPTIMIZE_PLOT_CONTEXT_TEMPLATE_KEY,
  buildPlotContextUserPrompt,
  parsePlotContextResult,
  buildSegmentDiagnosisSystemPrompt,
  ChapterVersionConflictError,
  CHAPTER_OPTIMIZE_SEGMENT_MAX_RETRIES,
  assertDraftText,
  assertInstruction,
  assertOptimizeDraftRequest,
  assertPlanText,
  buildFrozenReviewUserPrompt,
  buildContinuityReviewUserPrompt,
  CHAPTER_OPTIMIZE_FROZEN_REVIEW_SYSTEM_PROMPT,
  CHAPTER_OPTIMIZE_CONTINUITY_REVIEW_SYSTEM_PROMPT,
  CHAPTER_OPTIMIZE_CONTINUITY_REVIEW_TEMPLATE_KEY,
  parseFrozenReviewResult,
  parseContinuityReviewResult,
  resolveDraftSplitSource,
  buildDirectDraftUserPrompt,
  buildDraftUserPrompt,
  buildPlanRevisionInstruction,
  buildPlanSynthesisUserPrompt,
  buildPlanUserPrompt,
  buildSegmentDiagnosisUserPrompt,
  buildSegmentPrompt,
  buildSegmentBoundaryAnchors,
  calculateSegmentMaxTokensForIndex,
  ensureChapterVersionMatches,
  extractSegmentTailText,
  makeOptimizationId,
  mergeSegmentDraftTexts,
  normalizeInstruction,
  parseExpectedUpdatedAt,
  parseSegmentOutput,
  resolveChapterOptimizeLengthStrategy,
  resolveChapterOptimizeConfigWithProjectOverride,
  resolveOptimizeDraftExecution,
  resolveOptimizeDraftTemplateKey,
  clampChapterOptimizeSegmentCharSize,
  DEFAULT_CHAPTER_OPTIMIZE_SEGMENT_CHAR_SIZE,
  splitIntoSegments,
  validateMergedChapterDraft,
  measureChapterDraftChangeRate,
  type ChapterOptimizeSegmentRecovery,
  type ChapterOptimizeChapterRef,
  type ChapterOptimizeStage,
  type ChapterOptimizeUsedRelationEvent,
  type PlotContextResult,
  type Segment,
} from './chapter-optimize.util';
import {
  CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SCENE_TEMPLATE_KEY,
  CHAPTER_OPTIMIZE_WORKBENCH_FIX_SPAN_TEMPLATE_KEY,
  CHAPTER_OPTIMIZE_WORKBENCH_PLAN_SCENE_TEMPLATE_KEY,
  CHAPTER_OPTIMIZE_WORKBENCH_REVIEW_TEMPLATE_KEY,
  assertWorkbenchDraftRequest,
  assertWorkbenchFixSpanRequest,
  assertWorkbenchPlanRequest,
  assertWorkbenchReviewRequest,
  WORKBENCH_RANGE_CONTEXT_CHARS,
  buildWorkbenchDraftUserPrompt,
  buildWorkbenchFixSpanUserPrompt,
  buildWorkbenchPlanUserPrompt,
  buildWorkbenchReviewUserPrompt,
  buildWorkbenchSceneDraftUserPrompt,
  parseWorkbenchReviewItems,
  resolveWorkbenchDraftTemplateKey,
  splitWorkbenchRewriteWindows,
} from './chapter-optimize-workbench.util';
import {
  CHAPTER_AI_REVIEW_FIX_TEMPLATE_KEY,
  CHAPTER_AI_REVIEW_TEMPLATE_KEY,
  applyChapterAiReviewFixes,
  assertChapterAiReviewFixRequest,
  assertChapterAiReviewRequest,
  buildChapterAiReviewFixUserPrompt,
  buildChapterAiReviewUserPrompt,
  hasChapterAiReviewPayload,
  parseChapterAiReviewFindings,
  parseChapterAiReviewFixResult,
  validateChapterAiReviewFixSelections,
} from './chapter-ai-review.util';
import {
  WRITE_CHAPTER_OUTLINE_SYSTEM_PROMPT,
  WRITE_CHAPTER_OUTLINE_TEMPLATE_KEY,
  assertOutlineText,
  buildWriteOutlineUserPrompt,
  makeWriteOutlineId,
  type WriteChapterTaskInput,
  type WriteChapterUsedRelationEvent,
} from './write-chapter.util';
import { PrismaService } from '../../prisma/prisma.service';
import { ProjectCoreService } from '../project-core/project-core.service';
import type { ProjectMember, ProjectRecord } from '../project-core/project-core.types';
import { usePostgresPersistence } from '../../persistence/use-postgres';
import { removeLegacyEventCardsFromJson } from '../../persistence/remove-legacy-event-cards';
import { createAsyncSerialQueue } from '../../persistence/async-serial-queue';
import {
  buildProjectSettingsData,
  commitSummaryJobInPostgres,
  failExpiredSummaryJobs,
  changedGraphFields,
  graphRecordChanges,
  loadProjectGraphFromPostgres,
  loadWorkspaceFromPostgres,
  lockProjectDerivedState,
  persistChapterDirectoryChanges,
  persistProjectGraphChanges,
  persistProjectSettingsInPostgres,
  readLockedDerivedChapter,
  readPersistedChapterRow,
  readProjectSettingsRow,
  readSummaryJobRow,
  renewSummaryJobLease,
  updateProjectOutlineInPostgres,
  upsertChapterInPostgres,
  writeWorkbenchDraftKeyInPostgres,
  ChapterEditConflictError,
  WORKSPACE_PG_FULL_TX_OPTIONS,
  type FormalChapterBasis,
  type GraphRecordChanges,
  type PersistedChapter,
  type PersistedSummaryJob,
  type ProjectGraph,
} from '../../persistence/workspace-pg-sync';
import {
  parseIdentityRelationsFromPg,
  parseWorkbenchStructuredFromPg,
  serializeIdentityRelationsForPg,
  serializeWorkbenchStructuredForPg,
} from '../../persistence/workspace-pg-extensions.util';
import {
  finishStructuredParseAttempt,
  listStructuredParseAttempts,
  startStructuredParseAttempt,
} from '../../persistence/structured-parse-task.repository';
import type {
  PersistedProjectState,
  StructuredParseAttempt,
  StructuredParseTaskRecord,
} from './persisted-workspace.types';
import { hashChapterContent } from './chapter-content-hash.util';
import {
  getChapterDirectoryVersion,
  identifyChapter,
  type ChapterDirectoryVersionedEntry,
} from './chapter-directory';
import {
  findWorkbenchDraft,
  isLegacyWorkbenchChapter,
  projectWorkbenchKnowledge,
} from './workbench-legacy-draft';
import {
  clampChapterSummaryMemoryCount,
  clampChapterSummaryPromptCount,
  clampContextExcerptMaxChars,
  clampGenerationTemperature,
  clampOutlineMaxChars,
  clampPersonaProfileMaxChars,
  clampPriorChapterTailChars,
  clampRelationMemoMaxChars,
  DEFAULT_CHAPTER_SUMMARY_MEMORY_COUNT,
  DEFAULT_CHAPTER_SUMMARY_PROMPT_COUNT,
  DEFAULT_CONTEXT_EXCERPT_MAX_CHARS,
  DEFAULT_GENERATION_TEMPERATURE,
  DEFAULT_OUTLINE_MAX_CHARS,
  DEFAULT_PERSONA_PROFILE_MAX_CHARS,
  DEFAULT_PRIOR_CHAPTER_TAIL_CHARS,
  DEFAULT_RELATION_MEMO_MAX_CHARS,
  sliceContentTail,
} from './project-settings.util';
import {
  applyProjectSettingsJsonExtensions,
  PROJECT_SETTINGS_JSON_EXTENSION_DEFAULTS,
  serializeProjectSettingsForJsonMirror,
} from './project-settings.extensions';
import {
  createWritingStyleSampleRecord,
  sanitizeWritingStyleSamples,
  selectWritingStyleSamplesForTask,
  validateWritingStyleSampleInput,
  WRITING_STYLE_SAMPLES_MAX_PER_PROJECT,
  type WritingStyleSample,
} from './writing-style-samples.util';
import { buildWriteContextReadiness } from './write-context-readiness.util';

type PersonaStatus = 'draft' | 'published';
type IndexMode = 'full' | 'incremental';
type IndexJobStatus = 'processing' | 'completed' | 'failed';
type SummaryJobStatus = 'processing' | 'completed' | 'failed';
type SummaryJobScope = 'single' | 'batch';

// Bump whenever the orchestrator summary prompt or local validation/normalization rules change.
const SUMMARY_INPUT_RULES_VERSION = 'chapter-summary-template-normalization-v1';
function summaryInputFingerprint(
  chapter: Pick<ChapterRecord, 'chapterNo' | 'title' | 'content'>
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        SUMMARY_INPUT_RULES_VERSION,
        chapter.chapterNo,
        chapter.title,
        chapter.content,
      ])
    )
    .digest('hex');
}

export type { ProjectMember, ProjectRecord } from '../project-core/project-core.types';

export interface ProjectSettings {
  systemPromptText: string;
  activePersonaId: string | null;
  /** 叙事上下文注入：当前章之前最近 N 章摘要，0 表示不注入 */
  chapterSummaryPromptCount: number;
  /** 语义记忆池：向量检索历史章节摘要条数 */
  chapterSummaryMemoryCount: number;
  /** 写第 N 章时注入第 N-1 章正文末尾字符数；0 关闭 */
  priorChapterTailChars: number;
  /** 无摘要章节降级 excerpt 最大长度 */
  contextExcerptMaxChars: number;
  /** 叙事上下文【大纲总结】最大字符；0 不注入 */
  outlineMaxChars: number;
  /** 出场人物静态卡 / 回退简介最大字符；0 不注入静态正文 */
  personaProfileMaxChars: number;
  /** 关系备忘合计最大字符；0 不注入 */
  relationMemoMaxChars: number;
  /** 主生成链路采样温度（0~2） */
  generationTemperature: number;
  /** 保存章节时自动更新人物出场状态 */
  updatePersonaOnSave: boolean;
  /** 保存章节时自动生成关系事件 */
  generateRelationEventsOnSave: boolean;
  /** 保存章节时自动解析结构化信息（matchingText） */
  parseStructuredInfoOnSave: boolean;
  /** 章节优化方案分段字数；0 表示不按字数分段 */
  chapterOptimizeSegmentCharSize: number;
  /** 是否对 AI 正文执行内容安全硬规则扫描 */
  contentSafetyScanEnabled: boolean;
  /** 项目自定义禁用词 */
  contentSafetyCustomRules: ProjectContentSafetyRule[];
  /** 文笔优化「AI 验收」使用的自然语言审稿规则 */
  chapterReviewRules: ProjectChapterReviewRule[];
  /** 启用规则稳定哈希（响应计算字段，不落库） */
  chapterReviewRulesVersion?: string;
  writingStyleSamples?: WritingStyleSample[];
  /** 作者确认的项目文风指南；无指南的旧项目为空 */
  writingStyleGuide?: ProjectWritingStyleGuide;
  /** 项目级写作模型覆盖；null = 使用环境默认 */
  generationWritingModel?: string | null;
  /** 项目级工具模型覆盖；null = 使用环境默认 */
  generationUtilityModel?: string | null;
  /** 写作级温度覆盖；null = 使用环境默认 */
  writingGenerationTemperature?: number | null;
  updatedAt: Date;
}

export interface PersonaRecord {
  id: string;
  name: string;
  profile: string;
  state: string;
  tone?: string;
  constraints?: string[];
  status: PersonaStatus;
  relationEventIds: string[];
  appearedChapterNos: number[];
  lastAppearedChapterNo: number | null;
  /** 按章结构化快照（着装 + 状态），写第 N 章时取 < N 的最新记录 */
  chapterStates?: PersonaChapterStateRecord[];
  createdAt: Date;
  updatedAt: Date;
}

export interface ChapterPendingAction {
  type: 'persona' | 'relationEvents' | 'structuredInfo';
  label: string;
  estimatedTokens: number;
}

export interface ChapterRecord {
  chapterId?: string;
  chapterHistoryId?: string;
  savedVersions?: Array<{
    id: string;
    title: string;
    content: string;
    source: string;
    createdAt: string;
  }>;
  chapterNo: number;
  title: string;
  content: string;
  contentHash?: string;
  summary: string;
  summarySource?: ChapterSummarySource;
  summaryUpdatedAt?: Date;
  /** 保存摘要时记录的正文版本（contentHash 优先），用于判断摘要是否基于当前正文。 */
  summaryContentVersion?: string;
  summaryInputFingerprint?: string;
  summaryIndexPending?: boolean;
  summaryIdentityPending?: boolean;
  updatedAt: Date;
  /** 用于知识库标题匹配的结构化解析结果（AQ-124+） */
  structuredInfo?: ChapterStructuredInfoPersisted;
  /** AQ-396 作者锁定标记：纯标识，不限制编辑/保存/删除/AI 优化 */
  isLocked: boolean;
}

function mapStoredChapter(projectId: string, chapter: PersistedChapter): ChapterRecord {
  return {
    ...chapter,
    chapterId: identifyChapter(projectId, chapter),
    contentHash:
      typeof chapter.contentHash === 'string'
        ? chapter.contentHash
        : hashChapterContent(chapter.content),
    summarySource: chapter.summarySource as ChapterSummarySource | undefined,
    updatedAt: new Date(chapter.updatedAt),
    summaryUpdatedAt: chapter.summaryUpdatedAt ? new Date(chapter.summaryUpdatedAt) : undefined,
    isLocked: chapter.isLocked === true,
  };
}

function storeChapter(chapter: ChapterRecord): PersistedChapter {
  return {
    ...chapter,
    updatedAt: chapter.updatedAt.toISOString(),
    summaryUpdatedAt: chapter.summaryUpdatedAt?.toISOString(),
  };
}

function publicChapter<T extends ChapterRecord>(
  chapter: T
): Omit<T, 'chapterHistoryId' | 'savedVersions'> {
  const publicFields = { ...chapter };
  delete publicFields.chapterHistoryId;
  delete publicFields.savedVersions;
  return publicFields;
}

export interface KnowledgeRecord {
  outlineSummary: string;
  chapters: ChapterRecord[];
  chapterDirectoryVersion?: string;
  /** 工作台「解析结构化信息」暂存（无正文时不创建空章节） */
  workbenchStructuredByChapter?: Record<number, ChapterStructuredInfoPersisted>;
  indexVersion: number;
  lastIndexedAt: Date | null;
}

export interface IndexJobRecord {
  id: string;
  projectId: string;
  mode: IndexMode;
  status: IndexJobStatus;
  totalChapters: number;
  processedChapters: number;
  createdAt: Date;
  completedAt: Date | null;
  errorMessage: string | null;
}

export interface ChapterSummaryResult {
  chapterNo: number;
  summary: string;
  summarySource: ChapterSummarySource;
  /** 人工摘要保护导致本次未应用结果时为 true */
  skipped?: boolean;
  reason?: string;
}

export interface AuthorOperationUsageSnapshot {
  attempts: number;
  input: { tokens?: number; covered: number };
  output: { tokens?: number; covered: number };
  cache: { tokens?: number; covered: number };
}

export interface AuthorOperationUsageDetails extends AuthorOperationUsageSnapshot {
  failed: number;
  phases: Record<string, number>;
  models: Record<string, number>;
}

export interface SummaryJobRecord {
  id: string;
  projectId: string;
  scope: SummaryJobScope;
  chapterNo: number | null;
  status: SummaryJobStatus;
  totalChapters: number;
  processedChapters: number;
  chapterNos: number[];
  summaries: ChapterSummaryResult[];
  operationUsage?: AuthorOperationUsageSnapshot;
  createdAt: Date;
  completedAt: Date | null;
  errorMessage: string | null;
}

type ChapterSummaryPatch = Partial<
  Pick<
    ChapterRecord,
    | 'summary'
    | 'summarySource'
    | 'summaryUpdatedAt'
    | 'summaryContentVersion'
    | 'summaryInputFingerprint'
    | 'summaryIndexPending'
    | 'summaryIdentityPending'
  >
>;

type SummaryCommit<T> = {
  result: T;
  chapter?: ChapterSummaryPatch;
  job?: { record: SummaryJobRecord; create?: boolean };
  identityRelations?: PersonaIdentityRelationRecord[];
  indexedAt?: Date;
};

function chapterSummaryBasis(chapter: ChapterRecord): string {
  return JSON.stringify([
    chapter.chapterId,
    chapter.chapterHistoryId,
    summaryInputFingerprint(chapter),
    chapter.updatedAt.toISOString(),
    chapter.summary,
    chapter.summarySource,
    chapter.summaryUpdatedAt?.toISOString(),
    chapter.summaryContentVersion,
    chapter.summaryInputFingerprint,
  ]);
}

function serializeSummaryJob(job: SummaryJobRecord): PersistedSummaryJob {
  return {
    ...job,
    createdAt: job.createdAt.toISOString(),
    completedAt: job.completedAt?.toISOString() ?? null,
  };
}

const SUMMARY_INTERRUPTED_MESSAGE = '摘要任务因服务中断，请重试';
const SUMMARY_LEASE_REFRESH_MS = 30_000;

class SummaryJobLeaseLostError extends Error {}

function restoreSummaryJob(job: PersistedSummaryJob): SummaryJobRecord {
  return {
    id: job.id,
    projectId: job.projectId,
    scope: job.scope as SummaryJobScope,
    chapterNo: job.chapterNo,
    status: job.status as SummaryJobStatus,
    totalChapters: job.totalChapters,
    processedChapters: job.processedChapters,
    chapterNos: job.chapterNos ?? [],
    summaries: (job.summaries ?? []).map((summary) => ({
      ...summary,
      summarySource:
        summary.summarySource === 'llm' || summary.summarySource === 'manual'
          ? summary.summarySource
          : 'fallback',
    })),
    ...(job.operationUsage ? { operationUsage: job.operationUsage } : {}),
    createdAt: new Date(job.createdAt),
    completedAt: job.completedAt ? new Date(job.completedAt) : null,
    errorMessage: job.errorMessage,
  };
}

interface WriteTaskInput {
  chapterNo: number;
  goal: string;
  pov: string;
  mustInclude: string[];
  avoid: string[];
  targetWords?: number;
  appearingCharacters?: string[];
  selectedEventIds?: string[];
  confirmedOutlineText?: string;
  outlineId?: string;
  outlineTraceId?: string;
}

export interface RelationEventRecord {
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
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export interface ChapterImportPersonaBootstrap {
  createdPersonaCount: number;
  createdRelationEventCount: number;
  suspectedNameConflicts: string[];
  createdPersonas: Array<{ id: string; name: string }>;
}

export interface UsedRelationEventRecord {
  id: string;
  protagonist: string;
  counterparty: string;
  summary: string;
  evidenceSnippet?: string;
  chapterNo: number | null;
}

export interface WorkspaceSnapshot {
  project: ProjectRecord;
  settings: ProjectSettings;
  personas: PersonaRecord[];
  knowledge: KnowledgeRecord;
  identityRelations: PersonaIdentityRelationRecord[];
  latestIndexJob: IndexJobRecord | null;
  latestSummaryJob: SummaryJobRecord | null;
}

export interface ProjectExportBundle {
  project: ProjectRecord;
  exportedAt: string;
  settings: {
    systemPromptText: string;
    activePersonaId: string | null;
    chapterSummaryPromptCount: number;
    generationTemperature: number;
    updatePersonaOnSave: boolean;
    generateRelationEventsOnSave: boolean;
    personas: PersonaRecord[];
  };
  summary: {
    outlineSummary: string;
    chapterCount: number;
    chapters: Array<{ chapterNo: number; title: string; summary: string; updatedAt: Date }>;
  };
}

type RestoredWorkspace = {
  projects: ProjectRecord[];
  members: ProjectMember[];
  settings: Record<string, ProjectSettings>;
  personas: Record<string, PersonaRecord[]>;
  knowledge: Record<string, KnowledgeRecord>;
  indexJobs: Record<string, IndexJobRecord[]>;
  summarizeJobs: Record<string, SummaryJobRecord[]>;
  relationEvents: Record<string, RelationEventRecord[]>;
  identityRelations: Record<string, PersonaIdentityRelationRecord[]>;
  structuredParseTasks?: Record<string, StructuredParseAttempt[]>;
};

const STRUCTURED_PARSE_LEASE_MS = 150_000;
const STRUCTURED_PARSE_INTERRUPTED = '结构化解析已中断，请重试';

type StructuredParseInput =
  | { mode: 'workbench'; goal?: string; pov?: string; mustInclude?: string[]; avoid?: string[] }
  | { mode: 'chapter' };

type StructuredParseChapter = Pick<
  ChapterRecord,
  'chapterNo' | 'title' | 'content' | 'summary' | 'updatedAt'
> & {
  chapterId?: string;
  chapterHistoryId?: string | null;
  savedVersions?: unknown;
  summarySource?: string | null;
  summaryUpdatedAt?: Date | null;
  structuredInfo?: ChapterStructuredInfoPersisted;
  isLocked?: boolean;
};

type StructuredParseState = {
  chapter?: StructuredParseChapter;
  draft?: ChapterStructuredInfoPersisted;
};

function structuredData(raw: unknown): ChapterStructuredInfoPersisted | undefined {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as ChapterStructuredInfoPersisted)
    : undefined;
}

function structuredParseState(
  chapter: StructuredParseChapter | undefined,
  draft?: ChapterStructuredInfoPersisted
): StructuredParseState {
  if (chapter && isLegacyWorkbenchChapter(chapter)) {
    return { draft: draft ?? chapter.structuredInfo };
  }
  return { chapter, draft };
}

function hasDiscussionDraft(draft: ChapterStructuredInfoPersisted | undefined): boolean {
  return Boolean(draft?.discussionOutlineDigest || draft?.discussionEvidenceRefs?.length);
}

type ProjectMemberEdit =
  | { type: 'assign'; userId: unknown; role: unknown }
  | { type: 'remove'; userId: string };

type ActivePersonaChange = { type: 'publish' | 'delete'; personaId: string };

type StagedProjectMemberEdit = { members: ProjectMember[]; changed: boolean } & (
  | { type: 'assign'; target: ProjectMember }
  | { type: 'remove'; userId: string }
);

type WorkspaceChapterWrite = {
  type: 'chapter';
  projectId: string;
  chapterNo: number;
  formalBasis?: FormalChapterBasis;
  stagedChapter?: ChapterRecord;
  stagedPersonas?: ReadonlyMap<string, PersonaRecord>;
  legacyPersonaContentHash?: string;
  workbenchDraft?: ChapterStructuredInfoPersisted;
  incrementIndexVersion?: boolean;
  onDurable?: (indexVersion?: number) => void;
};

export interface ChapterUpsertPayload {
  chapterNo: number;
  title: string;
  content: string;
  expectedEditBasis?: { title: string; contentHash: string; chapterId?: string };
}

type ChapterDirectoryDraft = ProjectGraph & { knowledge: KnowledgeRecord };
type ChapterDirectoryChange<T> = {
  result: T;
  changed: boolean;
  rewrittenChapterIds?: ReadonlySet<string>;
};
type ChapterDirectoryDeleteBasis = {
  expectedDirectoryVersion?: string;
  chapterId?: string;
  expectedChapterUpdatedAt?: string;
};
type ChapterDerivationBasis = { chapterNo: number; contentHash: string; chapterId?: string };

type ChapterUpsertOptions = {
  postWriteMode?: 'auto' | 'defer';
  createOnly?: boolean;
  historySource?: string;
};

type FormalChapterCandidate = {
  chapter: ChapterRecord;
  legacyPersonaBasis?: string;
  workbenchDraft?: ChapterStructuredInfoPersisted;
  incrementIndexVersion?: boolean;
};

function formalChapterBasis(chapter?: ChapterRecord, matchTimestamp = false): FormalChapterBasis {
  if (!chapter) return { type: 'absent' };
  return {
    type: 'existing',
    title: chapter.title,
    content: chapter.content,
    ...(chapter.chapterId ? { chapterId: chapter.chapterId } : {}),
    ...(chapter.chapterHistoryId ? { chapterHistoryId: chapter.chapterHistoryId } : {}),
    ...(matchTimestamp ? { updatedAt: new Date(chapter.updatedAt) } : {}),
  };
}

function chapterAlreadyExists(chapterNo: number): ConflictException {
  return new ConflictException({
    code: 1307,
    message: `第 ${chapterNo} 章已被其他流程保存，请保留草稿并重新核对`,
    error: 'CHAPTER_ALREADY_EXISTS',
  });
}

function chapterEditConflict(chapterNo: number): ConflictException {
  return new ConflictException({
    code: 1307,
    message: `第 ${chapterNo} 章的已保存标题或正文已变化，请核对后再保存`,
    error: 'CHAPTER_VERSION_CONFLICT',
  });
}

function chapterDirectoryConflict(): ConflictException {
  return new ConflictException({
    code: 1307,
    message: '章节目录或目标章已变化，请刷新核对后重试',
    error: 'CHAPTER_DIRECTORY_CONFLICT',
  });
}

/** 单次情节梳理请求的超时；超时按失败处理并自动重试一次。 */
const CHAPTER_OPTIMIZE_PLOT_CONTEXT_TIMEOUT_MS = 120_000;
const DIRECT_REWRITE_CONTINUITY_SYSTEM_SUFFIX = [
  '【多段直接改写内部输出协议】',
  '仅在提示明确要求时，正文之后必须追加一个 <continuity-state> JSON 尾块。',
  '「只输出正文」是对作者可见内容的约束；该尾块是服务端内部信封，不属于正文、说明或元信息，且不会展示或落入最终稿。',
  '正文必须先完整输出，再输出尾块；尾块后不得再输出正文。',
].join('\n');

function guideEvidenceKey(evidence: WritingStyleGuideEvidence): string {
  return [
    evidence.chapterNo,
    evidence.contentHash,
    evidence.startOffset,
    evidence.endOffset,
    evidence.quote,
  ].join('|');
}

function resolveSceneOperationId(value?: string): string {
  if (value === undefined) return randomUUID();
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  ) {
    throw new BadRequestException('operationId 必须是 UUID');
  }
  return value.toLowerCase();
}

@Injectable()
export class ProjectsService implements OnModuleInit {
  private segmentReviews?: Map<
    string,
    {
      projectId: string;
      chapterNo: number;
      userId: string;
      review: ChapterSegmentReview;
      snapshot: SegmentReviewSnapshot;
      runtime: () => SegmentReviewRuntimeCheckpoint;
    }
  >;
  private reviewRepository?: SegmentReviewRepository;
  private segmentReviewControllers?: Map<string, AbortController>;

  private getReviewRepository() {
    return (this.reviewRepository ??= createSegmentReviewRepository(this.prisma));
  }

  async assertSegmentReviewChapterIdentity(
    projectId: string,
    chapterNo: number,
    userId: string,
    expectedChapterId: string
  ) {
    this.checkAccess(projectId, userId, ['owner', 'editor']);
    await this.readSegmentReviewChapter(projectId, chapterNo, expectedChapterId);
  }

  private async readSegmentReviewChapter(
    projectId: string,
    chapterNo: number,
    expectedChapterId?: string
  ) {
    const chapter = await this.readCommittedChapterByNumber(
      projectId,
      this.normalizeChapterNo(chapterNo)
    );
    if (
      expectedChapterId !== undefined &&
      (!chapter || identifyChapter(projectId, chapter) !== expectedChapterId)
    )
      throw new ConflictException('章节目录已变更，请刷新后重新打开原章节');
    return chapter;
  }

  private async findSegmentReview(
    projectId: string,
    chapter: ChapterRecord,
    userId: string,
    id?: string
  ) {
    const chapterId = identifyChapter(projectId, chapter);
    const scope: ReviewScope = { projectId, chapterNo: chapter.chapterNo, chapterId, userId };
    const repository = this.getReviewRepository();
    const findBound = () => (id ? repository.get({ ...scope, id }) : repository.findLatest(scope));
    const bound = await findBound();
    if (bound) return bound;
    const legacy = await repository.findIdentityCandidates(
      scope,
      chapter.updatedAt.toISOString(),
      id
    );
    if (!legacy.length) return null;

    // Dates narrow the committed read. The original hash and uniqueness establish identity.
    const dates = [...new Set(legacy.map((entry) => entry.baseUpdatedAt))];
    const chapters = usePostgresPersistence()
      ? await this.prisma.chapter.findMany({
          where: { projectId, updatedAt: { in: dates.map((date) => new Date(date)) } },
          select: { id: true, content: true, updatedAt: true },
        })
      : (this.knowledgeStore.get(projectId)?.chapters ?? [])
          .filter((entry) => dates.includes(entry.updatedAt.toISOString()))
          .map((entry) => ({ ...entry, id: identifyChapter(projectId, entry) }));
    const versions = chapters.map((entry) => ({
      id: entry.id,
      updatedAt: entry.updatedAt.toISOString(),
      hash: hashChapterContent(entry.content),
    }));
    let unresolved = false;
    for (const original of legacy) {
      const matches = versions.filter(
        (version) =>
          version.updatedAt === original.baseUpdatedAt && version.hash === original.baseContentHash
      );
      if (matches.length === 1 && matches[0]?.id === chapterId) {
        const binding = await repository.bind(original, original.revision, chapterId);
        return binding ?? (await findBound());
      }
      if (
        matches.length !== 1 &&
        (original.chapterNo === chapter.chapterNo ||
          matches.some((match) => match.id === chapterId))
      )
        unresolved = true;
    }
    if (unresolved) throw new ConflictException('旧逐段草稿已保留，暂时无法确认归属，请核对原章节');
    return null;
  }

  private async segmentReviewActionKey(
    projectId: string,
    chapterNo: number,
    userId: string,
    id: string
  ): Promise<ReviewKey & { chapterId: string }> {
    const chapter = await this.readSegmentReviewChapter(projectId, chapterNo);
    if (!chapter) throw new NotFoundException('章节不存在');
    await this.findSegmentReview(projectId, chapter, userId, id);
    return {
      id,
      projectId,
      chapterNo: chapter.chapterNo,
      chapterId: identifyChapter(projectId, chapter),
      userId,
    };
  }

  private async findLegacySegmentStart(
    chapter: ChapterRecord,
    scope: ReviewScope,
    startRequestId: string
  ) {
    const repository = this.getReviewRepository();
    const candidates = await repository.findIdentityCandidates(
      scope,
      chapter.updatedAt.toISOString(),
      undefined,
      true
    );
    const record = candidates.find(
      (entry) =>
        entry.id ===
        segmentReviewStartKey(scope.projectId, entry.chapterNo, scope.userId, startRequestId).id
    );
    if (!record || record.chapterId || record.status === REVIEW_CANCELLED_BEFORE_START)
      return record;
    const bound = await this.findSegmentReview(scope.projectId, chapter, scope.userId, record.id);
    if (!bound) throw new ConflictException('旧逐段请求的原章节已变更，请重新打开原章节');
    return bound;
  }

  private async generateSegmentReviewCheckpoint(
    record: SegmentReviewRecord,
    generate: (signal: AbortSignal) => Promise<PersistedSegmentReviewCheckpoint>
  ) {
    const { id, projectId, chapterNo, chapterId, userId } = record;
    const controller = new AbortController();
    const controllers = (this.segmentReviewControllers ??= new Map());
    controllers.set(id, controller);
    try {
      // A cancel can commit after the generation claim but before this process registers its signal.
      const current = await this.getReviewRepository().get({
        id,
        projectId,
        chapterNo,
        chapterId,
        userId,
      });
      if (!current || current.revision !== record.revision || current.status !== 'generating')
        throw new ConflictException('会话已变更');
      controller.signal.throwIfAborted();
      return await generate(controller.signal);
    } finally {
      if (controllers.get(id) === controller) controllers.delete(id);
    }
  }

  async startSegmentReview(
    projectId: string,
    chapterNo: number,
    instruction: string,
    userId: string,
    appearingCharacters?: string[],
    selectedEventIds?: string[],
    clientRequestId?: string,
    callbacks?: SegmentReviewCallbacks,
    expectedChapterId?: string
  ) {
    if (!clientRequestId)
      return this.startSegmentReviewInMemory(
        projectId,
        chapterNo,
        instruction,
        userId,
        appearingCharacters,
        selectedEventIds
      );
    this.checkAccess(projectId, userId, ['owner', 'editor']);
    this.ensureProjectState(projectId);
    const normalizedChapterNo = this.normalizeChapterNo(chapterNo);
    const chapter = await this.readSegmentReviewChapter(
      projectId,
      normalizedChapterNo,
      expectedChapterId
    );
    if (!chapter) throw new BadRequestException('章节正文为空或不存在');
    const chapterId = identifyChapter(projectId, chapter);
    const hashRequest = (identity: { chapterId: string } | { normalizedChapterNo: number }) =>
      createHash('sha256')
        .update(
          JSON.stringify({
            projectId,
            ...identity,
            instruction,
            appearingCharacters,
            selectedEventIds,
          })
        )
        .digest('hex');
    let requestHash = hashRequest({ chapterId });
    let key = segmentReviewStartKey(
      projectId,
      normalizedChapterNo,
      userId,
      clientRequestId,
      chapterId
    );
    const repository = this.getReviewRepository();
    let record = await repository.get(key);
    if (!record) {
      record = (await this.findLegacySegmentStart(chapter, key, clientRequestId)) ?? null;
      if (record) {
        key = record;
        requestHash = hashRequest({ normalizedChapterNo: record.chapterNo });
      }
    }
    if (record) {
      if (record.status === REVIEW_CANCELLED_BEFORE_START) return toSegmentReviewView(record);
      if (record.checkpoint.requestHash !== requestHash)
        throw new ConflictException('操作标识已用于其他请求');
      if (record.status !== 'waiting' || record.checkpoint.session || record.revision !== 0)
        return toSegmentReviewView(record);
    }
    if (!chapter.content?.trim()) throw new BadRequestException('章节正文为空或不存在');
    const optimizeConfig = this.resolveChapterOptimizeConfig(projectId);
    const execution = resolveOptimizeDraftExecution({
      rewriteMode: 'direct',
      strategy: resolveChapterOptimizeLengthStrategy(chapter.content.length, optimizeConfig),
    });
    if (
      execution.optimizationMode !== 'segmented' ||
      splitIntoSegments(chapter.content, '', execution.segmentTotal, optimizeConfig.segmentCharSize)
        .length < 2
    )
      return { single: true as const };
    const now = new Date().toISOString();
    try {
      if (!record) {
        record = await repository.create({
          ...key,
          revision: 0,
          status: 'waiting',
          baseUpdatedAt: chapter.updatedAt.toISOString(),
          baseContentHash: hashChapterContent(chapter.content),
          operationId: '',
          snapshot: null,
          checkpoint: { requestHash },
          createdAt: now,
          updatedAt: now,
        });
      }
    } catch (error) {
      const existing = await repository.get(key);
      if (existing?.status === REVIEW_CANCELLED_BEFORE_START) return toSegmentReviewView(existing);
      if (!existing || existing.checkpoint.requestHash !== requestHash) throw error;
      return toSegmentReviewView(existing);
    }
    const result = await runReviewAttempt(
      repository,
      key,
      record.revision,
      clientRequestId,
      (claimed) =>
        this.generateSegmentReviewCheckpoint(claimed, async (signal) => {
          const view = await this.startSegmentReviewInMemory(
            projectId,
            chapterNo,
            instruction,
            userId,
            appearingCharacters,
            selectedEventIds,
            key.id,
            signal,
            callbacks,
            chapter
          );
          if ('single' in view) throw new BadRequestException('章节分段已变化');
          const runtime = this.segmentReviews!.get(key.id)!;
          return {
            requestHash,
            snapshot: runtime.snapshot,
            runtime: runtime.runtime(),
            session: runtime.review.snapshot(key.id),
          };
        }),
      requestHash
    );
    return toSegmentReviewView(result);
  }

  private async startSegmentReviewInMemory(
    projectId: string,
    chapterNo: number,
    instruction: string,
    userId: string,
    appearingCharacters?: string[],
    selectedEventIds?: string[],
    sessionId?: string,
    signal?: AbortSignal,
    callbacks?: SegmentReviewCallbacks,
    committedChapter?: ChapterRecord
  ): Promise<SegmentReviewView | { single: true }> {
    this.checkAccess(projectId, userId, ['owner', 'editor']);
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    const normalizedChapterNo = this.normalizeChapterNo(chapterNo);
    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapter =
      committedChapter ?? knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!chapter?.content?.trim()) throw new BadRequestException('章节正文为空或不存在');
    const request = assertOptimizeDraftRequest({ rewriteMode: 'direct', instruction });
    const settings = this.settingsStore.get(projectId)!;
    const personas = this.personasStore.get(projectId)!;
    const events = this.resolveSelectedRelationEvents(projectId, selectedEventIds);
    await this.syncProjectContextToOrchestrator(
      projectId,
      settings,
      personas,
      knowledge,
      events,
      userId,
      signal
    );
    signal?.throwIfAborted();
    const relationEventRefs = events.map(
      (event): ChapterOptimizeUsedRelationEvent => ({
        id: event.id,
        protagonist: event.protagonist,
        counterparty: event.counterparty,
        summary: event.summary,
        evidenceSnippet: event.evidenceSnippet,
        chapterNo: event.chapterNo,
      })
    );
    const optimizeConfig = this.resolveChapterOptimizeConfig(projectId);
    const strategy = resolveChapterOptimizeLengthStrategy(chapter.content.length, optimizeConfig);
    const execution = resolveOptimizeDraftExecution({ rewriteMode: 'direct', strategy });
    if (execution.optimizationMode !== 'segmented') return { single: true };
    const segments = splitIntoSegments(
      chapter.content,
      '',
      execution.segmentTotal,
      optimizeConfig.segmentCharSize
    );
    if (segments.length < 2) return { single: true };
    const chapterRef = {
      chapterNo: chapter.chapterNo,
      title: chapter.title,
      content: chapter.content,
      updatedAt: chapter.updatedAt,
    };
    const chapterSummaryForRetrieval =
      (chapter.summary && chapter.summary.trim()) || chapter.content.slice(0, 160);
    const traceId = makeOptimizationId('draft');
    const operationId = this.registerAuthorOperation(projectId, traceId);
    callbacks?.onSegmentStart({
      pendingOriginal: segments[0]!.originalText,
      segmentIndex: 1,
      segmentTotal: segments.length,
      operationId: traceId,
    });
    const plot = await this.preparePlotContext({
      projectId,
      chapter: chapterRef,
      segments,
      traceId,
      operationId,
      chapterSummaryForRetrieval,
      signal,
    });
    if (!plot.ok) throw new BadGatewayException('情节梳理失败');
    const writingStyleGuide = buildFrozenWritingStyleGuide(
      sanitizeWritingStyleGuide(settings.writingStyleGuide ?? emptyWritingStyleGuide()),
      CHAPTER_OPTIMIZE_DIRECT_DRAFT_TEMPLATE_KEY
    );
    const snapshot: SegmentReviewSnapshot = {
      projectId,
      normalizedChapterNo,
      chapterRef: { ...chapterRef, updatedAt: chapterRef.updatedAt.toISOString() },
      segments,
      plot: plot.value,
      instruction: request.instruction,
      appearingCharacters,
      relationEventRefs,
      operationId,
      traceId,
      chapterSummaryForRetrieval,
      writingStyleGuide,
    };
    const runtime = this.createSegmentReviewRunner(
      snapshot,
      { states: [], tails: [] },
      signal,
      callbacks,
      true
    );
    const review = runtime.review;
    const view = await review.start(
      segments.map((segment) => segment.originalText),
      sessionId
    );
    signal?.throwIfAborted();
    (this.segmentReviews ??= new Map()).set(view.id, {
      projectId,
      chapterNo: normalizedChapterNo,
      userId,
      review,
      snapshot,
      runtime: runtime.checkpoint,
    });
    return view;
  }

  private createSegmentReviewRunner(
    snapshot: SegmentReviewSnapshot,
    checkpoint: SegmentReviewRuntimeCheckpoint,
    signal?: AbortSignal,
    callbacks?: SegmentReviewCallbacks,
    startAlreadyEmitted = false
  ) {
    const {
      projectId,
      normalizedChapterNo,
      segments,
      plot,
      instruction,
      appearingCharacters,
      relationEventRefs,
      operationId,
      chapterSummaryForRetrieval,
      writingStyleGuide,
    } = snapshot;
    const chapterRef = {
      ...snapshot.chapterRef,
      updatedAt: new Date(snapshot.chapterRef.updatedAt),
    };
    const states = checkpoint.states.map((state) => ContinuityStateStore.restore(state));
    const tails: Array<{
      raw: string;
      allowed: Set<string>;
      timeline: string;
      requireTimeline: boolean;
    }> = checkpoint.tails.map((tail) => ({ ...tail, allowed: new Set(tail.allowed) }));
    const review = new ChapterSegmentReview(
      async ({ previousDraft, previousChanges, previousStateUnknown, index }) => {
        signal?.throwIfAborted();
        const candidateState = index > 0 ? states[index - 1]!.clone() : new ContinuityStateStore();
        const lastTail = tails[index - 1];
        if (previousDraft && lastTail) {
          const confirmedTail = previousStateUnknown
            ? ''
            : previousChanges
              ? JSON.stringify({ changes: previousChanges })
              : lastTail.raw;
          if (
            !previousStateUnknown &&
            previousChanges &&
            validateContinuityStateTail(
              confirmedTail,
              previousDraft,
              lastTail.allowed,
              lastTail.timeline,
              lastTail.requireTimeline
            ).status === 'invalid'
          ) {
            throw new BadRequestException('状态依据无效，请重新核对本段');
          }
          candidateState.apply(
            confirmedTail,
            previousDraft,
            lastTail.allowed,
            lastTail.timeline,
            lastTail.requireTimeline
          );
        }
        const segment = segments[index]!;
        if (!startAlreadyEmitted)
          callbacks?.onSegmentStart({
            pendingOriginal: segment.originalText,
            segmentIndex: index + 1,
            segmentTotal: segments.length,
            operationId: snapshot.traceId,
          });
        const plotSegment = plot.segments.find((item) => item.segmentIndex === index + 1);
        const boundaries = plotSegment?.continuityBoundaries ?? [];
        const scope = candidateState.beginSegment(
          boundaries,
          index + 1,
          plotSegment?.continuityBoundaryUncertain
        );
        const firstBoundaryAtStart = Boolean(
          boundaries[0] && segment.originalText.trimStart().startsWith(boundaries[0].anchor)
        );
        const timelineLabels = new Map<string, string[]>();
        for (const boundary of scope.boundaryScopes) {
          for (const [id, label] of [
            [boundary.beforeTimeline, `锚点「${boundary.anchor}」之前`],
            [boundary.afterTimeline, `锚点「${boundary.anchor}」之后`],
          ]) {
            const labels = timelineLabels.get(id!) ?? [];
            labels.push(label!);
            timelineLabels.set(id!, labels);
          }
        }
        const timelineOptions = [...scope.allowedTimelines]
          .filter(() => scope.boundaryScopes.length > 0)
          .map((id) => ({ id, label: (timelineLabels.get(id) ?? [id]).join('；') }));
        const inheritedState = candidateState.format(
          `${segment.originalText}\n${(plotSegment?.plotChecklist ?? []).join('\n')}`,
          firstBoundaryAtStart ? [scope.endTimeline] : [scope.startTimeline, scope.endTimeline]
        );
        const prompt = buildSegmentPrompt({
          segment,
          chapter: chapterRef,
          instruction: instruction,
          planText: '',
          omitOptimizationPlan: true,
          appearingCharacters,
          selectedRelationEvents: relationEventRefs,
          previousSegmentDraft: previousDraft,
          boundaryAnchors: buildSegmentBoundaryAnchors(segment, segments),
          plotContext: {
            chapterSynopsis: plot.chapterSynopsis,
            plotChecklist: plotSegment?.plotChecklist ?? [],
          },
          continuityState: inheritedState || undefined,
          continuityStateEnabled: true,
          continuityBoundaries: boundaries,
          continuityBoundaryUncertain: plotSegment?.continuityBoundaryUncertain,
          continuityTimelineGuidance: [
            `未跨边界或未写 timeline 的变化归入：${scope.endTimeline}。`,
            ...scope.boundaryScopes.map(
              (item) =>
                `锚点「${item.anchor}」之前使用 timeline=${item.beforeTimeline}，之后使用 timeline=${item.afterTimeline}。`
            ),
          ].join('\n'),
          continuityExampleTimeline: scope.boundaryScopes.length ? scope.endTimeline : undefined,
          totalSegments: segments.length,
        });
        const systemPromptOverride = `${this.taskPromptsService?.resolveTaskSystemPrompt(projectId, CHAPTER_OPTIMIZE_DIRECT_DRAFT_TEMPLATE_KEY) || CHAPTER_OPTIMIZE_DIRECT_DRAFT_SYSTEM_PROMPT}\n\n${DIRECT_REWRITE_CONTINUITY_SYSTEM_SUFFIX}`;
        callbacks?.onStage?.('draft');
        const result = await this.generateOptimizeDraftSegment({
          projectId,
          operationId,
          signal,
          prompt,
          chapterNo: normalizedChapterNo,
          chapterTitle: chapterRef.title,
          chapterSummaryForRetrieval,
          instruction: instruction,
          optimizationMode: 'segmented',
          segmentIndex: index,
          segmentTotal: segments.length,
          inputSegmentChars: segment.originalText.length,
          maxTokens: calculateSegmentMaxTokensForIndex(
            segment.originalText,
            index,
            segments.length,
            'direct'
          ),
          appearingCharacters,
          streamToClient: Boolean(callbacks),
          onContent: callbacks?.onContent,
          templateKey: CHAPTER_OPTIMIZE_DIRECT_DRAFT_TEMPLATE_KEY,
          continuityStateMode: true,
          systemPromptOverride,
          writingStyleGuide,
        });
        signal?.throwIfAborted();
        if (!result.ok) throw new BadGatewayException(result.errorMessage || '分段正文生成失败');
        states[index] = candidateState;
        const currentTail = {
          raw: result.continuityStateTail ?? '',
          allowed: scope.allowedTimelines,
          timeline: scope.endTimeline,
          requireTimeline: scope.boundaryScopes.length > 0,
        };
        const repairedTail = repairMissingContinuityTimelines({
          raw: currentTail.raw,
          prose: result.segmentText,
          scopes: scope.boundaryScopes,
          allowedTimelines: scope.allowedTimelines,
          defaultTimeline: scope.endTimeline,
        });
        const recovered = await recoverContinuityStateTail({
          raw: repairedTail ?? currentTail.raw,
          prose: result.segmentText,
          allowedTimelines: scope.allowedTimelines,
          defaultTimeline: scope.endTimeline,
          requireTimeline: currentTail.requireTimeline,
          establishFacts: index === 0 || scope.boundaryScopes.length > 0 || !inheritedState,
          extract: async () => {
            callbacks?.onStage?.('continuity');
            const extraction = await this.callOrchestratorGeneratePlainTextDetailed({
              projectId,
              operationId,
              phase: 'continuity-state-recovery',
              signal,
              templateKey: CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY,
              maxTokens: 1024,
              systemPromptOverride: '你是小说衔接事实提取器。只输出 JSON，不续写或改写正文。',
              prompt: [
                '从以下正文提取后续段需要承接的明确人物或物品状态；没有可靠事实时返回空数组。',
                '仅返回 {"changes":[{"subject":"主体","field":"字段","value":"状态","evidence":"正文逐字原句","timeline":"时间线"}]}。',
                `field 只允许：${Object.entries(CONTINUITY_STATE_FIELD_LABELS)
                  .map(([field, label]) => `${field}（${label}）`)
                  .join('、')}。`,
                'evidence 必须是正文中连续的原文，最多 120 字；不得推测或编造。',
                `可用时间线：${[...scope.allowedTimelines].join('、')}。默认时间线：${scope.endTimeline}。`,
                '以下转场锚点来自原文，成稿可能改写了措辞；仅当成稿中的场景先后足以明确判断时分配时间线，无法确定的事实不要输出。',
                ...scope.boundaryScopes.map(
                  (item) =>
                    `锚点「${item.anchor}」之前为 ${item.beforeTimeline}，之后为 ${item.afterTimeline}。`
                ),
                `正文：\n${result.segmentText}`,
              ].join('\n'),
              context: {
                task: 'chapter.optimize.continuity-state-recovery',
                chapterNo: normalizedChapterNo,
                frozenRetrievedEvidence: '',
              },
            });
            if (!extraction.completed || !extraction.sawEnd) return '';
            return (
              repairMissingContinuityTimelines({
                raw: extraction.text,
                prose: result.segmentText,
                scopes: scope.boundaryScopes,
                allowedTimelines: scope.allowedTimelines,
                defaultTimeline: scope.endTimeline,
              }) ?? extraction.text
            );
          },
        });
        signal?.throwIfAborted();
        currentTail.raw = recovered.raw;
        tails[index] = currentTail;
        const parsed = recovered.validation;
        return {
          text: result.segmentText,
          changes: parsed.changes,
          stateKnown: parsed.status !== 'invalid',
          inheritedState,
          timelineOptions,
        };
      }
    );
    return {
      review,
      checkpoint: (): SegmentReviewRuntimeCheckpoint => ({
        states: states.map((state) => state.snapshot()),
        tails: tails.map((tail) => ({ ...tail, allowed: [...tail.allowed] })),
      }),
    };
  }

  private async confirmSegmentReviewInMemory(
    projectId: string,
    chapterNo: number,
    sessionId: string,
    text: string,
    expectedIndex: number,
    userId: string,
    changes?: ContinuityStateChange[],
    stateUnknown = false
  ): Promise<SegmentReviewView> {
    this.checkAccess(projectId, userId, ['owner', 'editor']);
    const session = this.segmentReviews?.get(sessionId);
    if (
      !session ||
      session.projectId !== projectId ||
      session.chapterNo !== this.normalizeChapterNo(chapterNo) ||
      session.userId !== userId
    )
      throw new NotFoundException('未找到逐段改写');
    return session.review.confirm(sessionId, text, expectedIndex, changes, stateUnknown);
  }

  async confirmSegmentReview(
    projectId: string,
    chapterNo: number,
    sessionId: string,
    text: string,
    expectedIndex: number,
    userId: string,
    changes?: ContinuityStateChange[],
    stateUnknown = false,
    revision?: number,
    clientRequestId?: string,
    callbacks?: SegmentReviewCallbacks
  ) {
    if (revision === undefined || !clientRequestId)
      return this.confirmSegmentReviewInMemory(
        projectId,
        chapterNo,
        sessionId,
        text,
        expectedIndex,
        userId,
        changes,
        stateUnknown
      );
    this.checkAccess(projectId, userId, ['owner', 'editor']);
    const key = await this.segmentReviewActionKey(projectId, chapterNo, userId, sessionId);
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ action: 'continue', text, expectedIndex, changes, stateUnknown }))
      .digest('hex');
    const result = await runReviewAttempt(
      this.getReviewRepository(),
      key,
      revision,
      clientRequestId,
      (record) =>
        this.generateSegmentReviewCheckpoint(record, async (signal) => {
          const { snapshot, runtime, session } = record.checkpoint;
          if (!snapshot || !runtime || !session) throw new BadRequestException('会话尚未准备完成');
          (this.authorOperations ??= new Map()).set(
            JSON.stringify([projectId, snapshot.traceId]),
            snapshot.operationId
          );
          const runner = this.createSegmentReviewRunner(snapshot, runtime, signal, callbacks);
          runner.review.restore(session);
          await runner.review.confirm(sessionId, text, expectedIndex, changes, stateUnknown);
          return {
            ...record.checkpoint,
            snapshot,
            runtime: runner.checkpoint(),
            session: runner.review.snapshot(sessionId),
          };
        }),
      fingerprint,
      (record) => {
        const { snapshot, runtime, session } = record.checkpoint;
        if (!snapshot || !runtime || !session) throw new BadRequestException('会话尚未准备完成');
        const runner = this.createSegmentReviewRunner(snapshot, runtime);
        runner.review.restore(session);
        runner.review.prepareConfirmation(sessionId, text, expectedIndex, changes, stateUnknown);
        return { ...record.checkpoint, session: runner.review.snapshot(sessionId) };
      }
    );
    return toSegmentReviewView(result);
  }

  async getSegmentReview(
    projectId: string,
    chapterNo: number,
    userId: string,
    expectedChapterId?: string
  ) {
    this.checkAccess(projectId, userId, ['owner', 'editor']);
    const chapter = await this.readSegmentReviewChapter(projectId, chapterNo, expectedChapterId);
    if (!chapter) return null;
    const record = await this.findSegmentReview(projectId, chapter, userId);
    if (record?.checkpoint.snapshot) {
      const snapshot = record.checkpoint.snapshot;
      (this.authorOperations ??= new Map()).set(
        JSON.stringify([projectId, snapshot.traceId]),
        snapshot.operationId
      );
    }
    return record ? toSegmentReviewView(record) : null;
  }

  async cancelSegmentReviewStart(
    projectId: string,
    chapterNo: number,
    startRequestId: string,
    userId: string,
    expectedChapterId?: string
  ) {
    this.checkAccess(projectId, userId, ['owner', 'editor']);
    const chapter = await this.readSegmentReviewChapter(projectId, chapterNo, expectedChapterId);
    if (!chapter) throw new NotFoundException('章节不存在');
    let key = segmentReviewStartKey(
      projectId,
      this.normalizeChapterNo(chapterNo),
      userId,
      startRequestId,
      identifyChapter(projectId, chapter)
    );
    const repository = this.getReviewRepository();
    let record = await repository.get(key);
    if (!record) {
      record = (await this.findLegacySegmentStart(chapter, key, startRequestId)) ?? null;
      if (record) key = record;
    }
    if (!record) {
      const now = new Date().toISOString();
      try {
        const cancelled = await repository.create({
          ...key,
          revision: 0,
          status: REVIEW_CANCELLED_BEFORE_START,
          baseUpdatedAt: now,
          baseContentHash: '',
          operationId: '',
          snapshot: null,
          checkpoint: {},
          createdAt: now,
          updatedAt: now,
        });
        return toSegmentReviewView(cancelled);
      } catch (error) {
        record = await repository.get(key);
        if (!record) throw error;
      }
    }

    // The start claim and its first result are the only revisions this request may race.
    for (let attempt = 0; record && attempt < 3; attempt++) {
      if (record.status === 'cancelled' || record.status === REVIEW_CANCELLED_BEFORE_START)
        return toSegmentReviewView(record);
      const unclaimed = record.status === 'waiting' && record.revision === 0;
      const stillFirstAttempt =
        ['waiting', 'generating', 'failed'].includes(record.status) &&
        record.checkpoint.attemptId === startRequestId &&
        record.checkpoint.activeRevision === 0 &&
        record.checkpoint.activeKind !== 'apply';
      if (!unclaimed && !stillFirstAttempt) break;
      const cancelled = await repository.save(key, record.revision, {
        status: unclaimed ? REVIEW_CANCELLED_BEFORE_START : 'cancelled',
      });
      if (cancelled) {
        this.segmentReviewControllers?.get(key.id)?.abort();
        return toSegmentReviewView(cancelled);
      }
      record = await repository.get(key);
    }
    throw new ConflictException('逐段改写已进入后续步骤，请重新读取会话');
  }

  async cancelSegmentReview(
    projectId: string,
    chapterNo: number,
    sessionId: string,
    revision: number,
    userId: string,
    clientRequestId?: string
  ) {
    this.checkAccess(projectId, userId, ['owner', 'editor']);
    const result = await cancelReviewAttempt(
      this.getReviewRepository(),
      await this.segmentReviewActionKey(projectId, chapterNo, userId, sessionId),
      revision,
      clientRequestId
    );
    this.segmentReviewControllers?.get(sessionId)?.abort();
    return toSegmentReviewView(result);
  }

  async retrySegmentReview(
    projectId: string,
    chapterNo: number,
    sessionId: string,
    revision: number,
    userId: string,
    clientRequestId: string
  ) {
    this.checkAccess(projectId, userId, ['owner', 'editor']);
    const key = await this.segmentReviewActionKey(projectId, chapterNo, userId, sessionId);
    const repository = this.getReviewRepository();
    const record = await repository.get(key);
    if (
      record?.status === 'waiting' &&
      record.checkpoint.retryId === clientRequestId &&
      record.checkpoint.retryRevision === revision
    )
      return toSegmentReviewView(record);
    if (
      !record ||
      record.revision !== revision ||
      record.status !== 'failed' ||
      record.checkpoint.activeKind === 'apply' ||
      !record.checkpoint.session
    )
      throw new ConflictException('会话不可恢复，请重新读取状态');
    const recovered = await repository.save(key, revision, {
      status: 'waiting',
      checkpoint: { ...record.checkpoint, retryId: clientRequestId, retryRevision: revision },
    });
    if (!recovered) throw new ConflictException('会话已变更');
    return toSegmentReviewView(recovered);
  }

  async applySegmentReview(
    projectId: string,
    chapterNo: number,
    sessionId: string,
    revision: number,
    clientRequestId: string,
    userId: string,
    text?: string
  ) {
    this.checkAccess(projectId, userId, ['owner', 'editor']);
    const normalizedChapterNo = this.normalizeChapterNo(chapterNo);
    const key = await this.segmentReviewActionKey(projectId, chapterNo, userId, sessionId);
    const repository = this.getReviewRepository();
    const record = await repository.get(key);
    if (!record) throw new NotFoundException('未找到逐段改写');
    const session = record.checkpoint.session;
    if (!session || session.pending || session.confirmed.length !== session.segmentTotal)
      throw new BadRequestException('请先确认全部段落');
    if (text !== undefined && typeof text !== 'string')
      throw new BadRequestException('正文必须是文本');
    const target = text ?? mergeSegmentDraftTexts(session.confirmed);
    if (!target.trim()) throw new BadRequestException('正文不能为空');
    const applyFingerprint = createHash('sha256')
      .update(JSON.stringify({ action: 'apply', text: target }))
      .digest('hex');
    const readOriginalChapter = () => this.readChapterById(projectId, key.chapterId);
    let chapter = await readOriginalChapter();
    if (!chapter) throw new NotFoundException('章节不存在');
    const sameAttempt =
      record.checkpoint.attemptId === clientRequestId &&
      record.checkpoint.activeRevision === revision;
    if (
      sameAttempt &&
      record.checkpoint.applyFingerprint &&
      record.checkpoint.applyFingerprint !== applyFingerprint
    )
      throw new ConflictException('操作标识已用于其他请求');
    if (record.status === 'applied' && sameAttempt)
      return {
        ...toSegmentReviewView(record),
        chapter,
        ...(record.checkpoint.postprocessWarning
          ? { postprocessWarning: record.checkpoint.postprocessWarning }
          : {}),
      };
    if (record.status === 'generating' && sameAttempt && record.checkpoint.applyPrepared) {
      const durable = await this.segmentApplyDurableChapter(
        projectId,
        key.chapterId,
        record.checkpoint.applyPrepared
      );
      if (durable) {
        const postprocessWarning = '正文已应用，后处理状态未知，请核对';
        const recovered = await repository.save(key, record.revision, {
          status: 'applied',
          checkpoint: { ...record.checkpoint, postprocessWarning },
        });
        if (!recovered) throw new ConflictException('会话已变更');
        return {
          ...toSegmentReviewView(recovered),
          chapter: { ...chapter, ...durable },
          postprocessWarning,
        };
      }
    }
    if (record.status !== 'waiting' || record.revision !== revision)
      throw new ConflictException('会话已变更');
    if (
      hashChapterContent(chapter.content) !== record.baseContentHash ||
      chapter.updatedAt.toISOString() !== record.baseUpdatedAt
    )
      throw new ConflictException('原章节已修改，请保留草稿并重新核对');
    const claimed = await repository.save(key, revision, {
      status: 'generating',
      checkpoint: {
        ...record.checkpoint,
        attemptId: clientRequestId,
        activeRevision: revision,
        activeKind: 'apply',
        applyFingerprint,
      },
    });
    if (!claimed) throw new ConflictException('会话已变更');
    let claimRevision = claimed.revision;
    let claimCheckpoint = claimed.checkpoint;
    let committed = false;
    let preparedApply: { contentHash: string; updatedAt: string } | undefined;
    try {
      await this.applyChapterOptimization(
        projectId,
        normalizedChapterNo,
        {
          draftText: target,
          expectedChapterUpdatedAt: record.baseUpdatedAt,
          preserveSummary: true,
          expectedChapterId: key.chapterId,
        },
        userId,
        {
          onPrepared: async (prepared) => {
            const saved = await repository.save(key, claimRevision, {
              checkpoint: { ...claimed.checkpoint, applyPrepared: prepared },
            });
            if (!saved) throw new ConflictException('会话已变更');
            claimRevision = saved.revision;
            claimCheckpoint = saved.checkpoint;
            preparedApply = prepared;
          },
          onCommitted: () => {
            committed = true;
          },
        }
      );
      chapter = (await readOriginalChapter()) ?? chapter;
    } catch (error) {
      let durable: { content: string; updatedAt: Date } | null = null;
      if (!committed && preparedApply) {
        const versionConflict =
          error instanceof ConflictException &&
          (error.getResponse() as { error?: string }).error === 'CHAPTER_VERSION_CONFLICT';
        if (versionConflict) {
          await repository.save(key, claimRevision, { status: 'waiting' });
          throw error;
        }
        durable = await this.segmentApplyDurableChapter(projectId, key.chapterId, preparedApply);
        if (!durable) {
          const original = await this.segmentApplyDurableChapter(projectId, key.chapterId, {
            contentHash: record.baseContentHash,
            updatedAt: record.baseUpdatedAt,
          });
          if (original) await repository.save(key, claimRevision, { status: 'waiting' });
          throw error;
        }
      }
      if (committed || durable) {
        const postprocessWarning = '正文已应用，但后处理未完成';
        const applied = await repository.save(key, claimRevision, {
          status: 'applied',
          checkpoint: { ...claimCheckpoint, postprocessWarning },
        });
        if (!applied) throw new ConflictException('会话已变更，请重新读取应用结果');
        chapter = (await readOriginalChapter()) ?? chapter;
        return {
          ...toSegmentReviewView(applied),
          chapter: durable ? { ...chapter, ...durable } : chapter,
          postprocessWarning,
        };
      }
      await repository.save(key, claimRevision, { status: 'waiting' });
      throw error;
    }
    const applied = await repository.save(key, claimRevision, { status: 'applied' });
    if (!applied) throw new ConflictException('会话已变更，请重新读取应用结果');
    return { ...toSegmentReviewView(applied), chapter };
  }

  private async segmentApplyDurableChapter(
    projectId: string,
    chapterId: string,
    prepared: { contentHash: string; updatedAt: string }
  ): Promise<{ content: string; updatedAt: Date } | null> {
    if (usePostgresPersistence()) {
      const chapter = await this.prisma.chapter.findFirst({
        where: { projectId, id: chapterId },
        select: { content: true, updatedAt: true },
      });
      return chapter &&
        chapter.updatedAt.toISOString() === prepared.updatedAt &&
        hashChapterContent(chapter.content) === prepared.contentHash
        ? chapter
        : null;
    }
    try {
      const persisted = JSON.parse(readFileSync(this.storagePath, 'utf8')) as PersistedProjectState;
      const chapter = persisted.knowledge[projectId]?.chapters.find(
        (item) => identifyChapter(projectId, item) === chapterId
      );
      return chapter &&
        chapter.updatedAt === prepared.updatedAt &&
        hashChapterContent(chapter.content) === prepared.contentHash
        ? { content: chapter.content, updatedAt: new Date(chapter.updatedAt) }
        : null;
    } catch {
      return null;
    }
  }

  async rewriteSegmentReview(
    projectId: string,
    chapterNo: number,
    sessionId: string,
    expectedIndex: number,
    userId: string,
    revision?: number,
    clientRequestId?: string,
    callbacks?: SegmentReviewCallbacks
  ): Promise<SegmentReviewView> {
    this.checkAccess(projectId, userId, ['owner', 'editor']);
    if (revision !== undefined && clientRequestId) {
      const key = await this.segmentReviewActionKey(projectId, chapterNo, userId, sessionId);
      const fingerprint = createHash('sha256')
        .update(JSON.stringify({ action: 'rewrite', expectedIndex }))
        .digest('hex');
      const result = await runReviewAttempt(
        this.getReviewRepository(),
        key,
        revision,
        clientRequestId,
        (record) =>
          this.generateSegmentReviewCheckpoint(record, async (signal) => {
            const { snapshot, runtime, session } = record.checkpoint;
            if (!snapshot || !runtime || !session)
              throw new BadRequestException('会话尚未准备完成');
            const runner = this.createSegmentReviewRunner(snapshot, runtime, signal, callbacks);
            runner.review.restore(session);
            await runner.review.rewrite(sessionId, expectedIndex);
            return {
              ...record.checkpoint,
              snapshot,
              runtime: runner.checkpoint(),
              session: runner.review.snapshot(sessionId),
            };
          }),
        fingerprint
      );
      return toSegmentReviewView(result);
    }
    const session = this.segmentReviews?.get(sessionId);
    if (
      !session ||
      session.projectId !== projectId ||
      session.chapterNo !== this.normalizeChapterNo(chapterNo) ||
      session.userId !== userId
    )
      throw new NotFoundException('未找到逐段改写');
    return session.review.rewrite(sessionId, expectedIndex);
  }

  private readonly afterSaveUsageScope = new AsyncLocalStorage<{
    projectId: string;
    chapterNo: number;
    operationId: string;
    operationType: string;
  }>();

  runWithAfterSaveUsage<T>(
    projectId: string,
    chapterNo: number,
    operationId: string | undefined,
    callback: () => T
  ): T {
    if (
      operationId &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId)
    )
      throw new BadRequestException('无效操作标识');
    return this.afterSaveUsageScope.run(
      {
        projectId,
        chapterNo,
        operationId: operationId || randomUUID(),
        operationType: operationId ? 'new-chapter' : 'post-processing',
      },
      callback
    );
  }

  private afterSaveUsage(phase: string) {
    const scope = this.afterSaveUsageScope?.getStore();
    return scope ? { ...scope, phase } : {};
  }
  private authorOperations?: Map<string, string>;

  private registerAuthorOperation(projectId: string, operationId: string) {
    const operations = (this.authorOperations ??= new Map());
    if (operations.size >= 1000) {
      operations.delete(operations.keys().next().value!);
    }
    const token = randomUUID();
    operations.set(JSON.stringify([projectId, operationId]), token);
    return token;
  }

  private authorOperationToken(projectId: string, operationId: string) {
    return this.authorOperations?.get(JSON.stringify([projectId, operationId]));
  }

  async getProjectTokenUsage(projectId: string, userId: string, page?: string, cutoff?: string) {
    this.findOne(projectId, userId);
    if (page && (!/^\d+$/.test(page) || Number(page) < 1))
      throw new BadRequestException('无效页码');
    if (cutoff && !/^\d+$/.test(cutoff)) throw new BadRequestException('无效查询快照');
    try {
      const signature = createHmac('sha256', resolveProjectUsageSigningSecret())
        .update(`token-usage:${projectId}`)
        .digest('hex');
      const response = await axios.get(
        `${this.getRagOrchestratorUrl()}/api/projects/${encodeURIComponent(projectId)}/token-usage`,
        {
          params: { page, cutoff },
          headers: { 'x-aq-usage-signature': signature },
          maxRedirects: 0,
          timeout: 5000,
        }
      );
      return response.data;
    } catch {
      throw new ServiceUnavailableException('暂时无法查询用量明细');
    }
  }

  async getAuthorOperationUsage(projectId: string, operationId: string, userId: string) {
    this.findOne(projectId, userId);
    const token = this.authorOperationToken(projectId, operationId);
    if (!token) throw new NotFoundException('未找到操作');
    try {
      const response = await axios.get<AuthorOperationUsageDetails | null>(
        `${this.getRagOrchestratorUrl()}/api/projects/${encodeURIComponent(projectId)}/author-operation-usage`,
        { headers: { Authorization: `Bearer ${token}` }, timeout: 5000 }
      );
      return response.data;
    } catch {
      throw new ServiceUnavailableException('暂时无法查询改写用量');
    }
  }
  private readonly storagePath = join(resolve(process.cwd()), 'data', 'project-workspaces.json');
  private readonly reservedProjectRouteNames = new Set([
    'workbench',
    'knowledge',
    'settings',
    'documents',
    'chapters',
    'members',
    'workspace',
    'export',
    'write',
  ]);

  private readonly projects: ProjectRecord[];
  private readonly members: ProjectMember[];
  private jsonWorkspaceUnreadable = false;
  private readonly settingsStore = new Map<string, ProjectSettings>();
  private readonly jsonSettingsExtras = new Map<string, Record<string, unknown>>();
  private readonly personasStore = new Map<string, PersonaRecord[]>();
  private readonly knowledgeStore = new Map<string, KnowledgeRecord>();
  private readonly structuredParseTasksStore = new Map<string, StructuredParseAttempt[]>();
  private readonly activeStructuredParseAttempts = new Set<string>();
  private readonly indexJobsStore = new Map<string, IndexJobRecord[]>();
  private readonly summarizeJobsStore = new Map<string, SummaryJobRecord[]>();
  private readonly relationEventsStore = new Map<string, RelationEventRecord[]>();
  private readonly identityRelationsStore = new Map<string, PersonaIdentityRelationRecord[]>();
  private readonly jsonDocumentCleanupProjectIds = new Set<string>();
  /** workspace PG 同步串行队列：全量/局部写共享，避免旧快照覆盖 */
  private readonly pgSyncQueue = createAsyncSerialQueue();
  private jsonSettingsQueue?: ReturnType<typeof createAsyncSerialQueue>;
  private manualChapterQueue?: ReturnType<typeof createAsyncSerialQueue>;
  private summaryIndexQueue?: ReturnType<typeof createAsyncSerialQueue>;
  /** 最近访问项目的用户，供无 userId 的内部 sync（如内容安全改写）注入全局生成偏好 */
  private readonly lastActingUserIdByProject = new Map<string, string>();
  /** 同一章同一时间只允许一轮 AI 验收，避免重复提交叠加模型调用 */
  private readonly chapterAiReviewInFlight = new Set<string>();
  private readonly chapterAiReviewFixInFlight = new Set<string>();

  private persistenceResolve!: () => void;
  readonly persistenceReady: Promise<void>;
  private workspaceInitialized = false;

  get isWorkspaceInitialized(): boolean {
    return this.workspaceInitialized;
  }

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => DocumentsService))
    private readonly documentsService: DocumentsService,
    @Inject(forwardRef(() => PromptTemplatesService))
    private readonly promptTemplatesService: PromptTemplatesService,
    @Inject(TaskPromptsService)
    private readonly taskPromptsService: TaskPromptsService,
    private readonly authService: AuthService,
    @Inject(ProjectCoreService)
    private readonly projectCore = new ProjectCoreService(prisma)
  ) {
    this.projects = projectCore.projects;
    this.members = projectCore.members;
    this.persistenceReady = new Promise<void>((resolve) => {
      this.persistenceResolve = resolve;
    });

    if (usePostgresPersistence()) {
      removeLegacyEventCardsFromJson(this.storagePath);
      return;
    }

    const restored = this.restoreStateFromDisk();
    if (restored) {
      removeLegacyEventCardsFromJson(this.storagePath);
      this.applyRestoredWorkspace(restored);
    } else {
      this.projectCore.replaceCommitted([], []);
    }

    for (const project of this.projects) {
      this.ensureProjectState(project.id);
    }

    if (!restored && !this.jsonWorkspaceUnreadable) {
      this.persistState();
    }
    this.persistenceResolve();
  }

  async onModuleInit() {
    try {
      if (usePostgresPersistence()) {
        const fromPg = await loadWorkspaceFromPostgres(this.prisma);
        if (fromPg) this.applyRestoredWorkspace(this.mapPersistedToRuntime(fromPg));
        // Query planning verifies the tables exist even when the workspace has no rows.
        await this.prisma.$queryRaw`
          SELECT 1 FROM project_members, project_settings, chapters, summary_jobs,
                        structured_parse_tasks, chapter_review_sessions, chapter_refinement_runs
          LIMIT 0
        `;
        for (const project of this.projects) {
          this.ensureProjectState(project.id);
        }
      } else if (this.jsonWorkspaceUnreadable) {
        return;
      }
      await this.recoverInterruptedSummaryJobs();
      this.workspaceInitialized = true;
    } catch (err) {
      console.error('[persistence] 工作区初始化失败', err);
    } finally {
      this.persistenceResolve();
    }
  }

  findAll(userId?: string) {
    if (!userId) {
      return this.projects;
    }
    const userProjectIds = this.members.filter((m) => m.userId === userId).map((m) => m.projectId);
    return this.projects.filter((p) => userProjectIds.includes(p.id));
  }

  listAccessibleProjects(userId: string) {
    return usePostgresPersistence()
      ? this.projectCore.listCommittedProjects(userId)
      : this.findAll(userId);
  }

  async prepareCommittedProjectAccess(projectId: string, userId: string) {
    const access = await this.projectCore.readCommittedAccess(projectId, userId);
    return <T>(action: () => T): T => this.projectCore.withCommittedAccess(access, action);
  }

  findOne(id: string, userId?: string) {
    this.assertProjectId(id);
    if (userId) {
      this.checkAccess(id, userId);
    }
    return this.getProjectOrThrow(id);
  }

  async remove(id: string, userId: string) {
    this.checkAccess(id, userId, ['owner']);
    this.getProjectOrThrow(id);

    const postgres = usePostgresPersistence();
    try {
      if (postgres) {
        await this.pgSyncQueue.enqueue(() =>
          this.documentsService.commitPostgresProjectRemoval(id, async () => {
            await this.prisma.$transaction(async (tx) => {
              // Document creation holds a key-share lock until its graph is committed.
              await tx.$queryRaw`SELECT id FROM projects WHERE id = ${id} FOR UPDATE`;
              const where = { id, members: { some: { userId, role: 'owner' } } };
              const project = await tx.project.findFirst({ where, select: { id: true } });
              if (!project) throw new NotFoundException(`未找到项目: ${id}`);

              await tx.document.deleteMany({ where: { projectId: id } });
              const removed = await tx.project.deleteMany({ where });
              if (removed.count !== 1) throw new NotFoundException(`未找到项目: ${id}`);
            });
            this.forgetProject(id);
          })
        );
      } else {
        const payload = this.buildPersistedPayload();
        this.excludeWorkspaceProject(payload, id);
        // Workspace and cleanup intent share one atomic JSON commit. Document
        // reads already check that their project still exists.
        this.writeJsonMirror(payload, [...this.jsonDocumentCleanupProjectIds, id]);
        this.jsonDocumentCleanupProjectIds.add(id);
        this.forgetProject(id);
      }
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      console.error('[persistence] 项目删除未提交', error);
      throw new InternalServerErrorException('项目删除未提交，请稍后重试');
    }

    if (!postgres) {
      await this.documentsService.recoverJsonProjectDocumentCleanup();
    }
    return { id };
  }

  getPendingJsonProjectDocumentCleanup(): string[] {
    return [...this.jsonDocumentCleanupProjectIds];
  }

  completeJsonProjectDocumentCleanup(projectIds: string[]): void {
    // The previous workspace file can still contain the marker until its next
    // write. Replaying a completed document cleanup is harmless.
    for (const id of projectIds) this.jsonDocumentCleanupProjectIds.delete(id);
  }

  private forgetProject(id: string): void {
    const index = this.projects.findIndex((project) => project.id === id);
    if (index !== -1) this.projects.splice(index, 1);

    for (let memberIndex = this.members.length - 1; memberIndex >= 0; memberIndex -= 1) {
      if (this.members[memberIndex]?.projectId === id) {
        this.members.splice(memberIndex, 1);
      }
    }

    this.settingsStore.delete(id);
    this.jsonSettingsExtras.delete(id);
    this.personasStore.delete(id);
    this.knowledgeStore.delete(id);
    this.indexJobsStore.delete(id);
    this.summarizeJobsStore.delete(id);
    this.relationEventsStore.delete(id);
    this.identityRelationsStore.delete(id);
    this.lastActingUserIdByProject.delete(id);
  }

  async create(data: Partial<ProjectRecord>, userId: string) {
    const now = new Date();
    const project: ProjectRecord = {
      id: randomUUID(),
      name: data.name || '新项目',
      description: data.description || '',
      createdAt: now,
      updatedAt: now,
    };
    const owner: ProjectMember = { userId, projectId: project.id, role: 'owner', createdAt: now };
    const settings = this.createDefaultProjectSettings(now);
    const publish = () => {
      this.projects.push(project);
      this.members.push(owner);
      this.settingsStore.set(project.id, settings);
      this.ensureProjectState(project.id);
    };

    try {
      if (usePostgresPersistence()) {
        const settingsData = buildProjectSettingsData(
          serializeProjectSettingsForJsonMirror(settings)
        );
        await this.pgSyncQueue.enqueue(async () => {
          // Prisma commits the project, owner, and initial settings as a single nested write.
          await this.prisma.project.create({
            data: {
              ...project,
              members: { create: { userId, role: 'owner', createdAt: now } },
              settings: {
                create: {
                  ...settingsData,
                  settingsExtensions: settingsData.settingsExtensions as Prisma.InputJsonValue,
                },
              },
            },
          });
          publish();
        });
      } else {
        const payload = this.buildPersistedPayload();
        const timestamp = now.toISOString();
        payload.projects.push({ ...project, createdAt: timestamp, updatedAt: timestamp });
        payload.members.push({ ...owner, createdAt: timestamp });
        payload.settings[project.id] = serializeProjectSettingsForJsonMirror(settings);
        this.writeJsonMirror(payload);
        publish();
      }
    } catch (error) {
      console.error('[persistence] 项目创建未提交', error);
      throw new InternalServerErrorException('项目创建未提交，请稍后重试');
    }
    return project;
  }

  getWorkspace(id: string, userId?: string): WorkspaceSnapshot {
    if (userId) {
      this.checkAccess(id, userId);
    }
    const project = this.getProjectOrThrow(id);
    const settings = this.getSettings(id);
    const personas = this.getPersonas(id);
    const knowledge = this.getKnowledge(id);
    const latestIndexJob = this.getLatestIndexJob(id);
    const latestSummaryJob = this.getLatestSummaryJob(id);

    return {
      project,
      settings,
      personas,
      knowledge: {
        ...knowledge,
        chapters: knowledge.chapters.map((chapter) => ({
          ...chapter,
          summaryStale: chapterSummaryPredatesContent(chapter),
        })),
      },
      identityRelations: this.identityRelationsStore.get(id) ?? [],
      latestIndexJob,
      latestSummaryJob,
    };
  }

  getExportBundle(projectId: string, userId?: string): ProjectExportBundle {
    if (userId) {
      this.checkAccess(projectId, userId);
    }
    const project = this.getProjectOrThrow(projectId);
    const settings = this.getSettings(projectId);
    const personas = this.getPersonas(projectId);
    const knowledge = this.getKnowledge(projectId);

    return {
      project,
      exportedAt: new Date().toISOString(),
      settings: {
        systemPromptText: settings.systemPromptText,
        activePersonaId: settings.activePersonaId,
        chapterSummaryPromptCount: settings.chapterSummaryPromptCount,
        generationTemperature: settings.generationTemperature,
        updatePersonaOnSave: settings.updatePersonaOnSave,
        generateRelationEventsOnSave: settings.generateRelationEventsOnSave,
        personas,
      },
      summary: {
        outlineSummary: knowledge.outlineSummary,
        chapterCount: knowledge.chapters.length,
        chapters: knowledge.chapters.map((chapter) => ({
          chapterNo: chapter.chapterNo,
          title: chapter.title,
          summary: chapter.summary,
          updatedAt: chapter.updatedAt,
        })),
      },
    };
  }

  getWriteContextReadiness(projectId: string, chapterNo: number, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const normalized = Number(chapterNo);
    if (!Number.isFinite(normalized) || normalized <= 0) {
      throw new BadRequestException('chapterNo 必须为正整数');
    }

    const knowledge = this.knowledgeStore.get(projectId)!;
    const readiness = buildWriteContextReadiness(normalized, knowledge.chapters);
    const priorChapter = knowledge.chapters.find(
      (chapter) => chapter.chapterNo === readiness.chapterNo - 1
    );
    const personas = this.personasStore.get(projectId) ?? [];
    const priorChapterMissingPersonaStates = [];
    if (priorChapter?.content.trim()) {
      const contentHash = priorChapter.contentHash ?? hashChapterContent(priorChapter.content);
      for (const persona of personas) {
        if (!personaAppearsInChapterContent(persona, personas, priorChapter.content)) {
          continue;
        }
        const snapshot = persona.chapterStates?.find(
          (record) =>
            record.chapterNo === priorChapter.chapterNo &&
            record.appeared &&
            isPersonaSnapshotCurrent(record, contentHash)
        );
        const state =
          buildSummaryLineFromSnapshot(snapshot?.snapshot ?? {}) || snapshot?.summaryLine?.trim();
        if (!state || state === '待更新') {
          priorChapterMissingPersonaStates.push(persona.name);
        }
      }
    }
    return { ...readiness, priorChapterMissingPersonaStates };
  }

  private bindLegacyPersonaSnapshots(projectId: string, chapterNo: number, contentHash: string) {
    let changed = false;
    for (const persona of this.personasStore?.get(projectId) ?? []) {
      for (const record of persona.chapterStates ?? []) {
        if (record.chapterNo === chapterNo && !record.sourceContentHash) {
          record.sourceContentHash = contentHash;
          changed = true;
        }
      }
    }
    return changed;
  }

  private stageLegacyPersonaSnapshots(projectId: string, chapterNo: number, contentHash: string) {
    const staged = new Map<string, PersonaRecord>();
    for (const persona of this.personasStore?.get(projectId) ?? []) {
      const chapterStates = persona.chapterStates;
      if (
        !chapterStates?.some(
          (record) => record.chapterNo === chapterNo && !record.sourceContentHash
        )
      ) {
        continue;
      }
      staged.set(persona.id, {
        ...persona,
        chapterStates: chapterStates.map((record) =>
          record.chapterNo === chapterNo && !record.sourceContentHash
            ? { ...record, sourceContentHash: contentHash }
            : record
        ),
      });
    }
    return staged;
  }

  getSettings(projectId: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId);
    }
    return this.getSettingsInternal(projectId);
  }

  async getCommittedSettings(projectId: string, userId: string) {
    this.checkAccess(projectId, userId);
    this.getProjectOrThrow(projectId);
    if (usePostgresPersistence()) {
      const row = await this.prisma.projectSettings.findUnique({ where: { projectId } });
      if (row)
        return this.serializeProjectSettings(
          this.mapStoredProjectSettings(readProjectSettingsRow(row))
        );
    }
    return this.getSettingsInternal(projectId);
  }

  private getSettingsInternal(projectId: string): ProjectSettings {
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    const settings = this.settingsStore.get(projectId)!;
    this.patchSettingsDefaults(settings);
    return this.serializeProjectSettings(settings);
  }

  async commitPromptSystemSetting(
    projectId: string,
    systemPromptText: string,
    persist: (tx?: Prisma.TransactionClient) => Promise<void>
  ): Promise<void> {
    await this.commitProjectSettings(
      projectId,
      undefined,
      (settings) => {
        settings.systemPromptText = systemPromptText;
      },
      { persist }
    );
  }

  private async commitProjectSettings<T>(
    projectId: string,
    userId: string | undefined,
    edit: (candidate: ProjectSettings) => T,
    options: {
      persona?: ActivePersonaChange;
      persist?: (tx?: Prisma.TransactionClient) => Promise<void>;
    } = {}
  ): Promise<T> {
    const postgres = usePostgresPersistence();
    const queue = postgres
      ? this.pgSyncQueue
      : (this.jsonSettingsQueue ??= createAsyncSerialQueue());
    const prepare = (base: ProjectSettings) => {
      const settings = structuredClone(base);
      settings.updatedAt = new Date();
      return { settings, result: edit(settings) };
    };
    let result!: T;

    try {
      await queue.enqueue(async () => {
        if (userId) this.checkAccess(projectId, userId, ['owner', 'editor']);
        this.getProjectOrThrow(projectId);
        this.ensureProjectState(projectId);
        const current = this.settingsStore.get(projectId)!;
        let committed: ReturnType<typeof prepare>;
        if (postgres) {
          committed = await this.prisma.$transaction(async (tx) => {
            const projects = await tx.$queryRaw<Array<{ id: string }>>`
              SELECT id FROM projects WHERE id = ${projectId} FOR NO KEY UPDATE
            `;
            if (!projects.length) throw new NotFoundException(`未找到项目: ${projectId}`);
            const row = await tx.projectSettings.findUnique({ where: { projectId } });
            const baseline = row
              ? this.mapStoredProjectSettings(readProjectSettingsRow(row))
              : current;
            const next = prepare(baseline);
            if (options.persona) {
              await this.persistActivePersonaChange(
                tx,
                projectId,
                options.persona,
                next.settings.updatedAt
              );
            } else if (
              next.settings.activePersonaId &&
              next.settings.activePersonaId !== baseline.activePersonaId
            ) {
              const personaId = next.settings.activePersonaId;
              const selected = await tx.persona.findFirst({
                where: { projectId, id: personaId },
                select: { id: true },
              });
              if (!selected) throw new NotFoundException(`未找到 persona: ${personaId}`);
            }
            await persistProjectSettingsInPostgres(
              tx,
              projectId,
              serializeProjectSettingsForJsonMirror(next.settings),
              row
                ? {
                    settings: serializeProjectSettingsForJsonMirror(baseline),
                    rawExtensions: row.settingsExtensions,
                  }
                : undefined
            );
            await options.persist?.(tx);
            return next;
          });
        } else {
          committed = prepare(current);
          if (options.persist) {
            await options.persist();
            this.getProjectOrThrow(projectId);
          }
          this.writeProjectSettingsJson(projectId, committed.settings, options.persona);
        }
        if (options.persona) {
          this.publishActivePersonaChange(projectId, options.persona, committed.settings.updatedAt);
        }
        this.settingsStore.set(projectId, committed.settings);
        result = committed.result;
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      console.error('[persistence] 项目设置未提交', error);
      throw new InternalServerErrorException('项目设置未提交，请稍后重试');
    }
    return result;
  }

  private writeProjectSettingsJson(
    projectId: string,
    settings: ProjectSettings,
    persona?: ActivePersonaChange
  ): void {
    const payload = this.buildPersistedPayload();
    payload.settings[projectId] = {
      ...payload.settings[projectId],
      ...serializeProjectSettingsForJsonMirror(settings),
    };
    if (persona?.type === 'publish') {
      for (const entry of payload.personas[projectId] ?? []) {
        entry.status = entry.id === persona.personaId ? 'published' : 'draft';
        entry.updatedAt = settings.updatedAt.toISOString();
      }
    } else if (persona?.type === 'delete') {
      payload.personas[projectId] = (payload.personas[projectId] ?? []).filter(
        ({ id }) => id !== persona.personaId
      );
      for (const event of payload.relationEvents[projectId] ?? []) {
        if (event.protagonistPersonaId === persona.personaId) event.protagonistPersonaId = null;
        if (event.counterpartyPersonaId === persona.personaId) event.counterpartyPersonaId = null;
      }
    }
    this.writeJsonMirror(payload);
  }

  private async persistActivePersonaChange(
    tx: Prisma.TransactionClient,
    projectId: string,
    change: ActivePersonaChange,
    at: Date
  ): Promise<void> {
    const { personaId } = change;
    if (change.type === 'publish') {
      const { count } = await tx.persona.updateMany({
        where: { projectId, id: personaId },
        data: { status: 'published', updatedAt: at },
      });
      if (count !== 1) throw new NotFoundException(`未找到 persona: ${personaId}`);
      await tx.persona.updateMany({
        where: { projectId, id: { not: personaId } },
        data: { status: 'draft', updatedAt: at },
      });
      return;
    }
    const { count } = await tx.persona.deleteMany({ where: { projectId, id: personaId } });
    if (count !== 1) throw new NotFoundException(`未找到 persona: ${personaId}`);
    await tx.relationEvent.updateMany({
      where: { projectId, protagonistPersonaId: personaId },
      data: { protagonistPersonaId: null },
    });
    await tx.relationEvent.updateMany({
      where: { projectId, counterpartyPersonaId: personaId },
      data: { counterpartyPersonaId: null },
    });
  }

  private publishActivePersonaChange(
    projectId: string,
    change: ActivePersonaChange,
    at: Date
  ): void {
    const personas = this.personasStore.get(projectId)!;
    if (change.type === 'publish') {
      for (const persona of personas) {
        persona.status = persona.id === change.personaId ? 'published' : 'draft';
        if (persona.updatedAt < at) persona.updatedAt = at;
      }
    } else {
      const index = personas.findIndex(({ id }) => id === change.personaId);
      if (index >= 0) personas.splice(index, 1);
      clearPersonaFromRelationEvents(change.personaId, this.relationEventsStore.get(projectId)!);
    }
  }

  updateSettings(
    projectId: string,
    payload: {
      systemPromptText?: string;
      activePersonaId?: string | null;
      chapterSummaryPromptCount?: number;
      chapterSummaryMemoryCount?: number;
      priorChapterTailChars?: number;
      contextExcerptMaxChars?: number;
      outlineMaxChars?: number;
      personaProfileMaxChars?: number;
      relationMemoMaxChars?: number;
      generationTemperature?: number;
      updatePersonaOnSave?: boolean;
      generateRelationEventsOnSave?: boolean;
      parseStructuredInfoOnSave?: boolean;
      chapterOptimizeSegmentCharSize?: number;
      contentSafetyScanEnabled?: boolean;
      contentSafetyCustomRules?: ProjectContentSafetyRule[];
      chapterReviewRules?: ProjectChapterReviewRule[];
      chapterReviewRulesAppend?: ProjectChapterReviewRule;
      generationWritingModel?: string | null;
      generationUtilityModel?: string | null;
      writingGenerationTemperature?: number | null;
    },
    userId?: string
  ): Promise<ProjectSettings> {
    return this.commitProjectSettings(projectId, userId, (settings) => {
      this.applyProjectSettingsPatch(settings, this.personasStore.get(projectId)!, payload);
      return this.serializeProjectSettings(settings);
    });
  }

  private applyProjectSettingsPatch(
    settings: ProjectSettings,
    personas: PersonaRecord[],
    payload: Parameters<ProjectsService['updateSettings']>[1]
  ): void {
    if (typeof payload.systemPromptText === 'string') {
      settings.systemPromptText = payload.systemPromptText;
    }

    if (payload.activePersonaId !== undefined) {
      const personaId = payload.activePersonaId;
      if (personaId === null) {
        settings.activePersonaId = null;
      } else {
        const persona = personas.find((item) => item.id === personaId);
        if (!persona) {
          throw new NotFoundException(`未找到 persona: ${personaId}`);
        }
        settings.activePersonaId = persona.id;
      }
    }

    if (payload.chapterSummaryPromptCount !== undefined) {
      settings.chapterSummaryPromptCount = clampChapterSummaryPromptCount(
        payload.chapterSummaryPromptCount
      );
    }

    if (payload.chapterSummaryMemoryCount !== undefined) {
      settings.chapterSummaryMemoryCount = clampChapterSummaryMemoryCount(
        payload.chapterSummaryMemoryCount
      );
    }

    if (payload.priorChapterTailChars !== undefined) {
      settings.priorChapterTailChars = clampPriorChapterTailChars(payload.priorChapterTailChars);
    }

    if (payload.contextExcerptMaxChars !== undefined) {
      settings.contextExcerptMaxChars = clampContextExcerptMaxChars(payload.contextExcerptMaxChars);
    }

    if (payload.outlineMaxChars !== undefined) {
      settings.outlineMaxChars = clampOutlineMaxChars(payload.outlineMaxChars);
    }

    if (payload.personaProfileMaxChars !== undefined) {
      settings.personaProfileMaxChars = clampPersonaProfileMaxChars(payload.personaProfileMaxChars);
    }

    if (payload.relationMemoMaxChars !== undefined) {
      settings.relationMemoMaxChars = clampRelationMemoMaxChars(payload.relationMemoMaxChars);
    }

    if (payload.generationTemperature !== undefined) {
      settings.generationTemperature = clampGenerationTemperature(payload.generationTemperature);
    }

    if (payload.generationWritingModel !== undefined) {
      if (payload.generationWritingModel === null) {
        settings.generationWritingModel = null;
      } else {
        const normalized = normalizeGenerationModelId(payload.generationWritingModel);
        if (!normalized) {
          throw new BadRequestException(
            `generationWritingModel 须为非空字符串且不超过 ${GENERATION_MODEL_ID_MAX_LENGTH} 字`
          );
        }
        settings.generationWritingModel = normalized;
      }
    }

    if (payload.generationUtilityModel !== undefined) {
      if (payload.generationUtilityModel === null) {
        settings.generationUtilityModel = null;
      } else {
        const normalized = normalizeGenerationModelId(payload.generationUtilityModel);
        if (!normalized) {
          throw new BadRequestException(
            `generationUtilityModel 须为非空字符串且不超过 ${GENERATION_MODEL_ID_MAX_LENGTH} 字`
          );
        }
        settings.generationUtilityModel = normalized;
      }
    }

    if (payload.writingGenerationTemperature !== undefined) {
      if (payload.writingGenerationTemperature === null) {
        settings.writingGenerationTemperature = null;
      } else {
        settings.writingGenerationTemperature = resolveWritingGenerationTemperatureOverride(
          payload.writingGenerationTemperature
        );
      }
    }

    if (payload.updatePersonaOnSave !== undefined) {
      settings.updatePersonaOnSave = payload.updatePersonaOnSave;
    }

    if (payload.generateRelationEventsOnSave !== undefined) {
      settings.generateRelationEventsOnSave = payload.generateRelationEventsOnSave;
    }

    if (payload.parseStructuredInfoOnSave !== undefined) {
      settings.parseStructuredInfoOnSave = payload.parseStructuredInfoOnSave;
    }

    if (payload.chapterOptimizeSegmentCharSize !== undefined) {
      settings.chapterOptimizeSegmentCharSize = clampChapterOptimizeSegmentCharSize(
        payload.chapterOptimizeSegmentCharSize
      );
    }

    if (payload.contentSafetyScanEnabled !== undefined) {
      settings.contentSafetyScanEnabled = payload.contentSafetyScanEnabled;
    }

    if (payload.contentSafetyCustomRules !== undefined) {
      const validated = validateProjectContentSafetyRulesInput(payload.contentSafetyCustomRules);
      if (!validated.ok) {
        throw new BadRequestException(validated.message);
      }
      settings.contentSafetyCustomRules = validated.rules;
    }

    if (payload.chapterReviewRules !== undefined) {
      const validated = validateProjectChapterReviewRulesInput(payload.chapterReviewRules);
      if (!validated.ok) {
        throw new BadRequestException(validated.message);
      }
      settings.chapterReviewRules = validated.rules;
    }

    if (payload.chapterReviewRulesAppend !== undefined) {
      if (payload.chapterReviewRules !== undefined) {
        throw new BadRequestException('不能同时整表替换和追加验收规则');
      }
      const validated = validateProjectChapterReviewRulesInput([payload.chapterReviewRulesAppend]);
      if (!validated.ok) {
        throw new BadRequestException(validated.message);
      }
      const rule = validated.rules[0]!;
      const exists = settings.chapterReviewRules.some((item) => item.id === rule.id);
      if (!exists) {
        if (settings.chapterReviewRules.length >= CHAPTER_REVIEW_RULES_MAX) {
          throw new BadRequestException(`验收规则最多 ${CHAPTER_REVIEW_RULES_MAX} 条`);
        }
        settings.chapterReviewRules.push(rule);
      }
    }
  }

  getPersonas(projectId: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    return this.personasStore.get(projectId)!;
  }

  async getCommittedPersonas(projectId: string, userId: string) {
    if (!usePostgresPersistence()) return this.getPersonas(projectId, userId);
    this.checkAccess(projectId, userId);
    this.getProjectOrThrow(projectId);
    return (await loadProjectGraphFromPostgres(this.prisma, projectId)).personas;
  }

  /**
   * F4 / C4：读取 run 创建时需要冻结的**实际参考材料**（人物卡 / 知识文档 / 文风样本）。
   *
   * 只返回文本与来源标识（不含凭据），供章节精修在创建 run 时冻进 snapshot；
   * 运行中修改角色卡 / 知识文档 / 样本不影响已冻结的 run。
   *
   * C4（R12）：文风样本必须**排除当前章自身来源**，并按任务适用性选择——
   * 因此必须给出正在精修的 `chapterNo`；拿不到章节号时不冻结任何文风样本（保守），
   * 绝不把当前章样本注入。
   */
  getFrozenReferenceMaterials(
    projectId: string,
    userId?: string,
    chapterNo?: number
  ): Array<{
    kind: 'persona' | 'knowledge' | 'style';
    id: string;
    title: string;
    text: string;
    sourceChapterNo?: number;
    sceneType?: string;
  }> {
    const materials: Array<{
      kind: 'persona' | 'knowledge' | 'style';
      id: string;
      title: string;
      text: string;
      sourceChapterNo?: number;
      sceneType?: string;
    }> = [];

    let personas: PersonaRecord[] = [];
    try {
      personas = this.getPersonas(projectId, userId);
    } catch {
      personas = [];
    }
    for (const persona of personas) {
      const text = [persona.name, persona.profile, persona.state].filter(Boolean).join('\n');
      if (text.trim()) {
        materials.push({
          kind: 'persona',
          id: persona.id,
          title: `人物卡：${persona.name}`,
          text,
        });
      }
    }

    // C4：只冻结「适用且非当前章来源」的文风样本，沿用统一的样本选择规则
    const validChapterNo =
      typeof chapterNo === 'number' && Number.isInteger(chapterNo) && chapterNo > 0
        ? chapterNo
        : undefined;
    if (validChapterNo !== undefined) {
      const settings = this.getSettings(projectId, userId);
      const samples = sanitizeWritingStyleSamples(settings.writingStyleSamples);
      const selected = selectWritingStyleSamplesForTask({
        samples,
        templateKey: 'chapter.refinement.rewrite',
        chapterNo: validChapterNo,
      });
      for (const sample of selected) {
        if (sample.text?.trim()) {
          materials.push({
            kind: 'style',
            id: sample.id,
            title: `文风样本：${sample.sceneType}`,
            text: sample.text,
            sceneType: sample.sceneType,
            ...(sample.sourceChapterNo !== undefined
              ? { sourceChapterNo: sample.sourceChapterNo }
              : {}),
          });
        }
      }
    }

    for (const doc of this.documentsService.findAll(projectId)) {
      if (doc.content?.trim()) {
        materials.push({
          kind: 'knowledge',
          id: doc.id,
          title: doc.title,
          text: doc.content,
        });
      }
    }

    return materials;
  }

  listPersonaCardDocuments(
    projectId: string,
    userId?: string
  ): Array<{ personaId: string | null; title: string; content: string }> {
    if (userId) {
      this.checkAccess(projectId, userId);
    }
    this.getProjectOrThrow(projectId);
    return this.documentsService
      .findAll(projectId)
      .filter((doc) => doc.docType === 'persona_card')
      .map((doc) => ({
        personaId: doc.personaId ?? null,
        title: doc.title,
        content: doc.content,
      }));
  }

  /** 讨论角色卡选择器：只返回当前项目的角色卡标识与名称，不返回内容。 */
  listPersonaCardOptions(projectId: string): Array<{ id: string; title: string }> {
    this.getProjectOrThrow(projectId);
    return this.documentsService
      .findAll(projectId)
      .filter((doc) => doc.docType === 'persona_card')
      .map((doc) => ({ id: doc.id, title: doc.title }));
  }

  listCurrentDiscussionDocumentIds(projectId: string): string[] {
    return this.documentsService
      .findAll(projectId)
      .filter((doc) => doc.docType !== 'persona_card')
      .map((doc) => doc.id);
  }

  /** 按标识读取当前项目最新可用的角色卡；已删除或不属于本项目的标识不返回。 */
  getPersonaCardsByIds(
    projectId: string,
    cardIds: string[]
  ): Array<{ id: string; title: string; content: string; personaId?: string | null }> {
    this.getProjectOrThrow(projectId);
    const wanted = new Set(cardIds);
    if (wanted.size === 0) {
      return [];
    }
    return this.documentsService
      .findAll(projectId)
      .filter((doc) => doc.docType === 'persona_card' && wanted.has(doc.id))
      .map((doc) => ({
        id: doc.id,
        title: doc.title,
        content: doc.content,
        personaId: doc.personaId,
      }));
  }

  private commitProjectGraph<T>(
    projectId: string,
    prepare: (draft: ProjectGraph) => T,
    options?: { userId?: string; chapterBasis?: undefined }
  ): Promise<T>;
  private commitProjectGraph<T>(
    projectId: string,
    prepare: (draft: ProjectGraph) => T,
    options: { chapterBasis: ChapterDerivationBasis; userId?: string }
  ): Promise<T | null>;
  private async commitProjectGraph<T>(
    projectId: string,
    prepare: (draft: ProjectGraph) => T,
    options: { chapterBasis?: ChapterDerivationBasis; userId?: string } = {}
  ): Promise<T | null> {
    const { chapterBasis, userId } = options;
    const postgres = usePostgresPersistence();
    let result: T | null = null;
    const prepareCommit = (before: ProjectGraph) => {
      const draft = structuredClone(before);
      const output = prepare(draft);
      return {
        output,
        draft,
        personas: graphRecordChanges(before.personas, draft.personas),
        events: graphRecordChanges(before.relationEvents, draft.relationEvents),
      };
    };
    const commit = async () => {
      if (userId) this.checkAccess(projectId, userId, ['owner', 'editor']);
      this.getProjectOrThrow(projectId);
      this.ensureProjectState(projectId);
      const live: ProjectGraph = {
        personas: this.personasStore.get(projectId)!,
        relationEvents: this.relationEventsStore.get(projectId)!,
      };
      if (chapterBasis && (!postgres || !chapterBasis.chapterId)) {
        const chapter = this.knowledgeStore
          .get(projectId)!
          .chapters.find(({ chapterNo }) => chapterNo === chapterBasis.chapterNo);
        if (
          !chapter ||
          hashChapterContent(chapter.content) !== chapterBasis.contentHash ||
          (chapterBasis.chapterId && identifyChapter(projectId, chapter) !== chapterBasis.chapterId)
        )
          return;
      }

      let prepared: ReturnType<typeof prepareCommit> | null;
      if (postgres) {
        prepared = await this.prisma.$transaction(async (tx) => {
          const projects = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM projects WHERE id = ${projectId} FOR NO KEY UPDATE
          `;
          if (!projects.length) throw new NotFoundException(`未找到项目: ${projectId}`);
          if (chapterBasis) {
            const [chapter] = await tx.$queryRaw<Array<{ id: string; content: string }>>`
              SELECT id, content FROM chapters WHERE project_id = ${projectId}
              AND chapter_no = ${chapterBasis.chapterNo} FOR NO KEY UPDATE
            `;
            if (
              !chapter ||
              hashChapterContent(chapter.content) !== chapterBasis.contentHash ||
              (chapterBasis.chapterId && chapter.id !== chapterBasis.chapterId)
            )
              return null;
          }
          const candidate = prepareCommit(await loadProjectGraphFromPostgres(tx, projectId));
          await persistProjectGraphChanges(tx, projectId, candidate.personas, candidate.events);
          return candidate;
        });
      } else {
        prepared = prepareCommit(live);
        if (
          [prepared.personas, prepared.events].some(
            ({ created, updated, removed }) => created.length || updated.length || removed.length
          )
        ) {
          this.writeProjectGraphJson(projectId, prepared.draft);
        }
      }
      if (!prepared) return;
      this.publishGraphRecords(live.personas, prepared.personas);
      this.publishGraphRecords(live.relationEvents, prepared.events);
      result = prepared.output;
    };

    try {
      if (postgres) await this.pgSyncQueue.enqueue(commit);
      else await commit();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      console.error('[persistence] 人物关系未提交', error);
      throw new InternalServerErrorException('人物关系未提交，请稍后重试');
    }
    return result;
  }

  private writeProjectGraphJson(projectId: string, graph: ProjectGraph): void {
    const payload = this.buildPersistedPayload();
    this.stageProjectGraphInJson(payload, projectId, graph);
    this.writeJsonMirror(payload);
  }

  private stageProjectGraphInJson(
    payload: PersistedProjectState,
    projectId: string,
    graph: ProjectGraph
  ): void {
    payload.personas[projectId] = graph.personas.map((persona) => ({
      ...persona,
      createdAt: persona.createdAt.toISOString(),
      updatedAt: persona.updatedAt.toISOString(),
    }));
    payload.relationEvents[projectId] = graph.relationEvents.map((event) => ({
      ...event,
      createdAt: event.createdAt.toISOString(),
      updatedAt: event.updatedAt.toISOString(),
      deletedAt: event.deletedAt?.toISOString() ?? null,
    }));
  }

  private publishGraphRecords<T extends { id: string }>(
    live: T[],
    changes: GraphRecordChanges<T>
  ): void {
    for (const row of changes.removed) {
      const index = live.findIndex(({ id }) => id === row.id);
      if (index >= 0) live.splice(index, 1);
    }
    for (const { before, after } of changes.updated) {
      const current = live.find(({ id }) => id === after.id);
      if (current) Object.assign(current, changedGraphFields(before, after));
      else live.push(after);
    }
    live.push(...changes.created);
  }

  createPersona(
    projectId: string,
    payload: { name: string; profile: string; state?: string },
    userId?: string
  ) {
    return this.commitProjectGraph(
      projectId,
      ({ personas }) => {
        const name = payload.name?.trim();
        const profile = payload.profile?.trim();
        if (!name || !profile) {
          throw new BadRequestException('name 与 profile 不能为空');
        }

        const now = new Date();
        const persona: PersonaRecord = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name,
          profile,
          state: payload.state?.trim() || '待更新',
          status: 'draft',
          ...createEmptyPersonaGraphFields(),
          createdAt: now,
          updatedAt: now,
        };

        personas.push(persona);
        return persona;
      },
      { userId }
    );
  }

  publishPersona(projectId: string, personaId: string, userId?: string) {
    return this.commitProjectSettings(
      projectId,
      userId,
      (settings) => {
        const persona = this.personasStore.get(projectId)!.find(({ id }) => id === personaId);
        if (!persona) throw new NotFoundException(`未找到 persona: ${personaId}`);
        settings.activePersonaId = personaId;
        return { ...persona, status: 'published' as const, updatedAt: settings.updatedAt };
      },
      { persona: { type: 'publish', personaId } }
    );
  }

  updatePersona(
    projectId: string,
    personaId: string,
    payload: { name?: string; profile?: string; state?: string },
    userId?: string
  ) {
    return this.commitProjectGraph(
      projectId,
      ({ personas }) => {
        const persona = personas.find((item) => item.id === personaId);
        if (!persona) {
          throw new NotFoundException(`未找到 persona: ${personaId}`);
        }

        const normalized = normalizePersonaUpdateInput(payload);
        if (normalized.name !== undefined) {
          if (!normalized.name) {
            throw new BadRequestException('name 不能为空');
          }
          persona.name = normalized.name;
        }
        if (normalized.profile !== undefined) {
          if (!normalized.profile) {
            throw new BadRequestException('profile 不能为空');
          }
          persona.profile = normalized.profile;
        }
        if (normalized.state !== undefined) {
          persona.state = normalized.state || '待更新';
        }

        persona.updatedAt = new Date();
        return persona;
      },
      { userId }
    );
  }

  deletePersona(projectId: string, personaId: string, userId?: string) {
    return this.commitProjectSettings(
      projectId,
      userId,
      (settings) => {
        if (!this.personasStore.get(projectId)!.some(({ id }) => id === personaId)) {
          throw new NotFoundException(`未找到 persona: ${personaId}`);
        }
        settings.activePersonaId = resolveActivePersonaIdAfterDelete(
          settings.activePersonaId,
          personaId
        );
        return { id: personaId };
      },
      { persona: { type: 'delete', personaId } }
    );
  }

  getKnowledge(projectId: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    return this.projectChapterKnowledge(projectId, this.knowledgeStore.get(projectId)!);
  }

  private projectChapterKnowledge(projectId: string, knowledge: KnowledgeRecord) {
    const projected = projectWorkbenchKnowledge(knowledge);
    return {
      ...knowledge,
      ...projected,
      chapterDirectoryVersion: getChapterDirectoryVersion(projectId, projected.chapters),
      chapters: projected.chapters.map((chapter) =>
        publicChapter({ ...chapter, chapterId: identifyChapter(projectId, chapter) })
      ),
    };
  }

  private async readChapterKnowledgeFromPostgres(projectId: string): Promise<KnowledgeRecord> {
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: {
        outlineSummary: true,
        indexVersion: true,
        lastIndexedAt: true,
        workbenchStructuredJson: true,
        chapters: { orderBy: { chapterNo: 'asc' } },
      },
    });
    if (!project) throw new NotFoundException(`未找到项目: ${projectId}`);
    return {
      outlineSummary: project.outlineSummary,
      indexVersion: project.indexVersion,
      lastIndexedAt: project.lastIndexedAt,
      workbenchStructuredByChapter: parseWorkbenchStructuredFromPg(project.workbenchStructuredJson),
      chapters: project.chapters.map((row) =>
        mapStoredChapter(projectId, readPersistedChapterRow(row))
      ),
    };
  }

  private async readChapterById(projectId: string, chapterId: string) {
    if (usePostgresPersistence()) {
      const row = await this.prisma.chapter.findFirst({ where: { projectId, id: chapterId } });
      return row ? mapStoredChapter(projectId, readPersistedChapterRow(row)) : undefined;
    }
    return this.knowledgeStore
      .get(projectId)
      ?.chapters.find((chapter) => identifyChapter(projectId, chapter) === chapterId);
  }

  private async readCommittedChapterByNumber(projectId: string, chapterNo: number) {
    if (usePostgresPersistence()) {
      const row = await this.prisma.chapter.findUnique({
        where: { projectId_chapterNo: { projectId, chapterNo } },
      });
      return row ? mapStoredChapter(projectId, readPersistedChapterRow(row)) : undefined;
    }
    return this.knowledgeStore
      .get(projectId)
      ?.chapters.find((chapter) => chapter.chapterNo === chapterNo);
  }

  async getKnowledgeWithStructuredTasks(projectId: string, userId: string) {
    const tasks = await this.getStructuredParseTasks(projectId, userId);
    const knowledge = usePostgresPersistence()
      ? this.projectChapterKnowledge(
          projectId,
          await this.readChapterKnowledgeFromPostgres(projectId)
        )
      : this.getKnowledge(projectId, userId);
    return {
      ...knowledge,
      ...(tasks.length ? { structuredParseTasks: tasks } : {}),
    };
  }

  async getWorkspaceWithStructuredTasks(projectId: string, userId: string) {
    const tasks = await this.getStructuredParseTasks(projectId, userId);
    const workspace = this.getWorkspace(projectId, userId);
    let knowledge = workspace.knowledge;
    if (usePostgresPersistence()) {
      const [storedKnowledge, settings, graph, latestSummaryJob] = await Promise.all([
        this.readChapterKnowledgeFromPostgres(projectId),
        this.getCommittedSettings(projectId, userId),
        loadProjectGraphFromPostgres(this.prisma, projectId),
        this.readSummaryJobFromPostgres(projectId),
      ]);
      knowledge = this.projectChapterKnowledge(projectId, storedKnowledge);
      workspace.settings = settings;
      workspace.personas = graph.personas;
      workspace.latestSummaryJob = latestSummaryJob;
    }
    return {
      ...workspace,
      knowledge: {
        ...knowledge,
        chapters: knowledge.chapters.map((chapter) => ({
          ...chapter,
          summaryStale: chapterSummaryPredatesContent(chapter),
        })),
        ...(tasks.length ? { structuredParseTasks: tasks } : {}),
      },
    };
  }

  private async getStructuredParseTasks(
    projectId: string,
    userId: string
  ): Promise<StructuredParseTaskRecord[]> {
    this.checkAccess(projectId, userId);
    this.getProjectOrThrow(projectId);
    const postgres = usePostgresPersistence();
    const rows = postgres
      ? await listStructuredParseAttempts(this.prisma, projectId)
      : (this.structuredParseTasksStore.get(projectId) ?? []);
    return rows.map(
      ({ attemptId, expiresAt, chapterNo, target, mode, status, updatedAt, errorMessage }) => {
        const interrupted =
          status === 'processing' &&
          (postgres
            ? new Date(expiresAt).getTime() <= Date.now()
            : !this.activeStructuredParseAttempts.has(attemptId));
        return {
          chapterNo,
          target,
          mode,
          updatedAt,
          status: interrupted ? 'failed' : status,
          ...(interrupted
            ? { errorMessage: STRUCTURED_PARSE_INTERRUPTED }
            : typeof errorMessage === 'string'
              ? { errorMessage }
              : {}),
        };
      }
    );
  }

  private async readChapterForHistory(projectId: string, chapterNo: number, userId?: string) {
    if (userId) this.checkAccess(projectId, userId, ['owner', 'editor']);
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    const normalized = this.requireDirectoryChapterNo(chapterNo);
    let chapter: ChapterRecord | undefined;
    if (usePostgresPersistence()) {
      const row = await this.prisma.chapter.findUnique({
        where: { projectId_chapterNo: { projectId, chapterNo: normalized } },
      });
      chapter = row ? mapStoredChapter(projectId, readPersistedChapterRow(row)) : undefined;
    } else {
      chapter = this.knowledgeStore
        .get(projectId)!
        .chapters.find((item) => item.chapterNo === normalized);
    }
    if (!chapter || isLegacyWorkbenchChapter(chapter)) throw new NotFoundException('章节不存在');
    return chapter;
  }

  async listChapterVersions(projectId: string, chapterNo: number, userId?: string) {
    const chapter = await this.readChapterForHistory(projectId, chapterNo, userId);
    return (chapter.savedVersions ?? []).map(({ id, title, source, createdAt }) => ({
      id,
      title,
      source,
      createdAt,
    }));
  }

  async getChapterVersion(
    projectId: string,
    chapterNo: number,
    versionId: string,
    userId?: string
  ) {
    const chapter = await this.readChapterForHistory(projectId, chapterNo, userId);
    const version = chapter.savedVersions?.find((item) => item.id === versionId);
    if (!version) throw new NotFoundException('版本不存在');
    return { ...version };
  }

  async restoreChapterVersion(
    projectId: string,
    chapterNo: number,
    versionId: string,
    expectedEditBasis: NonNullable<ChapterUpsertPayload['expectedEditBasis']>,
    userId?: string
  ) {
    if (!expectedEditBasis) throw new BadRequestException('缺少编辑基准');
    let chapter: ChapterRecord | undefined;
    if (expectedEditBasis.chapterId) {
      if (userId) this.checkAccess(projectId, userId, ['owner', 'editor']);
      chapter = await this.readChapterById(projectId, expectedEditBasis.chapterId);
      if (!chapter || isLegacyWorkbenchChapter(chapter)) throw chapterEditConflict(chapterNo);
    } else {
      chapter = await this.readChapterForHistory(projectId, chapterNo, userId);
    }
    const version = chapter.savedVersions?.find((item) => item.id === versionId);
    if (!version) throw new NotFoundException('版本不存在');
    return this.upsertChapter(
      projectId,
      {
        chapterNo,
        title: version.title,
        content: version.content,
        expectedEditBasis: { ...expectedEditBasis, chapterId: identifyChapter(projectId, chapter) },
      },
      userId,
      { historySource: 'restore' }
    );
  }

  async getProjectStats(projectId: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapterCharCounts = knowledge.chapters
      .filter((chapter) => !isLegacyWorkbenchChapter(chapter))
      .sort((a, b) => a.chapterNo - b.chapterNo)
      .map((chapter) => ({
        chapterNo: chapter.chapterNo,
        charCount: (chapter.content || '').length,
      }));
    const totalCharCount = chapterCharCounts.reduce((sum, item) => sum + item.charCount, 0);

    let generationTotal = 0;
    let generationCompleted = 0;
    let generationFailed = 0;
    let totalTokens: number | null = null;

    try {
      const { data } = await axios.get<{
        total?: number;
        completed?: number;
        failed?: number;
        totalTokens?: number;
      }>(`${this.getRagOrchestratorUrl()}/api/projects/${projectId}/generation-stats`, {
        timeout: 10000,
      });
      generationTotal = data.total ?? 0;
      generationCompleted = data.completed ?? 0;
      generationFailed = data.failed ?? 0;
    } catch {
      // RAG 编排不可用时仍返回章节字数统计
    }

    if (userId) {
      try {
        const usage = await this.getProjectTokenUsage(projectId, userId);
        const { input, output, attempts } = usage.total;
        totalTokens =
          attempts > 0 && input.tokens === undefined && output.tokens === undefined
            ? null
            : (input.tokens ?? 0) + (output.tokens ?? 0);
      } catch {
        /* Unknown usage must not be reported as zero. */
      }
    }

    return {
      totalCharCount,
      chapterCharCounts,
      totalTokens,
      generationTotal,
      generationCompleted,
      generationFailed,
    };
  }

  async updateOutline(projectId: string, payload: { outlineSummary: string }, userId?: string) {
    const postgres = usePostgresPersistence();
    let saved!: KnowledgeRecord;
    const commit = async () => {
      if (userId) this.checkAccess(projectId, userId, ['owner', 'editor']);
      this.getProjectOrThrow(projectId);
      if (typeof payload?.outlineSummary !== 'string') {
        throw new BadRequestException('outlineSummary 必须为字符串');
      }
      const outlineSummary = payload.outlineSummary.trim();
      this.ensureProjectState(projectId);
      const knowledge = this.knowledgeStore.get(projectId)!;
      if (postgres) {
        await updateProjectOutlineInPostgres(this.prisma, projectId, outlineSummary);
      } else {
        const snapshot = this.buildPersistedPayload();
        snapshot.knowledge[projectId]!.outlineSummary = outlineSummary;
        this.writeJsonMirror(snapshot);
      }
      knowledge.outlineSummary = outlineSummary;
      saved = knowledge;
    };
    try {
      if (postgres) await this.pgSyncQueue.enqueue(commit);
      else await commit();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      console.error('[persistence] 项目大纲未提交', error);
      throw new InternalServerErrorException('项目大纲未提交，请稍后重试');
    }
    return saved;
  }

  private readDirectoryBasis(projectId: string, userId?: string) {
    if (userId) this.checkAccess(projectId, userId, ['owner', 'editor']);
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    return this.projectChapterKnowledge(projectId, this.knowledgeStore.get(projectId)!);
  }

  private requireDirectoryChapterNo(raw: number) {
    const chapterNo = Number(raw);
    if (!Number.isInteger(chapterNo) || chapterNo <= 0 || chapterNo > 2_147_483_647) {
      throw new BadRequestException('chapterNo 必须为正整数');
    }
    return chapterNo;
  }

  private async commitChapterDirectory<T>(
    projectId: string,
    userId: string | undefined,
    expectedDirectoryVersion: string,
    prepare: (draft: ChapterDirectoryDraft) => ChapterDirectoryChange<T>
  ): Promise<T> {
    let result!: T;
    const postgres = usePostgresPersistence();
    const stage = (knowledge: KnowledgeRecord, graph: ProjectGraph) => {
      const projected = projectWorkbenchKnowledge(knowledge);
      if (getChapterDirectoryVersion(projectId, projected.chapters) !== expectedDirectoryVersion) {
        throw chapterDirectoryConflict();
      }
      const draft: ChapterDirectoryDraft = {
        ...structuredClone(graph),
        knowledge: structuredClone({
          ...knowledge,
          ...projected,
          chapters: projected.chapters.map((chapter) => ({
            ...chapter,
            chapterId: identifyChapter(projectId, chapter),
          })),
        }),
      };
      const change = prepare(draft);
      draft.knowledge.chapters.sort((left, right) => left.chapterNo - right.chapterNo);
      return {
        draft,
        change,
        personas: graphRecordChanges(graph.personas, draft.personas),
        events: graphRecordChanges(graph.relationEvents, draft.relationEvents),
      };
    };

    const commit = async () => {
      this.readDirectoryBasis(projectId, userId);
      const knowledge = this.knowledgeStore.get(projectId)!;
      const live: ProjectGraph = {
        personas: this.personasStore.get(projectId)!,
        relationEvents: this.relationEventsStore.get(projectId)!,
      };
      const prepared = postgres
        ? await this.prisma.$transaction(async (tx) => {
            const project = await lockProjectDerivedState(tx, projectId);
            if (!project) throw new NotFoundException('项目不存在');
            const rows = await tx.chapter.findMany({ where: { projectId } });
            const before = rows.map(readPersistedChapterRow);
            const storedDrafts = parseWorkbenchStructuredFromPg(project.workbenchStructuredJson);
            const freshKnowledge: KnowledgeRecord = {
              outlineSummary: project.outlineSummary,
              indexVersion: project.indexVersion,
              lastIndexedAt: project.lastIndexedAt,
              workbenchStructuredByChapter: storedDrafts,
              chapters: before.map((chapter) => mapStoredChapter(projectId, chapter)),
            };
            const candidate = stage(
              freshKnowledge,
              await loadProjectGraphFromPostgres(tx, projectId)
            );
            if (!candidate.change.changed) return candidate;
            const after = candidate.draft.knowledge;
            await persistChapterDirectoryChanges(
              tx,
              projectId,
              before,
              after.chapters.map(storeChapter),
              candidate.change.rewrittenChapterIds ?? new Set()
            );
            if (!isDeepStrictEqual(storedDrafts, after.workbenchStructuredByChapter)) {
              await tx.project.update({
                where: { id: projectId },
                data: {
                  workbenchStructuredJson:
                    serializeWorkbenchStructuredForPg(after.workbenchStructuredByChapter) ??
                    Prisma.JsonNull,
                },
              });
            }
            await persistProjectGraphChanges(tx, projectId, candidate.personas, candidate.events);
            after.chapters = (
              await tx.chapter.findMany({
                where: { projectId },
                orderBy: { chapterNo: 'asc' },
              })
            ).map((row) => mapStoredChapter(projectId, readPersistedChapterRow(row)));
            return candidate;
          }, WORKSPACE_PG_FULL_TX_OPTIONS)
        : stage(knowledge, live);
      if (prepared.change.changed) {
        const staged = prepared.draft.knowledge;
        if (!postgres) {
          const payload = this.buildPersistedPayload();
          payload.knowledge[projectId] = {
            ...payload.knowledge[projectId],
            chapters: staged.chapters.map(storeChapter),
            workbenchStructuredByChapter: staged.workbenchStructuredByChapter,
          };
          this.stageProjectGraphInJson(payload, projectId, prepared.draft);
          this.writeJsonMirror(payload);
        }
        knowledge.chapters = staged.chapters;
        knowledge.workbenchStructuredByChapter = staged.workbenchStructuredByChapter;
        this.publishGraphRecords(live.personas, prepared.personas);
        this.publishGraphRecords(live.relationEvents, prepared.events);
      }
      result = prepared.change.result;
    };
    try {
      if (postgres) await this.pgSyncQueue.enqueue(commit);
      else await commit();
    } catch (error) {
      if (error instanceof ChapterEditConflictError) throw chapterDirectoryConflict();
      if (error instanceof HttpException) throw error;
      console.error('[persistence] 章节目录未提交', error);
      throw new InternalServerErrorException('章节目录未提交，请稍后重试');
    }
    return result;
  }

  private remapChapterDirectory(
    draft: ChapterDirectoryDraft,
    moveChapter: (chapterNo: number) => number | null,
    moveDraft: (chapterNo: number) => number
  ) {
    const remapStructuredInfo = (info: ChapterStructuredInfoPersisted) => {
      if (!info.discussionEvidenceRefs?.length) return info;
      return {
        ...info,
        discussionEvidenceRefs: info.discussionEvidenceRefs.flatMap((ref) => {
          const chapterNo = moveChapter(ref.chapterNo);
          return chapterNo === null ? [] : [{ ...ref, chapterNo }];
        }),
      };
    };
    for (const chapter of draft.knowledge.chapters) {
      const next = moveChapter(chapter.chapterNo);
      if (next !== null) chapter.chapterNo = next;
      if (chapter.structuredInfo)
        chapter.structuredInfo = remapStructuredInfo(chapter.structuredInfo);
    }
    const drafts = draft.knowledge.workbenchStructuredByChapter;
    if (drafts) {
      const remapped: typeof drafts = {};
      const entries = Object.entries(drafts).map(([key, info]) => ({
        chapterNo: Number(key),
        info: remapStructuredInfo(info),
      }));
      // Preserve a draft at a deleted chapter's anchor without losing its successor.
      for (const { chapterNo, info } of entries.sort(
        (left, right) =>
          Number(moveChapter(right.chapterNo) !== null) -
          Number(moveChapter(left.chapterNo) !== null)
      )) {
        let target = moveDraft(chapterNo);
        while (remapped[target]) target += 1;
        remapped[target] = info;
      }
      draft.knowledge.workbenchStructuredByChapter = remapped;
    }
    for (const event of draft.relationEvents) {
      if (event.chapterNo !== null) event.chapterNo = moveChapter(event.chapterNo);
    }
    for (const persona of draft.personas) {
      persona.appearedChapterNos = [
        ...new Set(
          persona.appearedChapterNos.flatMap((chapterNo) => {
            const next = moveChapter(chapterNo);
            return next === null ? [] : [next];
          })
        ),
      ].sort((left, right) => left - right);
      persona.lastAppearedChapterNo = computeLastAppearedChapterNo(persona.appearedChapterNos);
      persona.chapterStates = persona.chapterStates
        ?.flatMap((state) => {
          const chapterNo = moveChapter(state.chapterNo);
          return chapterNo === null ? [] : [{ ...state, chapterNo }];
        })
        .sort((left, right) => left.chapterNo - right.chapterNo);
    }
  }

  async deleteChapter(
    projectId: string,
    chapterNo: number,
    userId?: string,
    basis?: ChapterDirectoryDeleteBasis
  ) {
    const observed = this.readDirectoryBasis(projectId, userId);
    const targetNo = this.requireDirectoryChapterNo(chapterNo);
    const observedTarget = observed.chapters.find((chapter) => chapter.chapterNo === targetNo);
    const expectedId = basis?.chapterId ?? observedTarget?.chapterId;
    const expectedUpdatedAt =
      basis?.expectedChapterUpdatedAt ?? observedTarget?.updatedAt.toISOString();
    return this.commitChapterDirectory(
      projectId,
      userId,
      basis?.expectedDirectoryVersion ?? observed.chapterDirectoryVersion,
      (draft) => {
        const target = draft.knowledge.chapters.find((chapter) => chapter.chapterNo === targetNo);
        if (!target && !expectedId) throw new NotFoundException('章节不存在');
        if (
          !target ||
          target.chapterId !== expectedId ||
          target.updatedAt.toISOString() !== expectedUpdatedAt
        ) {
          throw chapterDirectoryConflict();
        }
        draft.knowledge.chapters = draft.knowledge.chapters.filter((chapter) => chapter !== target);
        this.remapChapterDirectory(
          draft,
          (no) => (no === targetNo ? null : no > targetNo ? no - 1 : no),
          (no) => (no > targetNo ? no - 1 : no)
        );
        return { result: { id: targetNo }, changed: true };
      }
    );
  }

  async renumberChapters(projectId: string, userId?: string, expectedDirectoryVersion?: string) {
    const observed = this.readDirectoryBasis(projectId, userId);
    return this.commitChapterDirectory(
      projectId,
      userId,
      expectedDirectoryVersion ?? observed.chapterDirectoryVersion,
      (draft) => {
        const sorted = [...draft.knowledge.chapters].sort(
          (left, right) => left.chapterNo - right.chapterNo
        );
        const moves = new Map<number, number>();
        sorted.forEach((chapter, index) => {
          if (chapter.chapterNo !== index + 1) moves.set(chapter.chapterNo, index + 1);
        });
        const previousLast = sorted.at(-1)?.chapterNo ?? 0;
        if (moves.size)
          this.remapChapterDirectory(
            draft,
            (no) => moves.get(no) ?? no,
            (no) => moves.get(no) ?? (no > previousLast ? no - previousLast + sorted.length : no)
          );
        return { result: { renumberedCount: moves.size }, changed: moves.size > 0 };
      }
    );
  }

  /** 旧数据缺少依据版本时，只有来源或时间戳能确认摘要基于当前正文才可补齐。 */
  private canConfirmLegacySummary(chapter: {
    summary?: string;
    summarySource?: string;
    summaryUpdatedAt?: Date | string;
    updatedAt?: Date | string;
  }): boolean {
    if (!chapter.summary?.trim()) {
      return false;
    }
    if (chapter.summarySource === 'fallback') {
      return true;
    }
    const summaryAt = chapter.summaryUpdatedAt
      ? new Date(chapter.summaryUpdatedAt).getTime()
      : Number.NaN;
    const contentAt = chapter.updatedAt ? new Date(chapter.updatedAt).getTime() : Number.NaN;
    return Number.isFinite(summaryAt) && Number.isFinite(contentAt) && summaryAt >= contentAt;
  }

  async upsertChapter(
    projectId: string,
    payload: ChapterUpsertPayload,
    userId?: string,
    options?: ChapterUpsertOptions
  ) {
    const queue = (this.manualChapterQueue ??= createAsyncSerialQueue());
    let saved!: Awaited<ReturnType<ProjectsService['writeChapter']>>;
    await queue.enqueue(async () => {
      saved = await this.writeChapter(projectId, payload, userId, options);
    });
    return saved;
  }

  private async writeChapter(
    projectId: string,
    payload: ChapterUpsertPayload,
    userId?: string,
    options?: ChapterUpsertOptions
  ) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const chapterNo = this.requireDirectoryChapterNo(payload.chapterNo);

    const basis = payload.expectedEditBasis;
    if (basis !== undefined) {
      if (
        !basis ||
        typeof basis.title !== 'string' ||
        typeof basis.contentHash !== 'string' ||
        !/^[0-9a-f]{64}$/.test(basis.contentHash) ||
        (basis.chapterId !== undefined &&
          (typeof basis.chapterId !== 'string' || !basis.chapterId.trim()))
      ) {
        throw new BadRequestException('编辑基准必须包含标题和有效的正文哈希');
      }
    }
    const selected = basis?.chapterId
      ? await this.readChapterById(projectId, basis.chapterId)
      : await this.readCommittedChapterByNumber(projectId, chapterNo);
    const stored = selected && !isLegacyWorkbenchChapter(selected) ? selected : undefined;
    if (stored && options?.createOnly) throw chapterAlreadyExists(chapterNo);
    const previousHash = stored ? (stored.contentHash ?? hashChapterContent(stored.content)) : null;
    if (basis && (!stored || basis.title !== stored.title || basis.contentHash !== previousHash)) {
      throw chapterEditConflict(chapterNo);
    }
    const nextHash = hashChapterContent(payload.content);
    const title = payload.title.trim();
    const historySource = options?.historySource ?? 'save';
    const contentChanged = !stored || previousHash !== nextHash;
    const postWriteMode = options?.postWriteMode ?? 'defer';
    const targetChapter = await this.commitFormalChapter(
      projectId,
      chapterNo,
      formalChapterBasis(stored, true),
      (current, currentKnowledge, now) => {
        const targetNo = current?.chapterNo ?? chapterNo;
        const history = current
          ? captureChapterHistory(current, { title, content: payload.content }, historySource, now)
          : {
              chapterHistoryId: randomUUID(),
              savedVersions: [
                {
                  id: randomUUID(),
                  title,
                  content: payload.content,
                  source: historySource,
                  createdAt: now.toISOString(),
                },
              ],
            };
        if (current && !contentChanged) {
          // 仅在可确认旧摘要基于当前正文时补齐来源版本。
          const summaryContentVersion =
            !current.summaryContentVersion && this.canConfirmLegacySummary(current)
              ? nextHash
              : current.summaryContentVersion;
          return {
            chapter: {
              ...current,
              ...history,
              title,
              contentHash: nextHash,
              summaryContentVersion,
              updatedAt: now,
            },
          };
        }

        const summaryFields = resolveChapterSummaryOnContentWrite({
          content: payload.content,
          existing: current,
          now,
        });
        const workbenchDraft = findWorkbenchDraft(
          currentKnowledge.chapters,
          currentKnowledge.workbenchStructuredByChapter,
          targetNo
        );
        const chapter: ChapterRecord = {
          ...current,
          ...history,
          ...summaryFields,
          chapterId: current?.chapterId ?? selected?.chapterId ?? randomUUID(),
          chapterNo: targetNo,
          title,
          content: payload.content,
          contentHash: nextHash,
          ...(summaryFields.summarySource === 'fallback'
            ? { summaryContentVersion: nextHash }
            : {}),
          ...(workbenchDraft && !current?.structuredInfo ? { structuredInfo: workbenchDraft } : {}),
          updatedAt: now,
          isLocked: current?.isLocked ?? false,
        };
        return { chapter, legacyPersonaBasis: previousHash ?? undefined, workbenchDraft };
      },
      { createOnly: options?.createOnly }
    );

    if (!contentChanged) {
      return {
        ...publicChapter(targetChapter),
        contentChanged: false,
        pendingActions: [] as ChapterPendingAction[],
      };
    }

    void this.indexChapterSummaryVector(projectId, targetChapter).catch((error) => {
      console.error(
        `[indexChapterSummaryVector] project=${projectId} chapter=${chapterNo} failed:`,
        error
      );
    });

    const settings = this.settingsStore.get(projectId)!;
    const pendingActions = this.buildChapterPendingActions(settings);

    if (postWriteMode === 'auto') {
      await this.runChapterPostWriteActions(
        projectId,
        targetChapter.chapterNo,
        payload.content,
        targetChapter.title,
        {
          structuredInfo: settings.parseStructuredInfoOnSave !== false,
          persona: settings.updatePersonaOnSave !== false,
          relationEvents: settings.generateRelationEventsOnSave !== false,
        },
        userId,
        targetChapter.chapterId
      );
      return {
        ...publicChapter(targetChapter),
        contentChanged: true,
        pendingActions: [] as ChapterPendingAction[],
      };
    }

    return {
      ...publicChapter(targetChapter),
      contentChanged: true,
      pendingActions,
    };
  }

  private async commitFormalChapter(
    projectId: string,
    chapterNo: number,
    basis: FormalChapterBasis,
    prepare: (
      current: ChapterRecord | undefined,
      knowledge: KnowledgeRecord,
      updatedAt: Date
    ) => FormalChapterCandidate,
    options: {
      createOnly?: boolean;
      onPrepared?: (updatedAt: Date) => Promise<void>;
      onCommitted?: () => void;
    } = {}
  ): Promise<ChapterRecord> {
    const postgres = usePostgresPersistence();
    const currentState = () => {
      this.getProjectOrThrow(projectId);
      const knowledge = this.knowledgeStore.get(projectId)!;
      const stableId = basis.type === 'existing' ? basis.chapterId : undefined;
      const live = knowledge.chapters.find((entry) =>
        stableId ? identifyChapter(projectId, entry) === stableId : entry.chapterNo === chapterNo
      );
      const validate = (stored?: ChapterRecord) => {
        const placeholder = stored && isLegacyWorkbenchChapter(stored) ? stored : undefined;
        const chapter = placeholder ? undefined : stored;
        const matches =
          basis.type === 'absent'
            ? chapter === undefined
            : chapter?.title === basis.title &&
              chapter.content === basis.content &&
              (basis.chapterHistoryId === undefined ||
                chapter.chapterHistoryId === basis.chapterHistoryId) &&
              (basis.updatedAt === undefined ||
                chapter.updatedAt.getTime() === basis.updatedAt.getTime());
        if (!matches) throw new ChapterEditConflictError('Saved chapter basis changed');
        return { knowledge, chapter, placeholder, live };
      };
      return stableId && postgres
        ? this.readChapterById(projectId, stableId).then(validate)
        : validate(live);
    };

    const nextUpdatedAt = (chapter?: ChapterRecord) =>
      new Date(Math.max(Date.now(), chapter ? chapter.updatedAt.getTime() + 1 : 0));
    let preparedAt: Date | undefined;
    let saved!: ChapterRecord;
    const commit = async () => {
      const state = currentState();
      const {
        knowledge,
        chapter: current,
        placeholder,
        live,
      } = state instanceof Promise ? await state : state;
      const previous = live && { ...live };
      const { chapter, legacyPersonaBasis, workbenchDraft, incrementIndexVersion } = prepare(
        current,
        knowledge,
        preparedAt ?? nextUpdatedAt(current)
      );
      if (current) chapter.chapterNo = current.chapterNo;
      const targetNo = chapter.chapterNo;
      const stagedPersonas =
        !postgres && legacyPersonaBasis
          ? this.stageLegacyPersonaSnapshots(projectId, targetNo, legacyPersonaBasis)
          : undefined;
      await this.persistStateAndAwaitPgSync({
        type: 'chapter',
        projectId,
        chapterNo,
        formalBasis: basis,
        stagedChapter: chapter,
        ...(stagedPersonas?.size ? { stagedPersonas } : {}),
        legacyPersonaContentHash: legacyPersonaBasis,
        workbenchDraft,
        incrementIndexVersion,
        onDurable: (indexVersion) => {
          if (current && live && previous) {
            // A separately queued lock, summary, or structured-info edit can update the cache while
            // PostgreSQL is committing. Leave those edits in place for their own queued writes.
            if (live.isLocked !== previous.isLocked) chapter.isLocked = live.isLocked;
            if (live.structuredInfo !== previous.structuredInfo) {
              chapter.structuredInfo = live.structuredInfo;
            }
            if (
              live.summaryUpdatedAt !== previous.summaryUpdatedAt ||
              live.summary !== previous.summary ||
              live.summarySource !== previous.summarySource ||
              live.summaryContentVersion !== previous.summaryContentVersion
            ) {
              chapter.summary = live.summary;
              chapter.summarySource = live.summarySource;
              chapter.summaryUpdatedAt = live.summaryUpdatedAt;
              chapter.summaryContentVersion = live.summaryContentVersion;
              chapter.summaryInputFingerprint = live.summaryInputFingerprint;
              chapter.summaryIndexPending = live.summaryIndexPending;
              chapter.summaryIdentityPending = live.summaryIdentityPending;
            }
            Object.assign(live, chapter);
          } else {
            const index = placeholder ? knowledge.chapters.indexOf(placeholder) : -1;
            if (index >= 0) knowledge.chapters.splice(index, 1, chapter);
            else knowledge.chapters.push(chapter);
            knowledge.chapters.sort((a, b) => a.chapterNo - b.chapterNo);
          }
          if (
            workbenchDraft &&
            knowledge.workbenchStructuredByChapter?.[chapter.chapterNo] === workbenchDraft
          ) {
            delete knowledge.workbenchStructuredByChapter[chapter.chapterNo];
          }
          if (
            legacyPersonaBasis &&
            (stagedPersonas?.size || (postgres && previous?.chapterNo === chapter.chapterNo))
          ) {
            this.bindLegacyPersonaSnapshots(projectId, chapter.chapterNo, legacyPersonaBasis);
          }
          if (incrementIndexVersion) {
            knowledge.indexVersion = indexVersion ?? knowledge.indexVersion + 1;
          }
          saved = chapter;
          options.onCommitted?.();
        },
      });
    };

    try {
      if (options.onPrepared) {
        preparedAt = nextUpdatedAt((await currentState()).chapter);
        await options.onPrepared(preparedAt);
      }
      if (postgres) await this.pgSyncQueue.enqueue(commit);
      else await commit();
    } catch (error) {
      if (error instanceof ChapterEditConflictError) {
        throw options.createOnly ? chapterAlreadyExists(chapterNo) : chapterEditConflict(chapterNo);
      }
      throw error;
    }
    return saved;
  }

  /**
   * 下一章讨论：作者直接编辑章节摘要。
   * 版本用当前摘要内容指纹；晚到的 AI 结果或另一个入口的修改会触发冲突，不覆盖当前输入。
   */
  async updateChapterSummaryManual(
    projectId: string,
    chapterNo: number,
    payload: {
      summary?: string;
      plot?: string;
      characters?: string;
      openThreads?: string;
      expectedVersion?: string;
      expectedChapterUpdatedAt?: string;
    },
    userId?: string
  ) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    if (!payload.expectedVersion) {
      throw new BadRequestException({
        code: 1503,
        message: '缺少摘要版本，请重新打开摘要编辑器',
      });
    }
    const normalizedNo = Math.trunc(Number(chapterNo));
    if (!Number.isFinite(normalizedNo) || normalizedNo <= 0) {
      throw new BadRequestException('chapterNo 必须为正整数');
    }
    const hasFields =
      typeof payload.plot === 'string' &&
      typeof payload.characters === 'string' &&
      typeof payload.openThreads === 'string';
    const fields = hasFields
      ? {
          plot: String(payload.plot),
          characters: String(payload.characters),
          openThreads: String(payload.openThreads),
        }
      : parseChapterSummaryTemplate(payload.summary ?? '');
    if (!fields || !fields.plot.trim() || !fields.characters.trim() || !fields.openThreads.trim()) {
      throw new BadRequestException({
        code: 1503,
        message: '摘要必须使用「情节 / 人物 / 未收线」三行模板且各字段非空',
      });
    }
    const summary = formatChapterSummaryTemplate(fields);
    const chapter = await this.commitSummaryChange(projectId, normalizedNo, (current) => {
      if (!current) throw new NotFoundException(`未找到章节: ${normalizedNo}`);
      const currentVersion = chapterSummaryFingerprint(current.summary ?? '');
      const chapterChanged =
        Boolean(payload.expectedChapterUpdatedAt) &&
        payload.expectedChapterUpdatedAt !== current.updatedAt.toISOString();
      if (payload.expectedVersion !== currentVersion || chapterChanged) {
        throw new ConflictException({
          code: 1307,
          message: '摘要或章节已被其他操作更新，请重新核对后再保存',
          error: 'SUMMARY_VERSION_CONFLICT',
          expected: payload.expectedVersion,
          actual: currentVersion,
        });
      }
      const patch: ChapterSummaryPatch = {
        summary,
        summarySource: 'manual',
        summaryInputFingerprint: undefined,
        summaryIndexPending: true,
        summaryIdentityPending: false,
        summaryUpdatedAt: this.nextSummaryUpdatedAt(current),
        summaryContentVersion: discussionContentVersion(current),
      };
      return { result: { ...current, ...patch }, chapter: patch };
    });
    void this.finishSummaryIndex(projectId, chapter).catch((error) => {
      console.error(
        `[indexChapterSummaryVector] manual project=${projectId} chapter=${normalizedNo} failed:`,
        error
      );
    });
    return {
      chapterNo: normalizedNo,
      summary,
      summarySource: 'manual' as const,
      summaryVersion: chapterSummaryFingerprint(summary),
      reindexStarted: Boolean(summary.trim()),
    };
  }

  async readWorkbenchRagContext(projectId: string, userId: string) {
    this.checkAccess(projectId, userId);
    this.getProjectOrThrow(projectId);
    const { settings, personas, knowledge } = await this.readWorkbenchMaterials(projectId, userId);
    const docs = usePostgresPersistence()
      ? await this.documentsService.readProjectDocuments(projectId)
      : undefined;
    return this.buildOrchestratorContext(
      projectId,
      settings,
      personas,
      knowledge,
      [],
      userId,
      docs
    );
  }

  async prepareWorkbenchRagContext(
    projectId: string,
    userId: string,
    selectedEventIds?: string[],
    signal?: AbortSignal
  ): Promise<void> {
    this.checkAccess(projectId, userId, ['owner', 'editor']);
    this.getProjectOrThrow(projectId);
    signal?.throwIfAborted();
    const { settings, personas, knowledge, relationEvents } = await this.readWorkbenchMaterials(
      projectId,
      userId
    );
    await this.syncProjectContextToOrchestrator(
      projectId,
      settings,
      personas,
      knowledge,
      this.resolveSelectedRelationEvents(projectId, selectedEventIds, relationEvents),
      userId,
      signal
    );
  }

  private async readWorkbenchMaterials(projectId: string, userId: string) {
    this.ensureProjectState(projectId);
    if (usePostgresPersistence()) {
      const [settings, knowledge, graph] = await Promise.all([
        this.getCommittedSettings(projectId, userId),
        this.readChapterKnowledgeFromPostgres(projectId),
        loadProjectGraphFromPostgres(this.prisma, projectId),
      ]);
      return { settings, knowledge, ...graph };
    }
    return {
      settings: this.settingsStore.get(projectId)!,
      knowledge: this.knowledgeStore.get(projectId)!,
      personas: this.personasStore.get(projectId)!,
      relationEvents: this.relationEventsStore.get(projectId)!,
    };
  }

  async syncDiscussionDraftContext(
    projectId: string,
    userId: string,
    selectedEventIds?: string[]
  ): Promise<void> {
    await this.prepareWorkbenchRagContext(projectId, userId, selectedEventIds);
  }

  /** 读取采纳时写入的工作台讨论状态，供生成前统一复核。 */
  getWorkbenchDiscussionState(
    projectId: string,
    chapterNo: number,
    userId?: string
  ):
    | {
        narrativeSummary?: string;
        outlineDigest?: string;
        goal?: string;
        discussionEvidenceRefs?: unknown[];
      }
    | undefined {
    if (userId) {
      this.checkAccess(projectId, userId);
    }
    const knowledge = this.knowledgeStore.get(projectId);
    const draft =
      knowledge &&
      findWorkbenchDraft(knowledge.chapters, knowledge.workbenchStructuredByChapter, chapterNo);
    if (!draft) {
      return undefined;
    }
    const goal = draft.matchingText?.split('\n')[0]?.trim();
    return {
      ...(draft.narrativeSummary ? { narrativeSummary: draft.narrativeSummary } : {}),
      ...(draft.discussionOutlineDigest ? { outlineDigest: draft.discussionOutlineDigest } : {}),
      ...(goal ? { goal } : {}),
      ...(draft.discussionEvidenceRefs
        ? { discussionEvidenceRefs: draft.discussionEvidenceRefs }
        : {}),
    };
  }

  /** 采纳讨论大纲：只写工作台暂存状态，不创建正文、不改全书大纲。 */
  async adoptDiscussionOutline(
    projectId: string,
    chapterNo: number,
    payload: {
      outlineText: string;
      goal: string;
      evidenceRefs: Array<{
        chapterNo?: number;
        field?: string;
        kind?: string;
        fingerprint?: string;
        hits?: unknown[];
        contentVersion?: string;
        semantic?: boolean;
        outlineDigest?: string;
      }>;
      outlineDigest?: string;
      overwrite?: boolean;
    },
    userId?: string
  ): Promise<boolean | 'draft_conflict' | 'chapter_conflict'> {
    const keywords = payload.evidenceRefs
      .flatMap((ref) => (Array.isArray(ref.hits) ? ref.hits : []).map((hit) => String(hit)))
      .filter((hit) => hit.trim().length >= 2)
      .slice(0, 24);
    const draft: ChapterStructuredInfoPersisted = {
      matchingText: `${payload.goal}\n${payload.outlineText}`.trim().slice(0, 2000),
      keywords,
      narrativeSummary: payload.outlineText.slice(0, 1000),
      ...(typeof payload.outlineDigest === 'string'
        ? { discussionOutlineDigest: payload.outlineDigest }
        : {}),
      parseSource: 'workbench',
      parsedAt: new Date().toISOString(),
      discussionEvidenceRefs: payload.evidenceRefs
        .filter((ref) => Number.isFinite(ref.chapterNo) && typeof ref.fingerprint === 'string')
        .map((ref) => ({
          chapterNo: Number(ref.chapterNo),
          field: ref.field === 'characters' ? 'characters' : 'openThreads',
          kind: ref.kind === 'character' ? 'character' : 'open_thread',
          fingerprint: String(ref.fingerprint),
          hits: (ref.hits ?? []).map((hit) => String(hit)).slice(0, 4),
          ...(typeof ref.contentVersion === 'string' ? { contentVersion: ref.contentVersion } : {}),
          ...(ref.semantic ? { semantic: true } : {}),
          ...(typeof ref.outlineDigest === 'string' ? { outlineDigest: ref.outlineDigest } : {}),
        })),
    };
    const checkTarget = (
      chapters: Array<Parameters<typeof isLegacyWorkbenchChapter>[0]>,
      drafts?: Record<number, ChapterStructuredInfoPersisted>
    ): boolean | 'draft_conflict' | 'chapter_conflict' => {
      let lastChapterNo = 0;
      let legacyDraft: ChapterStructuredInfoPersisted | undefined;
      for (const chapter of chapters) {
        if (isLegacyWorkbenchChapter(chapter)) {
          if (chapter.chapterNo === chapterNo)
            legacyDraft = chapter.structuredInfo as ChapterStructuredInfoPersisted;
        } else {
          if (chapter.chapterNo === chapterNo) return 'chapter_conflict';
          lastChapterNo = Math.max(lastChapterNo, chapter.chapterNo);
        }
      }
      if (chapterNo !== lastChapterNo + 1) return false;
      const existing = drafts?.[chapterNo] ?? legacyDraft;
      const hasDraft =
        (typeof existing?.matchingText === 'string' && Boolean(existing.matchingText.trim())) ||
        (typeof existing?.narrativeSummary === 'string' &&
          Boolean(existing.narrativeSummary.trim()));
      return hasDraft && payload.overwrite !== true ? 'draft_conflict' : true;
    };
    const postgres = usePostgresPersistence();
    let result: boolean | 'draft_conflict' | 'chapter_conflict' = false;
    const commit = async () => {
      if (userId) this.checkAccess(projectId, userId, ['owner', 'editor']);
      this.getProjectOrThrow(projectId);
      this.ensureProjectState(projectId);
      const knowledge = this.knowledgeStore.get(projectId)!;
      if (postgres) {
        result = await this.prisma.$transaction(async (tx) => {
          const project = await lockProjectDerivedState(tx, projectId);
          if (!project) throw new NotFoundException(`未找到项目: ${projectId}`);
          const chapters = await tx.chapter.findMany({
            where: { projectId },
            select: {
              chapterNo: true,
              title: true,
              content: true,
              summary: true,
              isLocked: true,
              chapterHistoryId: true,
              savedVersions: true,
              structuredInfo: true,
            },
          });
          const status = checkTarget(
            chapters,
            parseWorkbenchStructuredFromPg(project.workbenchStructuredJson)
          );
          if (status === true)
            await writeWorkbenchDraftKeyInPostgres(tx, projectId, chapterNo, draft);
          return status;
        });
      } else {
        result = checkTarget(knowledge.chapters, knowledge.workbenchStructuredByChapter);
        if (result === true) {
          const snapshot = this.buildPersistedPayload();
          const stored = snapshot.knowledge[projectId]!;
          (stored.workbenchStructuredByChapter ??= {})[String(chapterNo)] = draft;
          this.writeJsonMirror(snapshot);
        }
      }
      if (result === true) (knowledge.workbenchStructuredByChapter ??= {})[chapterNo] = draft;
    };
    try {
      if (postgres) await this.pgSyncQueue.enqueue(commit);
      else await commit();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      console.error('[persistence] 讨论大纲采纳未提交', error);
      throw new InternalServerErrorException('讨论大纲未提交，请稍后重试');
    }
    return result;
  }

  /** AQ-396：只切换锁定标记；不改正文版本 updatedAt，不触发保存后处理 */
  async setChapterLock(projectId: string, chapterNo: number, isLocked: boolean, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const normalizedChapterNo = Number(chapterNo);
    if (!Number.isInteger(normalizedChapterNo) || normalizedChapterNo <= 0) {
      throw new BadRequestException('chapterNo 必须为正整数');
    }
    if (typeof isLocked !== 'boolean') {
      throw new BadRequestException('isLocked 必须为布尔值');
    }

    const knowledge = this.knowledgeStore.get(projectId)!;
    if (usePostgresPersistence()) {
      const observed = await this.readChapterForHistory(projectId, normalizedChapterNo, userId);
      const id = identifyChapter(projectId, observed);
      let result!: ChapterRecord;
      await this.pgSyncQueue.enqueue(async () => {
        result = await this.prisma.$transaction(async (tx) => {
          const changed = await tx.chapter.updateMany({
            where: { projectId, id },
            data: { isLocked },
          });
          if (changed.count !== 1) throw chapterEditConflict(normalizedChapterNo);
          const row = await tx.chapter.findUniqueOrThrow({ where: { id } });
          return mapStoredChapter(projectId, readPersistedChapterRow(row));
        });
        const cached = knowledge.chapters.find((item) => item.chapterId === id);
        if (cached) cached.isLocked = result.isLocked;
      });
      return publicChapter(result);
    }
    const chapter = knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!chapter) {
      throw new NotFoundException(`未找到第 ${normalizedChapterNo} 章`);
    }

    const previousLocked = chapter.isLocked;
    chapter.isLocked = isLocked;
    try {
      await this.persistStateAndAwaitPgSync({
        type: 'chapter',
        projectId,
        chapterNo: normalizedChapterNo,
      });
    } catch (error) {
      chapter.isLocked = previousLocked;
      throw error;
    }

    return publicChapter(chapter);
  }

  private buildChapterPendingActions(settings: ProjectSettings): ChapterPendingAction[] {
    const actions: ChapterPendingAction[] = [];
    if (settings.parseStructuredInfoOnSave !== false) {
      actions.push({
        type: 'structuredInfo',
        label: '解析本章结构化信息（检索匹配文本）',
        estimatedTokens: 600,
      });
    }
    if (settings.updatePersonaOnSave !== false) {
      actions.push({
        type: 'persona',
        label: '更新人物出场与状态',
        estimatedTokens: 800,
      });
    }
    if (settings.generateRelationEventsOnSave !== false) {
      actions.push({
        type: 'relationEvents',
        label: '生成本章关系事件',
        estimatedTokens: 1200,
      });
    }
    return actions;
  }

  private async runChapterPostWriteActions(
    projectId: string,
    chapterNo: number,
    content: string,
    title: string,
    selected: {
      persona: boolean;
      relationEvents: boolean;
      structuredInfo: boolean;
    },
    userId?: string,
    expectedChapterId?: string
  ) {
    if (selected.structuredInfo) {
      try {
        await this.parseChapterStructuredInfo(
          projectId,
          chapterNo,
          { mode: 'chapter' },
          userId,
          hashChapterContent(content),
          expectedChapterId
        );
      } catch {
        // 自动解析失败不影响章节保存
      }
    }
    if (selected.persona) {
      await this.syncPersonaGraphFromChapter(
        projectId,
        chapterNo,
        content,
        title,
        userId,
        expectedChapterId
      );
    }
    if (selected.relationEvents) {
      try {
        await this.generateChapterRelationEvents(
          projectId,
          chapterNo,
          userId,
          hashChapterContent(content),
          expectedChapterId
        );
      } catch {
        // 自动生成失败不影响章节保存
      }
    }
  }

  async executeChapterAfterSave(
    projectId: string,
    chapterNo: number,
    payload: {
      actions: Array<'persona' | 'relationEvents' | 'structuredInfo'>;
      expectedContentHash?: string;
      expectedChapterId?: string;
    },
    userId?: string,
    onProgress?: (event: { event: string; action: string; status: string }) => void
  ) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const knowledge = this.knowledgeStore.get(projectId)!;
    const currentChapter = () =>
      payload.expectedChapterId
        ? this.readChapterById(projectId, payload.expectedChapterId)
        : Promise.resolve(knowledge.chapters.find((ch) => ch.chapterNo === chapterNo));
    const chapter = await currentChapter();
    if (payload.expectedChapterId && chapter?.chapterNo !== chapterNo)
      throw chapterEditConflict(chapterNo);
    if (!chapter) throw new NotFoundException(`未找到章节: ${chapterNo}`);
    const { content: sourceContent, title: sourceTitle } = chapter;
    const sourceContentHash = hashChapterContent(sourceContent);

    const assertExpectedVersion = async () => {
      const current = await currentChapter();
      if (
        (payload.expectedChapterId &&
          (current?.chapterNo !== chapterNo || current.content !== sourceContent)) ||
        (payload.expectedContentHash !== undefined &&
          (!current || hashChapterContent(current.content) !== payload.expectedContentHash))
      ) {
        throw chapterEditConflict(chapterNo);
      }
    };
    await assertExpectedVersion();

    const selected = {
      structuredInfo: payload.actions.includes('structuredInfo'),
      persona: payload.actions.includes('persona'),
      relationEvents: payload.actions.includes('relationEvents'),
    };

    let allCompleted = true;

    if (selected.structuredInfo) {
      await assertExpectedVersion();
      onProgress?.({ event: 'progress', action: 'structuredInfo', status: 'started' });
      try {
        await this.parseChapterStructuredInfo(
          projectId,
          chapterNo,
          { mode: 'chapter' },
          userId,
          sourceContentHash,
          payload.expectedChapterId
        );
        onProgress?.({ event: 'progress', action: 'structuredInfo', status: 'completed' });
      } catch {
        allCompleted = false;
        onProgress?.({ event: 'progress', action: 'structuredInfo', status: 'failed' });
      }
    }

    if (selected.persona) {
      await assertExpectedVersion();
      onProgress?.({ event: 'progress', action: 'persona', status: 'started' });
      try {
        const { stateUpdated, stateFailed } = await this.syncPersonaGraphFromChapter(
          projectId,
          chapterNo,
          sourceContent,
          sourceTitle,
          userId,
          payload.expectedChapterId
        );
        if (stateFailed) {
          allCompleted = false;
        }
        onProgress?.({
          event: 'progress',
          action: 'persona',
          status: stateFailed ? 'failed' : stateUpdated ? 'completed' : 'skipped',
        });
      } catch {
        allCompleted = false;
        onProgress?.({ event: 'progress', action: 'persona', status: 'failed' });
      }
    }

    if (selected.relationEvents) {
      await assertExpectedVersion();
      onProgress?.({ event: 'progress', action: 'relationEvents', status: 'started' });
      try {
        await this.generateChapterRelationEvents(
          projectId,
          chapterNo,
          userId,
          sourceContentHash,
          payload.expectedChapterId
        );
        onProgress?.({ event: 'progress', action: 'relationEvents', status: 'completed' });
      } catch {
        allCompleted = false;
        onProgress?.({ event: 'progress', action: 'relationEvents', status: 'failed' });
      }
    }

    return { chapterNo, completed: allCompleted };
  }

  private buildDirectoryChapter(
    entry: { chapterNo: number; title: string; content: string },
    source: 'insert' | 'import',
    prior?: ChapterRecord
  ): ChapterRecord {
    const { chapterNo, content } = entry;
    const title = entry.title.trim();
    const now = new Date(Math.max(Date.now(), prior ? prior.updatedAt.getTime() + 1 : 0));
    const contentHash = hashChapterContent(content);
    const summary = resolveChapterSummaryOnContentWrite({ content, existing: prior, now });
    const history = prior
      ? captureChapterHistory(prior, { title, content }, source, now)
      : {
          chapterHistoryId: randomUUID(),
          savedVersions: [
            { id: randomUUID(), title, content, source, createdAt: now.toISOString() },
          ],
        };
    return {
      ...prior,
      ...history,
      ...summary,
      ...(summary.summarySource === 'fallback' ? { summaryContentVersion: contentHash } : {}),
      chapterId: prior?.chapterId ?? randomUUID(),
      chapterNo,
      title,
      content,
      contentHash,
      updatedAt: now,
      isLocked: prior?.isLocked ?? false,
    };
  }

  async insertChapter(
    projectId: string,
    payload: {
      chapterNo: number;
      title: string;
      content: string;
      expectedDirectoryVersion?: string;
    },
    userId?: string
  ) {
    const observed = this.readDirectoryBasis(projectId, userId);
    const chapterNo = this.requireDirectoryChapterNo(payload.chapterNo);
    const chapter = await this.commitChapterDirectory(
      projectId,
      userId,
      payload.expectedDirectoryVersion ?? observed.chapterDirectoryVersion,
      (draft) => {
        const shift = (no: number) =>
          no >= chapterNo ? this.requireDirectoryChapterNo(no + 1) : no;
        this.remapChapterDirectory(draft, shift, shift);
        const result = this.buildDirectoryChapter({ ...payload, chapterNo }, 'insert');
        draft.knowledge.chapters.push(result);
        return { result, changed: true };
      }
    );
    const settings = this.settingsStore.get(projectId)!;
    return {
      ...publicChapter(chapter),
      contentChanged: true,
      pendingActions: this.buildChapterPendingActions(settings),
    };
  }

  async importChapterPreview(projectId: string, content: string, userId?: string) {
    const observed = this.readDirectoryBasis(projectId, userId);
    if (!content || content.trim().length === 0) {
      throw new BadRequestException({ code: 1319, msg: '导入内容不能为空' });
    }
    let preview: ReturnType<typeof previewChapterImport>;
    try {
      preview = previewChapterImport(content);
    } catch (error: unknown) {
      const err = error as { code?: number; message?: string };
      if (err.code === 1317) {
        throw new HttpException({ code: 1317, msg: '导入内容过大，请控制在 5MB 以内' }, 413);
      }
      throw new BadRequestException({
        code: err.code || 1319,
        msg: err.message || '导入内容解析失败',
      });
    }
    const knowledge = usePostgresPersistence()
      ? this.projectChapterKnowledge(
          projectId,
          await this.readChapterKnowledgeFromPostgres(projectId)
        )
      : observed;
    const targets = new Set(preview.chapters.map(({ chapterNo }) => chapterNo));
    return {
      ...preview,
      chapterDirectoryVersion: knowledge.chapterDirectoryVersion,
      existingChapterVersions: knowledge.chapters
        .filter(({ chapterNo }) => targets.has(chapterNo))
        .map(({ chapterNo, chapterId, updatedAt }) => ({
          chapterNo,
          chapterId,
          updatedAt: updatedAt.toISOString(),
        })),
    };
  }

  async importChapterConfirm(
    projectId: string,
    content: string,
    userId?: string,
    options?: {
      chapterNos?: number[];
      autoExtractRelationEvents?: boolean;
      expectedDirectoryVersion?: string;
      expectedChapterVersions?: ChapterDirectoryVersionedEntry[];
    }
  ) {
    const observed = this.readDirectoryBasis(projectId, userId);
    if (!content || content.trim().length === 0) {
      throw new BadRequestException({ code: 1319, msg: '导入内容不能为空' });
    }

    let chapters = parseNovelContent(content);
    if (options?.chapterNos?.length) {
      const allowed = new Set(
        options.chapterNos.filter((no) => Number.isFinite(no) && no > 0).map((no) => Math.floor(no))
      );
      chapters = chapters.filter((chapter) => allowed.has(chapter.chapterNo));
    }
    if (!chapters.length) {
      throw new BadRequestException({ code: 1318, msg: '导入内容中未识别到有效章节' });
    }
    const targets = new Map(
      chapters.map((chapter) => [this.requireDirectoryChapterNo(chapter.chapterNo), chapter])
    );
    const supplied = options?.expectedChapterVersions;
    if (
      supplied !== undefined &&
      (!Array.isArray(supplied) ||
        supplied.some(
          (basis) =>
            !basis ||
            !Number.isInteger(basis.chapterNo) ||
            typeof basis.chapterId !== 'string' ||
            !basis.chapterId ||
            typeof basis.updatedAt !== 'string' ||
            !Number.isFinite(Date.parse(basis.updatedAt))
        ))
    ) {
      throw new BadRequestException('导入章节版本无效');
    }
    const expected = new Map(
      (
        supplied ??
        observed.chapters
          .filter(({ chapterNo }) => targets.has(chapterNo))
          .map(({ chapterNo, chapterId, updatedAt }) => ({
            chapterNo,
            chapterId,
            updatedAt: updatedAt.toISOString(),
          }))
      ).map((chapter) => [chapter.chapterNo, chapter])
    );
    const imported = await this.commitChapterDirectory(
      projectId,
      userId,
      options?.expectedDirectoryVersion ?? observed.chapterDirectoryVersion,
      (draft) => {
        const existing = new Map(
          draft.knowledge.chapters.map((chapter) => [chapter.chapterNo, chapter])
        );
        const rewrittenChapterIds = new Set<string>();
        const result: ChapterRecord[] = [];
        for (const [chapterNo, entry] of targets) {
          const prior = existing.get(chapterNo);
          const basis = expected.get(chapterNo);
          if (
            Boolean(prior) !== Boolean(basis) ||
            (prior &&
              basis &&
              (prior.chapterId !== basis.chapterId ||
                prior.updatedAt.toISOString() !== basis.updatedAt))
          ) {
            throw chapterDirectoryConflict();
          }
          const chapter = this.buildDirectoryChapter(entry, 'import', prior);
          const drafts = draft.knowledge.workbenchStructuredByChapter;
          if (!prior && drafts?.[chapterNo]) {
            chapter.structuredInfo = drafts[chapterNo];
            delete drafts[chapterNo];
          }
          if (prior) {
            rewrittenChapterIds.add(identifyChapter(projectId, prior));
            const previousHash = prior.contentHash ?? hashChapterContent(prior.content);
            if (previousHash !== chapter.contentHash) {
              for (const persona of draft.personas) {
                persona.chapterStates = persona.chapterStates?.map((state) =>
                  state.chapterNo === chapterNo && !state.sourceContentHash
                    ? { ...state, sourceContentHash: previousHash }
                    : state
                );
              }
            }
          }
          updateAppearancesForChapter(draft.personas, chapterNo, chapter.content);
          existing.set(chapterNo, chapter);
          result.push(chapter);
        }
        draft.knowledge.chapters = [...existing.values()];
        return { result, changed: true, rewrittenChapterIds };
      }
    );
    const personaBootstrap = await this.bootstrapPersonasAfterImport(projectId, imported, {
      autoExtractRelationEvents: options?.autoExtractRelationEvents ?? true,
      userId,
    });
    return {
      importedCount: imported.length,
      chapters: imported.map(publicChapter),
      personaBootstrap,
    };
  }

  async parseChapterStructuredInfo(
    projectId: string,
    chapterNo: number,
    body: StructuredParseInput,
    userId?: string,
    expectedContentHash?: string,
    expectedChapterId?: string
  ) {
    if (userId) this.checkAccess(projectId, userId, ['owner', 'editor']);
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    if (!Number.isSafeInteger(chapterNo) || chapterNo <= 0 || chapterNo > 2_147_483_647) {
      throw new BadRequestException('chapterNo 必须为正整数');
    }
    if (body?.mode !== 'chapter' && body?.mode !== 'workbench') {
      throw new BadRequestException('mode 必须为 workbench 或 chapter');
    }

    const mode = body.mode;
    const authorText =
      mode === 'workbench'
        ? [
            typeof body.goal === 'string' ? body.goal.trim() : '',
            typeof body.pov === 'string' ? body.pov.trim() : '',
            ...(Array.isArray(body.mustInclude) ? body.mustInclude.map(String) : []),
            ...(Array.isArray(body.avoid)
              ? body.avoid.map((value) => '避免:' + String(value).trim())
              : []),
          ]
            .filter(Boolean)
            .join('\n')
        : '';
    const prepare = (state: StructuredParseState) => {
      if (mode === 'chapter' && !state.chapter) {
        throw new NotFoundException('未找到第 ' + chapterNo + ' 章');
      }
      const savedText = state.chapter?.content ?? '';
      if (
        (expectedContentHash !== undefined &&
          hashChapterContent(savedText) !== expectedContentHash) ||
        (expectedChapterId &&
          (!state.chapter || identifyChapter(projectId, state.chapter) !== expectedChapterId))
      ) {
        throw chapterEditConflict(chapterNo);
      }
      const sourceText = mode === 'chapter' ? savedText : authorText;
      if (!sourceText.trim()) {
        throw new BadRequestException(
          '解析源文本为空：请先填写本章目标（工作台）或章节正文（章节模块）。'
        );
      }
      const now = Date.now();
      const attempt: StructuredParseAttempt = {
        attemptId: randomUUID(),
        chapterNo,
        target: state.chapter ? 'chapter' : 'workbench',
        mode,
        status: 'processing',
        updatedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + STRUCTURED_PARSE_LEASE_MS).toISOString(),
      };
      return { attempt, sourceText, before: structuredClone(state) };
    };

    const postgres = usePostgresPersistence();
    const { attempt, sourceText, before } = postgres
      ? await this.runStructuredPgWrite(projectId, chapterNo, userId, async (tx, state) => {
          const admitted = prepare(state);
          await startStructuredParseAttempt(tx, projectId, admitted.attempt);
          return admitted;
        })
      : (() => {
          const admitted = prepare(this.readStructuredState(projectId, chapterNo));
          this.writeStructuredJson(projectId, admitted.attempt);
          this.activeStructuredParseAttempts.add(admitted.attempt.attemptId);
          return admitted;
        })();

    try {
      const extracted = await this.extractStructuredParseResult(projectId, mode, sourceText);
      const completed = {
        ...attempt,
        status: 'completed' as const,
        updatedAt: new Date().toISOString(),
      };
      const finalize = (current: StructuredParseState) => {
        if (
          Boolean(current.chapter) !== Boolean(before.chapter) ||
          current.chapter?.chapterId !== before.chapter?.chapterId ||
          current.chapter?.chapterHistoryId !== before.chapter?.chapterHistoryId ||
          current.chapter?.content !== before.chapter?.content ||
          !isDeepStrictEqual(
            current.chapter ? current.chapter.structuredInfo : current.draft,
            before.chapter ? before.chapter.structuredInfo : before.draft
          )
        ) {
          throw chapterEditConflict(chapterNo);
        }

        const preserved =
          !current.chapter && hasDiscussionDraft(current.draft) ? current.draft : undefined;
        const structuredInfo: ChapterStructuredInfoPersisted = preserved
          ? {
              ...extracted,
              narrativeSummary: preserved.narrativeSummary ?? extracted.narrativeSummary,
              discussionOutlineDigest: preserved.discussionOutlineDigest,
              discussionEvidenceRefs: preserved.discussionEvidenceRefs,
            }
          : extracted;
        const consumeDraft = Boolean(
          current.chapter &&
          current.draft &&
          !hasDiscussionDraft(current.draft) &&
          isDeepStrictEqual(current.draft, before.draft)
        );
        const chapter = current.chapter
          ? {
              chapterNo,
              chapterId: current.chapter.chapterId,
              title: current.chapter.title,
              content: current.chapter.content,
              contentHash: hashChapterContent(current.chapter.content),
              summary: current.chapter.summary,
              summarySource: current.chapter.summarySource ?? undefined,
              summaryUpdatedAt: current.chapter.summaryUpdatedAt ?? undefined,
              updatedAt: current.chapter.updatedAt,
              isLocked: current.chapter.isLocked,
              structuredInfo,
            }
          : {
              chapterNo,
              title: '第' + chapterNo + '章',
              content: '',
              summary: '',
              updatedAt: completed.updatedAt,
            };
        return { chapter, structuredInfo, consumeDraft };
      };

      let result: ReturnType<typeof finalize>;
      if (postgres) {
        result = await this.runStructuredPgWrite(
          projectId,
          chapterNo,
          userId,
          async (tx, state) => {
            const staged = finalize(state);
            if (!(await finishStructuredParseAttempt(tx, projectId, completed))) {
              throw chapterEditConflict(chapterNo);
            }
            await this.writeStructuredPgResult(tx, projectId, completed, staged);
            return staged;
          },
          (saved) => this.publishStructuredResult(projectId, completed, saved, before.draft)
        );
      } else {
        if (userId) this.checkAccess(projectId, userId, ['owner', 'editor']);
        this.getProjectOrThrow(projectId);
        if (!this.isCurrentStructuredJsonAttempt(projectId, attempt)) {
          throw chapterEditConflict(chapterNo);
        }
        result = finalize(this.readStructuredState(projectId, chapterNo));
        this.writeStructuredJson(projectId, completed, result);
        this.publishStructuredResult(projectId, completed, result, before.draft);
      }
      return { chapter: result.chapter, structuredInfo: result.structuredInfo };
    } catch (error) {
      await this.failStructuredParse(projectId, attempt, error, postgres);
      throw error;
    } finally {
      if (!postgres) this.activeStructuredParseAttempts.delete(attempt.attemptId);
    }
  }

  private readStructuredState(projectId: string, chapterNo: number): StructuredParseState {
    const knowledge = this.knowledgeStore.get(projectId)!;
    return structuredParseState(
      knowledge.chapters.find((chapter) => chapter.chapterNo === chapterNo),
      knowledge.workbenchStructuredByChapter?.[chapterNo]
    );
  }

  private async runStructuredPgWrite<T>(
    projectId: string,
    chapterNo: number,
    userId: string | undefined,
    operation: (tx: Prisma.TransactionClient, state: StructuredParseState) => Promise<T>,
    publish?: (result: T) => void
  ): Promise<T> {
    let result!: T;
    try {
      await this.pgSyncQueue.enqueue(async () => {
        if (userId) this.checkAccess(projectId, userId, ['owner', 'editor']);
        result = await this.prisma.$transaction(async (tx) => {
          const project = await lockProjectDerivedState(tx, projectId);
          if (!project) throw new NotFoundException('未找到项目');
          const saved = await readLockedDerivedChapter(tx, projectId, chapterNo);
          const chapter = saved
            ? {
                ...saved,
                chapterId: saved.id,
                structuredInfo: structuredData(saved.structuredInfo),
              }
            : undefined;
          const drafts = parseWorkbenchStructuredFromPg(project.workbenchStructuredJson);
          return operation(tx, structuredParseState(chapter, drafts?.[String(chapterNo)]));
        });
        publish?.(result);
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      console.error('[persistence] 结构化解析未提交', error);
      throw new InternalServerErrorException('结构化解析未提交，请稍后重试');
    }
    return result;
  }

  private isCurrentStructuredJsonAttempt(
    projectId: string,
    attempt: StructuredParseAttempt
  ): boolean {
    return Boolean(
      this.structuredParseTasksStore
        .get(projectId)
        ?.some((row) => row.attemptId === attempt.attemptId && row.status === 'processing')
    );
  }

  private writeStructuredJson(
    projectId: string,
    attempt: StructuredParseAttempt,
    result?: { structuredInfo: ChapterStructuredInfoPersisted; consumeDraft: boolean }
  ): void {
    const tasks = this.structuredParseTasksStore.get(projectId) ?? [];
    const next = [
      ...tasks.filter(
        (row) => row.chapterNo !== attempt.chapterNo || row.target !== attempt.target
      ),
      attempt,
    ];
    const payload = this.buildPersistedPayload();
    (payload.structuredParseTasks ??= {})[projectId] = next;
    if (result) {
      const knowledge = payload.knowledge[projectId]!;
      const chapter = knowledge.chapters.find((item) => item.chapterNo === attempt.chapterNo);
      const drafts = (knowledge.workbenchStructuredByChapter ??= {});
      if (attempt.target === 'chapter') {
        chapter!.structuredInfo = result.structuredInfo;
        if (result.consumeDraft) delete drafts[attempt.chapterNo];
      } else {
        if (chapter && isLegacyWorkbenchChapter(chapter)) {
          knowledge.chapters = knowledge.chapters.filter((item) => item !== chapter);
        }
        drafts[attempt.chapterNo] = result.structuredInfo;
      }
    }
    try {
      this.writeJsonMirror(payload);
    } catch (error) {
      console.error('[persistence] 结构化解析未提交', error);
      throw new InternalServerErrorException('结构化解析未提交，请稍后重试');
    }
    this.structuredParseTasksStore.set(projectId, next);
  }

  private async writeStructuredPgResult(
    tx: Prisma.TransactionClient,
    projectId: string,
    attempt: StructuredParseAttempt,
    result: { structuredInfo: ChapterStructuredInfoPersisted; consumeDraft: boolean }
  ): Promise<void> {
    const key = String(attempt.chapterNo);
    if (attempt.target === 'chapter') {
      await tx.chapter.update({
        where: { projectId_chapterNo: { projectId, chapterNo: attempt.chapterNo } },
        data: { structuredInfo: result.structuredInfo as unknown as Prisma.InputJsonValue },
      });
      if (result.consumeDraft) {
        await tx.$executeRaw`
          UPDATE projects SET workbench_structured_json = workbench_structured_json - ${key}::text
          WHERE id = ${projectId}
        `;
      }
    } else {
      await tx.$executeRaw`
        UPDATE projects SET workbench_structured_json = jsonb_set(
          CASE WHEN jsonb_typeof(workbench_structured_json) = 'object'
            THEN workbench_structured_json ELSE '{}'::jsonb END,
          ARRAY[${key}::text], ${JSON.stringify(result.structuredInfo)}::jsonb, true
        )
        WHERE id = ${projectId}
      `;
    }
  }

  private publishStructuredResult(
    projectId: string,
    attempt: StructuredParseAttempt,
    result: {
      chapter: { content: string; chapterId?: string };
      structuredInfo: ChapterStructuredInfoPersisted;
      consumeDraft: boolean;
    },
    previousDraft?: ChapterStructuredInfoPersisted
  ): void {
    const knowledge = this.knowledgeStore.get(projectId);
    if (!knowledge) return;
    const drafts = this.ensureWorkbenchStructuredDrafts(knowledge);
    const chapter = knowledge.chapters.find((item) => item.chapterNo === attempt.chapterNo);
    if (attempt.target === 'chapter') {
      if (
        chapter?.content === result.chapter.content &&
        (!result.chapter.chapterId ||
          identifyChapter(projectId, chapter) === result.chapter.chapterId)
      )
        chapter.structuredInfo = result.structuredInfo;
      if (result.consumeDraft && isDeepStrictEqual(drafts[attempt.chapterNo], previousDraft)) {
        delete drafts[attempt.chapterNo];
      }
    } else {
      if (chapter) {
        if (!isLegacyWorkbenchChapter(chapter)) return;
        knowledge.chapters = knowledge.chapters.filter((item) => item !== chapter);
      }
      drafts[attempt.chapterNo] = result.structuredInfo;
    }
  }

  private async failStructuredParse(
    projectId: string,
    attempt: StructuredParseAttempt,
    error: unknown,
    postgres: boolean
  ): Promise<void> {
    const failed: StructuredParseAttempt = {
      ...attempt,
      status: 'failed',
      updatedAt: new Date().toISOString(),
      errorMessage:
        error instanceof ConflictException
          ? '解析期间章节或工作台资料已更新，请重试'
          : error instanceof BadGatewayException
            ? '结构化信息解析失败，请重试'
            : '结构化解析未提交，请重试',
    };
    try {
      if (postgres) await finishStructuredParseAttempt(this.prisma, projectId, failed);
      else if (
        this.knowledgeStore.has(projectId) &&
        this.isCurrentStructuredJsonAttempt(projectId, attempt)
      ) {
        this.writeStructuredJson(projectId, failed);
      }
    } catch (failure) {
      console.error('[persistence] 结构化解析失败状态未提交', failure);
    }
  }

  private async extractStructuredParseResult(
    projectId: string,
    mode: StructuredParseInput['mode'],
    sourceText: string
  ): Promise<ChapterStructuredInfoPersisted> {
    const knowledgeDocs = this.documentsService.findAll(projectId);
    let data;
    try {
      ({ data } = await axios.post(
        this.getRagOrchestratorUrl() + '/api/parse/structured-info',
        {
          mode,
          ...this.afterSaveUsage('structured-info'),
          sourceText: sourceText.slice(0, 50000),
        },
        { timeout: 120000 }
      ));
    } catch (error) {
      const message = await resolveUpstreamFailureMessage(error, '结构化信息解析失败');
      throw new BadGatewayException(message);
    }

    let matchingText =
      typeof data?.matchingText === 'string' ? data.matchingText.trim().slice(0, 2000) : '';
    const rawKeywords: unknown[] = Array.isArray(data?.keywords) ? data.keywords : [];
    const aiKeywords = rawKeywords
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((item) => Boolean(item))
      .slice(0, 40);

    let keywords = [...new Set(aiKeywords)];
    let supplements: string[] | undefined;
    if (isPersonaKeywordSupplementEnabled()) {
      const personaCards = knowledgeDocs
        .filter((doc) => doc.docType === 'persona_card')
        .map((doc) => ({ id: doc.id, title: doc.title, docType: doc.docType }));
      const supplement = supplementPersonaKeywordsFromSource(sourceText, personaCards, aiKeywords);
      keywords = supplement.mergedKeywords;
      supplements = supplement.supplementedKeywords;
    }
    if (!matchingText && keywords.length > 0) matchingText = keywords.join(' ').slice(0, 2000);
    if (!matchingText) matchingText = sourceText.replace(/\s+/g, ' ').trim().slice(0, 400);

    return {
      matchingText,
      keywords,
      ...(supplements?.length ? { personaKeywordSupplements: supplements } : {}),
      narrativeSummary:
        typeof data?.narrativeSummary === 'string'
          ? data.narrativeSummary.trim() || undefined
          : undefined,
      parseSource: mode,
      parsedAt: new Date().toISOString(),
    };
  }

  async createSingleChapterSummaryJob(
    projectId: string,
    chapterNo: number,
    userId?: string,
    options?: {
      confirmReplace?: boolean;
      expectedVersion?: string;
      expectedChapterUpdatedAt?: string;
    }
  ) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const normalizedChapterNo = this.requireDirectoryChapterNo(chapterNo);
    const chapter = await this.readCommittedChapterByNumber(projectId, normalizedChapterNo);
    if (!chapter) {
      throw new NotFoundException(`未找到章节: ${normalizedChapterNo}`);
    }

    if (!chapter.content.trim()) {
      throw new BadRequestException('章节正文为空，无法生成摘要');
    }

    const job = await this.createSummaryJobRecord(
      projectId,
      'single',
      [normalizedChapterNo],
      normalizedChapterNo
    );
    return this.runSummaryJob(projectId, job, [chapter], options);
  }

  async createBatchChapterSummaryJob(
    projectId: string,
    payload: { chapterNos?: number[] } = {},
    userId?: string
  ) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const knowledge = usePostgresPersistence()
      ? await this.readChapterKnowledgeFromPostgres(projectId)
      : this.knowledgeStore.get(projectId)!;
    const requestedChapterNos = Array.isArray(payload.chapterNos)
      ? payload.chapterNos
          .map((item) => Number(item))
          .filter((item) => Number.isFinite(item) && item > 0)
      : knowledge.chapters.map((item) => item.chapterNo);

    if (requestedChapterNos.length === 0) {
      throw new BadRequestException('没有可生成摘要的章节');
    }

    const chapters = requestedChapterNos
      .map((chapterNo) => knowledge.chapters.find((item) => item.chapterNo === chapterNo))
      .filter((chapter): chapter is ChapterRecord => Boolean(chapter));

    if (chapters.length === 0) {
      throw new NotFoundException('未找到可生成摘要的章节');
    }

    const job = await this.createSummaryJobRecord(
      projectId,
      'batch',
      chapters.map((chapter) => chapter.chapterNo),
      null
    );
    return this.runSummaryJob(projectId, job, chapters);
  }

  async getSummaryJob(projectId: string, jobId: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const job = usePostgresPersistence()
      ? await this.readSummaryJobFromPostgres(projectId, jobId)
      : this.summarizeJobsStore.get(projectId)!.find((item) => item.id === jobId);
    if (!job) {
      throw new NotFoundException(`未找到摘要任务: ${jobId}`);
    }
    return job;
  }

  private async readSummaryJobFromPostgres(projectId: string, jobId?: string) {
    const row = await this.prisma.summaryJob.findFirst({
      where: { projectId, ...(jobId === undefined ? {} : { id: jobId }) },
      orderBy: { createdAt: 'desc' },
    });
    if (!row) return null;
    const job = restoreSummaryJob(readSummaryJobRow(row));
    if (job.status === 'processing') {
      const [expired] = await failExpiredSummaryJobs(this.prisma, SUMMARY_INTERRUPTED_MESSAGE, {
        projectId,
        jobId: job.id,
      });
      if (expired) {
        job.status = 'failed';
        job.errorMessage = SUMMARY_INTERRUPTED_MESSAGE;
        job.completedAt = expired.completedAt;
      }
    }
    return job;
  }

  /**
   * 重建语义记忆向量（Qdrant），不调用 LLM。
   *
   * - `existing`：将章节已有 summary（含 LLM 摘要）原样写入向量库，不改 DB
   * - `content_fallback`：用正文前 160 字刷新 summary 并写入向量库
   */
  async rebuildChapterSummaryMemory(
    projectId: string,
    payload: {
      chapterNos?: number[];
      source?: 'existing' | 'content_fallback';
    } = {},
    userId?: string
  ) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const source = payload.source === 'content_fallback' ? 'content_fallback' : 'existing';
    const knowledge = this.knowledgeStore.get(projectId)!;
    const requested = Array.isArray(payload.chapterNos)
      ? payload.chapterNos
          .map((item) => Number(item))
          .filter((item) => Number.isFinite(item) && item > 0)
      : [];

    const pool =
      requested.length > 0
        ? requested
            .map((chapterNo) => knowledge.chapters.find((item) => item.chapterNo === chapterNo))
            .filter((chapter): chapter is ChapterRecord => Boolean(chapter))
        : knowledge.chapters;

    if (pool.length === 0) {
      throw new BadRequestException('没有可处理的章节');
    }

    const now = new Date();
    const chapters: Array<{
      chapterNo: number;
      status: 'indexed' | 'skipped' | 'failed';
      summaryChars?: number;
      summarySource?: ChapterSummarySource;
      error?: string;
    }> = [];
    let indexed = 0;
    let failed = 0;
    let skipped = 0;

    for (let i = 0; i < pool.length; i++) {
      const chapterNo = pool[i]!.chapterNo;
      try {
        const chapter = await this.commitSummaryChange(projectId, chapterNo, (current) => {
          if (!current) return { result: null };
          if (source === 'existing')
            return { result: current.summary.trim() ? { ...current } : null };
          if (!current.content.trim()) return { result: null };
          const fields = resolveChapterSummaryOnContentWrite({
            content: current.content,
            existing: current,
            now,
          });
          if (fields.summarySource !== 'fallback') return { result: { ...current } };
          const patch: ChapterSummaryPatch = {
            ...fields,
            summaryUpdatedAt: this.nextSummaryUpdatedAt(current),
            summaryContentVersion: current.contentHash ?? hashChapterContent(current.content),
            summaryInputFingerprint: undefined,
            summaryIndexPending: true,
            summaryIdentityPending: false,
          };
          return { result: { ...current, ...patch }, chapter: patch };
        });
        if (!chapter || !(await this.finishSummaryIndex(projectId, chapter, i > 0))) {
          skipped += 1;
          chapters.push({ chapterNo, status: 'skipped' });
          continue;
        }
        indexed += 1;
        chapters.push({
          chapterNo: chapter.chapterNo,
          status: 'indexed',
          summaryChars: chapter.summary.trim().length,
          summarySource: chapter.summarySource,
        });
      } catch (error) {
        failed += 1;
        chapters.push({
          chapterNo,
          status: 'failed',
          error: error instanceof Error ? error.message : '向量索引失败',
        });
      }
    }

    if (indexed > 0 || source === 'content_fallback') {
      await this.commitSummaryChange(projectId, undefined, () => ({
        result: undefined,
        indexedAt: now,
      }));
    }

    return {
      source,
      total: pool.length,
      indexed,
      failed,
      skipped,
      chapters,
    };
  }

  async generateChapterRelationEvents(
    projectId: string,
    chapterNo: number,
    userId?: string,
    expectedContentHash?: string,
    expectedChapterId?: string
  ) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const normalizedChapterNo = Number(chapterNo);
    if (!Number.isFinite(normalizedChapterNo) || normalizedChapterNo <= 0) {
      throw new BadRequestException('chapterNo 必须为正整数');
    }

    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapter = expectedChapterId
      ? await this.readChapterById(projectId, expectedChapterId)
      : knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (expectedChapterId && chapter?.chapterNo !== normalizedChapterNo) {
      throw chapterEditConflict(normalizedChapterNo);
    }
    if (!chapter) {
      throw new NotFoundException(`未找到章节: ${normalizedChapterNo}`);
    }

    const sourceContent = chapter.content;
    const contentHash = hashChapterContent(sourceContent);
    if (expectedContentHash !== undefined && contentHash !== expectedContentHash) {
      throw chapterEditConflict(normalizedChapterNo);
    }
    if (!sourceContent.trim()) {
      throw new BadRequestException('章节正文为空，无法生成关系事件');
    }

    const activeChapterEvents = (events: RelationEventRecord[]) =>
      new Map(
        events
          .filter((event) => event.chapterNo === normalizedChapterNo && !event.deletedAt)
          .map((event) => [
            event.id,
            {
              protagonist: event.protagonist,
              counterparty: event.counterparty,
              actors: [...event.actors],
              summary: event.summary,
              evidenceSnippet: event.evidenceSnippet ?? null,
              updatedAt: event.updatedAt.getTime(),
            },
          ])
      );
    const before = activeChapterEvents(this.relationEventsStore.get(projectId)!);
    const protagonist = this.resolveActivePersona(projectId)?.name || '主角';
    const personas = this.personasStore.get(projectId)!;
    const personaNames = personas.map((item) => item.name).filter(Boolean);

    let extracted;
    try {
      const response = await axios.post<{ events?: unknown }>(
        `${this.getRagOrchestratorUrl()}/api/extract/relation-events`,
        {
          chapterNo: chapter.chapterNo,
          title: chapter.title,
          content: sourceContent,
          protagonist,
          personaNames,
          ...this.afterSaveUsage('relation-events'),
        },
        { timeout: 120000 }
      );
      extracted = parseExtractedRelationEventCandidates(response.data?.events ?? response.data);
    } catch (error) {
      if (error instanceof BadGatewayException) {
        throw error;
      }
      const message = await resolveUpstreamFailureMessage(error, '调用关系事件抽取服务失败');
      throw new BadGatewayException(message);
    }

    if (
      !expectedChapterId &&
      (knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo) !== chapter ||
        chapter.content !== sourceContent)
    ) {
      throw chapterEditConflict(normalizedChapterNo);
    }
    const committed = await this.commitProjectGraph(
      projectId,
      ({ relationEvents, personas }) => {
        if (!isDeepStrictEqual(activeChapterEvents(relationEvents), before)) {
          throw new ConflictException('本章关系事件已被其他操作更新，请重新抽取');
        }
        return this.mergeChapterRelationEvents(
          projectId,
          normalizedChapterNo,
          protagonist,
          extracted,
          relationEvents,
          personas
        );
      },
      {
        chapterBasis: { chapterNo: normalizedChapterNo, contentHash, chapterId: chapter.chapterId },
        userId,
      }
    );
    if (!committed) throw chapterEditConflict(normalizedChapterNo);
    return committed;
  }

  private mergeChapterRelationEvents(
    projectId: string,
    normalizedChapterNo: number,
    protagonist: string,
    extracted: ReturnType<typeof parseExtractedRelationEventCandidates>,
    projectEvents: RelationEventRecord[],
    projectPersonas: PersonaRecord[]
  ) {
    const removedIds = softDeleteChapterRelationEvents(projectEvents, normalizedChapterNo);
    for (const eventId of removedIds) {
      unlinkRelationEventFromPersonas(eventId, projectPersonas);
    }
    const removedCount = removedIds.length;

    const existingEvents = projectEvents.filter((event) => !event.deletedAt);
    const existingKeys = new Set(
      existingEvents.map((event) =>
        normalizeRelationEventDedupeKey({
          chapterNo: event.chapterNo,
          protagonist: event.protagonist,
          counterparty: event.counterparty,
          summary: event.summary,
        })
      )
    );

    const createdEvents: RelationEventRecord[] = [];
    let skippedCount = 0;

    for (const candidate of extracted) {
      const dedupeKey = normalizeRelationEventDedupeKey({
        chapterNo: normalizedChapterNo,
        protagonist,
        counterparty: candidate.counterparty,
        summary: candidate.summary,
      });
      if (existingKeys.has(dedupeKey)) {
        skippedCount += 1;
        continue;
      }

      const normalized = this.normalizeRelationEventInput(
        projectId,
        {
          protagonist,
          counterparty: candidate.counterparty,
          actors: candidate.actors,
          summary: candidate.summary,
          evidenceSnippet: candidate.evidenceSnippet,
          chapterNo: normalizedChapterNo,
        },
        protagonist
      );

      const now = new Date();
      const event: RelationEventRecord = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        projectId,
        ...normalized,
        protagonistPersonaId: null,
        counterpartyPersonaId: null,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };

      projectEvents.push(event);
      linkRelationEventToPersonas(event, projectPersonas);
      existingKeys.add(dedupeKey);
      createdEvents.push(event);
    }

    return {
      chapterNo: normalizedChapterNo,
      removedCount,
      createdCount: createdEvents.length,
      skippedCount,
      events: createdEvents,
    };
  }

  getRelationEvents(
    projectId: string,
    filters: {
      counterparty?: string;
      chapterNo?: number;
      keyword?: string;
      appearingCharacters?: string[];
    } = {},
    userId?: string
  ) {
    if (userId) {
      this.checkAccess(projectId, userId);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    return this.filterRelationEvents(this.relationEventsStore.get(projectId)!, filters);
  }

  async getCommittedRelationEvents(
    projectId: string,
    filters: NonNullable<Parameters<ProjectsService['getRelationEvents']>[1]>,
    userId: string
  ) {
    if (!usePostgresPersistence()) return this.getRelationEvents(projectId, filters, userId);
    this.checkAccess(projectId, userId);
    this.getProjectOrThrow(projectId);
    const { relationEvents } = await loadProjectGraphFromPostgres(this.prisma, projectId);
    return this.filterRelationEvents(relationEvents, filters);
  }

  private filterRelationEvents(
    events: RelationEventRecord[],
    filters: NonNullable<Parameters<ProjectsService['getRelationEvents']>[1]>
  ) {
    return events
      .filter((event) => !event.deletedAt)
      .filter((event) =>
        matchesRelationEventFilters(
          {
            protagonist: event.protagonist,
            counterparty: event.counterparty,
            summary: event.summary,
            evidenceSnippet: event.evidenceSnippet,
            chapterNo: event.chapterNo,
            actors: event.actors,
          },
          filters
        )
      )
      .sort((left, right) => {
        const leftChapter = left.chapterNo ?? 0;
        const rightChapter = right.chapterNo ?? 0;
        if (leftChapter !== rightChapter) {
          return rightChapter - leftChapter;
        }
        return right.updatedAt.getTime() - left.updatedAt.getTime();
      });
  }

  createRelationEvent(
    projectId: string,
    payload: {
      protagonist?: string;
      counterparty: string;
      actors?: string[];
      summary: string;
      evidenceSnippet?: string;
      chapterNo?: number | null;
    },
    userId?: string
  ) {
    return this.commitProjectGraph(
      projectId,
      ({ personas, relationEvents }) => {
        const activePersonaId = this.settingsStore.get(projectId)?.activePersonaId;
        const protagonist =
          personas.find(({ id }) => id === activePersonaId)?.name ??
          personas.find(({ status }) => status === 'published')?.name;
        const normalized = this.normalizeRelationEventInput(projectId, payload, protagonist);
        const now = new Date();
        const event: RelationEventRecord = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          projectId,
          ...normalized,
          protagonistPersonaId: null,
          counterpartyPersonaId: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        };

        relationEvents.push(event);
        linkRelationEventToPersonas(event, personas);
        return event;
      },
      { userId }
    );
  }

  updateRelationEvent(
    projectId: string,
    eventId: string,
    payload: {
      protagonist?: string;
      counterparty: string;
      actors?: string[];
      summary: string;
      evidenceSnippet?: string;
      chapterNo?: number | null;
    },
    userId?: string
  ) {
    return this.commitProjectGraph(
      projectId,
      ({ personas, relationEvents }) => {
        const event = relationEvents.find((item) => item.id === eventId && !item.deletedAt);
        if (!event) {
          throw new NotFoundException(`未找到关系事件: ${eventId}`);
        }

        const normalized = this.normalizeRelationEventInput(projectId, payload, event.protagonist);
        unlinkRelationEventFromPersonas(eventId, personas);
        Object.assign(event, normalized, { updatedAt: new Date() });
        linkRelationEventToPersonas(event, personas);
        return event;
      },
      { userId }
    );
  }

  deleteRelationEvent(projectId: string, eventId: string, userId?: string) {
    return this.commitProjectGraph(
      projectId,
      ({ personas, relationEvents }) => {
        const event = relationEvents.find((item) => item.id === eventId && !item.deletedAt);
        if (!event) {
          throw new NotFoundException(`未找到关系事件: ${eventId}`);
        }

        event.deletedAt = new Date();
        event.updatedAt = event.deletedAt;
        unlinkRelationEventFromPersonas(eventId, personas);
        return { id: event.id };
      },
      { userId }
    );
  }

  listWritingStyleSamples(projectId: string, userId?: string): WritingStyleSample[] {
    if (userId) {
      this.checkAccess(projectId, userId);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    const settings = this.settingsStore.get(projectId)!;
    return sanitizeWritingStyleSamples(settings.writingStyleSamples).map((item) => ({ ...item }));
  }

  createWritingStyleSample(
    projectId: string,
    payload: {
      text: string;
      sceneType: string;
      sourceChapterNo?: number | null;
      label?: string;
    },
    userId?: string
  ): Promise<WritingStyleSample> {
    return this.commitProjectSettings(projectId, userId, (settings) => {
      const validated = validateWritingStyleSampleInput(payload);
      if (!validated.ok) {
        throw new BadRequestException(validated.message);
      }

      if (validated.data.sourceChapterNo !== undefined) {
        const chapter = this.getChapterRecordForPipeline(projectId, validated.data.sourceChapterNo);
        if (!chapter) {
          throw new BadRequestException(`未找到来源章节: ${validated.data.sourceChapterNo}`);
        }
      }

      const samples = sanitizeWritingStyleSamples(settings.writingStyleSamples);
      if (samples.length >= WRITING_STYLE_SAMPLES_MAX_PER_PROJECT) {
        throw new BadRequestException(
          `文风样本库已满（最多 ${WRITING_STYLE_SAMPLES_MAX_PER_PROJECT} 条）`
        );
      }

      const sample = createWritingStyleSampleRecord(validated.data);
      settings.writingStyleSamples = [...samples, sample];
      return { ...sample };
    });
  }

  updateWritingStyleSample(
    projectId: string,
    sampleId: string,
    payload: {
      text?: string;
      sceneType?: string;
      sourceChapterNo?: number | null;
      label?: string;
    },
    userId?: string
  ): Promise<WritingStyleSample> {
    return this.commitProjectSettings(projectId, userId, (settings) => {
      const samples = sanitizeWritingStyleSamples(settings.writingStyleSamples);
      const index = samples.findIndex((item) => item.id === sampleId);
      if (index < 0) {
        throw new NotFoundException(`未找到文风样本: ${sampleId}`);
      }

      const current = samples[index]!;
      const validated = validateWritingStyleSampleInput({
        text: payload.text ?? current.text,
        sceneType: payload.sceneType ?? current.sceneType,
        sourceChapterNo:
          payload.sourceChapterNo !== undefined ? payload.sourceChapterNo : current.sourceChapterNo,
        label: payload.label !== undefined ? payload.label : current.label,
      });
      if (!validated.ok) {
        throw new BadRequestException(validated.message);
      }

      if (validated.data.sourceChapterNo !== undefined) {
        const chapter = this.getChapterRecordForPipeline(projectId, validated.data.sourceChapterNo);
        if (!chapter) {
          throw new BadRequestException(`未找到来源章节: ${validated.data.sourceChapterNo}`);
        }
      }

      const next: WritingStyleSample = {
        ...current,
        ...validated.data,
        updatedAt: settings.updatedAt.toISOString(),
      };
      samples[index] = next;
      settings.writingStyleSamples = samples;
      return { ...next };
    });
  }

  deleteWritingStyleSample(projectId: string, sampleId: string, userId?: string) {
    return this.commitProjectSettings(projectId, userId, (settings) => {
      const samples = sanitizeWritingStyleSamples(settings.writingStyleSamples);
      const next = samples.filter((item) => item.id !== sampleId);
      if (next.length === samples.length) {
        throw new NotFoundException(`未找到文风样本: ${sampleId}`);
      }
      settings.writingStyleSamples = next;
      return { id: sampleId };
    });
  }

  getWritingStyleGuide(projectId: string, userId?: string): ProjectWritingStyleGuide {
    if (userId) {
      this.checkAccess(projectId, userId);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    const settings = this.settingsStore.get(projectId)!;
    return sanitizeWritingStyleGuide(settings.writingStyleGuide ?? emptyWritingStyleGuide());
  }

  saveWritingStyleGuide(
    projectId: string,
    payload: unknown,
    userId?: string
  ): Promise<ProjectWritingStyleGuide> {
    return this.commitProjectSettings(projectId, userId, (settings) => {
      const validated = validateWritingStyleGuideInput(payload);
      if (!validated.ok) {
        throw new BadRequestException({ code: 1346, msg: validated.message });
      }

      const current = sanitizeWritingStyleGuide(
        settings.writingStyleGuide ?? emptyWritingStyleGuide()
      );
      if (validated.baseVersion !== current.version) {
        throw new ConflictException({
          code: 1348,
          msg: '文风指南已在其他操作中更新，请刷新后重新核对',
        });
      }

      this.assertGuideEvidenceMatchesChapters(projectId, validated.entries, current.entries);

      const now = settings.updatedAt.toISOString();
      const existingById = new Map(current.entries.map((entry) => [entry.id, entry]));
      const entries = validated.entries.map((entry) => {
        const existing = existingById.get(entry.id);
        if (!existing) {
          return entry;
        }
        const unchanged =
          existing.text === entry.text &&
          existing.scope === entry.scope &&
          existing.sceneType === entry.sceneType &&
          existing.pov === entry.pov &&
          existing.characterId === entry.characterId &&
          existing.characterName === entry.characterName &&
          existing.exception === entry.exception &&
          existing.source === entry.source &&
          JSON.stringify(existing.evidence ?? null) === JSON.stringify(entry.evidence ?? null) &&
          JSON.stringify(existing.additionalEvidence ?? []) ===
            JSON.stringify(entry.additionalEvidence ?? []);
        return {
          ...entry,
          createdAt: existing.createdAt,
          updatedAt: unchanged ? existing.updatedAt : now,
        };
      });

      const next: ProjectWritingStyleGuide = {
        version: current.version + 1,
        entries,
        updatedAt: now,
      };
      settings.writingStyleGuide = next;
      return sanitizeWritingStyleGuide(next);
    });
  }

  /**
   * 已保存的历史证据信任服务端快照；本次新增的证据必须能对当前正文逐字核实，
   * 否则章节已改或已删时也能伪造无法核实的引文。
   */
  private assertGuideEvidenceMatchesChapters(
    projectId: string,
    entries: WritingStyleGuideEntry[],
    storedEntries: WritingStyleGuideEntry[]
  ): void {
    const chapters = this.knowledgeStore.get(projectId)?.chapters ?? [];
    const byChapterNo = new Map(chapters.map((chapter) => [chapter.chapterNo, chapter]));
    const storedEvidence = new Set(
      storedEntries
        .flatMap((entry) => [entry.evidence, ...(entry.additionalEvidence ?? [])])
        .filter((evidence): evidence is WritingStyleGuideEvidence => Boolean(evidence))
        .map(guideEvidenceKey)
    );
    for (const entry of entries) {
      for (const evidence of [entry.evidence, ...(entry.additionalEvidence ?? [])]) {
        if (!evidence || storedEvidence.has(guideEvidenceKey(evidence))) {
          continue;
        }
        const chapter = byChapterNo.get(evidence.chapterNo);
        if (!chapter) {
          throw new BadRequestException({
            code: 1346,
            msg: `第 ${evidence.chapterNo} 章的来源章节已删除，请重新提取`,
          });
        }
        const currentHash = chapter.contentHash ?? hashChapterContent(chapter.content);
        if (currentHash !== evidence.contentHash) {
          throw new BadRequestException({
            code: 1346,
            msg: `第 ${evidence.chapterNo} 章正文已变化，请重新提取`,
          });
        }
        if (chapter.content.slice(evidence.startOffset, evidence.endOffset) !== evidence.quote) {
          throw new BadRequestException({
            code: 1346,
            msg: `第 ${evidence.chapterNo} 章的来源证据与当前正文不一致，请重新提取`,
          });
        }
      }
    }
  }

  async extractWritingStyleGuide(
    projectId: string,
    payload: unknown,
    userId?: string
  ): Promise<{
    traceId: string;
    guideVersion: number;
    chapters: Array<{
      chapterNo: number;
      title: string;
      updatedAt: string;
      contentHash: string;
    }>;
    suggestions: WritingStyleGuideSuggestion[];
    unverified: WritingStyleGuideUnverifiedItem[];
  }> {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    let request: ReturnType<typeof assertWritingStyleGuideExtractRequest>;
    try {
      request = assertWritingStyleGuideExtractRequest(payload);
    } catch (error) {
      throw new BadRequestException({
        code: 1346,
        msg: error instanceof Error ? error.message : '提取请求无效',
      });
    }

    const knowledge = this.knowledgeStore.get(projectId)!;
    const snapshots: WritingStyleGuideChapterSnapshot[] = [];
    for (const chapterNo of request.chapterNos) {
      const chapter = knowledge.chapters.find((item) => item.chapterNo === chapterNo);
      if (!chapter || !chapter.content.trim()) {
        throw new BadRequestException({
          code: 1346,
          msg: `第${chapterNo}章没有已保存正文，请先保存后再提取`,
        });
      }
      const trimmedTitle = chapter.title?.trim() ?? '';
      const currentHash = chapter.contentHash ?? hashChapterContent(chapter.content);
      const expected = request.expectedVersions.get(chapter.chapterNo);
      if (expected) {
        // 哈希可比时以正文为准，避免仅生成摘要刷新 updatedAt 被误判为正文变化
        const hashChanged = Boolean(expected.contentHash && expected.contentHash !== currentHash);
        const expectedTime = expected.updatedAt ? Date.parse(expected.updatedAt) : NaN;
        const timeChanged =
          !expected.contentHash &&
          expected.updatedAt !== undefined &&
          (!Number.isFinite(expectedTime) || expectedTime !== chapter.updatedAt.getTime());
        if (hashChanged || timeChanged) {
          throw new BadRequestException({
            code: 1346,
            msg: `第${chapterNo}章正文在你选择后已变化，请刷新章节列表后重新提取`,
          });
        }
      }
      snapshots.push({
        chapterNo: chapter.chapterNo,
        title: trimmedTitle ? trimmedTitle.slice(0, 200) : `第${chapter.chapterNo}章`,
        content: chapter.content,
        contentHash: currentHash,
        updatedAt: chapter.updatedAt.toISOString(),
      });
    }
    const totalChars = snapshots.reduce((sum, chapter) => sum + chapter.content.length, 0);
    if (totalChars > WRITING_STYLE_GUIDE_EXTRACT_MAX_TOTAL_CHARS) {
      throw new BadRequestException({
        code: 1346,
        msg: `所选章节合计 ${totalChars} 字，超过单次提取预算 ${WRITING_STYLE_GUIDE_EXTRACT_MAX_TOTAL_CHARS} 字，请减少章节`,
      });
    }

    const settings = this.settingsStore.get(projectId)!;
    const guide = sanitizeWritingStyleGuide(settings.writingStyleGuide ?? emptyWritingStyleGuide());
    const personas = this.personasStore.get(projectId)!;
    await this.syncProjectContextToOrchestrator(
      projectId,
      settings,
      personas,
      knowledge,
      [],
      userId
    );

    let result: {
      text: string;
      traceId: string;
      completed: boolean;
      finishReason: string | null;
      sawEnd: boolean;
    };
    try {
      result = await this.callOrchestratorGeneratePlainTextDetailed({
        projectId,
        prompt: buildWritingStyleGuideExtractUserPrompt({ chapters: snapshots, guide }),
        templateKey: WRITING_STYLE_GUIDE_EXTRACT_TEMPLATE_KEY,
        maxTokens: 6000,
        context: {
          task: WRITING_STYLE_GUIDE_EXTRACT_TEMPLATE_KEY,
          omitProjectSystemPrompt: true,
          chapterNo: snapshots[0]!.chapterNo,
          retrievalChapterTitle: snapshots.map((item) => item.title).join('、'),
          frozenRetrievedEvidence: '',
        },
      });
    } catch (error) {
      const message = await resolveUpstreamFailureMessage(error, '文风指南提取失败');
      throw new BadGatewayException({ code: 1347, msg: message });
    }

    if (!result.sawEnd || !result.completed) {
      throw new BadGatewayException({
        code: 1347,
        msg: '提取未完成：模型服务未正常结束，请重试',
      });
    }
    if (result.finishReason && result.finishReason !== 'stop') {
      throw new BadGatewayException({
        code: 1347,
        msg: `提取未完成：模型输出被截断（${result.finishReason}），请减少章节后重试`,
      });
    }
    if (!result.text || !result.text.includes('suggestions')) {
      throw new BadGatewayException({
        code: 1347,
        msg: '提取未完成：未收到合法的文风建议，请重试',
      });
    }

    const parsed = parseWritingStyleGuideSuggestions(result.text, {
      chapters: snapshots,
      guide,
      knownCharacters: personas.map((persona) => ({ id: persona.id, name: persona.name })),
    });
    if (!parsed.payloadValid) {
      throw new BadGatewayException({
        code: 1347,
        msg: '提取未完成：模型响应缺少合法的 suggestions 数组，请重试',
      });
    }
    if (!parsed.suggestions.length && parsed.unverified.length > 0) {
      throw new BadGatewayException({
        code: 1347,
        msg: '提取未完成：模型提供的内容无法在所选章节中核实，请重试',
      });
    }

    return {
      traceId: result.traceId,
      guideVersion: guide.version,
      chapters: snapshots.map((item) => ({
        chapterNo: item.chapterNo,
        title: item.title,
        updatedAt: item.updatedAt,
        contentHash: item.contentHash,
      })),
      suggestions: parsed.suggestions,
      unverified: parsed.unverified,
    };
  }

  async writeChapterOutlineStream(
    projectId: string,
    payload: Partial<WriteTaskInput> & { selectedEvidenceIds?: string[]; operationId?: string },
    userId: string | undefined,
    callbacks: {
      onStart: (event: {
        traceId: string;
        chapterNo: number;
        outlineId: string;
        basis: {
          usedPersonaId: string | null;
          outlineUsed: boolean;
          recentChapterCount: number;
          usedRelationEvents: UsedRelationEventRecord[];
        };
      }) => void;
      onContent: (text: string) => void;
      onEnd: (event: {
        traceId: string;
        outlineText: string;
        outlineId: string;
        evidenceSelection?: {
          includedIds: string[];
          unavailableIds: string[];
          unknownIds: string[];
        };
        basis: {
          usedPersonaId: string | null;
          outlineUsed: boolean;
          recentChapterCount: number;
          usedRelationEvents: UsedRelationEventRecord[];
        };
      }) => void;
      onError: (message: string, recovery?: ChapterOptimizeSegmentRecovery) => void;
    },
    signal?: AbortSignal
  ): Promise<void> {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    signal?.throwIfAborted();
    this.ensureProjectState(projectId);

    const task = this.normalizeWriteTaskInput(payload);
    const knowledge = this.knowledgeStore.get(projectId)!;
    const settings = this.settingsStore.get(projectId)!;
    const personas = this.personasStore.get(projectId)!;
    const usedRelationEvents = this.resolveSelectedRelationEvents(
      projectId,
      payload.selectedEventIds
    );

    await this.syncProjectContextToOrchestrator(
      projectId,
      settings,
      personas,
      knowledge,
      usedRelationEvents,
      userId,
      signal
    );
    signal?.throwIfAborted();

    const userPrompt = buildWriteOutlineUserPrompt({
      task,
      selectedRelationEvents: usedRelationEvents.map(
        (event): WriteChapterUsedRelationEvent => ({
          id: event.id,
          protagonist: event.protagonist,
          counterparty: event.counterparty,
          summary: event.summary,
          evidenceSnippet: event.evidenceSnippet,
          chapterNo: event.chapterNo,
        })
      ),
    });

    const outlineId = makeWriteOutlineId();
    const activePersona =
      personas.find((item) => item.id === settings.activePersonaId) ||
      personas.find((item) => item.status === 'published') ||
      null;

    const basis = {
      usedPersonaId: activePersona?.id || null,
      outlineUsed: Boolean(knowledge.outlineSummary),
      recentChapterCount: knowledge.chapters.slice(-3).length,
      usedRelationEvents,
    };

    const structuredChapter = knowledge.chapters.find((ch) => ch.chapterNo === task.chapterNo);
    const chapterSummaryForRetrieval =
      (structuredChapter?.summary && structuredChapter.summary.trim()) ||
      structuredChapter?.content.slice(0, 160) ||
      task.goal.slice(0, 160);

    let response;
    try {
      response = await axios.post(
        `${this.getRagOrchestratorUrl()}/api/generate`,
        {
          projectId,
          prompt: userPrompt,
          useSSE: true,
          ...(payload.operationId
            ? { operationId: payload.operationId, phase: 'outline', operationType: 'new-chapter' }
            : {}),
          systemPromptOverride: WRITE_CHAPTER_OUTLINE_SYSTEM_PROMPT,
          templateKey: WRITE_CHAPTER_OUTLINE_TEMPLATE_KEY,
          ...(Array.isArray(payload.selectedEvidenceIds)
            ? {
                selectedEvidenceIds: payload.selectedEvidenceIds
                  .filter((id): id is string => typeof id === 'string')
                  .map((id) => id.trim())
                  .filter(Boolean),
              }
            : {}),
          context: {
            task: 'write.chapter.outline',
            chapterNo: task.chapterNo,
            outlineId,
            writeTask: task,
            appearingCharacters: task.appearingCharacters,
            retrievalInstruction: task.goal,
            retrievalChapterSummary: chapterSummaryForRetrieval,
            retrievalChapterTitle: structuredChapter?.title || `第${task.chapterNo}章`,
          },
        },
        { responseType: 'stream', ...ragGatewayRequestOptions(projectId), signal }
      );
    } catch (error) {
      const message = await resolveUpstreamFailureMessage(error, '调用章节大纲生成失败');
      throw new BadGatewayException(message);
    }

    let accumulated = '';
    let traceId = '';
    let sawTerminalSse = false;

    await new Promise<void>((resolveStream, rejectStream) => {
      const stream = response.data as NodeJS.ReadableStream;
      const utf8 = createUtf8StreamDecoder();
      let buffer = '';

      stream.on('data', (chunk: Buffer) => {
        buffer += utf8.decode(chunk);
        const segments = buffer.split('\n\n');
        buffer = segments.pop() || '';

        for (const segment of segments) {
          const trimmedSegment = segment.trim();
          if (!trimmedSegment.startsWith('data:')) {
            continue;
          }
          const dataPart = trimmedSegment.replace(/^data:\s*/, '');
          if (!dataPart) {
            continue;
          }
          let event: {
            event?: string;
            data?: string;
            traceId?: string;
            evidenceSelection?: {
              includedIds: string[];
              unavailableIds: string[];
              unknownIds: string[];
            };
          };
          try {
            event = JSON.parse(dataPart);
          } catch {
            continue;
          }

          switch (event.event) {
            case 'start': {
              traceId = typeof event.traceId === 'string' ? event.traceId : '';
              callbacks.onStart({
                traceId,
                chapterNo: task.chapterNo,
                outlineId,
                basis,
              });
              break;
            }
            case 'content': {
              const raw = typeof event.data === 'string' ? event.data : '';
              const piece = raw.replace(/\\n/g, '\n');
              accumulated += piece;
              callbacks.onContent(piece);
              break;
            }
            case 'end': {
              sawTerminalSse = true;
              traceId = typeof event.traceId === 'string' ? event.traceId : traceId;
              try {
                const outlineText = accumulated.trim();
                assertOutlineText(outlineText);
                callbacks.onEnd({
                  traceId,
                  outlineText,
                  outlineId,
                  basis,
                  evidenceSelection: event.evidenceSelection,
                });
              } catch (error) {
                const message =
                  error instanceof Error ? error.message : '章节大纲生成失败：大纲文本无效';
                callbacks.onError(message);
              }
              break;
            }
            case 'error': {
              sawTerminalSse = true;
              const message = typeof event.data === 'string' ? event.data : '章节大纲生成失败';
              callbacks.onError(message);
              break;
            }
          }
        }
      });

      stream.on('end', () => {
        if (!sawTerminalSse) {
          const fallback = accumulated.trim();
          if (fallback) {
            try {
              assertOutlineText(fallback);
              callbacks.onEnd({
                traceId,
                outlineText: fallback,
                outlineId,
                basis,
              });
            } catch {
              callbacks.onError('章节大纲生成失败：未收到完整响应');
            }
          } else {
            callbacks.onError('章节大纲生成失败：未收到完整响应');
          }
        }
        resolveStream();
      });
      stream.on('error', (error: unknown) => rejectStream(error));
    });
  }

  async optimizeChapterPlanStream(
    projectId: string,
    chapterNo: number,
    payload: {
      instruction?: string;
      appearingCharacters?: string[];
      selectedEventIds?: string[];
      existingSegmentDiagnoses?: string[];
      resumeFromSegmentIndex?: number;
      currentPlanText?: string;
      revisionFeedback?: string;
    },
    userId: string | undefined,
    callbacks: {
      onStart: (event: {
        traceId: string;
        chapterNo: number;
        planId: string;
        basis: {
          usedPersonaId: string | null;
          outlineUsed: boolean;
          chapterSummaryCount: number;
          usedRelationEvents: UsedRelationEventRecord[];
        };
        optimizationMode: 'single' | 'segmented';
        segmentTotal: number;
        strategyLabel: string;
        inputChapterChars: number;
      }) => void;
      onStage?: (event: {
        stage: ChapterOptimizeStage;
        segmentIndex?: number;
        segmentTotal?: number;
        retryCount?: number;
        message?: string;
      }) => void;
      onContent: (text: string) => void;
      onEnd: (event: {
        traceId: string;
        planText: string;
        planId: string;
        basis: {
          usedPersonaId: string | null;
          outlineUsed: boolean;
          chapterSummaryCount: number;
          usedRelationEvents: UsedRelationEventRecord[];
        };
        optimizationMode: 'single' | 'segmented';
        segmentTotal: number;
        strategyLabel: string;
        segmentDiagnoses?: string[];
      }) => void;
      onError: (message: string, recovery?: ChapterOptimizeSegmentRecovery) => void;
    }
  ): Promise<void> {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const normalizedChapterNo = this.normalizeChapterNo(chapterNo);
    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapter = knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!chapter) {
      throw new NotFoundException(`未找到第${normalizedChapterNo}章`);
    }

    if (!chapter.content?.trim()) {
      throw new BadRequestException(`第${normalizedChapterNo}章正文为空，无法优化`);
    }

    const optimizeConfig = this.resolveChapterOptimizeConfig(projectId);
    const strategy = resolveChapterOptimizeLengthStrategy(chapter.content.length, optimizeConfig);
    const segments =
      strategy.mode === 'segmented'
        ? splitIntoSegments(
            chapter.content,
            '',
            strategy.segmentCount,
            optimizeConfig.segmentCharSize
          )
        : [];

    let instruction = normalizeInstruction(payload.instruction);
    assertInstruction(instruction);
    const currentPlanText =
      typeof payload.currentPlanText === 'string' ? payload.currentPlanText.trim() : '';
    const revisionFeedback = normalizeInstruction(payload.revisionFeedback);
    if (currentPlanText || revisionFeedback) {
      if (!currentPlanText || !revisionFeedback) {
        throw new BadRequestException('currentPlanText 与 revisionFeedback 必须同时提供');
      }
      instruction = buildPlanRevisionInstruction({
        instruction,
        currentPlanText,
        revisionFeedback,
      });
    }

    const settings = this.settingsStore.get(projectId)!;
    const personas = this.personasStore.get(projectId)!;
    const usedRelationEvents = this.resolveSelectedRelationEvents(
      projectId,
      payload.selectedEventIds
    );

    callbacks.onStage?.({ stage: 'syncing_context' });
    await this.syncProjectContextToOrchestrator(
      projectId,
      settings,
      personas,
      knowledge,
      usedRelationEvents,
      userId
    );

    const chapterRef = {
      chapterNo: chapter.chapterNo,
      title: chapter.title,
      content: chapter.content,
      updatedAt: chapter.updatedAt,
    };
    const relationEventRefs = usedRelationEvents.map(
      (event): ChapterOptimizeUsedRelationEvent => ({
        id: event.id,
        protagonist: event.protagonist,
        counterparty: event.counterparty,
        summary: event.summary,
        evidenceSnippet: event.evidenceSnippet,
        chapterNo: event.chapterNo,
      })
    );

    const planId = makeOptimizationId('plan');

    const activePersona =
      personas.find((item) => item.id === settings.activePersonaId) ||
      personas.find((item) => item.status === 'published') ||
      null;

    const basis = {
      usedPersonaId: activePersona?.id || null,
      outlineUsed: Boolean(knowledge.outlineSummary),
      chapterSummaryCount: knowledge.chapters.filter((item) => item.summary).length,
      usedRelationEvents,
    };

    const chapterSummaryForRetrieval =
      (chapter.summary && chapter.summary.trim()) || chapter.content.slice(0, 160);

    const optimizationMode = segments.length > 1 ? 'segmented' : 'single';
    const planStrategyLabel =
      optimizationMode === 'segmented'
        ? `分 ${segments.length} 段扫描后整章统筹`
        : '整章诊断生成方案';
    let traceId = '';
    let segmentDiagnoses: string[] | undefined;

    if (optimizationMode === 'segmented') {
      segmentDiagnoses = (
        Array.isArray(payload.existingSegmentDiagnoses) ? payload.existingSegmentDiagnoses : []
      )
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim());

      let startIndex = 0;
      const resumeFrom = payload.resumeFromSegmentIndex;
      if (segmentDiagnoses.length >= segments.length) {
        startIndex = segments.length;
      } else if (typeof resumeFrom === 'number' && resumeFrom > 1 && segmentDiagnoses.length > 0) {
        startIndex = Math.min(resumeFrom - 1, segments.length - 1);
        segmentDiagnoses = segmentDiagnoses.slice(0, startIndex);
      }

      for (let i = startIndex; i < segments.length; i++) {
        const segment = segments[i]!;
        const diagnosisResult = await this.runSegmentDiagnosisWithRetry({
          projectId,
          chapterRef,
          instruction,
          segment,
          segments,
          segmentIndex: i,
          segmentTotal: segments.length,
          planId,
          normalizedChapterNo,
          optimizationMode,
          inputChapterChars: strategy.inputChapterChars,
          chapterSummaryForRetrieval,
          chapterTitle: chapter.title,
          appearingCharacters: payload.appearingCharacters,
          relationEventRefs,
          onStage: callbacks.onStage,
        });

        if (!diagnosisResult.ok) {
          callbacks.onError(
            `第 ${i + 1}/${segments.length} 段诊断失败：${diagnosisResult.errorMessage}`,
            {
              failedSegmentIndex: i + 1,
              segmentTotal: segments.length,
              segmentDiagnoses,
              retryable: true,
            }
          );
          return;
        }

        segmentDiagnoses.push(diagnosisResult.diagnosisText);
        segment.planExcerpt = diagnosisResult.diagnosisText;
      }

      callbacks.onStage?.({ stage: 'plan_synthesis' });
      const synthesisPrompt = buildPlanSynthesisUserPrompt({
        chapter: chapterRef,
        instruction,
        segmentDiagnoses: segmentDiagnoses.map((diagnosisText, index) => ({
          segmentIndex: index + 1,
          diagnosisText,
        })),
        appearingCharacters: payload.appearingCharacters,
        selectedRelationEvents: relationEventRefs,
      });

      let streamResult: { ok: boolean; planText: string } = { ok: false, planText: '' };
      let planStartEmitted = false;
      let lastSynthesisError = '优化方案汇总失败';
      for (let retry = 0; retry <= CHAPTER_OPTIMIZE_SEGMENT_MAX_RETRIES; retry++) {
        if (retry > 0) {
          callbacks.onStage?.({ stage: 'plan_synthesis', retryCount: retry });
        }
        let synthesisBuffer = '';
        streamResult = await this.streamOrchestratorPlanGeneration({
          projectId,
          userPrompt: synthesisPrompt,
          chapterNo: normalizedChapterNo,
          planId,
          chapterTitle: chapter.title,
          chapterSummaryForRetrieval,
          instruction,
          inputChapterChars: strategy.inputChapterChars,
          optimizationMode,
          segmentTotal: segments.length,
          task: 'chapter.optimize.plan-synthesis',
          appearingCharacters: payload.appearingCharacters,
          callbacks: {
            onStart: (eventTraceId) => {
              traceId = eventTraceId;
              if (!planStartEmitted) {
                planStartEmitted = true;
                callbacks.onStart({
                  traceId,
                  chapterNo: normalizedChapterNo,
                  planId,
                  basis,
                  optimizationMode,
                  segmentTotal: segments.length,
                  strategyLabel: planStrategyLabel,
                  inputChapterChars: strategy.inputChapterChars,
                });
              }
            },
            onContent: (text) => {
              synthesisBuffer += text;
              if (retry === 0) {
                callbacks.onContent(text);
              }
            },
            onError: (message) => {
              lastSynthesisError = message;
            },
            onStage: (stage) => {
              callbacks.onStage?.({ stage });
            },
          },
        });
        if (streamResult.ok) {
          if (retry > 0 && synthesisBuffer) {
            callbacks.onContent(synthesisBuffer);
          }
          break;
        }
      }

      if (!streamResult.ok) {
        callbacks.onError(lastSynthesisError, {
          segmentDiagnoses,
          segmentTotal: segments.length,
          retryable: true,
        });
        return;
      }

      try {
        assertPlanText(streamResult.planText);
        callbacks.onEnd({
          traceId,
          planText: streamResult.planText,
          planId,
          basis,
          optimizationMode,
          segmentTotal: segments.length,
          strategyLabel: planStrategyLabel,
          segmentDiagnoses,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : '优化方案生成失败：方案文本无效';
        callbacks.onError(message);
      }
      return;
    }

    const userPrompt = buildPlanUserPrompt({
      chapter: chapterRef,
      instruction,
      appearingCharacters: payload.appearingCharacters,
      selectedRelationEvents: relationEventRefs,
    });

    const streamResult = await this.streamOrchestratorPlanGeneration({
      projectId,
      userPrompt,
      chapterNo: normalizedChapterNo,
      planId,
      chapterTitle: chapter.title,
      chapterSummaryForRetrieval,
      instruction,
      inputChapterChars: strategy.inputChapterChars,
      optimizationMode,
      segmentTotal: 1,
      task: 'chapter.optimize.plan',
      appearingCharacters: payload.appearingCharacters,
      callbacks: {
        onStart: (eventTraceId) => {
          traceId = eventTraceId;
          callbacks.onStart({
            traceId,
            chapterNo: normalizedChapterNo,
            planId,
            basis,
            optimizationMode,
            segmentTotal: 1,
            strategyLabel: planStrategyLabel,
            inputChapterChars: strategy.inputChapterChars,
          });
        },
        onContent: callbacks.onContent,
        onError: callbacks.onError,
        onStage: (stage) => {
          callbacks.onStage?.({ stage });
        },
      },
    });

    if (!streamResult.ok) {
      return;
    }

    try {
      assertPlanText(streamResult.planText);
      callbacks.onEnd({
        traceId,
        planText: streamResult.planText,
        planId,
        basis,
        optimizationMode,
        segmentTotal: 1,
        strategyLabel: planStrategyLabel,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '优化方案生成失败：方案文本无效';
      callbacks.onError(message);
    }
  }

  async optimizeChapterDraftStream(
    projectId: string,
    chapterNo: number,
    payload: {
      instruction?: string;
      planText?: string;
      planId?: string;
      rewriteMode?: string;
      appearingCharacters?: string[];
      selectedEventIds?: string[];
      segmentDiagnoses?: string[];
      sourceText?: string;
      reviewGaps?: string;
    },
    userId: string | undefined,
    callbacks: {
      onStart: (event: {
        traceId: string;
        chapterNo: number;
        optimizationMode: 'single' | 'segmented';
        segmentTotal: number;
        strategyLabel: string;
      }) => void;
      onStage?: (event: {
        stage: ChapterOptimizeStage;
        segmentIndex?: number;
        segmentTotal?: number;
        retryCount?: number;
        message?: string;
      }) => void;
      onContent: (text: string) => void;
      onEnd: (event: {
        traceId: string;
        finalDraftText: string;
        operationUsage?: AuthorOperationUsageSnapshot;
        contentSafety?: ReturnType<typeof toContentSafetyScanPayload>;
      }) => void;
      onError: (
        message: string,
        recovery?: ChapterOptimizeSegmentRecovery,
        operationUsage?: AuthorOperationUsageSnapshot
      ) => void;
      onSegmentStart?: (event: { segmentIndex: number; totalSegments: number }) => void;
      onContentReplace?: (text: string) => void;
    },
    signal?: AbortSignal
  ): Promise<void> {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const normalizedChapterNo = this.normalizeChapterNo(chapterNo);
    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapter = knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!chapter) {
      throw new NotFoundException(`未找到第${normalizedChapterNo}章`);
    }

    if (!chapter.content?.trim()) {
      throw new BadRequestException(`第${normalizedChapterNo}章正文为空，无法优化`);
    }

    const { rewriteMode, instruction, planText, sourceText, reviewGaps } =
      assertOptimizeDraftRequest(payload);

    const settings = this.settingsStore.get(projectId)!;
    const personas = this.personasStore.get(projectId)!;
    const usedRelationEvents = this.resolveSelectedRelationEvents(
      projectId,
      payload.selectedEventIds
    );

    callbacks.onStage?.({ stage: 'syncing_context' });
    await this.syncProjectContextToOrchestrator(
      projectId,
      settings,
      personas,
      knowledge,
      usedRelationEvents,
      userId
    );

    const chapterRef = {
      chapterNo: chapter.chapterNo,
      title: chapter.title,
      content: chapter.content,
      updatedAt: chapter.updatedAt,
    };
    const relationEventRefs = usedRelationEvents.map(
      (event): ChapterOptimizeUsedRelationEvent => ({
        id: event.id,
        protagonist: event.protagonist,
        counterparty: event.counterparty,
        summary: event.summary,
        evidenceSnippet: event.evidenceSnippet,
        chapterNo: event.chapterNo,
      })
    );

    const draftSplitSource = resolveDraftSplitSource(chapter.content, sourceText);
    const optimizeConfig = this.resolveChapterOptimizeConfig(projectId);
    const planStrategy = resolveChapterOptimizeLengthStrategy(
      draftSplitSource.length,
      optimizeConfig
    );
    const injectPlan = rewriteMode === 'from-plan';
    const segments =
      planStrategy.mode === 'segmented'
        ? splitIntoSegments(
            draftSplitSource,
            injectPlan ? planText : '',
            planStrategy.segmentCount,
            optimizeConfig.segmentCharSize
          )
        : [];
    const chapterSummaryForRetrieval =
      (chapter.summary && chapter.summary.trim()) || chapter.content.slice(0, 160);

    const execution = resolveOptimizeDraftExecution({
      rewriteMode,
      strategy: {
        ...planStrategy,
        mode: segments.length > 1 ? 'segmented' : 'single',
        segmentCount: Math.max(1, segments.length),
      },
    });
    const templateKey = resolveOptimizeDraftTemplateKey(rewriteMode);
    // 一次改写任务使用任务开始时的指南版本，后续段落不跟随设置变化
    const writingStyleGuideAtTaskStart = sanitizeWritingStyleGuide(
      settings.writingStyleGuide ?? emptyWritingStyleGuide()
    );
    const frozenWritingStyleGuide = buildFrozenWritingStyleGuide(
      writingStyleGuideAtTaskStart,
      templateKey
    );
    const traceId = makeOptimizationId('draft');
    let operationUsage: AuthorOperationUsageSnapshot | undefined;
    const operationId = this.registerAuthorOperation(projectId, traceId);
    callbacks.onStart({
      traceId,
      chapterNo: normalizedChapterNo,
      optimizationMode: execution.optimizationMode,
      segmentTotal: execution.segmentTotal,
      strategyLabel: execution.strategyLabel,
    });

    callbacks.onStage?.({ stage: 'retrieving' });

    const draftParts: string[] = [];
    if (execution.optimizationMode === 'segmented') {
      let plotContext: PlotContextResult | undefined;
      if (!injectPlan && segments.length >= 2) {
        callbacks.onStage?.({ stage: 'preparing_plot_context' });
        const plotResult = await this.preparePlotContext({
          projectId,
          chapter: chapterRef,
          segments,
          traceId,
          operationId,
          chapterSummaryForRetrieval,
          onUsage: (usage) => {
            operationUsage = usage;
          },
          signal,
        });
        if (!plotResult.ok) {
          if (!signal?.aborted) {
            callbacks.onError('情节梳理失败', undefined, operationUsage);
          }
          return;
        }
        plotContext = plotResult.value;
      }
      let previousTail: string | undefined;
      let previousDraft: string | undefined;
      const continuityState =
        !injectPlan && segments.length >= 2 ? new ContinuityStateStore() : undefined;
      for (let i = 0; i < segments.length; i++) {
        // 梳理成功与开始成稿之间可能刚好断开；不要在取消后启动正文调用
        if (signal?.aborted) {
          return;
        }
        const segment = segments[i]!;
        const plotContextSegment = plotContext?.segments.find(
          (item) => item.segmentIndex === i + 1
        );
        const segmentPlotContext = plotContext
          ? {
              chapterSynopsis: plotContext.chapterSynopsis,
              plotChecklist: plotContextSegment?.plotChecklist ?? [],
            }
          : undefined;
        const continuityBoundaries = plotContextSegment?.continuityBoundaries ?? [];
        const continuityScope = continuityState?.beginSegment(
          continuityBoundaries,
          i + 1,
          plotContextSegment?.continuityBoundaryUncertain
        );
        const firstBoundaryAtStart = Boolean(
          continuityBoundaries[0] &&
          segment.originalText.trimStart().startsWith(continuityBoundaries[0].anchor)
        );
        callbacks.onStage?.({
          stage: 'draft_segment',
          segmentIndex: i + 1,
          segmentTotal: segments.length,
        });
        callbacks.onSegmentStart?.({ segmentIndex: i + 1, totalSegments: segments.length });
        const prompt = buildSegmentPrompt({
          segment,
          chapter: chapterRef,
          instruction,
          planText: injectPlan ? planText : '',
          omitOptimizationPlan: !injectPlan,
          appearingCharacters: payload.appearingCharacters,
          selectedRelationEvents: relationEventRefs,
          previousSegmentTail: injectPlan ? previousTail : undefined,
          previousSegmentDraft: injectPlan ? undefined : previousDraft,
          boundaryAnchors: buildSegmentBoundaryAnchors(segment, segments),
          plotContext: segmentPlotContext,
          continuityState:
            continuityState?.format(
              `${segment.originalText}\n${segmentPlotContext?.plotChecklist.join('\n') ?? ''}`,
              continuityScope
                ? firstBoundaryAtStart
                  ? [continuityScope.endTimeline]
                  : [continuityScope.startTimeline, continuityScope.endTimeline]
                : ['main']
            ) || undefined,
          continuityStateEnabled: Boolean(continuityState),
          continuityBoundaries,
          continuityBoundaryUncertain: plotContextSegment?.continuityBoundaryUncertain,
          continuityTimelineGuidance: continuityScope
            ? [
                `未跨边界或未写 timeline 的变化归入：${continuityScope.endTimeline}。`,
                ...continuityScope.boundaryScopes.map(
                  (scope) =>
                    `锚点「${scope.anchor}」之前使用 timeline=${scope.beforeTimeline}，之后使用 timeline=${scope.afterTimeline}。`
                ),
              ].join('\n')
            : undefined,
          totalSegments: segments.length,
          reviewGaps: reviewGaps || undefined,
        });
        const continuitySystemPrompt = continuityState
          ? `${this.taskPromptsService?.resolveTaskSystemPrompt(projectId, templateKey) || CHAPTER_OPTIMIZE_DIRECT_DRAFT_SYSTEM_PROMPT}\n\n${DIRECT_REWRITE_CONTINUITY_SYSTEM_SUFFIX}`
          : undefined;
        let hasStreamedContent = false;
        const draftResult = await this.generateOptimizeDraftSegment({
          projectId,
          operationId,
          onUsage: (usage) => {
            operationUsage = usage;
          },
          prompt,
          chapterNo: normalizedChapterNo,
          planId: payload.planId,
          chapterTitle: chapter.title,
          chapterSummaryForRetrieval,
          instruction,
          optimizationMode: 'segmented',
          segmentIndex: i,
          segmentTotal: segments.length,
          inputSegmentChars: segment.originalText.length,
          maxTokens: calculateSegmentMaxTokensForIndex(
            segment.originalText,
            i,
            segments.length,
            rewriteMode
          ),
          appearingCharacters: payload.appearingCharacters,
          streamToClient: true,
          onContent: (piece) => {
            if (!piece) return;
            if (!hasStreamedContent && i > 0) {
              callbacks.onContent('\n\n');
            }
            hasStreamedContent = true;
            callbacks.onContent(piece);
          },
          onStage: (stage) => callbacks.onStage?.({ stage }),
          templateKey,
          continuityStateMode: Boolean(continuityState),
          systemPromptOverride: continuitySystemPrompt,
          writingStyleGuide: frozenWritingStyleGuide,
        });
        if (!draftResult.ok) {
          callbacks.onError(
            draftResult.errorMessage || `第 ${i + 1}/${segments.length} 段正文生成失败`,
            undefined,
            operationUsage
          );
          return;
        }
        draftParts.push(draftResult.segmentText);
        if (continuityState && continuityScope) {
          const continuityMerge = continuityState.apply(
            draftResult.continuityStateTail ?? '',
            draftResult.segmentText,
            continuityScope.allowedTimelines,
            continuityScope.endTimeline,
            continuityScope.boundaryScopes.length > 0
          );
          console.info(
            `[chapter-optimize] trace_id=${traceId} segment=${i + 1} ` +
              `continuity_tail=${continuityMerge.status} merged=${continuityMerge.mergedCount}`
          );
        }
        previousTail = extractSegmentTailText(draftResult.segmentText);
        previousDraft = draftResult.segmentText;
      }
    } else {
      const userPrompt =
        rewriteMode === 'direct'
          ? buildDirectDraftUserPrompt({
              chapter: chapterRef,
              instruction,
              appearingCharacters: payload.appearingCharacters,
              selectedRelationEvents: relationEventRefs,
            })
          : buildDraftUserPrompt({
              chapter: chapterRef,
              instruction,
              planText,
              sourceText: sourceText || undefined,
              reviewGaps: reviewGaps || undefined,
              appearingCharacters: payload.appearingCharacters,
              selectedRelationEvents: relationEventRefs,
            });
      const promptBasisChars = sourceText ? sourceText.length : chapter.content.length;
      const draftResult = await this.generateOptimizeDraftSegment({
        projectId,
        operationId,
        onUsage: (usage) => {
          operationUsage = usage;
        },
        prompt: userPrompt,
        chapterNo: normalizedChapterNo,
        planId: payload.planId,
        chapterTitle: chapter.title,
        chapterSummaryForRetrieval,
        instruction,
        optimizationMode: 'single',
        segmentIndex: 0,
        segmentTotal: 1,
        inputSegmentChars: promptBasisChars,
        maxTokens: calculateSegmentMaxTokensForIndex(sourceText || chapter.content, 0, 1),
        appearingCharacters: payload.appearingCharacters,
        streamToClient: true,
        onContent: callbacks.onContent,
        onStage: (stage) => callbacks.onStage?.({ stage }),
        templateKey,
        writingStyleGuide: frozenWritingStyleGuide,
      });
      if (!draftResult.ok) {
        callbacks.onError(
          draftResult.errorMessage || '优化正文生成失败',
          undefined,
          operationUsage
        );
        return;
      }
      draftParts.push(draftResult.segmentText);
    }

    const mergedDraft = mergeSegmentDraftTexts(draftParts);
    callbacks.onStage?.({ stage: 'merge_validation' });
    const qualityCheck = validateMergedChapterDraft({ mergedDraft });

    if (!qualityCheck.passed) {
      callbacks.onError(qualityCheck.failures.join('；'), undefined, operationUsage);
      return;
    }

    const changeRate = measureChapterDraftChangeRate(chapter.content, mergedDraft);
    console.info(
      `[chapter-optimize] trace_id=${traceId} 改动量：${changeRate.originalParagraphs} 段中 ` +
        `${changeRate.unchangedParagraphs} 段一字未动（${Math.round(
          changeRate.unchangedRatio * 100
        )}%），字数 ${changeRate.originalChars} -> ${changeRate.draftChars}`
    );

    let finalDraftText = mergedDraft;
    const safety = await this.runContentSafetyForText(
      projectId,
      finalDraftText,
      traceId,
      templateKey,
      (progress) => {
        callbacks.onStage?.({
          stage: progress.stage,
          message: progress.message,
        });
      },
      (usage) => {
        operationUsage = usage;
      },
      operationId
    );

    if (safety.blocked) {
      callbacks.onError(
        formatContentSafetyBlockMessage(safety.blockReason, safety.hits),
        undefined,
        operationUsage
      );
      return;
    }

    finalDraftText = safety.text;
    if (finalDraftText !== mergedDraft) {
      callbacks.onContentReplace?.(finalDraftText);
    }

    callbacks.onEnd({
      traceId,
      finalDraftText,
      operationUsage,
      contentSafety: toContentSafetyScanPayload(safety),
    });
  }

  async optimizeChapterReviewStream(
    projectId: string,
    chapterNo: number,
    payload: {
      instruction?: string;
      planText?: string;
      draftText?: string;
      planId?: string;
      appearingCharacters?: string[];
      selectedEventIds?: string[];
    },
    userId: string | undefined,
    callbacks: {
      onStart: (event: { traceId: string; chapterNo: number }) => void;
      onStage?: (event: { stage: ChapterOptimizeStage }) => void;
      onContent: (text: string) => void;
      onEnd: (event: { traceId: string; reviewText: string; hasMaterialGaps: boolean }) => void;
      onError: (message: string) => void;
    }
  ): Promise<void> {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const normalizedChapterNo = this.normalizeChapterNo(chapterNo);
    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapter = knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!chapter) {
      throw new NotFoundException(`未找到第${normalizedChapterNo}章`);
    }

    const instruction = normalizeInstruction(payload.instruction);
    assertInstruction(instruction);
    const planText = typeof payload.planText === 'string' ? payload.planText.trim() : '';
    assertPlanText(planText);
    const draftText = typeof payload.draftText === 'string' ? payload.draftText.trim() : '';
    assertDraftText(draftText);

    const settings = this.settingsStore.get(projectId)!;
    const personas = this.personasStore.get(projectId)!;
    const usedRelationEvents = this.resolveSelectedRelationEvents(
      projectId,
      payload.selectedEventIds
    );

    callbacks.onStage?.({ stage: 'syncing_context' });
    await this.syncProjectContextToOrchestrator(
      projectId,
      settings,
      personas,
      knowledge,
      usedRelationEvents,
      userId
    );

    const chapterRef = {
      chapterNo: chapter.chapterNo,
      title: chapter.title,
      content: chapter.content,
      updatedAt: chapter.updatedAt,
    };
    const traceId = makeOptimizationId('review');
    callbacks.onStart({ traceId, chapterNo: normalizedChapterNo });
    callbacks.onStage?.({ stage: 'frozen_review' });

    try {
      const reviewText = await this.callOrchestratorGeneratePlainText({
        projectId,
        prompt: buildFrozenReviewUserPrompt({
          chapter: chapterRef,
          instruction,
          planText,
          draftText,
        }),
        templateKey: CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY,
        systemPromptOverride: CHAPTER_OPTIMIZE_FROZEN_REVIEW_SYSTEM_PROMPT,
        maxTokens: 2048,
        context: {
          task: 'chapter.optimize.frozen-review',
          chapterNo: normalizedChapterNo,
          planId: payload.planId,
          retrievalInstruction: instruction,
          retrievalChapterTitle: chapter.title,
          frozenRetrievedEvidence: '',
        },
      });
      const verdict = parseFrozenReviewResult(reviewText);
      if (verdict.reviewText) {
        callbacks.onContent(verdict.reviewText);
      }
      callbacks.onEnd({
        traceId,
        reviewText: verdict.reviewText,
        hasMaterialGaps: verdict.hasMaterialGaps,
      });
    } catch (error) {
      callbacks.onError(error instanceof Error ? error.message : '冻结验收失败');
    }
  }

  async optimizeChapterContinuityReviewStream(
    projectId: string,
    chapterNo: number,
    payload: {
      planText?: string;
      draftText?: string;
      planId?: string;
      appearingCharacters?: string[];
      selectedEventIds?: string[];
    },
    userId: string | undefined,
    callbacks: {
      onStart: (event: { traceId: string; chapterNo: number }) => void;
      onStage?: (event: { stage: ChapterOptimizeStage }) => void;
      onContent: (text: string) => void;
      onEnd: (event: { traceId: string; reviewText: string; hasMaterialGaps: boolean }) => void;
      onError: (message: string) => void;
    }
  ): Promise<void> {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const normalizedChapterNo = this.normalizeChapterNo(chapterNo);
    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapter = knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!chapter) {
      throw new NotFoundException(`未找到第${normalizedChapterNo}章`);
    }

    const planText = typeof payload.planText === 'string' ? payload.planText.trim() : '';
    assertPlanText(planText);
    const draftText = typeof payload.draftText === 'string' ? payload.draftText.trim() : '';
    assertDraftText(draftText);

    const settings = this.settingsStore.get(projectId)!;
    const personas = this.personasStore.get(projectId)!;
    const usedRelationEvents = this.resolveSelectedRelationEvents(
      projectId,
      payload.selectedEventIds
    );

    callbacks.onStage?.({ stage: 'syncing_context' });
    await this.syncProjectContextToOrchestrator(
      projectId,
      settings,
      personas,
      knowledge,
      usedRelationEvents,
      userId
    );

    const chapterRef = {
      chapterNo: chapter.chapterNo,
      title: chapter.title,
      content: chapter.content,
      updatedAt: chapter.updatedAt,
    };
    const traceId = makeOptimizationId('continuity');
    callbacks.onStart({ traceId, chapterNo: normalizedChapterNo });
    callbacks.onStage?.({ stage: 'continuity_review' });

    try {
      const reviewText = await this.callOrchestratorGeneratePlainText({
        projectId,
        prompt: buildContinuityReviewUserPrompt({
          chapter: chapterRef,
          planText,
          draftText,
        }),
        templateKey: CHAPTER_OPTIMIZE_CONTINUITY_REVIEW_TEMPLATE_KEY,
        systemPromptOverride: CHAPTER_OPTIMIZE_CONTINUITY_REVIEW_SYSTEM_PROMPT,
        maxTokens: 2048,
        context: {
          task: CHAPTER_OPTIMIZE_CONTINUITY_REVIEW_TEMPLATE_KEY,
          chapterNo: normalizedChapterNo,
          planId: payload.planId,
          retrievalChapterTitle: chapter.title,
          frozenRetrievedEvidence: '',
        },
      });
      const verdict = parseContinuityReviewResult(reviewText);
      if (verdict.reviewText) {
        callbacks.onContent(verdict.reviewText);
      }
      callbacks.onEnd({
        traceId,
        reviewText: verdict.reviewText,
        hasMaterialGaps: verdict.hasMaterialGaps,
      });
    } catch (error) {
      callbacks.onError(error instanceof Error ? error.message : '连续性自检失败');
    }
  }

  /** 按场创编第 1 步：在划定范围内产出可确认的改写方案，不产出正文。 */
  async optimizeChapterWorkbenchPlanStream(
    projectId: string,
    chapterNo: number,
    payload: {
      operationId?: string;
      instruction?: string;
      profile?: string;
      startOffset?: number;
      endOffset?: number;
      baseUpdatedAt?: string;
      sourceText?: string;
      appearingCharacters?: string[];
    },
    userId: string | undefined,
    callbacks: {
      onStart: (event: { traceId: string; chapterNo: number }) => void;
      onStage?: (event: { stage: ChapterOptimizeStage }) => void;
      onContent: (text: string) => void;
      onEnd: (event: { traceId: string; planText: string }) => void;
      onError: (message: string) => void;
    },
    signal?: AbortSignal
  ): Promise<void> {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const operationId = resolveSceneOperationId(payload.operationId);
    const normalizedChapterNo = this.normalizeChapterNo(chapterNo);
    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapter = knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!chapter) {
      throw new NotFoundException(`未找到第${normalizedChapterNo}章`);
    }

    const request = assertWorkbenchPlanRequest(payload);
    const settings = this.settingsStore.get(projectId)!;
    const personas = this.personasStore.get(projectId)!;

    callbacks.onStage?.({ stage: 'syncing_context' });
    await this.syncProjectContextToOrchestrator(
      projectId,
      settings,
      personas,
      knowledge,
      [],
      userId
    );

    const traceId = makeOptimizationId('plan');
    callbacks.onStart({ traceId, chapterNo: normalizedChapterNo });

    const chapterSummaryForRetrieval =
      (chapter.summary && chapter.summary.trim()) || chapter.content.slice(0, 160);
    let reportedError = false;
    const result = await this.streamOrchestratorPlanGeneration({
      projectId,
      operationId,
      operationType: 'scene-draft',
      phase: 'scene-plan',
      signal,
      userPrompt: buildWorkbenchPlanUserPrompt({
        chapterNo: normalizedChapterNo,
        title: chapter.title,
        instruction: request.instruction,
        rangeText: request.rangeText,
        beforeContext: request.beforeContext,
        afterContext: request.afterContext,
        appearingCharacters: request.appearingCharacters,
      }),
      chapterNo: normalizedChapterNo,
      planId: traceId,
      chapterTitle: chapter.title,
      chapterSummaryForRetrieval,
      instruction: request.instruction,
      inputChapterChars: request.rangeText.length,
      optimizationMode: 'single',
      segmentTotal: 1,
      task: CHAPTER_OPTIMIZE_WORKBENCH_PLAN_SCENE_TEMPLATE_KEY,
      appearingCharacters: request.appearingCharacters,
      templateKey: CHAPTER_OPTIMIZE_WORKBENCH_PLAN_SCENE_TEMPLATE_KEY,
      callbacks: {
        // 方案自己的 traceId 已通过 onStart 发给前端，这里只转发内容与错误
        onStart: () => {},
        onContent: callbacks.onContent,
        onStage: (stage) => callbacks.onStage?.({ stage }),
        onError: (message) => {
          reportedError = true;
          callbacks.onError(message);
        },
      },
    });
    if (!result.ok) {
      if (!reportedError) {
        callbacks.onError('按场创编方案生成失败');
      }
      return;
    }
    callbacks.onEnd({ traceId, planText: result.planText });
  }

  async optimizeChapterWorkbenchDraftStream(
    projectId: string,
    chapterNo: number,
    payload: {
      operationId?: string;
      instruction?: string;
      profile?: string;
      startOffset?: number;
      endOffset?: number;
      baseUpdatedAt?: string;
      sourceText?: string;
      appearingCharacters?: string[];
      mode?: string;
      planText?: string;
    },
    userId: string | undefined,
    callbacks: {
      onStart: (event: {
        traceId: string;
        chapterNo: number;
        optimizationMode: 'single' | 'segmented';
        segmentTotal: number;
        strategyLabel: string;
      }) => void;
      onStage?: (event: {
        stage: ChapterOptimizeStage;
        segmentIndex?: number;
        segmentTotal?: number;
        message?: string;
      }) => void;
      onContent: (text: string) => void;
      onEnd: (event: { traceId: string; finalDraftText?: string }) => void;
      onError: (message: string) => void;
    },
    signal?: AbortSignal
  ): Promise<void> {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const operationId = resolveSceneOperationId(payload.operationId);
    const normalizedChapterNo = this.normalizeChapterNo(chapterNo);
    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapter = knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!chapter) {
      throw new NotFoundException(`未找到第${normalizedChapterNo}章`);
    }

    const request = assertWorkbenchDraftRequest(payload);
    const isSceneRewrite = request.mode === 'from-plan';
    const windows = splitWorkbenchRewriteWindows(request.rangeText);
    const windowTotal = windows.length;

    const settings = this.settingsStore.get(projectId)!;
    const personas = this.personasStore.get(projectId)!;

    callbacks.onStage?.({ stage: 'syncing_context' });
    await this.syncProjectContextToOrchestrator(
      projectId,
      settings,
      personas,
      knowledge,
      [],
      userId
    );

    const templateKey = isSceneRewrite
      ? CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SCENE_TEMPLATE_KEY
      : resolveWorkbenchDraftTemplateKey(request.profile);
    const traceId = makeOptimizationId('draft');
    callbacks.onStart({
      traceId,
      chapterNo: normalizedChapterNo,
      optimizationMode: windowTotal > 1 ? 'segmented' : 'single',
      segmentTotal: windowTotal,
      strategyLabel: isSceneRewrite
        ? '按场创编·按方案成稿'
        : windowTotal > 1
          ? `按场成稿·同场续写 ${windowTotal} 窗`
          : '按场成稿·范围内一次生成',
    });

    const chapterSummaryForRetrieval =
      (chapter.summary && chapter.summary.trim()) || chapter.content.slice(0, 160);
    const draftParts: string[] = [];
    let accumulated = '';

    for (let index = 0; index < windows.length; index += 1) {
      if (signal?.aborted) return;
      const window = windows[index]!;
      const beforeContext =
        index === 0 ? request.beforeContext : accumulated.slice(-WORKBENCH_RANGE_CONTEXT_CHARS);
      const afterFromRange = request.rangeText.slice(
        window.end,
        window.end + WORKBENCH_RANGE_CONTEXT_CHARS
      );
      const afterContext =
        index === windows.length - 1
          ? `${afterFromRange}${request.afterContext}`.slice(0, WORKBENCH_RANGE_CONTEXT_CHARS)
          : afterFromRange;
      const userPrompt = isSceneRewrite
        ? buildWorkbenchSceneDraftUserPrompt({
            chapterNo: normalizedChapterNo,
            title: chapter.title,
            instruction: request.instruction,
            planText: request.planText ?? '',
            rangeText: window.text,
            beforeContext,
            afterContext,
            appearingCharacters: request.appearingCharacters,
          })
        : buildWorkbenchDraftUserPrompt({
            chapterNo: normalizedChapterNo,
            title: chapter.title,
            instruction: request.instruction,
            profile: request.profile,
            rangeText: window.text,
            beforeContext,
            afterContext,
            appearingCharacters: request.appearingCharacters,
            windowIndex: index,
            windowTotal,
          });
      const draftResult = await this.generateOptimizeDraftSegment({
        projectId,
        operationId,
        operationType: 'scene-draft',
        phase: 'scene-draft',
        signal,
        prompt: userPrompt,
        chapterNo: normalizedChapterNo,
        chapterTitle: chapter.title,
        chapterSummaryForRetrieval,
        instruction: request.instruction,
        optimizationMode: windowTotal > 1 ? 'segmented' : 'single',
        segmentIndex: index,
        segmentTotal: windowTotal,
        inputSegmentChars: window.text.length,
        maxTokens: calculateSegmentMaxTokensForIndex(window.text, index, windowTotal),
        appearingCharacters: request.appearingCharacters,
        streamToClient: true,
        onContent: callbacks.onContent,
        onStage: (stage) =>
          callbacks.onStage?.({
            stage,
            segmentIndex: index + 1,
            segmentTotal: windowTotal,
          }),
        templateKey,
      });
      if (!draftResult.ok) {
        callbacks.onError(draftResult.errorMessage || '按场成稿生成失败');
        return;
      }
      draftParts.push(draftResult.segmentText);
      accumulated += draftResult.segmentText;
    }

    const mergedDraft = draftParts.join('');
    const qualityCheck = validateMergedChapterDraft({ mergedDraft });
    if (!qualityCheck.passed) {
      callbacks.onError(qualityCheck.failures.join('；'));
      return;
    }

    callbacks.onEnd({
      traceId,
      finalDraftText: mergedDraft,
    });
  }

  async optimizeChapterWorkbenchReview(
    projectId: string,
    chapterNo: number,
    payload: {
      operationId?: string;
      instruction?: string;
      profile?: string;
      rangeText?: string;
      appearingCharacters?: string[];
    },
    userId?: string
  ): Promise<{ items: ReturnType<typeof parseWorkbenchReviewItems>; traceId: string }> {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const operationId = resolveSceneOperationId(payload.operationId);
    const normalizedChapterNo = this.normalizeChapterNo(chapterNo);
    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapter = knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!chapter) {
      throw new NotFoundException(`未找到第${normalizedChapterNo}章`);
    }

    const request = assertWorkbenchReviewRequest(payload);
    const settings = this.settingsStore.get(projectId)!;
    const personas = this.personasStore.get(projectId)!;
    await this.syncProjectContextToOrchestrator(
      projectId,
      settings,
      personas,
      knowledge,
      [],
      userId
    );

    const traceId = makeOptimizationId('review');
    try {
      const raw = await this.callOrchestratorGeneratePlainText({
        projectId,
        operationId,
        operationType: 'scene-draft',
        phase: 'scene-review',
        prompt: buildWorkbenchReviewUserPrompt({
          chapterNo: normalizedChapterNo,
          title: chapter.title,
          instruction: request.instruction,
          profile: request.profile,
          rangeText: request.rangeText,
          appearingCharacters: request.appearingCharacters,
        }),
        templateKey: CHAPTER_OPTIMIZE_WORKBENCH_REVIEW_TEMPLATE_KEY,
        maxTokens: 2048,
        context: {
          task: CHAPTER_OPTIMIZE_WORKBENCH_REVIEW_TEMPLATE_KEY,
          chapterNo: normalizedChapterNo,
          retrievalInstruction: request.instruction,
          retrievalChapterTitle: chapter.title,
          retrievalChapterSummary:
            (chapter.summary && chapter.summary.trim()) || chapter.content.slice(0, 160),
          frozenRetrievedEvidence: '',
          ...(request.appearingCharacters?.length
            ? { appearingCharacters: request.appearingCharacters }
            : {}),
        },
      });
      return {
        items: parseWorkbenchReviewItems(raw, request.profile),
        traceId,
      };
    } catch (error) {
      const message = await resolveUpstreamFailureMessage(error, '按场成稿检查失败');
      throw new BadGatewayException({ code: 1502, msg: message });
    }
  }

  async optimizeChapterAiReview(
    projectId: string,
    chapterNo: number,
    payload: { draftText?: unknown; appearingCharacters?: unknown },
    userId?: string
  ): Promise<{
    traceId: string;
    rulesVersion: string;
    findings: ReturnType<typeof parseChapterAiReviewFindings>['findings'];
    unverified: ReturnType<typeof parseChapterAiReviewFindings>['unverified'];
  }> {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const normalizedChapterNo = this.normalizeChapterNo(chapterNo);
    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapter = knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!chapter) {
      throw new NotFoundException(`未找到第${normalizedChapterNo}章`);
    }

    let request: ReturnType<typeof assertChapterAiReviewRequest>;
    try {
      request = assertChapterAiReviewRequest(payload);
    } catch (error) {
      throw new BadRequestException({
        code: 1341,
        msg: error instanceof Error ? error.message : '验收请求无效',
      });
    }

    const settings = this.settingsStore.get(projectId)!;
    const enabledRules = selectEnabledChapterReviewRules(settings.chapterReviewRules);
    if (!enabledRules.length) {
      throw new BadRequestException({
        code: 1341,
        msg: '尚未配置已启用的验收规则，请先到项目设置中添加',
      });
    }

    const guardKey = `${projectId}:${normalizedChapterNo}`;
    if (this.chapterAiReviewInFlight.has(guardKey)) {
      throw new ConflictException({
        code: 1345,
        msg: '当前工作稿正在验收中，请等待本轮完成',
      });
    }
    this.chapterAiReviewInFlight.add(guardKey);

    try {
      const personas = this.personasStore.get(projectId)!;
      await this.syncProjectContextToOrchestrator(
        projectId,
        settings,
        personas,
        knowledge,
        [],
        userId
      );

      const traceId = makeOptimizationId('review');
      const result = await this.callOrchestratorGeneratePlainTextDetailed({
        projectId,
        prompt: buildChapterAiReviewUserPrompt({
          chapterNo: normalizedChapterNo,
          title: chapter.title,
          draftText: request.draftText,
          rules: enabledRules,
          appearingCharacters: request.appearingCharacters,
        }),
        templateKey: CHAPTER_AI_REVIEW_TEMPLATE_KEY,
        maxTokens: 4096,
        context: {
          task: CHAPTER_AI_REVIEW_TEMPLATE_KEY,
          chapterNo: normalizedChapterNo,
          retrievalChapterTitle: chapter.title,
          retrievalChapterSummary:
            (chapter.summary && chapter.summary.trim()) || chapter.content.slice(0, 160),
          frozenRetrievedEvidence: '',
          ...(request.appearingCharacters?.length
            ? { appearingCharacters: request.appearingCharacters }
            : {}),
        },
      });

      if (!result.sawEnd || !result.completed) {
        throw new BadGatewayException({
          code: 1342,
          msg: '验收未完成：模型服务未正常结束，请保留工作稿后重试',
        });
      }
      if (result.finishReason && result.finishReason !== 'stop') {
        throw new BadGatewayException({
          code: 1342,
          msg: `验收未完成：模型输出被截断（${result.finishReason}），请重试`,
        });
      }
      if (!result.text || !hasChapterAiReviewPayload(result.text)) {
        throw new BadGatewayException({
          code: 1342,
          msg: '验收未完成：未收到合法的检查结果，请保留工作稿后重试',
        });
      }

      const parsed = parseChapterAiReviewFindings(result.text, {
        draftText: request.draftText,
        rules: enabledRules,
      });
      if (!parsed.findings.length && !parsed.unverified.length && parsed.discarded > 0) {
        throw new BadGatewayException({
          code: 1342,
          msg: '验收未完成：模型返回的发现无法在当前工作稿中核实，请重试',
        });
      }
      return {
        traceId: result.traceId || traceId,
        rulesVersion: computeChapterReviewRulesVersion(enabledRules),
        findings: parsed.findings,
        unverified: parsed.unverified,
      };
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      const message = await resolveUpstreamFailureMessage(error, 'AI 验收失败');
      throw new BadGatewayException({ code: 1342, msg: message });
    } finally {
      this.chapterAiReviewInFlight.delete(guardKey);
    }
  }

  async optimizeChapterAiReviewFix(
    projectId: string,
    chapterNo: number,
    payload: { draftText?: unknown; rulesVersion?: unknown; items?: unknown },
    userId?: string
  ): Promise<{
    traceId: string;
    rulesVersion: string;
    draftText: string;
    applied: ReturnType<typeof applyChapterAiReviewFixes>['applied'];
  }> {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const normalizedChapterNo = this.normalizeChapterNo(chapterNo);
    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapter = knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!chapter) {
      throw new NotFoundException(`未找到第${normalizedChapterNo}章`);
    }

    let request: ReturnType<typeof assertChapterAiReviewFixRequest>;
    try {
      request = assertChapterAiReviewFixRequest(payload);
    } catch (error) {
      throw new BadRequestException({
        code: 1343,
        msg: error instanceof Error ? error.message : '修复请求无效',
      });
    }

    const settings = this.settingsStore.get(projectId)!;
    const enabledRules = selectEnabledChapterReviewRules(settings.chapterReviewRules);
    const rejection = validateChapterAiReviewFixSelections({ request, rules: enabledRules });
    if (rejection) {
      throw new BadRequestException({ code: 1343, msg: rejection });
    }

    const guardKey = `${projectId}:${normalizedChapterNo}`;
    if (this.chapterAiReviewFixInFlight.has(guardKey)) {
      throw new ConflictException({
        code: 1345,
        msg: '当前工作稿正在修复中，请等待本轮完成',
      });
    }
    this.chapterAiReviewFixInFlight.add(guardKey);

    try {
      const personas = this.personasStore.get(projectId)!;
      await this.syncProjectContextToOrchestrator(
        projectId,
        settings,
        personas,
        knowledge,
        [],
        userId
      );

      const traceId = makeOptimizationId('fix');
      const result = await this.callOrchestratorGeneratePlainTextDetailed({
        projectId,
        prompt: buildChapterAiReviewFixUserPrompt({
          chapterNo: normalizedChapterNo,
          title: chapter.title,
          draftText: request.draftText,
          rules: enabledRules,
          items: request.items,
        }),
        templateKey: CHAPTER_AI_REVIEW_FIX_TEMPLATE_KEY,
        maxTokens: 4096,
        context: {
          task: CHAPTER_AI_REVIEW_FIX_TEMPLATE_KEY,
          chapterNo: normalizedChapterNo,
          retrievalChapterTitle: chapter.title,
          retrievalChapterSummary:
            (chapter.summary && chapter.summary.trim()) || chapter.content.slice(0, 160),
          frozenRetrievedEvidence: '',
        },
      });

      if (!result.sawEnd || !result.completed) {
        throw new BadGatewayException({
          code: 1344,
          msg: '修复未完成：模型服务未正常结束，请保留工作稿后重试',
        });
      }
      if (result.finishReason && result.finishReason !== 'stop') {
        throw new BadGatewayException({
          code: 1344,
          msg: `修复未完成：模型输出被截断（${result.finishReason}），请重试`,
        });
      }

      const parsed = parseChapterAiReviewFixResult(result.text, request.items);
      if (!parsed.ok) {
        throw new BadGatewayException({ code: 1344, msg: parsed.message });
      }
      const applied = applyChapterAiReviewFixes(
        request.draftText,
        request.items,
        parsed.replacements
      );
      return {
        traceId: result.traceId || traceId,
        rulesVersion: computeChapterReviewRulesVersion(enabledRules),
        draftText: applied.draftText,
        applied: applied.applied,
      };
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      const message = await resolveUpstreamFailureMessage(error, 'AI 修复失败');
      throw new BadGatewayException({ code: 1344, msg: message });
    } finally {
      this.chapterAiReviewFixInFlight.delete(guardKey);
    }
  }

  async optimizeChapterWorkbenchFixSpanStream(
    projectId: string,
    chapterNo: number,
    payload: {
      operationId?: string;
      spanText?: string;
      instruction?: string;
      profile?: string;
      beforeContext?: string;
      afterContext?: string;
      appearingCharacters?: string[];
    },
    userId: string | undefined,
    callbacks: {
      onStart: (event: { traceId: string; chapterNo: number }) => void;
      onStage?: (event: { stage: ChapterOptimizeStage }) => void;
      onContent: (text: string) => void;
      onEnd: (event: { traceId: string; finalDraftText?: string }) => void;
      onError: (message: string) => void;
    },
    signal?: AbortSignal
  ): Promise<void> {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const operationId = resolveSceneOperationId(payload.operationId);
    const normalizedChapterNo = this.normalizeChapterNo(chapterNo);
    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapter = knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!chapter) {
      throw new NotFoundException(`未找到第${normalizedChapterNo}章`);
    }

    const request = assertWorkbenchFixSpanRequest(payload);
    const settings = this.settingsStore.get(projectId)!;
    const personas = this.personasStore.get(projectId)!;

    callbacks.onStage?.({ stage: 'syncing_context' });
    await this.syncProjectContextToOrchestrator(
      projectId,
      settings,
      personas,
      knowledge,
      [],
      userId
    );

    const traceId = makeOptimizationId('draft');
    callbacks.onStart({ traceId, chapterNo: normalizedChapterNo });
    callbacks.onStage?.({ stage: 'retrieving' });

    const chapterSummaryForRetrieval =
      (chapter.summary && chapter.summary.trim()) || chapter.content.slice(0, 160);
    const draftResult = await this.generateOptimizeDraftSegment({
      projectId,
      operationId,
      operationType: 'scene-draft',
      phase: 'scene-fix-span',
      signal,
      prompt: buildWorkbenchFixSpanUserPrompt(request),
      chapterNo: normalizedChapterNo,
      chapterTitle: chapter.title,
      chapterSummaryForRetrieval,
      instruction: request.instruction,
      optimizationMode: 'single',
      segmentIndex: 0,
      segmentTotal: 1,
      inputSegmentChars: request.spanText.length,
      maxTokens: calculateSegmentMaxTokensForIndex(request.spanText, 0, 1),
      appearingCharacters: request.appearingCharacters,
      streamToClient: true,
      onContent: callbacks.onContent,
      onStage: (stage) => callbacks.onStage?.({ stage }),
      templateKey: CHAPTER_OPTIMIZE_WORKBENCH_FIX_SPAN_TEMPLATE_KEY,
    });
    if (!draftResult.ok) {
      callbacks.onError(draftResult.errorMessage || '点句修复失败');
      return;
    }
    callbacks.onEnd({
      traceId,
      finalDraftText: draftResult.segmentText,
    });
  }

  async applyChapterOptimization(
    projectId: string,
    chapterNo: number,
    payload: {
      draftText?: string;
      expectedChapterUpdatedAt?: string;
      planId?: string;
      preserveSummary?: boolean;
      expectedChapterId?: string;
    },
    userId?: string,
    segmentApplyHooks?: {
      onPrepared: (prepared: { contentHash: string; updatedAt: string }) => Promise<void>;
      onCommitted: () => void;
    }
  ) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const normalizedChapterNo = this.normalizeChapterNo(chapterNo);
    const knowledge = this.knowledgeStore.get(projectId)!;
    const storedChapter = payload.expectedChapterId
      ? await this.readChapterById(projectId, payload.expectedChapterId)
      : knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!storedChapter) {
      throw new NotFoundException(`未找到第${normalizedChapterNo}章`);
    }
    const basis = formalChapterBasis(
      payload.expectedChapterId
        ? { ...storedChapter, chapterId: payload.expectedChapterId }
        : storedChapter,
      true
    );
    const baseUpdatedAt = new Date(storedChapter.updatedAt);

    const draftText = typeof payload.draftText === 'string' ? payload.draftText.trim() : '';
    assertDraftText(draftText);

    const safety = await this.runContentSafetyForText(
      projectId,
      draftText,
      payload.planId || makeOptimizationId('draft'),
      'chapter.optimize.apply'
    );
    if (safety.blocked) {
      throw new BadRequestException({
        code: 1325,
        msg: formatContentSafetyBlockMessage(
          safety.blockReason || '内容安全扫描未通过，已阻断应用',
          safety.hits
        ),
        hits: safety.hits,
        traceId: safety.traceId,
      });
    }
    const safeDraftText = safety.text;

    const expected = parseExpectedUpdatedAt(payload.expectedChapterUpdatedAt);
    try {
      ensureChapterVersionMatches(normalizedChapterNo, expected, baseUpdatedAt);
    } catch (error) {
      if (error instanceof ChapterVersionConflictError) {
        throw new BadRequestException({
          code: 1307,
          msg: '章节正文已被其他操作更新，请重新拉取后再发起优化',
          chapterNo: normalizedChapterNo,
          expected: error.expected,
          actual: error.actual,
        });
      }
      throw error;
    }

    const nextHash = hashChapterContent(safeDraftText);
    let reindexSummaryVector = false;
    const chapter = await this.commitFormalChapter(
      projectId,
      normalizedChapterNo,
      basis,
      (current, _knowledge, now) => {
        if (!current) throw new ChapterEditConflictError('Saved chapter no longer exists');
        const summary = resolveChapterSummaryOnOptimizeApply({
          preserveSummary: payload.preserveSummary,
          content: safeDraftText,
          existing: current,
          now,
        });
        reindexSummaryVector = summary.reindexSummaryVector;
        const previousHash = current.contentHash ?? hashChapterContent(current.content);
        return {
          chapter: {
            ...current,
            ...captureChapterHistory(
              current,
              { title: current.title, content: safeDraftText },
              'optimization',
              now
            ),
            content: safeDraftText,
            contentHash: nextHash,
            summary: summary.summary,
            summarySource: summary.summarySource,
            summaryUpdatedAt: summary.summaryUpdatedAt,
            ...(reindexSummaryVector ? { summaryContentVersion: nextHash } : {}),
            updatedAt: now,
          },
          legacyPersonaBasis: previousHash !== nextHash ? previousHash : undefined,
          incrementIndexVersion: true,
        };
      },
      segmentApplyHooks && {
        onPrepared: (updatedAt) =>
          segmentApplyHooks.onPrepared({
            contentHash: nextHash,
            updatedAt: updatedAt.toISOString(),
          }),
        onCommitted: () => segmentApplyHooks.onCommitted(),
      }
    );

    const settingsForApply = this.settingsStore.get(projectId)!;
    if (settingsForApply.updatePersonaOnSave !== false) {
      await this.syncPersonaGraphFromChapter(
        projectId,
        chapter.chapterNo,
        safeDraftText,
        chapter.title,
        userId,
        chapter.chapterId
      );
    }

    if (reindexSummaryVector) {
      void this.indexChapterSummaryVector(projectId, chapter).catch((error) => {
        console.error(
          `[indexChapterSummaryVector] project=${projectId} chapter=${normalizedChapterNo} failed:`,
          error
        );
      });
    }

    return {
      chapter: {
        chapterNo: chapter.chapterNo,
        chapterId: chapter.chapterId,
        title: chapter.title,
        content: chapter.content,
        summary: chapter.summary,
        summarySource: chapter.summarySource,
        summaryUpdatedAt: chapter.summaryUpdatedAt,
        updatedAt: chapter.updatedAt,
        isLocked: chapter.isLocked,
      },
    };
  }

  exportProjectChaptersTxt(projectId: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor', 'viewer']);
    }
    const project = this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapters = knowledge.chapters.filter((item) => item.content?.trim());
    if (chapters.length === 0) {
      throw new BadRequestException({
        code: 1316,
        msg: '当前项目暂无可导出的章节正文',
      });
    }

    const body = buildChaptersTxtExport(
      chapters.map((chapter) => ({
        chapterNo: chapter.chapterNo,
        title: chapter.title,
        content: chapter.content,
      }))
    );

    return {
      filename: buildChaptersExportFilename(project.name || projectId),
      body,
    };
  }

  private normalizeChapterNo(chapterNo: number) {
    const normalized = Number(chapterNo);
    if (!Number.isFinite(normalized) || normalized <= 0) {
      throw new BadRequestException('chapterNo 必须为正整数');
    }
    return normalized;
  }

  addMember(projectId: string, actorId: string, targetUserId: unknown, role: unknown) {
    return this.commitProjectMemberEdit(projectId, actorId, {
      type: 'assign',
      userId: targetUserId,
      role,
    });
  }

  removeMember(projectId: string, actorId: string, targetUserId: string) {
    return this.commitProjectMemberEdit(projectId, actorId, {
      type: 'remove',
      userId: targetUserId,
    });
  }

  private async commitProjectMemberEdit(
    projectId: string,
    actorId: string,
    edit: ProjectMemberEdit
  ): Promise<ProjectMember[]> {
    try {
      if (usePostgresPersistence()) {
        this.assertProjectId(projectId);
        let committed: ProjectMember[] = [];
        await this.pgSyncQueue.enqueue(async () => {
          committed = await this.prisma.$transaction(async (tx) => {
            // Serialize owner changes even if a second writer reaches this project.
            const locked = await tx.$queryRaw<Array<{ id: string }>>`
              SELECT p.id FROM projects p
              WHERE p.id = ${projectId} AND EXISTS (
                SELECT 1 FROM project_members m
                WHERE m.project_id = p.id AND m.user_id = ${actorId} AND m.role = 'owner'
              ) FOR NO KEY UPDATE OF p
            `;
            if (!locked.length) throw new NotFoundException(`未找到项目: ${projectId}`);
            // Recheck the actor after acquiring the lock in case another transaction was ahead of us.
            const project = await tx.project.findFirst({
              where: { id: projectId, members: { some: { userId: actorId, role: 'owner' } } },
              select: {
                members: {
                  select: { userId: true, projectId: true, role: true, createdAt: true },
                  orderBy: { createdAt: 'asc' },
                },
              },
            });
            if (!project) throw new NotFoundException(`未找到项目: ${projectId}`);
            const current = project.members.map((member) => ({
              ...member,
              role: member.role as ProjectMember['role'],
            }));
            const staged = this.stageProjectMemberEdit(projectId, actorId, current, edit);
            await this.writePostgresMemberEdit(tx, projectId, staged);
            return staged.members;
          });
          this.publishProjectMembers(projectId, committed);
          this.lastActingUserIdByProject.set(projectId, actorId);
        });
        return committed;
      }

      this.projectCore.checkAccess(projectId, actorId, ['owner']);
      this.getProjectOrThrow(projectId);
      const current = this.members.filter((member) => member.projectId === projectId);
      const staged = this.stageProjectMemberEdit(projectId, actorId, current, edit);
      if (staged.type === 'assign' && !this.authService.hasUser(staged.target.userId)) {
        throw new NotFoundException('目标账号不存在');
      }
      if (staged.changed) {
        const payload = this.buildPersistedPayload();
        payload.members = payload.members.filter((member) => member.projectId !== projectId);
        payload.members.push(
          ...staged.members.map((member) => ({
            ...member,
            createdAt: member.createdAt.toISOString(),
          }))
        );
        this.writeJsonMirror(payload);
        this.publishProjectMembers(projectId, staged.members);
      }
      this.lastActingUserIdByProject.set(projectId, actorId);
      return staged.members;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      console.error('[persistence] 项目成员变更未提交', error);
      throw new InternalServerErrorException('项目成员变更未提交，请稍后重试');
    }
  }

  private stageProjectMemberEdit(
    projectId: string,
    actorId: string,
    current: ProjectMember[],
    edit: ProjectMemberEdit
  ): StagedProjectMemberEdit {
    if (edit.type === 'assign') {
      const { userId, role } = edit;
      if (typeof userId !== 'string' || !userId.trim()) {
        throw new BadRequestException('userId 不能为空');
      }
      if (role !== 'editor' && role !== 'viewer') {
        throw new BadRequestException('role 必须为 editor 或 viewer');
      }
      if (userId === actorId) {
        throw new BadRequestException('不能修改自己的成员角色');
      }
      const existing = current.find((member) => member.userId === userId);
      const target: ProjectMember = {
        userId,
        projectId,
        role,
        createdAt: existing?.createdAt ?? new Date(),
      };
      if (existing?.role === role) {
        return { type: 'assign', target, members: current, changed: false };
      }
      const members = existing
        ? current.map((member) => (member === existing ? target : member))
        : [...current, target];
      return { type: 'assign', target, members, changed: true };
    }

    const { userId } = edit;
    if (!userId.trim()) {
      throw new BadRequestException('memberId 不能为空');
    }
    const existing = current.find((member) => member.userId === userId);
    if (!existing) {
      return { type: 'remove', userId, members: current, changed: false };
    }
    if (
      existing.role === 'owner' &&
      !current.some((member) => member.role === 'owner' && member.userId !== userId)
    ) {
      throw new BadRequestException('项目必须至少保留一位所有者');
    }
    return {
      type: 'remove',
      userId,
      members: current.filter((member) => member !== existing),
      changed: true,
    };
  }

  private async writePostgresMemberEdit(
    tx: Prisma.TransactionClient,
    projectId: string,
    edit: StagedProjectMemberEdit
  ): Promise<void> {
    if (edit.type === 'assign') {
      const { userId, role } = edit.target;
      if (!(await tx.user.findUnique({ where: { id: userId }, select: { id: true } }))) {
        throw new NotFoundException('目标账号不存在');
      }
      if (edit.changed) {
        await tx.projectMember.upsert({
          where: { userId_projectId: { userId, projectId } },
          create: edit.target,
          update: { role },
        });
      }
    } else if (edit.changed) {
      await tx.projectMember.delete({
        where: { userId_projectId: { userId: edit.userId, projectId } },
      });
    }
  }

  private publishProjectMembers(projectId: string, members: ProjectMember[]): void {
    const others = this.members.filter((member) => member.projectId !== projectId);
    this.members.splice(0, this.members.length, ...others, ...members);
  }

  async getMembers(projectId: string, actorId: string) {
    this.checkAccess(projectId, actorId, ['owner', 'editor', 'viewer']);
    this.getProjectOrThrow(projectId);
    if (usePostgresPersistence()) {
      const rows = await this.prisma.projectMember.findMany({
        where: { projectId },
        orderBy: { createdAt: 'asc' },
      });
      return rows.map((row) => ({ ...row, role: row.role as ProjectMember['role'] }));
    }
    return this.members.filter((member) => member.projectId === projectId);
  }

  checkAccess(projectId: string, userId: string, allowedRoles?: ('owner' | 'editor' | 'viewer')[]) {
    this.assertProjectId(projectId);
    const member =
      this.projectCore?.scopedMember(projectId, userId) ??
      this.members.find((m) => m.projectId === projectId && m.userId === userId);
    if (!member) {
      throw new NotFoundException(`用户无权访问项目: ${projectId}`);
    }

    if (allowedRoles && !allowedRoles.includes(member.role)) {
      throw new NotFoundException(`用户权限不足，需要: ${allowedRoles.join('或')}`);
    }

    this.lastActingUserIdByProject.set(projectId, userId);
    return member;
  }

  /**
   * AQ-380：章节精修冻结所需的最小只读材料快照。
   * 仅读章节正文 / 版本与项目 systemPrompt、分段设置，不产生任何副作用。
   * 不做权限校验——调用方必须先 `checkAccess(projectId, userId, ['owner','editor'])`。
   */
  getChapterRefinementSource(
    projectId: string,
    chapterNo: number
  ): {
    chapterNo: number;
    title: string;
    content: string;
    updatedAt: Date;
    systemPromptText: string;
    chapterOptimizeSegmentCharSize: number;
  } | null {
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const normalizedChapterNo = this.normalizeChapterNo(chapterNo);
    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapter = knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!chapter) {
      return null;
    }
    const settings = this.settingsStore.get(projectId)!;
    return {
      chapterNo: chapter.chapterNo,
      title: chapter.title,
      content: chapter.content,
      updatedAt: chapter.updatedAt,
      systemPromptText: settings.systemPromptText,
      chapterOptimizeSegmentCharSize: settings.chapterOptimizeSegmentCharSize,
    };
  }

  private getLatestIndexJob(projectId: string) {
    this.ensureProjectState(projectId);
    return this.indexJobsStore.get(projectId)![0] || null;
  }

  private getLatestSummaryJob(projectId: string) {
    this.ensureProjectState(projectId);
    return this.summarizeJobsStore.get(projectId)![0] || null;
  }

  private writeJsonMirror(
    payload: PersistedProjectState,
    cleanupProjectIds = [...this.jsonDocumentCleanupProjectIds]
  ) {
    if (this.jsonWorkspaceUnreadable) {
      throw new Error('项目工作区档案不可读取，已保留原文件');
    }
    const targetDir = dirname(this.storagePath);
    if (!existsSync(targetDir)) {
      mkdirSync(targetDir, { recursive: true });
    }
    const tempPath = `${this.storagePath}.${randomUUID()}.tmp`;
    try {
      const state = cleanupProjectIds.length
        ? { ...payload, cleanupProjectDocumentIds: cleanupProjectIds }
        : payload;
      writeFileSync(tempPath, JSON.stringify(state, null, 2), { encoding: 'utf8', flag: 'wx' });
      for (let attempt = 0; ; attempt++) {
        try {
          renameSync(tempPath, this.storagePath);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (
            process.platform !== 'win32' ||
            (code !== 'EPERM' && code !== 'EBUSY') ||
            attempt >= 4
          ) {
            throw error;
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
      }
    } finally {
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath);
      } catch {
        // Preserve the original write or rename error.
      }
    }
  }

  private persistState() {
    this.writeJsonMirror(this.buildPersistedPayload());
  }

  private async persistStateAndAwaitPgSync(scope: WorkspaceChapterWrite): Promise<void> {
    if (!usePostgresPersistence()) {
      this.writeJsonMirror(this.buildPersistedPayload(scope));
      scope.onDurable?.();
      return;
    }

    const { projectId, formalBasis, stagedChapter } = scope;
    if (!formalBasis || !stagedChapter) {
      throw new Error('[persistence] PostgreSQL 正文写入必须提供目标章节和编辑基准');
    }
    try {
      const committed = await upsertChapterInPostgres(
        this.prisma,
        projectId,
        storeChapter(stagedChapter),
        scope.incrementIndexVersion ? { incrementIndexVersion: true } : undefined,
        formalBasis,
        {
          legacyPersonaContentHash: scope.legacyPersonaContentHash,
          workbenchDraft: scope.workbenchDraft,
        }
      );
      stagedChapter.chapterId = committed.chapterId;
      stagedChapter.chapterNo = committed.chapterNo;
      stagedChapter.structuredInfo = committed.structuredInfo;
      scope.onDurable?.(committed.indexVersion);
      if (committed.chapterNo !== scope.chapterNo) {
        try {
          const refreshed = await this.readChapterKnowledgeFromPostgres(projectId);
          const live = this.knowledgeStore.get(projectId)!;
          live.chapters = refreshed.chapters;
          live.workbenchStructuredByChapter = refreshed.workbenchStructuredByChapter;
        } catch (error) {
          console.warn('[persistence] 保存后目录缓存刷新失败', error);
        }
      }
    } catch (err) {
      if (!(err instanceof ChapterEditConflictError)) {
        console.error('[persistence] workspace PG 同步失败', err);
      }
      throw err;
    }
  }

  private excludeWorkspaceProject(payload: PersistedProjectState, id: string): void {
    payload.projects = payload.projects.filter((project) => project.id !== id);
    payload.members = payload.members.filter((member) => member.projectId !== id);
    delete payload.settings[id];
    delete payload.personas[id];
    delete payload.knowledge[id];
    delete payload.indexJobs[id];
    delete payload.summarizeJobs[id];
    delete payload.relationEvents[id];
    delete payload.identityRelations[id];
    if (payload.structuredParseTasks) delete payload.structuredParseTasks[id];
  }

  private buildPersistedPayload(chapterScope?: WorkspaceChapterWrite): PersistedProjectState {
    const payload: PersistedProjectState = {
      projects: this.projects.map((project) => ({
        ...project,
        createdAt: project.createdAt.toISOString(),
        updatedAt: project.updatedAt.toISOString(),
      })),
      members: this.members.map((member) => ({
        ...member,
        createdAt: member.createdAt.toISOString(),
      })),
      settings: {},
      personas: {},
      knowledge: {},
      indexJobs: {},
      summarizeJobs: {},
      relationEvents: {},
      identityRelations: {},
    };

    for (const { id } of this.projects) {
      const tasks = this.structuredParseTasksStore?.get(id);
      if (tasks?.length) (payload.structuredParseTasks ??= {})[id] = tasks;
    }

    for (const [projectId, settings] of this.settingsStore.entries()) {
      this.patchSettingsDefaults(settings);
      payload.settings[projectId] = {
        ...this.jsonSettingsExtras.get(projectId),
        ...serializeProjectSettingsForJsonMirror({
          ...settings,
          activePersonaId: settings.activePersonaId ?? null,
        }),
      };
    }

    for (const [projectId, personas] of this.personasStore.entries()) {
      const stagedPersonas =
        chapterScope?.projectId === projectId ? chapterScope.stagedPersonas : undefined;
      payload.personas[projectId] = personas.map((saved) => {
        const persona = stagedPersonas?.get(saved.id) ?? saved;
        return {
          ...persona,
          createdAt: persona.createdAt.toISOString(),
          updatedAt: persona.updatedAt.toISOString(),
        };
      });
    }

    for (const [projectId, knowledge] of this.knowledgeStore.entries()) {
      const scope = chapterScope?.projectId === projectId ? chapterScope : undefined;
      const staged = scope?.stagedChapter;
      const chapters =
        staged && !knowledge.chapters.some(({ chapterNo }) => chapterNo === staged.chapterNo)
          ? [...knowledge.chapters, staged].sort((a, b) => a.chapterNo - b.chapterNo)
          : knowledge.chapters;
      const draftEntries = Object.entries(knowledge.workbenchStructuredByChapter ?? {}).filter(
        ([key, entry]) =>
          !staged || key !== String(staged.chapterNo) || entry !== scope?.workbenchDraft
      );
      payload.knowledge[projectId] = {
        outlineSummary: knowledge.outlineSummary,
        chapters: chapters.map((saved) => {
          const chapter = staged?.chapterNo === saved.chapterNo ? staged : saved;
          return storeChapter(chapter);
        }),
        ...(draftEntries.length > 0
          ? { workbenchStructuredByChapter: Object.fromEntries(draftEntries) }
          : {}),
        indexVersion: knowledge.indexVersion + (scope?.incrementIndexVersion ? 1 : 0),
        lastIndexedAt: knowledge.lastIndexedAt ? knowledge.lastIndexedAt.toISOString() : null,
      };
    }

    for (const [projectId, jobs] of this.indexJobsStore.entries()) {
      payload.indexJobs[projectId] = jobs.map((job) => ({
        ...job,
        createdAt: job.createdAt.toISOString(),
        completedAt: job.completedAt ? job.completedAt.toISOString() : null,
      }));
    }

    for (const [projectId, jobs] of this.summarizeJobsStore.entries()) {
      payload.summarizeJobs[projectId] = jobs.map((job) => ({
        ...job,
        createdAt: job.createdAt.toISOString(),
        completedAt: job.completedAt ? job.completedAt.toISOString() : null,
      }));
    }

    for (const [projectId, events] of this.relationEventsStore.entries()) {
      payload.relationEvents[projectId] = events.map((event) => ({
        ...event,
        createdAt: event.createdAt.toISOString(),
        updatedAt: event.updatedAt.toISOString(),
        deletedAt: event.deletedAt ? event.deletedAt.toISOString() : null,
      }));
    }

    for (const [projectId, relations] of this.identityRelationsStore.entries()) {
      payload.identityRelations[projectId] = relations.map((relation) => ({
        ...relation,
        createdAt: relation.createdAt.toISOString(),
        updatedAt: relation.updatedAt.toISOString(),
      }));
    }

    return payload;
  }

  private restoreStateFromDisk(): RestoredWorkspace | null {
    if (!existsSync(this.storagePath)) {
      return null;
    }

    try {
      const raw = readFileSync(this.storagePath, 'utf8');
      const decoded: unknown = JSON.parse(raw);
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
        throw new Error('项目工作区档案格式无效');
      }
      const parsed = decoded as PersistedProjectState & {
        cleanupProjectDocumentIds?: unknown;
      };
      const restored = this.mapPersistedToRuntime(parsed);
      const knownSettingsKeys = new Set(
        Object.keys(
          serializeProjectSettingsForJsonMirror(this.createDefaultProjectSettings(new Date(0)))
        )
      );
      knownSettingsKeys.add('eventCardMemoryEnabled');
      knownSettingsKeys.add('generateEventCardsOnSave');
      for (const [projectId, settings] of Object.entries(parsed.settings ?? {})) {
        const extras = Object.fromEntries(
          Object.entries(settings).filter(([key]) => !knownSettingsKeys.has(key))
        );
        if (Object.keys(extras).length) this.jsonSettingsExtras.set(projectId, extras);
      }
      if (Array.isArray(parsed.cleanupProjectDocumentIds)) {
        const liveProjectIds = new Set(restored.projects.map(({ id }) => id));
        for (const id of parsed.cleanupProjectDocumentIds) {
          if (typeof id === 'string' && !liveProjectIds.has(id)) {
            this.jsonDocumentCleanupProjectIds.add(id);
          }
        }
      }
      return restored;
    } catch {
      this.jsonWorkspaceUnreadable = true;
      console.error('[persistence] 项目工作区档案读取失败，已保留原文件');
      return null;
    }
  }

  private mapStoredProjectSettings(
    value: PersistedProjectState['settings'][string]
  ): ProjectSettings {
    const settings = this.createDefaultProjectSettings(new Date(value.updatedAt));
    settings.systemPromptText = value.systemPromptText;
    settings.activePersonaId = value.activePersonaId ?? null;
    settings.chapterSummaryPromptCount = clampChapterSummaryPromptCount(
      value.chapterSummaryPromptCount
    );
    settings.chapterSummaryMemoryCount = clampChapterSummaryMemoryCount(
      value.chapterSummaryMemoryCount
    );
    settings.generationTemperature = clampGenerationTemperature(value.generationTemperature);
    applyProjectSettingsJsonExtensions(settings, value);
    return settings;
  }

  private mapPersistedToRuntime(parsed: PersistedProjectState): RestoredWorkspace {
    return {
      projects: (parsed.projects || []).map((project) => ({
        ...project,
        createdAt: new Date(project.createdAt),
        updatedAt: new Date(project.updatedAt),
      })),
      members: (parsed.members || []).map((member) => ({
        ...member,
        createdAt: new Date(member.createdAt),
      })),
      settings: Object.fromEntries(
        Object.entries(parsed.settings || {}).map(([projectId, value]) => [
          projectId,
          this.mapStoredProjectSettings(value),
        ])
      ),
      personas: Object.fromEntries(
        Object.entries(parsed.personas || {}).map(([projectId, personas]) => [
          projectId,
          (personas || []).map((persona) => {
            const graph = normalizePersonaGraphFields(persona);
            return {
              ...persona,
              ...graph,
              state:
                typeof persona.state === 'string' && persona.state.trim()
                  ? persona.state
                  : '待更新',
              createdAt: new Date(persona.createdAt),
              updatedAt: new Date(persona.updatedAt),
            };
          }),
        ])
      ),
      knowledge: Object.fromEntries(
        Object.entries(parsed.knowledge || {}).map(([projectId, knowledge]) => [
          projectId,
          {
            outlineSummary: knowledge.outlineSummary,
            chapters: (knowledge.chapters || []).map((chapter) =>
              mapStoredChapter(projectId, chapter)
            ),
            workbenchStructuredByChapter: this.parsePersistedWorkbenchStructuredDrafts(
              knowledge.workbenchStructuredByChapter
            ),
            indexVersion: knowledge.indexVersion,
            lastIndexedAt: knowledge.lastIndexedAt ? new Date(knowledge.lastIndexedAt) : null,
          },
        ])
      ),
      indexJobs: Object.fromEntries(
        Object.entries(parsed.indexJobs || {}).map(([projectId, jobs]) => [
          projectId,
          (jobs || []).map((job) => ({
            ...job,
            mode: job.mode as IndexMode,
            status: job.status as IndexJobStatus,
            createdAt: new Date(job.createdAt),
            completedAt: job.completedAt ? new Date(job.completedAt) : null,
          })),
        ])
      ),
      summarizeJobs: Object.fromEntries(
        Object.entries(parsed.summarizeJobs || {}).map(([projectId, jobs]) => [
          projectId,
          (jobs || []).map(restoreSummaryJob),
        ])
      ),
      relationEvents: Object.fromEntries(
        Object.entries(parsed.relationEvents || {}).map(([projectId, events]) => [
          projectId,
          (events || []).map((event) => {
            const protagonist = event.protagonist?.trim() || '主角';
            const counterparty = event.counterparty?.trim() || '';
            return {
              id: event.id,
              projectId: event.projectId,
              protagonist,
              counterparty,
              actors: resolveRelationEventActors(event.actors, protagonist, counterparty),
              summary: event.summary,
              evidenceSnippet: event.evidenceSnippet,
              chapterNo:
                typeof event.chapterNo === 'number' && Number.isFinite(event.chapterNo)
                  ? event.chapterNo
                  : null,
              protagonistPersonaId:
                typeof event.protagonistPersonaId === 'string' ? event.protagonistPersonaId : null,
              counterpartyPersonaId:
                typeof event.counterpartyPersonaId === 'string'
                  ? event.counterpartyPersonaId
                  : null,
              createdAt: new Date(event.createdAt),
              updatedAt: new Date(event.updatedAt),
              deletedAt: event.deletedAt ? new Date(event.deletedAt) : null,
            };
          }),
        ])
      ),
      structuredParseTasks: Object.fromEntries(
        Object.entries(parsed.structuredParseTasks ?? {})
          .filter(([, records]) => Array.isArray(records))
          .map(([projectId, records]) => [
            projectId,
            records.filter(
              (row) =>
                row &&
                Number.isSafeInteger(row.chapterNo) &&
                row.chapterNo > 0 &&
                ['chapter', 'workbench'].includes(row.target) &&
                ['chapter', 'workbench'].includes(row.mode) &&
                ['processing', 'completed', 'failed'].includes(row.status) &&
                typeof row.attemptId === 'string' &&
                typeof row.updatedAt === 'string' &&
                typeof row.expiresAt === 'string'
            ),
          ])
      ),
      identityRelations: Object.fromEntries(
        Object.entries(parsed.identityRelations || {}).map(([projectId, relations]) => [
          projectId,
          (relations || []).map((relation) => ({
            id: relation.id,
            projectId: relation.projectId,
            fromPersonaId: relation.fromPersonaId,
            toPersonaId: relation.toPersonaId,
            relation: relation.relation,
            source: relation.source === 'manual' ? 'manual' : 'llm',
            chapterNo:
              typeof relation.chapterNo === 'number' && Number.isFinite(relation.chapterNo)
                ? relation.chapterNo
                : null,
            evidenceSnippet: relation.evidenceSnippet,
            createdAt: new Date(relation.createdAt),
            updatedAt: new Date(relation.updatedAt),
          })),
        ])
      ),
    };
  }

  private applyRestoredWorkspace(restored: RestoredWorkspace) {
    this.projectCore.replaceCommitted(restored.projects, restored.members);
    this.settingsStore.clear();
    this.personasStore.clear();
    this.knowledgeStore.clear();
    this.indexJobsStore.clear();
    this.summarizeJobsStore.clear();
    this.relationEventsStore.clear();
    this.identityRelationsStore.clear();
    this.hydrateMap(this.settingsStore, restored.settings);
    this.hydrateMap(this.personasStore, restored.personas);
    this.hydrateMap(this.knowledgeStore, restored.knowledge);
    this.hydrateMap(this.indexJobsStore, restored.indexJobs);
    this.hydrateMap(this.summarizeJobsStore, restored.summarizeJobs);
    this.hydrateMap(this.relationEventsStore, restored.relationEvents);
    this.hydrateMap(this.identityRelationsStore, restored.identityRelations ?? {});
    this.structuredParseTasksStore.clear();
    this.hydrateMap(this.structuredParseTasksStore, restored.structuredParseTasks ?? {});
  }

  private hydrateMap<T>(target: Map<string, T>, source: Record<string, T>) {
    for (const [key, value] of Object.entries(source)) {
      target.set(key, value);
    }
  }

  private resolveActivePersona(projectId: string): PersonaRecord | null {
    const personas = this.personasStore.get(projectId)!;
    const settings = this.settingsStore.get(projectId)!;
    return (
      personas.find((item) => item.id === settings.activePersonaId) ||
      personas.find((item) => item.status === 'published') ||
      null
    );
  }

  private async syncPersonaGraphFromChapter(
    projectId: string,
    chapterNo: number,
    chapterContent: string,
    chapterTitle?: string,
    userId?: string,
    expectedChapterId?: string
  ): Promise<{ stateUpdated: boolean; stateFailed: boolean }> {
    const sourceContentHash = hashChapterContent(chapterContent);
    const isCurrentChapterContent = async () => {
      const current = expectedChapterId
        ? await this.readChapterById(projectId, expectedChapterId)
        : this.getChapterRecordForPipeline(projectId, chapterNo);
      return current?.chapterNo === chapterNo && current.content === chapterContent;
    };
    if (!(await isCurrentChapterContent())) {
      return { stateUpdated: false, stateFailed: true };
    }
    const baseline = structuredClone(this.personasStore.get(projectId)!);
    if (baseline.length === 0) {
      return { stateUpdated: false, stateFailed: false };
    }

    // A batch hit and its single-person fallbacks are one chapter update. Keep both off the live graph.
    const personas = structuredClone(baseline);
    const roster = personas.map((persona) => ({ id: persona.id, name: persona.name }));
    let batchApplied = false;
    let stateFailed = false;

    try {
      const { data } = await axios.post<{ personas?: unknown }>(
        `${this.getRagOrchestratorUrl()}/api/extract/chapter-personas`,
        {
          chapterNo,
          title: chapterTitle?.trim() || undefined,
          content: chapterContent,
          ...this.afterSaveUsage('persona-state'),
          personas: personas.map((persona) => {
            const prior = this.resolveCurrentPriorPersonaSnapshot(projectId, persona, chapterNo);
            const legacyState = persona.chapterStates?.length ? '' : persona.state;
            return {
              name: persona.name,
              profile: persona.profile,
              state: prior?.summaryLine || legacyState,
              priorSnapshot: prior?.snapshot ?? snapshotFromLegacyState(legacyState),
            };
          }),
        },
        { timeout: 120000 }
      );

      const items = parseChapterPersonaStatesFromModelContent(data?.personas ?? data)
        .map((item) => ({ ...item, snapshot: normalizeExtractedPersonaSnapshot(item.snapshot) }))
        .filter((item) => Object.keys(item.snapshot).length > 0);
      if (items.length > 0) {
        const byName = new Map(items.map((item) => [item.name.trim(), item]));
        for (const persona of personas) {
          if (!isCurrentChapterContent()) {
            return { stateUpdated: false, stateFailed: true };
          }
          const item = byName.get(persona.name.trim());
          if (item) {
            const appeared =
              item.appeared || personaAppearsInChapterContent(persona, roster, chapterContent);
            const snapshot = item.snapshot;
            if (appeared && !item.appeared) {
              const fallback = await this.applyFallbackPersonaChapterSync(
                projectId,
                persona,
                roster,
                chapterNo,
                chapterContent,
                true
              );
              stateFailed = stateFailed || fallback.stateFailed;
              continue;
            }
            const summaryLine = buildSummaryLineFromSnapshot(snapshot);
            persona.chapterStates = upsertPersonaChapterState(persona.chapterStates, {
              chapterNo,
              appeared,
              snapshot,
              summaryLine,
              sourceContentHash,
            });
            if (persona.chapterStates.at(-1)?.chapterNo === chapterNo) {
              persona.state = summaryLine;
            }
            if (appeared) {
              persona.appearedChapterNos = addChapterAppearance(
                persona.appearedChapterNos,
                chapterNo
              );
            } else {
              persona.appearedChapterNos = removeChapterFromAppearances(
                persona.appearedChapterNos,
                chapterNo
              );
            }
            persona.lastAppearedChapterNo = computeLastAppearedChapterNo(
              persona.appearedChapterNos
            );
            persona.updatedAt = new Date();
            continue;
          }

          const fallback = await this.applyFallbackPersonaChapterSync(
            projectId,
            persona,
            roster,
            chapterNo,
            chapterContent
          );
          stateFailed = stateFailed || fallback.stateFailed;
        }
        batchApplied = true;
      }
    } catch {
      batchApplied = false;
    }

    if (!batchApplied) {
      if (!(await isCurrentChapterContent())) {
        return { stateUpdated: false, stateFailed: true };
      }
      updateAppearancesForChapter(personas, chapterNo, chapterContent);
      for (const persona of personas) {
        const fallback = await this.applyFallbackPersonaChapterSync(
          projectId,
          persona,
          roster,
          chapterNo,
          chapterContent
        );
        stateFailed = stateFailed || fallback.stateFailed;
      }
    }

    if (!(await isCurrentChapterContent())) return { stateUpdated: false, stateFailed: true };

    const committed = await this.commitProjectGraph(
      projectId,
      ({ personas: current }) =>
        this.mergeChapterPersonaResults(current, baseline, personas, chapterNo),
      {
        chapterBasis: { chapterNo, contentHash: sourceContentHash, chapterId: expectedChapterId },
        userId,
      }
    );
    if (!committed) return { stateUpdated: false, stateFailed: true };
    return {
      stateUpdated: committed.stateUpdated,
      stateFailed: stateFailed || committed.stateFailed,
    };
  }

  private mergeChapterPersonaResults(
    current: PersonaRecord[],
    baseline: PersonaRecord[],
    results: PersonaRecord[],
    chapterNo: number
  ): { stateUpdated: boolean; stateFailed: boolean } {
    const originalById = new Map(baseline.map((persona) => [persona.id, persona]));
    const resultsById = new Map(results.map((persona) => [persona.id, persona]));
    const getSnapshot = (persona: PersonaRecord) => {
      const current = persona.chapterStates?.find((snapshot) => snapshot.chapterNo === chapterNo);
      return (
        current && {
          ...current,
          sourceContentHash: current.sourceContentHash,
          snapshot: normalizePersonaSnapshot(current.snapshot),
        }
      );
    };
    let stateUpdated = false;
    let stateFailed = false;
    for (const persona of current) {
      const before = originalById.get(persona.id);
      const result = resultsById.get(persona.id);
      if (!before || !result) continue;

      const beforeSnapshot = getSnapshot(before);
      const nextSnapshot = getSnapshot(result);
      const beforeAppeared = before.appearedChapterNos.includes(chapterNo);
      const appeared = result.appearedChapterNos.includes(chapterNo);
      const snapshotChanged = nextSnapshot && !isDeepStrictEqual(nextSnapshot, beforeSnapshot);
      if (!snapshotChanged && appeared === beforeAppeared) continue;
      if (
        persona.name !== before.name ||
        persona.profile !== before.profile ||
        !isDeepStrictEqual(getSnapshot(persona), beforeSnapshot) ||
        persona.appearedChapterNos.includes(chapterNo) !== beforeAppeared
      ) {
        stateFailed = true;
        continue;
      }

      if (snapshotChanged) {
        persona.chapterStates = upsertPersonaChapterState(persona.chapterStates, nextSnapshot);
        if (
          persona.chapterStates.at(-1)?.chapterNo === chapterNo &&
          persona.state === before.state
        ) {
          persona.state = nextSnapshot.summaryLine;
        }
        stateUpdated = true;
      }
      persona.appearedChapterNos = appeared
        ? addChapterAppearance(persona.appearedChapterNos, chapterNo)
        : removeChapterFromAppearances(persona.appearedChapterNos, chapterNo);
      persona.lastAppearedChapterNo = computeLastAppearedChapterNo(persona.appearedChapterNos);
      persona.updatedAt = new Date();
    }
    return { stateUpdated, stateFailed };
  }

  private resolveCurrentPriorPersonaSnapshot(
    projectId: string,
    persona: PersonaRecord,
    chapterNo: number
  ) {
    const prior = resolvePersonaSnapshotAsOfChapter(persona.chapterStates, chapterNo);
    if (!prior?.sourceContentHash) {
      return prior;
    }
    const chapter = this.getChapterRecordForPipeline(projectId, prior.chapterNo);
    const current = chapter
      ? (chapter.contentHash ?? hashChapterContent(chapter.content))
      : undefined;
    return isPersonaSnapshotCurrent(prior, current) ? prior : null;
  }

  private async applyFallbackPersonaChapterSync(
    projectId: string,
    persona: PersonaRecord,
    roster: Array<{ id: string; name: string }>,
    chapterNo: number,
    chapterContent: string,
    forceAppeared = false
  ): Promise<{ stateUpdated: boolean; stateFailed: boolean }> {
    const isCurrentChapterContent = () =>
      this.getChapterRecordForPipeline(projectId, chapterNo)?.content === chapterContent;
    if (!isCurrentChapterContent()) {
      return { stateUpdated: false, stateFailed: true };
    }
    const appeared =
      forceAppeared || personaAppearsInChapterContent(persona, roster, chapterContent);

    let stateUpdated = false;
    let stateFailed = false;
    if (appeared) {
      const prior = this.resolveCurrentPriorPersonaSnapshot(projectId, persona, chapterNo);
      const legacyState = persona.chapterStates?.length ? '' : persona.state;
      const generated = await this.generatePersonaState({
        projectId,
        chapterNo,
        chapterContent,
        personaName: persona.name,
        personaProfile: persona.profile,
        currentState: prior?.summaryLine || legacyState,
        priorSnapshot: prior?.snapshot ?? snapshotFromLegacyState(legacyState),
      });

      if (!isCurrentChapterContent()) {
        return { stateUpdated: false, stateFailed: true };
      }
      if (generated) {
        persona.chapterStates = upsertPersonaChapterState(persona.chapterStates, {
          chapterNo,
          appeared: true,
          snapshot: generated.snapshot,
          summaryLine: generated.summaryLine,
          sourceContentHash: hashChapterContent(chapterContent),
        });
        if (generated.summaryLine && persona.chapterStates.at(-1)?.chapterNo === chapterNo) {
          persona.state = generated.summaryLine;
        }
        stateUpdated = true;
      } else {
        stateFailed = true;
      }
    }
    persona.appearedChapterNos = appeared
      ? addChapterAppearance(persona.appearedChapterNos, chapterNo)
      : removeChapterFromAppearances(persona.appearedChapterNos, chapterNo);
    persona.lastAppearedChapterNo = computeLastAppearedChapterNo(persona.appearedChapterNos);
    persona.updatedAt = new Date();
    return { stateUpdated, stateFailed };
  }

  private async generatePersonaState(input: {
    projectId: string;
    chapterNo: number;
    chapterContent: string;
    personaName: string;
    personaProfile: string;
    currentState: string;
    priorSnapshot?: PersonaSnapshot;
  }): Promise<{ snapshot: PersonaSnapshot; summaryLine: string } | null> {
    const priorLine = buildSummaryLineFromSnapshot(input.priorSnapshot ?? {});
    const prompt = [
      `你是小说角色状态提取器。`,
      `请基于人物设定与第${input.chapterNo}章正文，输出该人物读完本章后的结构化快照（JSON）。`,
      `字段：clothing（着装）、appearance（外貌）、status（瞬时状态/情绪/伤势）、location（位置）、possessions（持有物）。`,
      `逐项以正文中最后确认的状态为准。脱下、丢失、交出或离开都是变化，写清变化完成后还穿着什么、在哪里、还持有什么。明确变化优先于历史快照和人物设定，正文未交代变化的字段沿用上次已知状态。`,
      `禁止输出解释、禁止 Markdown，只输出 JSON 对象。`,
      '',
      `人物名：${input.personaName}`,
      `人物设定：${input.personaProfile}`,
      `历史快照：${priorLine || input.currentState || '暂无'}`,
      '',
      `第${input.chapterNo}章正文：`,
      input.chapterContent,
      '',
      '只输出 JSON：{"clothing":"...","appearance":"...","status":"...","location":"...","possessions":"..."}',
    ].join('\n');

    try {
      const { data } = await axios.post(
        `${this.getRagOrchestratorUrl()}/api/generate`,
        {
          projectId: input.projectId,
          ...this.afterSaveUsage('persona-state'),
          prompt,
          useSSE: false,
          context: { task: { chapterNo: input.chapterNo, purpose: 'persona-state-update' } },
        },
        { timeout: 90000, ...ragGatewayRequestOptions(input.projectId) }
      );

      return parseExtractedPersonaState(String(data?.content || '').trim());
    } catch {
      return null;
    }
  }

  private async commitSummaryChange<T>(
    projectId: string,
    chapterNo: number | undefined,
    prepare: (
      current: ChapterRecord | undefined,
      identityRelations: PersonaIdentityRelationRecord[]
    ) => SummaryCommit<T>
  ): Promise<T> {
    const postgres = usePostgresPersistence();
    let result!: T;
    const commit = async () => {
      this.getProjectOrThrow(projectId);
      this.ensureProjectState(projectId);
      const knowledge = this.knowledgeStore.get(projectId)!;
      const live = knowledge.chapters.find((item) => item.chapterNo === chapterNo);
      const identityRelations = this.identityRelationsStore.get(projectId) ?? [];
      let staged: SummaryCommit<T>;
      let indexVersion = knowledge.indexVersion;
      if (postgres) {
        const saved = await this.prisma.$transaction(async (tx) => {
          const project = await lockProjectDerivedState(tx, projectId);
          if (!project) throw new NotFoundException(`未找到项目: ${projectId}`);
          const row =
            chapterNo === undefined
              ? null
              : await readLockedDerivedChapter(tx, projectId, chapterNo);
          const current: ChapterRecord | undefined = row
            ? {
                chapterId: row.id,
                chapterHistoryId: row.chapterHistoryId ?? undefined,
                chapterNo: row.chapterNo,
                title: row.title,
                content: row.content,
                contentHash: hashChapterContent(row.content),
                updatedAt: row.updatedAt,
                isLocked: row.isLocked,
                summary: row.summary,
                summarySource: (row.summarySource as ChapterSummarySource | undefined) ?? undefined,
                summaryUpdatedAt: row.summaryUpdatedAt ?? undefined,
                summaryContentVersion: row.summaryContentVersion ?? undefined,
                summaryInputFingerprint: row.summaryInputFingerprint ?? undefined,
                summaryIndexPending: row.summaryIndexPending,
                summaryIdentityPending: row.summaryIdentityPending,
              }
            : undefined;
          const currentIdentity = parseIdentityRelationsFromPg(project.identityRelationsJson).map(
            (record) => ({
              ...record,
              createdAt: new Date(record.createdAt),
              updatedAt: new Date(record.updatedAt),
            })
          );
          const change = prepare(current, currentIdentity);
          if (row && change.chapter) {
            const patch = change.chapter;
            await tx.chapter.updateMany({
              where: { id: row.id, projectId },
              data: {
                ...patch,
                ...('summaryInputFingerprint' in patch
                  ? { summaryInputFingerprint: patch.summaryInputFingerprint ?? null }
                  : {}),
                ...('summaryContentVersion' in patch
                  ? { summaryContentVersion: patch.summaryContentVersion ?? null }
                  : {}),
              },
            });
          }
          if (change.job) {
            const record = serializeSummaryJob(change.job.record);
            if (change.job.create) {
              await commitSummaryJobInPostgres(tx, record, true);
              await renewSummaryJobLease(tx, projectId, record.id, true);
            } else {
              if (!(await renewSummaryJobLease(tx, projectId, record.id))) {
                throw new SummaryJobLeaseLostError(SUMMARY_INTERRUPTED_MESSAGE);
              }
              await commitSummaryJobInPostgres(tx, record, false);
            }
          }
          const nextIndexVersion = project.indexVersion + (change.indexedAt ? 1 : 0);
          if (change.identityRelations || change.indexedAt) {
            await tx.project.update({
              where: { id: projectId },
              data: {
                ...(change.identityRelations
                  ? {
                      identityRelationsJson: serializeIdentityRelationsForPg(
                        change.identityRelations.map((record) => ({
                          ...record,
                          createdAt: record.createdAt.toISOString(),
                          updatedAt: record.updatedAt.toISOString(),
                        }))
                      ),
                    }
                  : {}),
                ...(change.indexedAt
                  ? { indexVersion: nextIndexVersion, lastIndexedAt: change.indexedAt }
                  : {}),
              },
            });
          }
          return { change, indexVersion: nextIndexVersion };
        });
        staged = saved.change;
        indexVersion = saved.indexVersion;
      } else {
        staged = prepare(live, identityRelations);
        if (staged.indexedAt) indexVersion += 1;
        if (staged.chapter || staged.job || staged.identityRelations || staged.indexedAt) {
          this.writeSummaryChangeJson(projectId, chapterNo, staged, indexVersion);
        }
      }
      if (staged.chapter && live) Object.assign(live, staged.chapter);
      if (staged.job) {
        const jobs = this.summarizeJobsStore.get(projectId)!;
        const existing = jobs.find(({ id }) => id === staged.job?.record.id);
        if (existing) Object.assign(existing, staged.job.record);
        else jobs.unshift(staged.job.record);
      }
      if (staged.identityRelations)
        this.identityRelationsStore.set(projectId, staged.identityRelations);
      if (staged.indexedAt) {
        knowledge.indexVersion = indexVersion;
        knowledge.lastIndexedAt = staged.indexedAt;
      }
      result = staged.result;
    };
    if (postgres) await this.pgSyncQueue.enqueue(commit);
    else await commit();
    return result;
  }

  private writeSummaryChangeJson(
    projectId: string,
    chapterNo: number | undefined,
    change: SummaryCommit<unknown>,
    indexVersion: number
  ): void {
    const payload = this.buildPersistedPayload();
    const knowledge = payload.knowledge[projectId];
    const chapter = knowledge?.chapters.find((item) => item.chapterNo === chapterNo);
    if (chapter && change.chapter) {
      const { summaryUpdatedAt, ...patch } = change.chapter;
      Object.assign(chapter, patch);
      if ('summaryUpdatedAt' in change.chapter)
        chapter.summaryUpdatedAt = summaryUpdatedAt?.toISOString();
    }
    if (change.job) {
      const record = serializeSummaryJob(change.job.record);
      const jobs = (payload.summarizeJobs[projectId] ??= []);
      const index = jobs.findIndex(({ id }) => id === record.id);
      if (index === -1) jobs.unshift(record);
      else jobs[index] = record;
    }
    if (change.identityRelations) {
      payload.identityRelations[projectId] = change.identityRelations.map((record) => ({
        ...record,
        createdAt: record.createdAt.toISOString(),
        updatedAt: record.updatedAt.toISOString(),
      }));
    }
    if (knowledge && change.indexedAt) {
      knowledge.indexVersion = indexVersion;
      knowledge.lastIndexedAt = change.indexedAt.toISOString();
    }
    this.writeJsonMirror(payload);
  }

  private async recoverInterruptedSummaryJobs(): Promise<void> {
    const interrupted = [...this.summarizeJobsStore.values()]
      .flat()
      .filter(({ status }) => status === 'processing');
    const failure = {
      status: 'failed' as const,
      errorMessage: SUMMARY_INTERRUPTED_MESSAGE,
      completedAt: new Date(),
    };
    if (usePostgresPersistence()) {
      const expired = await failExpiredSummaryJobs(this.prisma, SUMMARY_INTERRUPTED_MESSAGE);
      const recovered = new Map(expired.map(({ id, completedAt }) => [id, completedAt]));
      for (const job of interrupted) {
        const completedAt = recovered.get(job.id);
        if (completedAt) Object.assign(job, failure, { completedAt });
      }
      return;
    }
    if (!interrupted.length) return;
    const payload = this.buildPersistedPayload();
    for (const jobs of Object.values(payload.summarizeJobs)) {
      for (const job of jobs) {
        if (job.status === 'processing') {
          Object.assign(job, failure, { completedAt: failure.completedAt.toISOString() });
        }
      }
    }
    this.writeJsonMirror(payload);
    for (const job of interrupted) Object.assign(job, failure);
  }

  private async createSummaryJobRecord(
    projectId: string,
    scope: SummaryJobScope,
    chapterNos: number[],
    chapterNo: number | null
  ) {
    const job: SummaryJobRecord = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      projectId,
      scope,
      chapterNo,
      status: 'processing',
      totalChapters: chapterNos.length,
      processedChapters: 0,
      chapterNos,
      summaries: [],
      operationUsage: {
        attempts: 0,
        input: { tokens: 0, covered: 0 },
        output: { tokens: 0, covered: 0 },
        cache: { tokens: 0, covered: 0 },
      },
      createdAt: new Date(),
      completedAt: null,
      errorMessage: null,
    };

    return this.commitSummaryChange(projectId, undefined, () => ({
      result: job,
      job: { record: job, create: true },
    }));
  }

  private async runSummaryJob(
    projectId: string,
    job: SummaryJobRecord,
    chapters: ChapterRecord[],
    options?: Parameters<ProjectsService['executeSummaryJob']>[3]
  ) {
    if (!usePostgresPersistence()) return this.executeSummaryJob(projectId, job, chapters, options);
    let refreshing = false;
    const heartbeat = setInterval(() => {
      if (refreshing) return;
      refreshing = true;
      void renewSummaryJobLease(this.prisma, projectId, job.id)
        .catch((error) => console.warn('[persistence] 摘要任务续租失败', error))
        .finally(() => {
          refreshing = false;
        });
    }, SUMMARY_LEASE_REFRESH_MS);
    heartbeat.unref();
    try {
      return await this.executeSummaryJob(projectId, job, chapters, options);
    } catch (error) {
      if (error instanceof SummaryJobLeaseLostError) {
        return this.getSummaryJob(projectId, job.id);
      }
      throw error;
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async executeSummaryJob(
    projectId: string,
    job: SummaryJobRecord,
    chapters: ChapterRecord[],
    options?: {
      confirmReplace?: boolean;
      expectedVersion?: string;
      expectedChapterUpdatedAt?: string;
    }
  ) {
    const knowledge = this.knowledgeStore.get(projectId)!;
    let updatedAny = false;
    let usage = job.operationUsage;
    const onUsage = (snapshot: AuthorOperationUsageSnapshot) => {
      usage = snapshot;
    };
    const recordReceipt = (receipt: ChapterSummaryResult) => ({
      record: {
        ...job,
        operationUsage: usage,
        summaries: [...job.summaries, receipt],
        processedChapters: job.processedChapters + 1,
      },
    });
    const skip = (chapterNo: number, reason: string, chapter?: ChapterRecord) => ({
      chapterNo,
      summary: chapter?.summary ?? '',
      summarySource: chapter?.summarySource ?? ('fallback' as const),
      skipped: true,
      reason,
    });
    const checkpoint = (receipt: ChapterSummaryResult) =>
      this.commitSummaryChange(projectId, undefined, () => ({
        result: undefined,
        job: recordReceipt(receipt),
      }));
    const completeEffects = async (
      chapter: ChapterRecord,
      throttleBefore: boolean,
      reused: boolean
    ) => {
      if (chapter.summaryIdentityPending) {
        try {
          await this.extractAndMergeIdentityRelationsFromChapter(projectId, chapter, {
            operationId: job.id,
            onUsage,
            job: () => ({ ...job, operationUsage: usage }),
          });
        } catch {
          // 保留已提交摘要和待重试标记。
        }
      }
      if (chapter.summaryIndexPending)
        await this.finishSummaryIndex(projectId, chapter, throttleBefore);
      const current = knowledge.chapters.find((item) => item.chapterNo === chapter.chapterNo);
      if (
        current?.summaryIdentityPending &&
        chapterSummaryBasis(current) === chapterSummaryBasis(chapter)
      ) {
        const summaries = [...job.summaries];
        const last = summaries.length - 1;
        summaries[last] = {
          ...summaries[last]!,
          reason: reused ? '摘要已复用，身份关系抽取待重试' : '身份关系抽取待重试',
        };
        await this.commitSummaryChange(projectId, undefined, () => ({
          result: undefined,
          job: { record: { ...job, summaries, operationUsage: usage } },
        }));
      }
    };

    try {
      for (let i = 0; i < chapters.length; i++) {
        const requested = chapters[i]!;
        const live =
          requested.chapterId && usePostgresPersistence()
            ? await this.readChapterById(projectId, requested.chapterId)
            : knowledge.chapters.find((item) => item.chapterNo === requested.chapterNo);
        const chapterNo = live?.chapterNo ?? requested.chapterNo;
        if (!live) {
          await checkpoint(skip(chapterNo, '章节已不存在'));
          continue;
        }
        const chapter = structuredClone(live);
        const basis = chapterSummaryBasis(chapter);
        const isManual = chapter.summarySource === 'manual';
        if (isManual) {
          const versionMatches =
            options?.expectedVersion === chapterSummaryFingerprint(chapter.summary ?? '');
          const chapterVersionMatches =
            !options?.expectedChapterUpdatedAt ||
            options.expectedChapterUpdatedAt === chapter.updatedAt.toISOString();
          if (!options?.confirmReplace || !versionMatches || !chapterVersionMatches) {
            await checkpoint(
              skip(
                chapterNo,
                !versionMatches || !chapterVersionMatches
                  ? '摘要或章节版本已变化'
                  : '需要显式确认替换人工摘要',
                chapter
              )
            );
            continue;
          }
        }
        const inputFingerprint = summaryInputFingerprint(chapter);
        if (
          (job.scope === 'batch' ||
            chapter.summaryIdentityPending ||
            chapter.summaryIndexPending) &&
          chapter.summarySource === 'llm' &&
          chapter.summary?.trim() &&
          validateChapterSummaryTemplate(chapter.summary).valid &&
          chapter.summaryInputFingerprint === inputFingerprint
        ) {
          const reusable = await this.commitSummaryChange(projectId, chapterNo, (current) => {
            if (!current || chapterSummaryBasis(current) !== basis) {
              return {
                result: null,
                job: recordReceipt(
                  skip(chapterNo, '摘要或章节版本在生成期间已变化', current ?? chapter)
                ),
              };
            }
            return {
              result: { ...current },
              job: recordReceipt(skip(chapterNo, '摘要输入未变化，已复用', current)),
            };
          });
          if (reusable) await completeEffects(reusable, i > 0, true);
          continue;
        }
        const generated = await this.summarizeChapterContent(chapter, projectId, job.id, onUsage);
        const saved = await this.commitSummaryChange(projectId, chapterNo, (current) => {
          if (!current || chapterSummaryBasis(current) !== basis) {
            return {
              result: null,
              job: recordReceipt(
                skip(chapterNo, '摘要或章节版本在生成期间已变化', current ?? chapter)
              ),
            };
          }
          if (generated.skipped || (isManual && generated.summarySource !== 'llm')) {
            const reason = generated.skipped
              ? (generated.reason ?? '摘要更新未应用')
              : 'AI 摘要未通过模板校验，已保留人工摘要';
            return { result: null, job: recordReceipt(skip(chapterNo, reason, current)) };
          }
          const patch: ChapterSummaryPatch = {
            summary: generated.summary,
            summarySource: generated.summarySource,
            summaryInputFingerprint:
              generated.summarySource === 'llm' ? inputFingerprint : undefined,
            summaryIndexPending: true,
            summaryIdentityPending: generated.summarySource === 'llm',
            summaryUpdatedAt: this.nextSummaryUpdatedAt(current),
            summaryContentVersion: discussionContentVersion(current),
          };
          return {
            result: { ...current, ...patch },
            chapter: patch,
            job: recordReceipt({
              chapterNo,
              summary: generated.summary,
              summarySource: generated.summarySource,
            }),
          };
        });
        if (saved) {
          updatedAny = true;
          await completeEffects(saved, i > 0, false);
        }
      }
    } catch (error) {
      if (error instanceof SummaryJobLeaseLostError) throw error;
      const failed = {
        ...job,
        status: 'failed' as const,
        operationUsage: usage,
        errorMessage: error instanceof Error ? error.message : '摘要生成失败',
        completedAt: new Date(),
      };
      return this.commitSummaryChange(projectId, undefined, () => ({
        result: failed,
        job: { record: failed },
      }));
    }
    const completed = {
      ...job,
      status: 'completed' as const,
      operationUsage: usage,
      completedAt: new Date(),
    };
    return this.commitSummaryChange(projectId, undefined, () => ({
      result: completed,
      job: { record: completed },
      indexedAt: updatedAny ? completed.completedAt : undefined,
    }));
  }

  async retrieveDiscussionEntryHits(
    projectId: string,
    query: string,
    opts: {
      targetChapterNo: number;
      maxCount: number;
      chapterFingerprints?: Record<string, string>;
    }
  ): Promise<DiscussionSemanticHit[]> {
    try {
      const response = await axios.post<{ hits?: DiscussionSemanticHit[] }>(
        `${this.getRagOrchestratorUrl()}/api/projects/${projectId}/discussion-entries/search`,
        {
          query,
          targetChapterNo: opts.targetChapterNo,
          maxCount: opts.maxCount,
          ...(opts.chapterFingerprints ? { chapterFingerprints: opts.chapterFingerprints } : {}),
        },
        { timeout: 15000 }
      );
      return Array.isArray(response.data?.hits) ? response.data.hits : [];
    } catch {
      // 向量检索不可用时静默降级为字面匹配，不阻断讨论。
      return [];
    }
  }

  private async indexChapterSummaryVector(
    projectId: string,
    chapter: ChapterRecord
  ): Promise<boolean> {
    const summary = chapter.summary?.trim();
    if (!summary) {
      return false;
    }
    const title = chapter.title;
    const chapterNo = chapter.chapterNo;
    const basis = chapterSummaryBasis(chapter);
    let indexed = false;
    const queue = (this.summaryIndexQueue ??= createAsyncSerialQueue());
    await queue.enqueue(async () => {
      const current = this.knowledgeStore
        .get(projectId)
        ?.chapters.find((item) => item.chapterNo === chapterNo);
      if (!current || chapterSummaryBasis(current) !== basis) return;
      await axios.post(
        `${this.getRagOrchestratorUrl()}/api/projects/${projectId}/chapters/${chapterNo}/index-summary`,
        { title, summary },
        { timeout: 30000 }
      );
      indexed = true;
    });
    return indexed;
  }

  /** 批量写入向量库时限速 + 可重试（单章保存仍走 indexChapterSummaryVector） */
  private async indexChapterSummaryVectorWithRateLimit(
    projectId: string,
    chapter: ChapterRecord,
    options?: { throttleBefore?: boolean }
  ): Promise<boolean> {
    if (options?.throttleBefore) {
      await sleep(resolveChapterSummaryIndexDelayMs());
    }

    const maxRetries = resolveChapterSummaryIndexMaxRetries();
    const retryBaseMs = resolveChapterSummaryIndexRetryBaseMs();
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await this.indexChapterSummaryVector(projectId, chapter);
      } catch (error) {
        lastError = error;
        if (attempt >= maxRetries || !isRetryableChapterSummaryIndexError(error)) {
          throw error;
        }
        await sleep(resolveChapterSummaryIndexRetryDelayMs(attempt, retryBaseMs));
      }
    }

    throw lastError;
  }

  private nextSummaryUpdatedAt(chapter: ChapterRecord): Date {
    return new Date(Math.max(Date.now(), (chapter.summaryUpdatedAt?.getTime() ?? 0) + 1));
  }

  private async finishSummaryIndex(
    projectId: string,
    chapter: ChapterRecord,
    throttleBefore?: boolean
  ): Promise<boolean> {
    const indexed =
      throttleBefore === undefined
        ? await this.indexChapterSummaryVector(projectId, chapter)
        : await this.indexChapterSummaryVectorWithRateLimit(projectId, chapter, { throttleBefore });
    if (!indexed) return false;
    const basis = chapterSummaryBasis(chapter);
    return this.commitSummaryChange(projectId, chapter.chapterNo, (current) => {
      if (!current || chapterSummaryBasis(current) !== basis) return { result: false };
      return {
        result: true,
        ...(current.summaryIndexPending ? { chapter: { summaryIndexPending: false } } : {}),
      };
    });
  }

  private async extractAndMergeIdentityRelationsFromChapter(
    projectId: string,
    chapter: ChapterRecord,
    options?: {
      operationId?: string;
      onUsage?: (usage: AuthorOperationUsageSnapshot) => void;
      job?: () => SummaryJobRecord;
    }
  ): Promise<void> {
    const basis = chapterSummaryBasis(chapter);
    const live = this.knowledgeStore
      .get(projectId)
      ?.chapters.find((item) => item.chapterNo === chapter.chapterNo);
    if (!live?.summaryIdentityPending || chapterSummaryBasis(live) !== basis) return;
    const candidates = await this.requestIdentityRelationsFromChapter(projectId, chapter, options);
    await this.commitSummaryChange(projectId, chapter.chapterNo, (current, existing) => {
      if (!current?.summaryIdentityPending || chapterSummaryBasis(current) !== basis)
        return { result: undefined };
      const merged = mergeIdentityRelationCandidates({
        projectId,
        chapterNo: chapter.chapterNo,
        existing,
        candidates,
        personas: this.personasStore.get(projectId) ?? [],
      });
      const job = options?.job?.();
      return {
        result: undefined,
        chapter: { summaryIdentityPending: false },
        ...(merged.addedCount || merged.updatedCount ? { identityRelations: merged.records } : {}),
        ...(job ? { job: { record: job } } : {}),
      };
    });
  }

  private async requestIdentityRelationsFromChapter(
    projectId: string,
    chapter: ChapterRecord,
    options?: { operationId?: string; onUsage?: (usage: AuthorOperationUsageSnapshot) => void }
  ): Promise<ReturnType<typeof parseExtractedIdentityRelationCandidates>> {
    const personas = this.personasStore.get(projectId) ?? [];
    const personaNames = personas.map((item) => item.name).filter(Boolean);
    if (!chapter.content.trim() || personaNames.length < 2) return [];
    try {
      const response = await axios.post<{
        relations?: unknown;
        operationUsage?: AuthorOperationUsageSnapshot;
      }>(
        `${this.getRagOrchestratorUrl()}/api/extract/identity-relations`,
        {
          chapterNo: chapter.chapterNo,
          title: chapter.title,
          content: chapter.content,
          personaNames,
          projectId,
          operationId: options?.operationId,
          phase: 'identity-relations',
        },
        { timeout: 120000 }
      );
      if (response.data?.operationUsage) options?.onUsage?.(response.data.operationUsage);
      return parseExtractedIdentityRelationCandidates(response.data?.relations ?? response.data);
    } catch (error) {
      if (
        axios.isAxiosError<{ operationUsage?: AuthorOperationUsageSnapshot }>(error) &&
        error.response?.data?.operationUsage
      ) {
        options?.onUsage?.(error.response.data.operationUsage);
      }
      throw error;
    }
  }

  private async summarizeChapterContent(
    chapter: ChapterRecord,
    projectId: string,
    operationId: string,
    onUsage: (usage: AuthorOperationUsageSnapshot) => void
  ): Promise<ChapterSummaryResult> {
    const preserveExisting = (reason: string): ChapterSummaryResult => ({
      chapterNo: chapter.chapterNo,
      summary: chapter.summary ?? '',
      summarySource: chapter.summarySource ?? 'fallback',
      skipped: Boolean(chapter.summary?.trim()),
      reason,
    });

    const callOrchestrator = async (payload: Record<string, unknown>): Promise<string> => {
      const response = await axios.post<{
        summary?: string;
        operationUsage?: AuthorOperationUsageSnapshot;
      }>(
        `${this.getRagOrchestratorUrl()}/api/summarize`,
        {
          chapterNo: chapter.chapterNo,
          title: chapter.title,
          content: chapter.content,
          projectId,
          operationId,
          phase: 'summary',
          ...payload,
        },
        { timeout: 90000 }
      );
      if (response.data?.operationUsage) onUsage(response.data.operationUsage);
      return String(response.data?.summary ?? '');
    };

    try {
      const raw = await callOrchestrator({});
      const first = validateChapterSummaryTemplate(raw);
      if (!first.fields) {
        return preserveExisting('AI 摘要格式无效，更新未应用');
      }
      if (first.valid) {
        return {
          chapterNo: chapter.chapterNo,
          summary: normalizeLlmChapterSummary(raw) ?? raw,
          summarySource: 'llm',
        };
      }
      // 只对超限栏位再请求一次；二次不合格即保留原摘要。
      const refinedRaw = await callOrchestrator({
        originalSummary: raw,
        retryFields: first.overLimit,
      });
      const mergedRaw = mergeRefinedChapterSummaryFields(raw, refinedRaw);
      if (mergedRaw) {
        return {
          chapterNo: chapter.chapterNo,
          summary: mergedRaw,
          summarySource: 'llm',
        };
      }
      return preserveExisting('AI 摘要精简后仍不合格，更新未应用');
    } catch (error) {
      if (
        axios.isAxiosError<{ operationUsage?: AuthorOperationUsageSnapshot }>(error) &&
        error.response?.data?.operationUsage
      ) {
        onUsage(error.response.data.operationUsage);
      }
      if (chapter.summary?.trim()) {
        return preserveExisting('AI 摘要生成失败，原摘要已保留');
      }
      return {
        chapterNo: chapter.chapterNo,
        summary: buildFallbackChapterSummary(chapter.content),
        summarySource: 'fallback',
      };
    }
  }

  private createDefaultProjectSettings(updatedAt = new Date()): ProjectSettings {
    const settings: ProjectSettings = {
      systemPromptText: '你是一位专业的小说写作助手，请保持设定一致与剧情连贯。',
      activePersonaId: null,
      chapterSummaryPromptCount: DEFAULT_CHAPTER_SUMMARY_PROMPT_COUNT,
      chapterSummaryMemoryCount: DEFAULT_CHAPTER_SUMMARY_MEMORY_COUNT,
      priorChapterTailChars: DEFAULT_PRIOR_CHAPTER_TAIL_CHARS,
      contextExcerptMaxChars: DEFAULT_CONTEXT_EXCERPT_MAX_CHARS,
      outlineMaxChars: DEFAULT_OUTLINE_MAX_CHARS,
      personaProfileMaxChars: DEFAULT_PERSONA_PROFILE_MAX_CHARS,
      relationMemoMaxChars: DEFAULT_RELATION_MEMO_MAX_CHARS,
      generationTemperature: DEFAULT_GENERATION_TEMPERATURE,
      updatePersonaOnSave: true,
      generateRelationEventsOnSave: true,
      parseStructuredInfoOnSave: true,
      chapterOptimizeSegmentCharSize: DEFAULT_CHAPTER_OPTIMIZE_SEGMENT_CHAR_SIZE,
      contentSafetyScanEnabled: true,
      contentSafetyCustomRules: [],
      chapterReviewRules: [],
      writingStyleSamples: [],
      generationWritingModel: null,
      generationUtilityModel: null,
      writingGenerationTemperature: null,
      updatedAt,
    };
    this.patchSettingsDefaults(settings);
    return settings;
  }

  private ensureProjectState(projectId: string) {
    if (!this.settingsStore.has(projectId)) {
      this.settingsStore.set(projectId, this.createDefaultProjectSettings());
    } else {
      this.patchSettingsDefaults(this.settingsStore.get(projectId)!);
    }

    if (!this.personasStore.has(projectId)) {
      this.personasStore.set(projectId, []);
    }

    if (!this.knowledgeStore.has(projectId)) {
      this.knowledgeStore.set(projectId, {
        outlineSummary: '',
        chapters: [],
        workbenchStructuredByChapter: {},
        indexVersion: 0,
        lastIndexedAt: null,
      });
    }

    if (!this.indexJobsStore.has(projectId)) {
      this.indexJobsStore.set(projectId, []);
    }

    if (!this.summarizeJobsStore.has(projectId)) {
      this.summarizeJobsStore.set(projectId, []);
    }

    if (!this.relationEventsStore.has(projectId)) {
      this.relationEventsStore.set(projectId, []);
    }

    if (!this.identityRelationsStore.has(projectId)) {
      this.identityRelationsStore.set(projectId, []);
    }
  }

  private patchSettingsDefaults(settings: ProjectSettings) {
    settings.chapterSummaryPromptCount = clampChapterSummaryPromptCount(
      settings.chapterSummaryPromptCount
    );
    settings.chapterSummaryMemoryCount = clampChapterSummaryMemoryCount(
      settings.chapterSummaryMemoryCount
    );
    settings.priorChapterTailChars = clampPriorChapterTailChars(
      settings.priorChapterTailChars ?? DEFAULT_PRIOR_CHAPTER_TAIL_CHARS
    );
    settings.contextExcerptMaxChars = clampContextExcerptMaxChars(
      settings.contextExcerptMaxChars ?? DEFAULT_CONTEXT_EXCERPT_MAX_CHARS
    );
    settings.outlineMaxChars = clampOutlineMaxChars(
      settings.outlineMaxChars ?? DEFAULT_OUTLINE_MAX_CHARS
    );
    settings.personaProfileMaxChars = clampPersonaProfileMaxChars(
      settings.personaProfileMaxChars ?? DEFAULT_PERSONA_PROFILE_MAX_CHARS
    );
    settings.relationMemoMaxChars = clampRelationMemoMaxChars(
      settings.relationMemoMaxChars ?? DEFAULT_RELATION_MEMO_MAX_CHARS
    );
    settings.generationTemperature = clampGenerationTemperature(settings.generationTemperature);
    if (settings.updatePersonaOnSave === undefined) {
      settings.updatePersonaOnSave = true;
    }
    if (settings.generateRelationEventsOnSave === undefined) {
      settings.generateRelationEventsOnSave = true;
    }
    if (settings.parseStructuredInfoOnSave === undefined) {
      settings.parseStructuredInfoOnSave = true;
    }
    settings.chapterOptimizeSegmentCharSize = clampChapterOptimizeSegmentCharSize(
      settings.chapterOptimizeSegmentCharSize ?? DEFAULT_CHAPTER_OPTIMIZE_SEGMENT_CHAR_SIZE
    );
    if (settings.contentSafetyScanEnabled === undefined) {
      settings.contentSafetyScanEnabled = true;
    }
    settings.contentSafetyCustomRules = sanitizeProjectContentSafetyRules(
      settings.contentSafetyCustomRules
    );
    settings.chapterReviewRules = sanitizeProjectChapterReviewRules(settings.chapterReviewRules);
    settings.writingStyleSamples = sanitizeWritingStyleSamples(settings.writingStyleSamples);
    // 指南只在缺失时补默认值；重存其它设置时不做原地净化，避免静默丢条目。
    if (settings.writingStyleGuide === undefined) {
      settings.writingStyleGuide = emptyWritingStyleGuide();
    }
    if (settings.generationWritingModel === undefined) {
      settings.generationWritingModel =
        PROJECT_SETTINGS_JSON_EXTENSION_DEFAULTS.generationWritingModel;
    }
    if (settings.generationUtilityModel === undefined) {
      settings.generationUtilityModel =
        PROJECT_SETTINGS_JSON_EXTENSION_DEFAULTS.generationUtilityModel;
    }
    if (settings.writingGenerationTemperature === undefined) {
      settings.writingGenerationTemperature =
        PROJECT_SETTINGS_JSON_EXTENSION_DEFAULTS.writingGenerationTemperature;
    }
  }

  private serializeProjectSettings(settings: ProjectSettings): ProjectSettings {
    this.patchSettingsDefaults(settings);
    return {
      systemPromptText: settings.systemPromptText,
      activePersonaId: settings.activePersonaId,
      chapterSummaryPromptCount: settings.chapterSummaryPromptCount,
      chapterSummaryMemoryCount: settings.chapterSummaryMemoryCount,
      priorChapterTailChars: settings.priorChapterTailChars,
      contextExcerptMaxChars: settings.contextExcerptMaxChars,
      outlineMaxChars: settings.outlineMaxChars,
      personaProfileMaxChars: settings.personaProfileMaxChars,
      relationMemoMaxChars: settings.relationMemoMaxChars,
      generationTemperature: settings.generationTemperature,
      updatePersonaOnSave: settings.updatePersonaOnSave,
      generateRelationEventsOnSave: settings.generateRelationEventsOnSave,
      parseStructuredInfoOnSave: settings.parseStructuredInfoOnSave,
      chapterOptimizeSegmentCharSize: settings.chapterOptimizeSegmentCharSize,
      contentSafetyScanEnabled: settings.contentSafetyScanEnabled,
      contentSafetyCustomRules: settings.contentSafetyCustomRules.map((rule) => ({ ...rule })),
      chapterReviewRules: settings.chapterReviewRules.map((rule) => ({ ...rule })),
      chapterReviewRulesVersion: computeChapterReviewRulesVersion(settings.chapterReviewRules),
      writingStyleSamples: sanitizeWritingStyleSamples(settings.writingStyleSamples).map(
        (item) => ({ ...item })
      ),
      writingStyleGuide: sanitizeWritingStyleGuide(
        settings.writingStyleGuide ?? emptyWritingStyleGuide()
      ),
      generationWritingModel: settings.generationWritingModel ?? null,
      generationUtilityModel: settings.generationUtilityModel ?? null,
      writingGenerationTemperature: settings.writingGenerationTemperature ?? null,
      updatedAt: settings.updatedAt,
    };
  }

  private buildContentSafetyRules(projectId: string) {
    this.ensureProjectState(projectId);
    const settings = this.settingsStore.get(projectId)!;
    return mergeContentSafetyRules(settings.contentSafetyCustomRules);
  }

  private resolveChapterOptimizeConfig(projectId: string) {
    this.ensureProjectState(projectId);
    const settings = this.settingsStore.get(projectId)!;
    return resolveChapterOptimizeConfigWithProjectOverride(settings.chapterOptimizeSegmentCharSize);
  }

  private ensureWorkbenchStructuredDrafts(
    knowledge: KnowledgeRecord
  ): Record<number, ChapterStructuredInfoPersisted> {
    if (!knowledge.workbenchStructuredByChapter) {
      knowledge.workbenchStructuredByChapter = {};
    }
    return knowledge.workbenchStructuredByChapter;
  }

  private parsePersistedWorkbenchStructuredDrafts(
    raw?: Record<string, ChapterStructuredInfoPersisted>
  ): Record<number, ChapterStructuredInfoPersisted> {
    if (!raw || typeof raw !== 'object') {
      return {};
    }
    const drafts: Record<number, ChapterStructuredInfoPersisted> = {};
    for (const [key, value] of Object.entries(raw)) {
      const chapterNo = Number(key);
      if (!Number.isFinite(chapterNo) || chapterNo <= 0 || !value || typeof value !== 'object') {
        continue;
      }
      drafts[chapterNo] = value;
    }
    return drafts;
  }

  private buildOrchestratorChapterContexts(
    knowledge: KnowledgeRecord,
    settings: { priorChapterTailChars: number; contextExcerptMaxChars: number }
  ) {
    const { chapters, workbenchStructuredByChapter } = projectWorkbenchKnowledge(knowledge);
    const tailK = Math.max(settings.priorChapterTailChars, settings.contextExcerptMaxChars);
    const byNo = new Map<
      number,
      {
        chapterNo: number;
        title: string;
        summary: string;
        content: string;
        contentTail: string;
        structuredMatchingText?: string;
        contentHash?: string;
        summaryContentVersion?: string;
        updatedAt?: string;
      }
    >();

    for (const chapter of chapters) {
      byNo.set(chapter.chapterNo, {
        chapterNo: chapter.chapterNo,
        title: chapter.title,
        summary: chapter.summary || '',
        content: chapter.content,
        contentTail: sliceContentTail(chapter.content, tailK),
        structuredMatchingText: resolveStructuredMatchingTextForSync(
          chapter.structuredInfo ?? workbenchStructuredByChapter[chapter.chapterNo] ?? {}
        ),
        contentHash: chapter.contentHash,
        ...(chapter.summaryContentVersion
          ? { summaryContentVersion: chapter.summaryContentVersion }
          : {}),
        updatedAt: chapter.updatedAt.toISOString(),
      });
    }

    for (const [key, draft] of Object.entries(workbenchStructuredByChapter)) {
      const chapterNo = Number(key);
      if (!Number.isFinite(chapterNo) || chapterNo <= 0 || byNo.has(chapterNo)) {
        continue;
      }
      byNo.set(chapterNo, {
        chapterNo,
        title: `第${chapterNo}章`,
        summary: '',
        content: '',
        contentTail: '',
        structuredMatchingText: resolveStructuredMatchingTextForSync(draft),
      });
    }

    return [...byNo.values()].sort((a, b) => a.chapterNo - b.chapterNo);
  }

  private getProjectOrThrow(projectId: string) {
    this.assertProjectId(projectId);
    const project =
      this.projectCore?.scopedProject(projectId) ??
      this.projects.find((item) => item.id === projectId);
    if (!project) {
      throw new NotFoundException(`未找到项目: ${projectId}`);
    }
    return project;
  }

  /**
   * 对长章的一段做局部扫描；单段失败时按配置重试，并保留已完成诊断供断点续跑。
   */
  private async runSegmentDiagnosisWithRetry(input: {
    projectId: string;
    chapterRef: {
      chapterNo: number;
      title: string;
      content: string;
      updatedAt: Date;
    };
    instruction: string;
    segment: Segment;
    segments: Segment[];
    segmentIndex: number;
    segmentTotal: number;
    planId: string;
    normalizedChapterNo: number;
    optimizationMode: 'single' | 'segmented';
    inputChapterChars: number;
    chapterSummaryForRetrieval: string;
    chapterTitle: string;
    appearingCharacters?: string[];
    relationEventRefs: ChapterOptimizeUsedRelationEvent[];
    onStage?: (event: {
      stage: ChapterOptimizeStage;
      segmentIndex?: number;
      segmentTotal?: number;
      retryCount?: number;
    }) => void;
  }): Promise<{ ok: true; diagnosisText: string } | { ok: false; errorMessage: string }> {
    const boundaryAnchors = buildSegmentBoundaryAnchors(input.segment, input.segments);
    const diagnosisPrompt = buildSegmentDiagnosisUserPrompt({
      chapter: input.chapterRef,
      instruction: input.instruction,
      segment: input.segment,
      totalSegments: input.segmentTotal,
      appearingCharacters: input.appearingCharacters,
      selectedRelationEvents: input.relationEventRefs,
      boundaryAnchors,
    });

    const publishedPlan = this.taskPromptsService.getEffectivePublishedTaskPromptsMap(
      input.projectId
    )[CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY];
    const diagnosisSystemPrompt = buildSegmentDiagnosisSystemPrompt(publishedPlan);

    let lastError = '未收到有效诊断';
    for (let retry = 0; retry <= CHAPTER_OPTIMIZE_SEGMENT_MAX_RETRIES; retry++) {
      input.onStage?.({
        stage: 'segment_diagnosis',
        segmentIndex: input.segmentIndex + 1,
        segmentTotal: input.segmentTotal,
        retryCount: retry > 0 ? retry : undefined,
      });

      try {
        const diagnosisText = await this.callOrchestratorGeneratePlainText({
          projectId: input.projectId,
          prompt: diagnosisPrompt,
          templateKey: CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY,
          systemPromptOverride: diagnosisSystemPrompt,
          maxTokens: 1536,
          context: {
            task: 'chapter.optimize.segment-diagnosis',
            chapterNo: input.normalizedChapterNo,
            planId: input.planId,
            segmentIndex: input.segment.index,
            segmentTotal: input.segmentTotal,
            segmentOriginalChars: input.segment.originalText.length,
            optimizationMode: input.optimizationMode,
            inputChapterChars: input.inputChapterChars,
            retryCount: retry,
            retrievalInstruction: input.instruction,
            retrievalChapterSummary: input.chapterSummaryForRetrieval,
            retrievalChapterTitle: input.chapterTitle,
            // 标准要带全；检索仍跳过，避免每段再打一遍向量库
            frozenRetrievedEvidence: '',
          },
        });

        if (diagnosisText.trim()) {
          return { ok: true, diagnosisText: diagnosisText.trim() };
        }
        lastError = '未收到有效诊断';
      } catch (error) {
        lastError = error instanceof Error ? error.message : '分段诊断失败';
      }
    }

    return { ok: false, errorMessage: lastError };
  }

  private async preparePlotContext(input: {
    projectId: string;
    chapter: ChapterOptimizeChapterRef;
    segments: Segment[];
    traceId: string;
    operationId: string;
    chapterSummaryForRetrieval: string;
    onUsage?: (usage: AuthorOperationUsageSnapshot) => void;
    signal?: AbortSignal;
  }): Promise<{ ok: true; value: PlotContextResult } | { ok: false }> {
    const prompt = buildPlotContextUserPrompt({
      chapter: input.chapter,
      segments: input.segments,
    });
    const startedAt = Date.now();
    let lastReason = '未收到有效梳理结果';

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (input.signal?.aborted) {
        return { ok: false };
      }
      const attemptController = new AbortController();
      const forwardAbort = () => attemptController.abort();
      input.signal?.addEventListener('abort', forwardAbort, { once: true });
      const timer = setTimeout(
        () => attemptController.abort(),
        CHAPTER_OPTIMIZE_PLOT_CONTEXT_TIMEOUT_MS
      );

      try {
        const text = await this.callOrchestratorGeneratePlainText({
          projectId: input.projectId,
          operationId: input.operationId,
          phase: 'plot-context',
          onUsage: input.onUsage,
          prompt,
          templateKey: CHAPTER_OPTIMIZE_PLOT_CONTEXT_TEMPLATE_KEY,
          maxTokens: CHAPTER_OPTIMIZE_MAX_MAX_TOKENS,
          context: {
            task: 'chapter.optimize.plot-context',
            chapterNo: input.chapter.chapterNo,
            segmentTotal: input.segments.length,
            optimizationMode: 'segmented',
            retryCount: attempt - 1,
            retrievalInstruction: '',
            retrievalChapterSummary: input.chapterSummaryForRetrieval,
            retrievalChapterTitle: input.chapter.title,
            // 梳理直接吃整章原文，跳过检索，避免上下文漂移
            frozenRetrievedEvidence: '',
          },
          signal: attemptController.signal,
        });

        const parsed = parsePlotContextResult(text, input.segments.length, input.segments);
        if (parsed.ok) {
          console.info(
            `[chapter-optimize] trace_id=${input.traceId} plot-context ok ` +
              `segments=${input.segments.length} attempts=${attempt} ` +
              `elapsed=${Date.now() - startedAt}ms`
          );
          return parsed;
        }
        lastReason = parsed.reason;
      } catch (error) {
        if (input.signal?.aborted) {
          return { ok: false };
        }
        lastReason = error instanceof Error ? error.message : '情节梳理调用失败';
      } finally {
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', forwardAbort);
      }

      if (attempt < 2) {
        console.info(
          `[chapter-optimize] trace_id=${input.traceId} plot-context retry ` +
            `attempt=${attempt + 1} reason=${lastReason}`
        );
      }
    }

    console.warn(
      `[chapter-optimize] trace_id=${input.traceId} plot-context failed ` +
        `segments=${input.segments.length} attempts=2 ` +
        `elapsed=${Date.now() - startedAt}ms reason=${lastReason}`
    );
    return { ok: false };
  }

  private async callOrchestratorGeneratePlainText(input: {
    projectId: string;
    operationType?: string;
    operationId?: string;
    phase?: string;
    prompt: string;
    templateKey: string;
    context: Record<string, unknown>;
    maxTokens?: number;
    systemPromptOverride?: string;
    onUsage?: (usage: AuthorOperationUsageSnapshot) => void;
    signal?: AbortSignal;
  }): Promise<string> {
    const result = await this.callOrchestratorGeneratePlainTextDetailed(input);
    return result.text;
  }

  /**
   * 验收类调用需要区分「正常结束」与「被截断」：
   * 截断的 JSON 不能当成空清单，否则作者会误以为没有问题。
   */
  private async callOrchestratorGeneratePlainTextDetailed(input: {
    projectId: string;
    operationType?: string;
    operationId?: string;
    phase?: string;
    prompt: string;
    templateKey: string;
    context: Record<string, unknown>;
    maxTokens?: number;
    systemPromptOverride?: string;
    onUsage?: (usage: AuthorOperationUsageSnapshot) => void;
    signal?: AbortSignal;
  }): Promise<{
    text: string;
    traceId: string;
    completed: boolean;
    finishReason: string | null;
    sawEnd: boolean;
  }> {
    // 诊断也走 SSE：非流式整包等满 180s 会被 axios/供应商掐断，错误常显示成 stream has been aborted
    const response = await axios.post(
      `${this.getRagOrchestratorUrl()}/api/generate`,
      {
        projectId: input.projectId,
        operationId: input.operationId,
        operationType: input.operationType,
        phase: input.phase,
        prompt: input.prompt,
        useSSE: true,
        templateKey: input.templateKey,
        maxTokens: input.maxTokens,
        systemPromptOverride: input.systemPromptOverride,
        context: input.context,
      },
      {
        responseType: 'stream',
        timeout: 0,
        ...ragGatewayRequestOptions(input.projectId),
        ...(input.signal ? { signal: input.signal } : {}),
      }
    );

    const sseResult = await this.readOrchestratorGenerateSseStream(
      response.data as NodeJS.ReadableStream
    );
    if (sseResult.operationUsage) input.onUsage?.(sseResult.operationUsage);
    if (sseResult.errorMessage) {
      throw new Error(sseResult.errorMessage);
    }
    return {
      text: sseResult.accumulated.trim(),
      traceId: sseResult.orchestratorTraceId,
      completed: sseResult.completed,
      finishReason: sseResult.finishReason,
      sawEnd: sseResult.sawEnd,
    };
  }

  private async streamOrchestratorPlanGeneration(input: {
    projectId: string;
    operationType?: string;
    signal?: AbortSignal;
    operationId?: string;
    phase?: string;
    userPrompt: string;
    chapterNo: number;
    planId: string;
    chapterTitle: string;
    chapterSummaryForRetrieval: string;
    instruction: string;
    inputChapterChars: number;
    optimizationMode: 'single' | 'segmented';
    segmentTotal: number;
    task: string;
    appearingCharacters?: string[];
    /** 缺省沿用整章方案模板；按场创编传 workbench-plan-scene。 */
    templateKey?: string;
    callbacks: {
      onStart: (traceId: string) => void;
      onContent: (text: string) => void;
      onError: (message: string, recovery?: ChapterOptimizeSegmentRecovery) => void;
      onStage?: (stage: ChapterOptimizeStage) => void;
    };
  }): Promise<{ ok: boolean; planText: string }> {
    input.callbacks.onStage?.('retrieving');
    let response;
    try {
      response = await axios.post(
        `${this.getRagOrchestratorUrl()}/api/generate`,
        {
          projectId: input.projectId,
          operationId: input.operationId,
          operationType: input.operationType,
          phase: input.phase,
          prompt: input.userPrompt,
          useSSE: true,
          templateKey: input.templateKey ?? CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY,
          context: {
            task: input.task,
            chapterNo: input.chapterNo,
            planId: input.planId,
            inputChapterChars: input.inputChapterChars,
            inputContextChars: input.userPrompt.length,
            optimizationMode: input.optimizationMode,
            segmentTotal: input.segmentTotal,
            retrievalInstruction: input.instruction,
            retrievalChapterSummary: input.chapterSummaryForRetrieval,
            retrievalChapterTitle: input.chapterTitle,
            ...(input.appearingCharacters?.length
              ? { appearingCharacters: input.appearingCharacters }
              : {}),
          },
        },
        {
          responseType: 'stream',
          ...ragGatewayRequestOptions(input.projectId),
          ...(input.signal ? { signal: input.signal } : {}),
        }
      );
    } catch (error) {
      const message = await resolveUpstreamFailureMessage(error, '调用优化方案生成失败');
      input.callbacks.onError(message);
      return { ok: false, planText: '' };
    }

    let accumulated = '';
    let traceId = '';
    let sawTerminalSse = false;

    await new Promise<void>((resolveStream, rejectStream) => {
      const stream = response.data as NodeJS.ReadableStream;
      const utf8 = createUtf8StreamDecoder();
      let buffer = '';

      stream.on('data', (chunk: Buffer) => {
        buffer += utf8.decode(chunk);
        const segments = buffer.split('\n\n');
        buffer = segments.pop() || '';

        for (const segment of segments) {
          const trimmedSegment = segment.trim();
          if (!trimmedSegment.startsWith('data:')) {
            continue;
          }
          const dataPart = trimmedSegment.replace(/^data:\s*/, '');
          if (!dataPart) {
            continue;
          }
          let event: { event?: string; data?: string; traceId?: string; stage?: string };
          try {
            event = JSON.parse(dataPart);
          } catch {
            continue;
          }

          switch (event.event) {
            case 'stage': {
              if (
                event.stage === 'retrieving' ||
                event.stage === 'waiting_llm' ||
                event.stage === 'syncing_context'
              ) {
                input.callbacks.onStage?.(event.stage);
              }
              break;
            }
            case 'start': {
              traceId = typeof event.traceId === 'string' ? event.traceId : '';
              input.callbacks.onStage?.('waiting_llm');
              input.callbacks.onStart(traceId);
              break;
            }
            case 'content': {
              const raw = typeof event.data === 'string' ? event.data : '';
              const piece = raw.replace(/\\n/g, '\n');
              accumulated += piece;
              input.callbacks.onContent(piece);
              break;
            }
            case 'end': {
              sawTerminalSse = true;
              traceId = typeof event.traceId === 'string' ? event.traceId : traceId;
              break;
            }
            case 'error': {
              sawTerminalSse = true;
              const message = typeof event.data === 'string' ? event.data : '优化方案生成失败';
              input.callbacks.onError(message);
              break;
            }
          }
        }
      });

      stream.on('end', () => {
        if (!sawTerminalSse) {
          const fallback = accumulated.trim();
          if (!fallback) {
            input.callbacks.onError('优化方案生成失败：未收到完整响应');
          }
        }
        resolveStream();
      });
      stream.on('error', (error: unknown) => rejectStream(error));
    });

    const planText = accumulated.trim();
    if (!planText) {
      return { ok: false, planText: '' };
    }
    return { ok: true, planText };
  }

  private async generateOptimizeDraftSegment(input: {
    projectId: string;
    operationType?: string;
    signal?: AbortSignal;
    phase?: string;
    operationId?: string;
    onUsage?: (usage: AuthorOperationUsageSnapshot) => void;
    prompt: string;
    chapterNo: number;
    planId?: string;
    chapterTitle: string;
    chapterSummaryForRetrieval: string;
    instruction: string;
    optimizationMode: 'single' | 'segmented';
    segmentIndex: number;
    segmentTotal: number;
    inputSegmentChars: number;
    maxTokens: number;
    appearingCharacters?: string[];
    streamToClient: boolean;
    retryCount?: number;
    onContent?: (text: string) => void;
    onStage?: (stage: ChapterOptimizeStage) => void;
    templateKey?: string;
    continuityStateMode?: boolean;
    systemPromptOverride?: string;
    writingStyleGuide?: { version: number; entryIds: string[]; block: string };
  }): Promise<{
    ok: boolean;
    segmentText: string;
    continuityStateTail?: string;
    errorMessage?: string;
  }> {
    let response;
    try {
      response = await axios.post(
        `${this.getRagOrchestratorUrl()}/api/generate`,
        {
          projectId: input.projectId,
          operationId: input.operationId,
          phase: input.phase ?? 'draft',
          operationType: input.operationType,
          prompt: input.prompt,
          useSSE: true,
          templateKey: input.templateKey ?? CHAPTER_OPTIMIZE_DRAFT_TEMPLATE_KEY,
          maxTokens: input.maxTokens,
          ...(input.systemPromptOverride
            ? { systemPromptOverride: input.systemPromptOverride }
            : {}),
          ...(input.writingStyleGuide ? { writingStyleGuide: input.writingStyleGuide } : {}),
          context: {
            task:
              input.segmentTotal > 1
                ? 'chapter.optimize.segment'
                : (input.templateKey ?? 'chapter.optimize.draft'),
            chapterNo: input.chapterNo,
            planId: input.planId || null,
            segmentIndex: input.segmentIndex,
            segmentTotal: input.segmentTotal,
            inputSegmentChars: input.inputSegmentChars,
            optimizationMode: input.optimizationMode,
            maxTokens: input.maxTokens,
            retryCount: input.retryCount ?? 0,
            retrievalInstruction: input.instruction,
            retrievalChapterSummary: input.chapterSummaryForRetrieval,
            retrievalChapterTitle: input.chapterTitle,
            ...(input.appearingCharacters?.length
              ? { appearingCharacters: input.appearingCharacters }
              : {}),
          },
        },
        {
          responseType: 'stream',
          timeout: 0,
          ...ragGatewayRequestOptions(input.projectId),
          ...(input.signal ? { signal: input.signal } : {}),
        }
      );
    } catch (error) {
      return {
        ok: false,
        segmentText: '',
        errorMessage: error instanceof Error ? error.message : '优化正文生成失败',
      };
    }

    try {
      const continuityFilter = input.continuityStateMode
        ? new ContinuityStateStreamFilter()
        : undefined;
      let continuityProse = '';
      const sseResult = await this.readOrchestratorGenerateSseStream(
        response.data as NodeJS.ReadableStream,
        {
          onStreamContent: (piece) => {
            const visible = continuityFilter ? continuityFilter.push(piece) : piece;
            if (continuityFilter) continuityProse += visible;
            if (input.streamToClient && visible) input.onContent?.(visible);
          },
          onStage: input.onStage,
        }
      );
      const filterEnd = continuityFilter?.finish();
      if (sseResult.operationUsage) input.onUsage?.(sseResult.operationUsage);
      if (filterEnd?.prose) {
        continuityProse += filterEnd.prose;
        if (input.streamToClient) input.onContent?.(filterEnd.prose);
      }

      if (sseResult.errorMessage) {
        return { ok: false, segmentText: '', errorMessage: sseResult.errorMessage };
      }
      if (!sseResult.sawEnd) {
        return {
          ok: false,
          segmentText: '',
          errorMessage: '优化正文生成未完成：编排服务未返回结束标记',
        };
      }

      const rawOutput = sseResult.accumulated.trim();
      if (!rawOutput) {
        return { ok: false, segmentText: '', errorMessage: '未收到有效响应' };
      }

      const visibleRaw = continuityFilter ? continuityProse.trim() : rawOutput;
      const { segmentText } = parseSegmentOutput(visibleRaw);
      return { ok: true, segmentText, continuityStateTail: filterEnd?.tail };
    } catch (error) {
      return {
        ok: false,
        segmentText: '',
        errorMessage: error instanceof Error ? error.message : '优化正文生成失败',
      };
    }
  }

  private readOrchestratorGenerateSseStream(
    stream: NodeJS.ReadableStream,
    options?: {
      onStreamContent?: (piece: string) => void;
      onStage?: (stage: ChapterOptimizeStage) => void;
    }
  ): Promise<{
    accumulated: string;
    orchestratorTraceId: string;
    sawEnd: boolean;
    completed: boolean;
    finishReason: string | null;
    operationUsage?: AuthorOperationUsageSnapshot;
    errorMessage?: string;
  }> {
    return new Promise((resolve, reject) => {
      let accumulated = '';
      let orchestratorTraceId = '';
      let sawEnd = false;
      let completed = false;
      let finishReason: string | null = null;
      let operationUsage: AuthorOperationUsageSnapshot | undefined;
      let errorMessage: string | undefined;
      let buffer = '';
      const utf8 = createUtf8StreamDecoder();

      stream.on('data', (chunk: Buffer) => {
        buffer += utf8.decode(chunk);
        const segments = buffer.split('\n\n');
        buffer = segments.pop() || '';

        for (const segment of segments) {
          const trimmedSegment = segment.trim();
          if (!trimmedSegment.startsWith('data:')) {
            continue;
          }
          const dataPart = trimmedSegment.replace(/^data:\s*/, '');
          if (!dataPart) {
            continue;
          }
          let event: {
            event?: string;
            data?: string;
            traceId?: string;
            stage?: string;
            completed?: boolean;
            finishReason?: string | null;
            operationUsage?: AuthorOperationUsageSnapshot;
          };
          try {
            event = JSON.parse(dataPart);
          } catch {
            continue;
          }

          switch (event.event) {
            case 'stage': {
              if (
                event.stage === 'retrieving' ||
                event.stage === 'waiting_llm' ||
                event.stage === 'syncing_context'
              ) {
                options?.onStage?.(event.stage);
              }
              break;
            }
            case 'start': {
              orchestratorTraceId =
                typeof event.traceId === 'string' ? event.traceId : orchestratorTraceId;
              options?.onStage?.('waiting_llm');
              break;
            }
            case 'content': {
              const raw = typeof event.data === 'string' ? event.data : '';
              const piece = raw.replace(/\\n/g, '\n');
              accumulated += piece;
              options?.onStreamContent?.(piece);
              break;
            }
            case 'end': {
              sawEnd = true;
              orchestratorTraceId =
                typeof event.traceId === 'string' ? event.traceId : orchestratorTraceId;
              completed = event.completed === true;
              finishReason = typeof event.finishReason === 'string' ? event.finishReason : null;
              operationUsage = event.operationUsage;
              break;
            }
            case 'error': {
              errorMessage = typeof event.data === 'string' ? event.data : '生成失败';
              operationUsage = event.operationUsage;
              break;
            }
          }
        }
      });

      stream.on('end', () => {
        resolve({
          accumulated,
          orchestratorTraceId,
          sawEnd,
          completed,
          finishReason,
          operationUsage,
          errorMessage,
        });
      });
      stream.on('error', (error: unknown) => reject(error));
    });
  }

  private getRagOrchestratorUrl() {
    return process.env.RAG_ORCHESTRATOR_URL || 'http://localhost:3001';
  }

  private isContentSafetyEnabled(projectId: string): boolean {
    this.ensureProjectState(projectId);
    const settings = this.settingsStore.get(projectId)!;
    return settings.contentSafetyScanEnabled !== false;
  }

  private async rewriteSentenceForContentSafety(
    projectId: string,
    sentence: string,
    traceId: string,
    onUsage?: (usage: AuthorOperationUsageSnapshot) => void,
    operationId?: string
  ): Promise<string> {
    const settings = this.settingsStore.get(projectId)!;
    const personas = this.personasStore.get(projectId)!;
    const knowledge = this.knowledgeStore.get(projectId)!;
    await this.syncProjectContextToOrchestrator(projectId, settings, personas, knowledge);

    const userPrompt = [
      '请改写以下小说句子，使其符合平台内容规范，保持原意、人物语气与叙事连贯。',
      '只输出改写后的单句，不要解释。',
      '',
      sentence,
    ].join('\n');

    const response = await axios.post(
      `${this.getRagOrchestratorUrl()}/api/generate`,
      {
        projectId,
        ...(operationId ? { operationId, phase: 'safety-rewrite' } : {}),
        prompt: userPrompt,
        useSSE: true,
        context: {
          task: 'content-safety.rewrite',
          traceId,
        },
      },
      { responseType: 'stream', ...ragGatewayRequestOptions(projectId) }
    );

    const sseResult = await this.readOrchestratorGenerateSseStream(
      response.data as NodeJS.ReadableStream
    );
    if (sseResult.operationUsage) onUsage?.(sseResult.operationUsage);
    if (sseResult.errorMessage) {
      throw new Error(sseResult.errorMessage);
    }
    const rewritten = sseResult.accumulated.trim();
    if (!rewritten) {
      throw new Error('内容安全句子改写未返回有效文本');
    }
    return rewritten;
  }

  private async runContentSafetyForText(
    projectId: string,
    text: string,
    traceId: string,
    taskKey: string,
    onProgress?: (payload: { stage: ContentSafetyProgressStage; message: string }) => void,
    onUsage?: (usage: AuthorOperationUsageSnapshot) => void,
    operationId?: string
  ) {
    return runContentSafetyPipeline({
      text,
      traceId,
      taskKey,
      enabled: this.isContentSafetyEnabled(projectId),
      rules: this.buildContentSafetyRules(projectId),
      rewriteSentence: (sentence) =>
        this.rewriteSentenceForContentSafety(projectId, sentence, traceId, onUsage, operationId),
      onProgress,
    });
  }

  private resolveActingUserIdForSync(projectId: string, actingUserId?: string): string | undefined {
    if (actingUserId) {
      this.lastActingUserIdByProject.set(projectId, actingUserId);
      return actingUserId;
    }
    return this.lastActingUserIdByProject.get(projectId);
  }

  private buildOrchestratorContext(
    projectId: string,
    settings: ProjectSettings,
    personas: PersonaRecord[],
    knowledge: KnowledgeRecord,
    usedRelationEvents: UsedRelationEventRecord[],
    userId?: string,
    docs = this.documentsService.findAll(projectId)
  ) {
    const activePersona =
      personas.find((item) => item.id === settings.activePersonaId) ||
      personas.find((item) => item.status === 'published') ||
      null;

    const personaConsistencyNotes = this.buildPersonaGraphConsistencyNotes(projectId, personas);
    const identityRelations = this.identityRelationsStore.get(projectId) ?? [];
    const identityRelationMemory = buildIdentityRelationMemoryBlock(identityRelations, personas);

    let userGenerationPreferences: ReturnType<AuthService['getGenerationPreferences']> | undefined;
    if (userId) {
      try {
        userGenerationPreferences = this.authService.getGenerationPreferences(userId);
      } catch {
        // 用户偏好缺失时不阻断上下文同步
      }
    }

    return {
      systemPromptText: this.promptTemplatesService.resolveProjectSystemPromptText(projectId),
      taskPrompts: this.taskPromptsService.getEffectivePublishedTaskPromptsMap(projectId),
      personaProfile: activePersona
        ? `${activePersona.name}\n人物设定：${activePersona.profile}${
            activePersona.chapterStates?.length ? '' : `\n当前状态：${activePersona.state}`
          }`
        : '未配置人物设定',
      outlineSummary: knowledge.outlineSummary,
      chapterSummaryPromptCount: settings.chapterSummaryPromptCount,
      chapterSummaryMemoryCount: settings.chapterSummaryMemoryCount,
      priorChapterTailChars: settings.priorChapterTailChars,
      contextExcerptMaxChars: settings.contextExcerptMaxChars,
      outlineMaxChars: settings.outlineMaxChars,
      personaProfileMaxChars: settings.personaProfileMaxChars,
      relationMemoMaxChars: settings.relationMemoMaxChars,
      generationTemperature: settings.generationTemperature,
      contentSafetyScanEnabled: settings.contentSafetyScanEnabled !== false,
      contentSafetyCustomRules: settings.contentSafetyCustomRules,
      generationWritingModel: settings.generationWritingModel ?? null,
      generationUtilityModel: settings.generationUtilityModel ?? null,
      writingGenerationTemperature: settings.writingGenerationTemperature ?? null,
      ...(userGenerationPreferences ? { userGenerationPreferences } : {}),
      chapters: this.buildOrchestratorChapterContexts(knowledge, settings),
      knowledgeDocuments: docs.map((doc) => ({
        id: doc.id,
        title: doc.title,
        content: doc.content,
        docType: doc.docType,
        personaId: doc.personaId ?? null,
      })),
      selectedRelationMemory: buildRelationMemoryBlock(usedRelationEvents),
      identityRelationMemory,
      usedRelationEvents,
      personaConsistencyNotes,
      personas: personas.map((persona) => ({
        id: persona.id,
        name: persona.name,
        profile: persona.profile,
        state: persona.state,
        status: persona.status,
        chapterStates: persona.chapterStates?.map((record) => ({
          chapterNo: record.chapterNo,
          appeared: record.appeared,
          snapshot: record.snapshot,
          summaryLine: record.summaryLine,
          ...(record.sourceContentHash ? { sourceContentHash: record.sourceContentHash } : {}),
          updatedAt: record.updatedAt,
        })),
      })),
      writingStyleSamples: sanitizeWritingStyleSamples(settings.writingStyleSamples).map(
        (item) => ({
          ...item,
        })
      ),
      writingStyleGuide: sanitizeWritingStyleGuide(
        settings.writingStyleGuide ?? emptyWritingStyleGuide()
      ),
    };
  }

  private async syncProjectContextToOrchestrator(
    projectId: string,
    settings: ProjectSettings,
    personas: PersonaRecord[],
    knowledge: KnowledgeRecord,
    usedRelationEvents: UsedRelationEventRecord[] = [],
    actingUserId?: string,
    signal?: AbortSignal
  ) {
    signal?.throwIfAborted();
    const userId = this.resolveActingUserIdForSync(projectId, actingUserId);
    try {
      const docs = usePostgresPersistence()
        ? await this.documentsService.readProjectDocuments(projectId)
        : undefined;
      await axios.post(
        `${this.getRagOrchestratorUrl()}/api/projects/${encodeURIComponent(projectId)}/context`,
        this.buildOrchestratorContext(
          projectId,
          settings,
          personas,
          knowledge,
          usedRelationEvents,
          userId,
          docs
        ),
        { timeout: 120_000, ...ragGatewayRequestOptions(), ...(signal ? { signal } : {}) }
      );
    } catch (error) {
      const code = axios.isAxiosError(error) ? error.code : undefined;
      if (code === 'ECONNREFUSED' || code === 'ENOTFOUND') {
        throw new BadGatewayException('无法连接编排服务，请确认 rag-orchestrator 已启动');
      }
      if (
        code === 'ECONNABORTED' ||
        (error instanceof Error && /timeout of \d+ms exceeded/i.test(error.message))
      ) {
        throw new BadGatewayException('同步项目上下文超时，请确认编排服务可访问');
      }
      throw new BadGatewayException(
        await resolveUpstreamFailureMessage(error, '同步项目上下文失败')
      );
    }
  }

  private normalizeWriteTaskInput(payload: Partial<WriteTaskInput>): WriteChapterTaskInput {
    const chapterNo = Number(payload.chapterNo || 0);
    if (!Number.isFinite(chapterNo) || chapterNo <= 0) {
      throw new BadRequestException('chapterNo 必须为正整数');
    }
    const goal = typeof payload.goal === 'string' ? payload.goal.trim() : '';
    if (!goal) {
      throw new BadRequestException('goal 不能为空');
    }
    const pov =
      typeof payload.pov === 'string' && payload.pov.trim() ? payload.pov.trim() : '第三人称';
    return {
      chapterNo,
      goal,
      pov,
      mustInclude: Array.isArray(payload.mustInclude)
        ? payload.mustInclude.map((item) => String(item).trim()).filter(Boolean)
        : [],
      avoid: Array.isArray(payload.avoid)
        ? payload.avoid.map((item) => String(item).trim()).filter(Boolean)
        : [],
      ...(Number.isFinite(Number(payload.targetWords)) && Number(payload.targetWords) > 0
        ? { targetWords: Number(payload.targetWords) }
        : {}),
      appearingCharacters: Array.isArray(payload.appearingCharacters)
        ? payload.appearingCharacters.map((item) => String(item).trim()).filter(Boolean)
        : [],
      selectedEventIds: Array.isArray(payload.selectedEventIds)
        ? payload.selectedEventIds.map((item) => String(item).trim()).filter(Boolean)
        : [],
    };
  }

  private assertProjectId(projectId: string) {
    const normalizedId = projectId.trim().toLowerCase();
    if (!normalizedId) {
      throw new BadRequestException('projectId 不能为空');
    }

    if (this.reservedProjectRouteNames.has(normalizedId)) {
      throw new BadRequestException(
        `projectId 无效: ${projectId}。该值是前端页面路由名，不是项目 ID。请先调用 GET /api/projects 获取真实项目 ID。`
      );
    }
  }

  private buildPersonaGraphConsistencyNotes(
    projectId: string,
    personas: PersonaRecord[]
  ): Array<{ level: 'warning'; message: string }> {
    const knowledge = this.knowledgeStore.get(projectId);
    const chapters = knowledge?.chapters.filter((chapter) => !isLegacyWorkbenchChapter(chapter));
    if (!chapters?.length) {
      return [];
    }
    const maxChapterNo = Math.max(...chapters.map((chapter) => chapter.chapterNo));
    const warnings = detectAbsentPersonaWarnings(personas, maxChapterNo);
    return buildAbsentPersonaConsistencyNotes(warnings);
  }

  private async bootstrapPersonasAfterImport(
    projectId: string,
    importedChapters: ChapterRecord[],
    options?: { autoExtractRelationEvents?: boolean; userId?: string }
  ): Promise<ChapterImportPersonaBootstrap> {
    const candidateNames = new Set<string>();
    let createdRelationEventCount = 0;
    const shouldExtractRelationEvents = options?.autoExtractRelationEvents !== false;

    if (shouldExtractRelationEvents) {
      for (const chapter of importedChapters) {
        if (!chapter.content.trim()) {
          continue;
        }
        try {
          const result = await this.generateChapterRelationEvents(
            projectId,
            chapter.chapterNo,
            options?.userId,
            chapter.contentHash ?? hashChapterContent(chapter.content),
            chapter.chapterId
          );
          createdRelationEventCount += result.createdCount;
          for (const event of result.events) {
            candidateNames.add(event.protagonist);
            candidateNames.add(event.counterparty);
            for (const actor of event.actors) {
              candidateNames.add(actor);
            }
          }
        } catch {
          // 导入流程不因单章抽取失败而中断
        }
      }
    }

    const emptyResult = {
      createdPersonaCount: 0,
      createdRelationEventCount,
      suspectedNameConflicts: [],
      createdPersonas: [],
    };
    if (!candidateNames.size) return emptyResult;
    try {
      const knowledge = usePostgresPersistence()
        ? await this.readChapterKnowledgeFromPostgres(projectId)
        : this.knowledgeStore.get(projectId)!;
      const chapters = projectWorkbenchKnowledge(knowledge).chapters;
      return await this.commitProjectGraph(
        projectId,
        ({ personas, relationEvents }) => {
          const createdPersonas: Array<{ id: string; name: string }> = [];
          const names = new Set(personas.map(({ name }) => name.trim()));
          for (const rawName of candidateNames) {
            const name = rawName.trim();
            if (!name || names.has(name)) continue;
            const roster = personas.map(({ id, name }) => ({ id, name }));
            const chapterHits = countChapterAppearancesForName(chapters, name, roster);
            if (chapterHits < IMPORT_AUTO_PERSONA_MIN_CHAPTER_COUNT) continue;

            const now = new Date();
            const persona: PersonaRecord = {
              id: randomUUID(),
              name,
              profile: '由导入小说自动创建，请补充详细设定',
              state: '待更新',
              status: 'draft',
              ...createEmptyPersonaGraphFields(),
              createdAt: now,
              updatedAt: now,
            };
            rebuildPersonaAppearancesFromChapters([persona], chapters);
            personas.push(persona);
            names.add(name);
            createdPersonas.push({ id: persona.id, name });
            for (const event of relationEvents) {
              if (!event.deletedAt && (event.protagonist === name || event.counterparty === name)) {
                linkRelationEventToPersonas(event, personas);
              }
            }
          }
          return {
            createdPersonaCount: createdPersonas.length,
            createdRelationEventCount,
            suspectedNameConflicts: findSimilarPersonaNameConflicts(
              [...candidateNames],
              [...names]
            ),
            createdPersonas,
          };
        },
        { userId: options?.userId }
      );
    } catch (error) {
      console.warn('[import] 人物补齐未提交', error);
      return emptyResult;
    }
  }

  private normalizeRelationEventInput(
    projectId: string,
    payload: {
      protagonist?: string;
      counterparty: string;
      actors?: string[];
      summary: string;
      evidenceSnippet?: string;
      chapterNo?: number | null;
    },
    fallbackProtagonist?: string
  ) {
    const protagonist =
      payload.protagonist?.trim() ||
      fallbackProtagonist ||
      this.resolveActivePersona(projectId)?.name ||
      '主角';
    const counterparty = payload.counterparty?.trim();
    const summary = payload.summary?.trim();
    const chapterNo =
      payload.chapterNo === null || payload.chapterNo === undefined
        ? null
        : Number(payload.chapterNo);

    if (!counterparty) {
      throw new BadRequestException('counterparty 不能为空');
    }
    if (!summary) {
      throw new BadRequestException('summary 不能为空');
    }
    if (summary.length > RELATION_EVENT_SUMMARY_MAX_LENGTH) {
      throw new BadRequestException(`summary 不能超过 ${RELATION_EVENT_SUMMARY_MAX_LENGTH} 字`);
    }
    if (chapterNo !== null && (!Number.isFinite(chapterNo) || chapterNo <= 0)) {
      throw new BadRequestException('chapterNo 必须为正整数');
    }

    const actors = resolveRelationEventActors(payload.actors, protagonist, counterparty);

    return {
      protagonist,
      counterparty,
      actors,
      summary,
      evidenceSnippet: payload.evidenceSnippet?.trim() || undefined,
      chapterNo,
    };
  }

  private resolveSelectedRelationEvents(
    projectId: string,
    selectedEventIds?: string[],
    committedEvents?: RelationEventRecord[]
  ): UsedRelationEventRecord[] {
    const normalizedIds = normalizeSelectedEventIds(selectedEventIds);
    if (normalizedIds.length === 0) {
      return [];
    }
    if (normalizedIds.length > RELATION_EVENT_SELECTED_MAX_COUNT) {
      throw new BadRequestException(
        `selectedEventIds 不能超过 ${RELATION_EVENT_SELECTED_MAX_COUNT} 条`
      );
    }

    this.ensureProjectState(projectId);
    const events = committedEvents ?? this.relationEventsStore.get(projectId)!;
    const resolved: UsedRelationEventRecord[] = [];

    for (const eventId of normalizedIds) {
      const event = events.find((item) => item.id === eventId && !item.deletedAt);
      if (!event) {
        throw new BadRequestException(`未找到可用关系事件: ${eventId}`);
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
  }

  /** 分步精修流水线：同步 orchestrator 上下文（AQ-275） */
  async syncContextForChapterPipeline(
    projectId: string,
    userId?: string,
    options?: { appearingCharacters?: string[] }
  ): Promise<void> {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    const settings = this.settingsStore.get(projectId)!;
    const allPersonas = this.personasStore.get(projectId)!;
    const personas = options?.appearingCharacters?.length
      ? allPersonas.filter(
          (persona) =>
            persona.status === 'published' && options.appearingCharacters!.includes(persona.name)
        )
      : allPersonas;
    const knowledge = this.knowledgeStore.get(projectId)!;
    await this.syncProjectContextToOrchestrator(
      projectId,
      settings,
      personas,
      knowledge,
      [],
      userId
    );
  }

  getRagOrchestratorUrlForPipeline(): string {
    return this.getRagOrchestratorUrl();
  }

  getChapterRecordForPipeline(projectId: string, chapterNo: number): ChapterRecord | undefined {
    this.ensureProjectState(projectId);
    const knowledge = this.knowledgeStore.get(projectId)!;
    return knowledge.chapters.find((item) => item.chapterNo === chapterNo);
  }

  getPriorChapterExcerpts(
    projectId: string,
    chapterNo: number,
    count: number
  ): Array<{ chapterNo: number; excerpt: string }> {
    this.ensureProjectState(projectId);
    const knowledge = this.knowledgeStore.get(projectId)!;
    const prior = knowledge.chapters
      .filter((c) => c.chapterNo < chapterNo && c.content?.trim())
      .sort((a, b) => b.chapterNo - a.chapterNo)
      .slice(0, count);
    return prior.map((c) => ({
      chapterNo: c.chapterNo,
      excerpt: c.content.slice(0, 800),
    }));
  }
}
