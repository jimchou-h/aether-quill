import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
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
import { captureChapterHistory } from './chapter-history.util';
import {
  ChapterSegmentReview,
  type SegmentReviewView,
  type SegmentReviewSession,
} from './chapter-segment-review';
import {
  REVIEW_CANCELLED_BEFORE_START,
  createReviewSessionRepository,
  type ReviewKey,
  type ReviewSessionRepository,
  type ReviewSessionRecord,
} from './chapter-review-session.repository';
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
  renumberChapterStatesAfterDelete,
  renumberChapterStatesByMap,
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
  relinkAllRelationEvents,
  removeChapterFromAppearances,
  renumberAppearancesAfterDelete,
  renumberAppearancesAfterRenumber,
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
  type ContinuityStateSnapshot,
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
import { usePostgresPersistence } from '../../persistence/use-postgres';
import { removeLegacyEventCardsFromJson } from '../../persistence/remove-legacy-event-cards';
import { createAsyncSerialQueue } from '../../persistence/async-serial-queue';
import {
  loadWorkspaceFromPostgres,
  syncPersonasToPostgres,
  syncProjectChaptersToPostgres,
  syncWorkspaceToPostgres,
  updateProjectOutlineInPostgres,
  upsertChapterInPostgres,
  ChapterEditConflictError,
  type SavedChapterText,
} from '../../persistence/workspace-pg-sync';
import type { PersistedProjectState } from './persisted-workspace.types';
import { hashChapterContent } from './chapter-content-hash.util';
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

export interface ProjectRecord {
  id: string;
  name: string;
  description: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ProjectMember {
  userId: string;
  projectId: string;
  role: 'owner' | 'editor' | 'viewer';
  createdAt: Date;
}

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
};

type WorkspacePgSyncScope =
  | { type: 'full' }
  | {
      type: 'chapter';
      projectId: string;
      chapterNo: number;
      includePersonas?: boolean;
      expectedChapterText?: SavedChapterText;
      stagedChapter?: ChapterRecord;
      consumeWorkbenchDraft?: boolean;
    }
  | { type: 'project-knowledge'; projectId: string; includePersonas?: boolean }
  | { type: 'outline'; projectId: string }
  | { type: 'personas'; projectId: string };

export interface ChapterUpsertPayload {
  chapterNo: number;
  title: string;
  content: string;
  expectedEditBasis?: { title: string; contentHash: string };
}

type ChapterUpsertOptions = {
  postWriteMode?: 'auto' | 'defer';
  createOnly?: boolean;
  historySource?: string;
};

function chapterEditConflict(chapterNo: number): ConflictException {
  return new ConflictException({
    code: 1307,
    message: `第 ${chapterNo} 章的已保存标题或正文已变化，请核对后再保存`,
    error: 'CHAPTER_VERSION_CONFLICT',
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

export interface SegmentReviewCallbacks {
  onSegmentStart: (info: {
    pendingOriginal: string;
    segmentIndex: number;
    segmentTotal: number;
    operationId: string;
  }) => void;
  onContent: (text: string) => void;
  onStage?: (stage: 'draft' | 'continuity') => void;
}

interface SegmentReviewSnapshot {
  projectId: string;
  normalizedChapterNo: number;
  chapterRef: Omit<ChapterOptimizeChapterRef, 'updatedAt'> & { updatedAt: string };
  segments: Segment[];
  plot: PlotContextResult;
  instruction: string;
  appearingCharacters?: string[];
  relationEventRefs: ChapterOptimizeUsedRelationEvent[];
  operationId: string;
  traceId: string;
  chapterSummaryForRetrieval: string;
  writingStyleGuide: ReturnType<typeof buildFrozenWritingStyleGuide>;
}
interface SegmentReviewRuntimeCheckpoint {
  states: ContinuityStateSnapshot[];
  tails: Array<{ raw: string; allowed: string[]; timeline: string; requireTimeline: boolean }>;
}
interface PersistedSegmentReviewCheckpoint {
  snapshot?: SegmentReviewSnapshot;
  runtime?: SegmentReviewRuntimeCheckpoint;
  session?: SegmentReviewSession;
  attemptId?: string;
  activeRevision?: number;
  attemptFingerprint?: string;
  applyFingerprint?: string;
  activeKind?: string;
  cancelId?: string;
  cancelRevision?: number;
  retryId?: string;
  retryRevision?: number;
  applyPrepared?: { contentHash: string; updatedAt: string };
  postprocessWarning?: string;
  requestHash?: string;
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
  private reviewRepository?: ReviewSessionRepository<null, PersistedSegmentReviewCheckpoint>;
  private segmentReviewControllers?: Map<string, AbortController>;

  private getReviewRepository() {
    return (this.reviewRepository ??= createReviewSessionRepository<
      null,
      PersistedSegmentReviewCheckpoint
    >(this.prisma, join(resolve(process.cwd()), 'data', 'chapter-review-sessions.json')));
  }

  private reviewView(record: ReviewSessionRecord<null, PersistedSegmentReviewCheckpoint>) {
    const session = record.checkpoint.session;
    const pendingOriginal =
      session?.pending && Array.isArray(session.segments) && Array.isArray(session.confirmed)
        ? session.segments[session.confirmed.length]
        : undefined;
    let status = record.status;
    if (status === REVIEW_CANCELLED_BEFORE_START) status = 'cancelled';
    else if (status === 'waiting' && session && !session.pending) status = 'complete';
    return {
      id: record.id,
      revision: record.revision,
      status,
      baseUpdatedAt: record.baseUpdatedAt,
      operationId: record.checkpoint.snapshot?.traceId ?? record.operationId,
      confirmed: session?.confirmed ?? [],
      pending: session?.pending ?? '',
      ...(typeof pendingOriginal === 'string' && pendingOriginal ? { pendingOriginal } : {}),
      changes: session?.changes ?? [],
      stateKnown: session?.stateKnown ?? false,
      inheritedState: session?.inheritedState ?? '',
      timelineOptions: session?.timelineOptions ?? [],
      segmentTotal: session?.segmentTotal ?? 0,
      ...(status === 'complete' && session
        ? {
            chapterOriginal: record.checkpoint.snapshot?.chapterRef?.content,
            completedDraft: mergeSegmentDraftTexts(session.confirmed),
          }
        : {}),
      canRetry:
        record.status === 'failed' && record.checkpoint.activeKind !== 'apply' && Boolean(session),
    };
  }

  private segmentReviewStartKey(
    projectId: string,
    chapterNo: number,
    userId: string,
    startRequestId: string
  ): ReviewKey {
    const id = createHash('sha256')
      .update(JSON.stringify([projectId, chapterNo, userId, startRequestId]))
      .digest('hex');
    return { id, projectId, chapterNo, userId };
  }

  private async generateSegmentReviewCheckpoint(
    record: ReviewSessionRecord<null, PersistedSegmentReviewCheckpoint>,
    generate: (signal: AbortSignal) => Promise<PersistedSegmentReviewCheckpoint>
  ) {
    const { id, projectId, chapterNo, userId } = record;
    const controller = new AbortController();
    const controllers = (this.segmentReviewControllers ??= new Map());
    controllers.set(id, controller);
    try {
      // A cancel can commit after the generation claim but before this process registers its signal.
      const current = await this.getReviewRepository().get({ id, projectId, chapterNo, userId });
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
    callbacks?: SegmentReviewCallbacks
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
    const chapter = this.knowledgeStore
      .get(projectId)
      ?.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!chapter?.content?.trim()) throw new BadRequestException('章节正文为空或不存在');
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
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({
          projectId,
          normalizedChapterNo,
          instruction,
          appearingCharacters,
          selectedEventIds,
        })
      )
      .digest('hex');
    const key = this.segmentReviewStartKey(projectId, normalizedChapterNo, userId, clientRequestId);
    const repository = this.getReviewRepository();
    let record = await repository.get(key);
    if (record) {
      if (record.status === REVIEW_CANCELLED_BEFORE_START) return this.reviewView(record);
      if (record.checkpoint.requestHash !== requestHash)
        throw new ConflictException('操作标识已用于其他请求');
      if (record.status !== 'waiting' || record.checkpoint.session || record.revision !== 0)
        return this.reviewView(record);
    }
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
      if (existing?.status === REVIEW_CANCELLED_BEFORE_START) return this.reviewView(existing);
      if (!existing || existing.checkpoint.requestHash !== requestHash) throw error;
      return this.reviewView(existing);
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
            callbacks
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
    return this.reviewView(result);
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
    callbacks?: SegmentReviewCallbacks
  ): Promise<SegmentReviewView | { single: true }> {
    this.checkAccess(projectId, userId, ['owner', 'editor']);
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    const normalizedChapterNo = this.normalizeChapterNo(chapterNo);
    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapter = knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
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
    const key = { id: sessionId, projectId, chapterNo: this.normalizeChapterNo(chapterNo), userId };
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
    return this.reviewView(result);
  }

  async getSegmentReview(projectId: string, chapterNo: number, userId: string) {
    this.checkAccess(projectId, userId, ['owner', 'editor']);
    const record = await this.getReviewRepository().findLatest({
      projectId,
      chapterNo: this.normalizeChapterNo(chapterNo),
      userId,
    });
    if (record?.checkpoint.snapshot) {
      const snapshot = record.checkpoint.snapshot;
      (this.authorOperations ??= new Map()).set(
        JSON.stringify([projectId, snapshot.traceId]),
        snapshot.operationId
      );
    }
    return record ? this.reviewView(record) : null;
  }

  async cancelSegmentReviewStart(
    projectId: string,
    chapterNo: number,
    startRequestId: string,
    userId: string
  ) {
    this.checkAccess(projectId, userId, ['owner', 'editor']);
    const key = this.segmentReviewStartKey(
      projectId,
      this.normalizeChapterNo(chapterNo),
      userId,
      startRequestId
    );
    const repository = this.getReviewRepository();
    let record = await repository.get(key);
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
        return this.reviewView(cancelled);
      } catch (error) {
        record = await repository.get(key);
        if (!record) throw error;
      }
    }

    // The start claim and its first result are the only revisions this request may race.
    for (let attempt = 0; record && attempt < 3; attempt++) {
      if (record.status === 'cancelled' || record.status === REVIEW_CANCELLED_BEFORE_START)
        return this.reviewView(record);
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
        return this.reviewView(cancelled);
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
      { id: sessionId, projectId, chapterNo: this.normalizeChapterNo(chapterNo), userId },
      revision,
      clientRequestId
    );
    this.segmentReviewControllers?.get(sessionId)?.abort();
    return this.reviewView(result);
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
    const key = { id: sessionId, projectId, chapterNo: this.normalizeChapterNo(chapterNo), userId };
    const repository = this.getReviewRepository();
    const record = await repository.get(key);
    if (
      record?.status === 'waiting' &&
      record.checkpoint.retryId === clientRequestId &&
      record.checkpoint.retryRevision === revision
    )
      return this.reviewView(record);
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
    return this.reviewView(recovered);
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
    const key = { id: sessionId, projectId, chapterNo: normalizedChapterNo, userId };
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
    let chapter = this.knowledgeStore
      .get(projectId)
      ?.chapters.find((item) => item.chapterNo === normalizedChapterNo);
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
        ...this.reviewView(record),
        chapter,
        ...(record.checkpoint.postprocessWarning
          ? { postprocessWarning: record.checkpoint.postprocessWarning }
          : {}),
      };
    if (record.status === 'generating' && sameAttempt && record.checkpoint.applyPrepared) {
      const durable = await this.segmentApplyDurableChapter(
        projectId,
        normalizedChapterNo,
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
          ...this.reviewView(recovered),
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
      chapter = this.knowledgeStore
        .get(projectId)!
        .chapters.find((item) => item.chapterNo === normalizedChapterNo)!;
    } catch (error) {
      let durable: { content: string; updatedAt: Date } | null = null;
      if (!committed && preparedApply) {
        durable = await this.segmentApplyDurableChapter(
          projectId,
          normalizedChapterNo,
          preparedApply
        );
        if (!durable) {
          const original = await this.segmentApplyDurableChapter(projectId, normalizedChapterNo, {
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
        chapter = this.knowledgeStore
          .get(projectId)!
          .chapters.find((item) => item.chapterNo === normalizedChapterNo)!;
        return {
          ...this.reviewView(applied),
          chapter: durable ? { ...chapter, ...durable } : chapter,
          postprocessWarning,
        };
      }
      await repository.save(key, claimRevision, { status: 'waiting' });
      throw error;
    }
    const applied = await repository.save(key, claimRevision, { status: 'applied' });
    if (!applied) throw new ConflictException('会话已变更，请重新读取应用结果');
    return { ...this.reviewView(applied), chapter };
  }

  private async segmentApplyDurableChapter(
    projectId: string,
    chapterNo: number,
    prepared: { contentHash: string; updatedAt: string }
  ): Promise<{ content: string; updatedAt: Date } | null> {
    if (usePostgresPersistence()) {
      const chapter = await this.prisma.chapter.findUnique({
        where: { projectId_chapterNo: { projectId, chapterNo } },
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
        (item) => item.chapterNo === chapterNo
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
      const key = {
        id: sessionId,
        projectId,
        chapterNo: this.normalizeChapterNo(chapterNo),
        userId,
      };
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
      return this.reviewView(result);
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
      const signature = createHmac('sha256', process.env.JWT_SECRET || 'aether-quill-secret-key')
        .update(`token-usage:${projectId}`)
        .digest('hex');
      const response = await axios.get(
        `${this.getRagOrchestratorUrl()}/api/projects/${encodeURIComponent(projectId)}/token-usage`,
        { params: { page, cutoff }, headers: { 'x-aq-usage-signature': signature }, timeout: 5000 }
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

  private readonly projects: ProjectRecord[] = [];

  private readonly members: ProjectMember[] = [];
  private readonly settingsStore = new Map<string, ProjectSettings>();
  private readonly personasStore = new Map<string, PersonaRecord[]>();
  private readonly knowledgeStore = new Map<string, KnowledgeRecord>();
  private readonly indexJobsStore = new Map<string, IndexJobRecord[]>();
  private readonly summarizeJobsStore = new Map<string, SummaryJobRecord[]>();
  private readonly relationEventsStore = new Map<string, RelationEventRecord[]>();
  private readonly identityRelationsStore = new Map<string, PersonaIdentityRelationRecord[]>();
  /** workspace PG 同步串行队列：全量/局部写共享，避免旧快照覆盖 */
  private readonly pgSyncQueue = createAsyncSerialQueue();
  private manualChapterQueue?: ReturnType<typeof createAsyncSerialQueue>;
  private summaryIndexQueue?: ReturnType<typeof createAsyncSerialQueue>;
  /** 最近访问项目的用户，供无 userId 的内部 sync（如内容安全改写）注入全局生成偏好 */
  private readonly lastActingUserIdByProject = new Map<string, string>();
  /** 同一章同一时间只允许一轮 AI 验收，避免重复提交叠加模型调用 */
  private readonly chapterAiReviewInFlight = new Set<string>();
  private readonly chapterAiReviewFixInFlight = new Set<string>();

  private persistenceResolve!: () => void;
  readonly persistenceReady: Promise<void>;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => DocumentsService))
    private readonly documentsService: DocumentsService,
    @Inject(forwardRef(() => PromptTemplatesService))
    private readonly promptTemplatesService: PromptTemplatesService,
    @Inject(forwardRef(() => TaskPromptsService))
    private readonly taskPromptsService: TaskPromptsService,
    private readonly authService: AuthService
  ) {
    this.persistenceReady = new Promise<void>((resolve) => {
      this.persistenceResolve = resolve;
    });

    removeLegacyEventCardsFromJson(this.storagePath);
    if (usePostgresPersistence()) {
      return;
    }

    const restored = this.restoreStateFromDisk();
    if (restored) {
      this.applyRestoredWorkspace(restored);
    }

    for (const project of this.projects) {
      this.ensureProjectState(project.id);
    }

    if (!restored) {
      this.persistState();
    }
    this.persistenceResolve();
  }

  async onModuleInit() {
    if (!usePostgresPersistence()) {
      return;
    }
    try {
      const fromPg = await loadWorkspaceFromPostgres(this.prisma);
      if (fromPg?.projects.length) {
        this.applyRestoredWorkspace(this.mapPersistedToRuntime(fromPg));
      } else {
        console.warn(
          '[persistence] PostgreSQL 中无项目数据。请运行 pnpm migrate:json-to-pg -- --confirm 完成灌库。'
        );
      }
      for (const project of this.projects) {
        this.ensureProjectState(project.id);
      }
    } catch (err) {
      console.error('[persistence] workspace PG 初始化失败', err);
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

  findOne(id: string, userId?: string) {
    this.assertProjectId(id);
    if (userId) {
      this.checkAccess(id, userId);
    }
    return this.getProjectOrThrow(id);
  }

  async remove(id: string, userId: string) {
    this.checkAccess(id, userId, ['owner']);

    const index = this.projects.findIndex((project) => project.id === id);
    if (index === -1) {
      throw new NotFoundException(`未找到项目: ${id}`);
    }

    this.projects.splice(index, 1);

    for (let memberIndex = this.members.length - 1; memberIndex >= 0; memberIndex -= 1) {
      if (this.members[memberIndex]?.projectId === id) {
        this.members.splice(memberIndex, 1);
      }
    }

    this.settingsStore.delete(id);
    this.personasStore.delete(id);
    this.knowledgeStore.delete(id);
    this.indexJobsStore.delete(id);
    this.summarizeJobsStore.delete(id);
    this.relationEventsStore.delete(id);
    this.identityRelationsStore.delete(id);
    await this.persistStateAndAwaitPgSync();

    return { id };
  }

  async create(data: Partial<ProjectRecord>, userId?: string) {
    const now = new Date();
    const project: ProjectRecord = {
      id: String(Date.now()),
      name: data.name || '新项目',
      description: data.description || '',
      createdAt: now,
      updatedAt: now,
    };
    this.projects.push(project);
    this.ensureProjectState(project.id);

    if (userId) {
      this.members.push({
        userId,
        projectId: project.id,
        role: 'owner',
        createdAt: now,
      });
    }

    await this.persistStateAndAwaitPgSync();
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

  getSettings(projectId: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId);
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
  ) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const settings = this.settingsStore.get(projectId)!;
    const personas = this.personasStore.get(projectId)!;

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

    settings.updatedAt = new Date();
    this.patchSettingsDefaults(settings);
    this.persistState();
    return this.serializeProjectSettings(settings);
  }

  getPersonas(projectId: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    return this.personasStore.get(projectId)!;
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

  async createPersona(
    projectId: string,
    payload: { name: string; profile: string; state?: string },
    userId?: string
  ) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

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

    this.personasStore.get(projectId)!.push(persona);
    await this.persistStateAndAwaitPgSync();
    return persona;
  }

  async publishPersona(projectId: string, personaId: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const personas = this.personasStore.get(projectId)!;
    const persona = personas.find((item) => item.id === personaId);
    if (!persona) {
      throw new NotFoundException(`未找到 persona: ${personaId}`);
    }

    for (const item of personas) {
      item.status = item.id === personaId ? 'published' : 'draft';
      item.updatedAt = new Date();
    }

    const settings = this.settingsStore.get(projectId)!;
    settings.activePersonaId = personaId;
    settings.updatedAt = new Date();

    await this.persistStateAndAwaitPgSync();
    return persona;
  }

  async updatePersona(
    projectId: string,
    personaId: string,
    payload: { name?: string; profile?: string; state?: string },
    userId?: string
  ) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const personas = this.personasStore.get(projectId)!;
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
    await this.persistStateAndAwaitPgSync();
    return persona;
  }

  async deletePersona(projectId: string, personaId: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const personas = this.personasStore.get(projectId)!;
    const index = personas.findIndex((item) => item.id === personaId);
    if (index < 0) {
      throw new NotFoundException(`未找到 persona: ${personaId}`);
    }

    const events = this.relationEventsStore.get(projectId)!;
    clearPersonaFromRelationEvents(personaId, events);
    personas.splice(index, 1);

    const settings = this.settingsStore.get(projectId)!;
    settings.activePersonaId = resolveActivePersonaIdAfterDelete(
      settings.activePersonaId,
      personaId
    );
    settings.updatedAt = new Date();

    await this.persistStateAndAwaitPgSync();
    return { id: personaId };
  }

  getKnowledge(projectId: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    const knowledge = this.knowledgeStore.get(projectId)!;
    if (this.migrateOrphanWorkbenchStructuredChapters(knowledge)) {
      this.persistState();
    }
    return { ...knowledge, chapters: knowledge.chapters.map(publicChapter) };
  }

  listChapterVersions(projectId: string, chapterNo: number, userId?: string) {
    if (userId) this.checkAccess(projectId, userId, ['owner', 'editor']);
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    const chapter = this.knowledgeStore
      .get(projectId)!
      .chapters.find((item) => item.chapterNo === this.normalizeChapterNo(chapterNo));
    if (!chapter) throw new NotFoundException('章节不存在');
    return (chapter.savedVersions ?? []).map(({ id, title, source, createdAt }) => ({
      id,
      title,
      source,
      createdAt,
    }));
  }

  getChapterVersion(projectId: string, chapterNo: number, versionId: string, userId?: string) {
    this.listChapterVersions(projectId, chapterNo, userId);
    const chapter = this.knowledgeStore
      .get(projectId)!
      .chapters.find((item) => item.chapterNo === Number(chapterNo))!;
    const version = chapter.savedVersions?.find((item) => item.id === versionId);
    if (!version) throw new NotFoundException('版本不存在');
    return { ...version };
  }

  async restoreChapterVersion(
    projectId: string,
    chapterNo: number,
    versionId: string,
    expectedEditBasis: { title: string; contentHash: string },
    userId?: string
  ) {
    if (!expectedEditBasis) throw new BadRequestException('缺少编辑基准');
    const version = this.getChapterVersion(projectId, chapterNo, versionId, userId);
    return this.upsertChapter(
      projectId,
      { chapterNo, title: version.title, content: version.content, expectedEditBasis },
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
    const chapterCharCounts = [...knowledge.chapters]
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
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const knowledge = this.knowledgeStore.get(projectId)!;
    knowledge.outlineSummary = payload.outlineSummary.trim();
    await this.persistStateAndAwaitPgSync({ type: 'outline', projectId });
    return knowledge;
  }

  async deleteChapter(projectId: string, chapterNo: number, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const knowledge = this.knowledgeStore.get(projectId)!;
    const normalizedChapterNo = Number(chapterNo);

    if (!Number.isFinite(normalizedChapterNo) || normalizedChapterNo <= 0) {
      throw new BadRequestException('chapterNo 必须为正整数');
    }

    const index = knowledge.chapters.findIndex((item) => item.chapterNo === normalizedChapterNo);
    if (index === -1) {
      throw new NotFoundException(`未找到第 ${normalizedChapterNo} 章`);
    }

    const deletedChapter = knowledge.chapters.splice(index, 1)[0];

    knowledge.chapters.forEach((chapter) => {
      if (chapter.chapterNo > normalizedChapterNo) {
        chapter.chapterNo -= 1;
      }
    });

    const events = this.relationEventsStore.get(projectId)!;
    events.forEach((event) => {
      if (event.chapterNo === normalizedChapterNo) {
        event.chapterNo = null;
      } else if (event.chapterNo !== null && event.chapterNo > normalizedChapterNo) {
        event.chapterNo -= 1;
      }
    });

    const personas = this.personasStore.get(projectId)!;
    for (const persona of personas) {
      const graph = normalizePersonaGraphFields(persona);
      persona.appearedChapterNos = renumberAppearancesAfterDelete(
        graph.appearedChapterNos,
        normalizedChapterNo
      );
      persona.chapterStates = renumberChapterStatesAfterDelete(
        persona.chapterStates,
        normalizedChapterNo
      );
      persona.lastAppearedChapterNo = persona.appearedChapterNos.length
        ? Math.max(...persona.appearedChapterNos)
        : null;
      persona.updatedAt = new Date();
    }

    await this.persistStateAndAwaitPgSync({ type: 'project-knowledge', projectId });
    await this.persistStateAndAwaitPgSync({ type: 'personas', projectId });
    return { id: deletedChapter.chapterNo };
  }

  async renumberChapters(projectId: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const knowledge = this.knowledgeStore.get(projectId)!;
    const sorted = [...knowledge.chapters].sort((a, b) => a.chapterNo - b.chapterNo);

    const oldToNew = new Map<number, number>();
    sorted.forEach((ch, index) => {
      const newNo = index + 1;
      if (ch.chapterNo !== newNo) {
        oldToNew.set(ch.chapterNo, newNo);
        ch.chapterNo = newNo;
      }
    });

    if (oldToNew.size === 0) {
      return { renumberedCount: 0 };
    }

    const events = this.relationEventsStore.get(projectId);
    if (events) {
      events.forEach((event) => {
        if (event.chapterNo !== null) {
          const mapped = oldToNew.get(event.chapterNo);
          if (mapped !== undefined) {
            event.chapterNo = mapped;
          }
        }
      });
    }

    const personas = this.personasStore.get(projectId)!;
    for (const persona of personas) {
      const graph = normalizePersonaGraphFields(persona);
      persona.appearedChapterNos = renumberAppearancesAfterRenumber(
        graph.appearedChapterNos,
        oldToNew
      );
      persona.chapterStates = renumberChapterStatesByMap(persona.chapterStates, oldToNew);
      persona.lastAppearedChapterNo = persona.appearedChapterNos.length
        ? Math.max(...persona.appearedChapterNos)
        : null;
      persona.updatedAt = new Date();
    }

    await this.persistStateAndAwaitPgSync({ type: 'project-knowledge', projectId });
    await this.persistStateAndAwaitPgSync({ type: 'personas', projectId });
    return { renumberedCount: oldToNew.size };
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

    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapterNo = Number(payload.chapterNo);

    if (!Number.isFinite(chapterNo) || chapterNo <= 0) {
      throw new BadRequestException('chapterNo 必须为正整数');
    }

    const nextHash = hashChapterContent(payload.content);
    const now = new Date();
    const stored = knowledge.chapters.find((item) => item.chapterNo === chapterNo);
    if (stored && options?.createOnly) {
      throw new ConflictException({
        code: 1307,
        message: `第 ${chapterNo} 章已被其他流程保存，请保留草稿并重新核对`,
        error: 'CHAPTER_ALREADY_EXISTS',
      });
    }
    const previousHash = stored ? (stored.contentHash ?? hashChapterContent(stored.content)) : null;
    const basis = payload.expectedEditBasis;
    if (basis !== undefined) {
      if (
        !basis ||
        typeof basis.title !== 'string' ||
        typeof basis.contentHash !== 'string' ||
        !/^[0-9a-f]{64}$/.test(basis.contentHash)
      ) {
        throw new BadRequestException('编辑基准必须包含标题和有效的正文哈希');
      }
      if (!stored || basis.title !== stored.title || basis.contentHash !== previousHash) {
        throw chapterEditConflict(chapterNo);
      }
    }
    const expectedChapterText = stored
      ? { title: stored.title, content: stored.content }
      : undefined;
    // 手改带版本保护时先构造候选；在持久化成功以前，查询仍读到已保存版本。
    const existing = expectedChapterText && stored ? { ...stored } : stored;
    const workbenchDraft = knowledge.workbenchStructuredByChapter?.[chapterNo];
    const persistChapter = async (
      chapter: ChapterRecord,
      includePersonas = false,
      consumeWorkbenchDraft = false
    ) => {
      try {
        await this.persistStateAndAwaitPgSync({
          type: 'chapter',
          projectId,
          chapterNo,
          ...(includePersonas ? { includePersonas } : {}),
          ...(expectedChapterText
            ? { expectedChapterText, stagedChapter: chapter, consumeWorkbenchDraft }
            : {}),
        });
      } catch (error) {
        if (error instanceof ChapterEditConflictError) throw chapterEditConflict(chapterNo);
        throw error;
      }
      if (
        stored &&
        expectedChapterText &&
        stored.title === expectedChapterText.title &&
        stored.content === expectedChapterText.content &&
        knowledge.chapters.includes(stored)
      ) {
        Object.assign(stored, chapter);
        if (
          consumeWorkbenchDraft &&
          knowledge.workbenchStructuredByChapter?.[chapterNo] === workbenchDraft
        ) {
          delete knowledge.workbenchStructuredByChapter?.[chapterNo];
        }
      }
    };
    const contentChanged = !existing || previousHash !== nextHash;
    const postWriteMode = options?.postWriteMode ?? 'defer';
    if (existing) {
      Object.assign(
        existing,
        captureChapterHistory(
          existing,
          { title: payload.title.trim(), content: payload.content },
          options?.historySource ?? 'save',
          now
        )
      );
    }

    if (existing && !contentChanged) {
      existing.title = payload.title.trim();
      existing.contentHash = nextHash;
      // 仅标题等非正文修改不改变摘要依据；旧数据仅在可确认摘要基于当前正文时补齐版本，
      // 无法确认则留空，宁可降级取材也不把旧摘要升级为已确认。
      if (
        !existing.summaryContentVersion &&
        existing.contentHash &&
        this.canConfirmLegacySummary(existing)
      ) {
        existing.summaryContentVersion = existing.contentHash;
      }
      existing.updatedAt = now;
      await persistChapter(existing);
      return {
        ...publicChapter(existing),
        contentChanged: false,
        pendingActions: [] as ChapterPendingAction[],
      };
    }

    const summaryFields = resolveChapterSummaryOnContentWrite({
      content: payload.content,
      existing,
      now,
    });

    const includePersonas =
      previousHash !== null && this.bindLegacyPersonaSnapshots(projectId, chapterNo, previousHash);

    let targetChapter: ChapterRecord;
    if (existing) {
      existing.title = payload.title.trim();
      existing.content = payload.content;
      existing.contentHash = nextHash;
      existing.summary = summaryFields.summary;
      existing.summarySource = summaryFields.summarySource;
      existing.summaryUpdatedAt = summaryFields.summaryUpdatedAt;
      // 仅自动摘要随正文重算；保留人工/AI 摘要时版本停留在原正文。
      if (summaryFields.summarySource === 'fallback') {
        existing.summaryContentVersion = nextHash;
      }
      existing.updatedAt = now;
      targetChapter = existing;
    } else {
      targetChapter = {
        chapterHistoryId: randomUUID(),
        savedVersions: [
          {
            id: randomUUID(),
            title: payload.title.trim(),
            content: payload.content,
            source: options?.historySource ?? 'save',
            createdAt: now.toISOString(),
          },
        ],
        chapterNo,
        title: payload.title.trim(),
        content: payload.content,
        contentHash: nextHash,
        summary: summaryFields.summary,
        summarySource: summaryFields.summarySource,
        summaryUpdatedAt: summaryFields.summaryUpdatedAt,
        ...(summaryFields.summarySource === 'fallback' ? { summaryContentVersion: nextHash } : {}),
        updatedAt: now,
        isLocked: false,
      };
      knowledge.chapters.push(targetChapter);
      knowledge.chapters.sort((a, b) => a.chapterNo - b.chapterNo);
    }

    if (workbenchDraft && !targetChapter.structuredInfo) {
      targetChapter.structuredInfo = workbenchDraft;
    }
    if (!expectedChapterText && workbenchDraft && knowledge.workbenchStructuredByChapter) {
      delete knowledge.workbenchStructuredByChapter[chapterNo];
    }

    try {
      await persistChapter(targetChapter, includePersonas, Boolean(workbenchDraft));
    } catch (error) {
      if (!stored) {
        const index = knowledge.chapters.indexOf(targetChapter);
        if (index >= 0) knowledge.chapters.splice(index, 1);
        if (
          workbenchDraft &&
          knowledge.workbenchStructuredByChapter &&
          !knowledge.workbenchStructuredByChapter[chapterNo]
        ) {
          knowledge.workbenchStructuredByChapter[chapterNo] = workbenchDraft;
        }
      }
      throw error;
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
        chapterNo,
        payload.content,
        targetChapter.title,
        {
          structuredInfo: settings.parseStructuredInfoOnSave !== false,
          persona: settings.updatePersonaOnSave !== false,
          relationEvents: settings.generateRelationEventsOnSave !== false,
        }
      );
      this.relinkRelationEventsForProject(projectId);
      this.persistState();
      return {
        ...publicChapter(targetChapter),
        contentChanged: true,
        pendingActions: [] as ChapterPendingAction[],
      };
    }

    this.relinkRelationEventsForProject(projectId);
    return {
      ...publicChapter(targetChapter),
      contentChanged: true,
      pendingActions,
    };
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
    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapter = knowledge.chapters.find((item) => item.chapterNo === normalizedNo);
    if (!chapter) {
      throw new NotFoundException(`未找到章节: ${normalizedNo}`);
    }
    const currentVersion = chapterSummaryFingerprint(chapter.summary ?? '');
    const versionChanged = payload.expectedVersion !== currentVersion;
    const chapterChanged =
      Boolean(payload.expectedChapterUpdatedAt) &&
      payload.expectedChapterUpdatedAt !== chapter.updatedAt.toISOString();
    if (versionChanged || chapterChanged) {
      throw new ConflictException({
        code: 1307,
        message: '摘要或章节已被其他操作更新，请重新核对后再保存',
        error: 'SUMMARY_VERSION_CONFLICT',
        expected: payload.expectedVersion,
        actual: currentVersion,
      });
    }

    const updatedAt = new Date();
    chapter.summary = summary;
    chapter.summarySource = 'manual';
    chapter.summaryInputFingerprint = undefined;
    chapter.summaryIndexPending = false;
    chapter.summaryIdentityPending = false;
    chapter.summaryUpdatedAt = updatedAt;
    // 人工保存即确认摘要适用于当前正文（含原样重存），下次正文变更后才再次过期。
    chapter.summaryContentVersion = discussionContentVersion(chapter);
    await this.persistStateAndAwaitPgSync({ type: 'chapter', projectId, chapterNo: normalizedNo });
    void this.indexChapterSummaryVector(projectId, chapter).catch((error) => {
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

  /**
   * 讨论来源的正文生成前，用项目权威状态覆盖浏览器同步的编排器上下文。
   * 这样章节版本、大纲与设置都来自已鉴权的项目 API，而不是浏览器快照。
   */
  async syncDiscussionDraftContext(
    projectId: string,
    userId: string,
    selectedEventIds?: string[]
  ): Promise<void> {
    this.checkAccess(projectId, userId);
    this.ensureProjectState(projectId);
    await this.syncProjectContextToOrchestrator(
      projectId,
      this.settingsStore.get(projectId)!,
      this.personasStore.get(projectId)!,
      this.knowledgeStore.get(projectId)!,
      this.resolveSelectedRelationEvents(projectId, selectedEventIds),
      userId
    );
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
    const draft = this.knowledgeStore.get(projectId)?.workbenchStructuredByChapter?.[chapterNo];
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
  adoptDiscussionOutline(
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
  ): boolean | 'draft_conflict' | 'chapter_conflict' {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);
    const knowledge = this.knowledgeStore.get(projectId)!;
    if (knowledge.chapters.some((chapter) => chapter.chapterNo === chapterNo)) {
      return 'chapter_conflict';
    }
    const existingDraft = knowledge.workbenchStructuredByChapter?.[chapterNo];
    if (existingDraft?.matchingText?.trim() && payload.overwrite !== true) {
      return 'draft_conflict';
    }
    const keywords = payload.evidenceRefs
      .flatMap((ref) => (Array.isArray(ref.hits) ? ref.hits : []).map((hit) => String(hit)))
      .filter((hit) => hit.trim().length >= 2)
      .slice(0, 24);
    knowledge.workbenchStructuredByChapter ??= {};
    knowledge.workbenchStructuredByChapter[chapterNo] = {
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
    this.persistState();
    return true;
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
    }
  ) {
    if (selected.structuredInfo) {
      try {
        await this.parseChapterStructuredInfo(projectId, chapterNo, { mode: 'chapter' });
      } catch {
        // 自动解析失败不影响章节保存
      }
    }
    if (selected.persona) {
      await this.syncPersonaGraphFromChapter(projectId, chapterNo, content, title);
      await this.persistStateAndAwaitPgSync({ type: 'personas', projectId });
    }
    if (selected.relationEvents) {
      try {
        await this.generateChapterRelationEvents(projectId, chapterNo);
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
    const chapter = knowledge.chapters.find((ch) => ch.chapterNo === chapterNo);
    if (!chapter) {
      throw new NotFoundException(`未找到章节: ${chapterNo}`);
    }

    const assertExpectedVersion = () => {
      if (
        payload.expectedContentHash !== undefined &&
        (knowledge.chapters.find((item) => item.chapterNo === chapterNo) !== chapter ||
          hashChapterContent(chapter.content) !== payload.expectedContentHash)
      ) {
        throw chapterEditConflict(chapterNo);
      }
    };
    assertExpectedVersion();

    const selected = {
      structuredInfo: payload.actions.includes('structuredInfo'),
      persona: payload.actions.includes('persona'),
      relationEvents: payload.actions.includes('relationEvents'),
    };

    let allCompleted = true;

    if (selected.structuredInfo) {
      assertExpectedVersion();
      onProgress?.({ event: 'progress', action: 'structuredInfo', status: 'started' });
      try {
        await this.parseChapterStructuredInfo(projectId, chapterNo, { mode: 'chapter' }, userId);
        onProgress?.({ event: 'progress', action: 'structuredInfo', status: 'completed' });
      } catch {
        allCompleted = false;
        onProgress?.({ event: 'progress', action: 'structuredInfo', status: 'failed' });
      }
    }

    if (selected.persona) {
      assertExpectedVersion();
      onProgress?.({ event: 'progress', action: 'persona', status: 'started' });
      try {
        const sourceContent = chapter.content;
        const { stateUpdated, stateFailed } = await this.syncPersonaGraphFromChapter(
          projectId,
          chapterNo,
          sourceContent,
          chapter.title
        );
        await this.persistStateAndAwaitPgSync({ type: 'personas', projectId });
        const stale =
          this.getChapterRecordForPipeline(projectId, chapterNo)?.content !== sourceContent;
        if (stateFailed || stale) {
          allCompleted = false;
        }
        onProgress?.({
          event: 'progress',
          action: 'persona',
          status: stateFailed || stale ? 'failed' : stateUpdated ? 'completed' : 'skipped',
        });
      } catch {
        allCompleted = false;
        onProgress?.({ event: 'progress', action: 'persona', status: 'failed' });
      }
    }

    if (selected.relationEvents) {
      assertExpectedVersion();
      onProgress?.({ event: 'progress', action: 'relationEvents', status: 'started' });
      try {
        await this.generateChapterRelationEvents(projectId, chapterNo);
        onProgress?.({ event: 'progress', action: 'relationEvents', status: 'completed' });
      } catch {
        allCompleted = false;
        onProgress?.({ event: 'progress', action: 'relationEvents', status: 'failed' });
      }
    }

    this.relinkRelationEventsForProject(projectId);
    this.persistState();
    return { chapterNo, completed: allCompleted };
  }

  async insertChapter(
    projectId: string,
    payload: { chapterNo: number; title: string; content: string },
    userId?: string
  ) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapterNo = Number(payload.chapterNo);

    if (!Number.isFinite(chapterNo) || chapterNo <= 0) {
      throw new BadRequestException('chapterNo 必须为正整数');
    }

    const nextSummary = buildFallbackChapterSummary(payload.content);
    const now = new Date();

    const insertedMap = new Map<number, number>();
    knowledge.chapters.forEach((ch) => {
      if (ch.chapterNo >= chapterNo) {
        insertedMap.set(ch.chapterNo, ch.chapterNo + 1);
        ch.chapterNo += 1;
      }
    });

    const targetChapter: ChapterRecord = {
      chapterNo,
      title: payload.title.trim(),
      content: payload.content,
      contentHash: hashChapterContent(payload.content),
      summary: nextSummary,
      summarySource: 'fallback',
      summaryUpdatedAt: now,
      summaryContentVersion: hashChapterContent(payload.content),
      updatedAt: now,
      isLocked: false,
    };

    knowledge.chapters.push(targetChapter);
    knowledge.chapters.sort((a, b) => a.chapterNo - b.chapterNo);

    if (insertedMap.size > 0) {
      const personas = this.personasStore.get(projectId)!;
      for (const persona of personas) {
        const graph = normalizePersonaGraphFields(persona);
        persona.appearedChapterNos = renumberAppearancesAfterRenumber(
          graph.appearedChapterNos,
          insertedMap
        );
        persona.chapterStates = renumberChapterStatesByMap(persona.chapterStates, insertedMap);
        persona.lastAppearedChapterNo = persona.appearedChapterNos.length
          ? Math.max(...persona.appearedChapterNos)
          : null;
        persona.updatedAt = now;
      }
    }

    await this.persistStateAndAwaitPgSync({ type: 'project-knowledge', projectId });
    if (insertedMap.size > 0) {
      await this.persistStateAndAwaitPgSync({ type: 'personas', projectId });
    }
    this.relinkRelationEventsForProject(projectId);
    await this.persistStateAndAwaitPgSync({ type: 'project-knowledge', projectId });

    const settings = this.settingsStore.get(projectId)!;
    const pendingActions = this.buildChapterPendingActions(settings);
    return {
      ...publicChapter(targetChapter),
      contentChanged: true,
      pendingActions,
    };
  }

  async importChapterPreview(projectId: string, content: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);

    if (!content || content.trim().length === 0) {
      throw new BadRequestException({ code: 1319, msg: '导入内容不能为空' });
    }

    try {
      return previewChapterImport(content);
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
  }

  async importChapterConfirm(
    projectId: string,
    content: string,
    userId?: string,
    options?: { chapterNos?: number[]; autoExtractRelationEvents?: boolean }
  ) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    if (!content || content.trim().length === 0) {
      throw new BadRequestException({ code: 1319, msg: '导入内容不能为空' });
    }

    let chapters = parseNovelContent(content);

    if (options?.chapterNos && options.chapterNos.length > 0) {
      const allowed = new Set(
        options.chapterNos.filter((no) => Number.isFinite(no) && no > 0).map((no) => Math.floor(no))
      );
      chapters = chapters.filter((chapter) => allowed.has(chapter.chapterNo));
    }

    if (chapters.length === 0) {
      throw new BadRequestException({ code: 1318, msg: '导入内容中未识别到有效章节' });
    }

    const knowledge = this.knowledgeStore.get(projectId)!;
    const imported: ChapterRecord[] = [];
    const now = new Date();
    let boundLegacySnapshots = false;

    for (const chapter of chapters) {
      const existing = knowledge.chapters.find((item) => item.chapterNo === chapter.chapterNo);

      const nextSummary = buildFallbackChapterSummary(chapter.content);

      if (existing) {
        const nextHash = hashChapterContent(chapter.content);
        const previousHash = existing.contentHash ?? hashChapterContent(existing.content);
        if (previousHash !== nextHash) {
          boundLegacySnapshots =
            this.bindLegacyPersonaSnapshots(projectId, existing.chapterNo, previousHash) ||
            boundLegacySnapshots;
        }
        existing.title = chapter.title.trim();
        existing.content = chapter.content;
        existing.contentHash = nextHash;
        existing.summary = nextSummary;
        existing.summarySource = 'fallback';
        existing.summaryUpdatedAt = now;
        existing.summaryContentVersion = nextHash;
        existing.updatedAt = now;
        imported.push(existing);
      } else {
        const newChapter: ChapterRecord = {
          chapterNo: chapter.chapterNo,
          title: chapter.title.trim(),
          content: chapter.content,
          contentHash: hashChapterContent(chapter.content),
          summary: nextSummary,
          summarySource: 'fallback',
          summaryUpdatedAt: now,
          summaryContentVersion: hashChapterContent(chapter.content),
          updatedAt: now,
          isLocked: false,
        };
        knowledge.chapters.push(newChapter);
        imported.push(newChapter);
      }
    }

    knowledge.chapters.sort((a, b) => a.chapterNo - b.chapterNo);

    const personas = this.personasStore.get(projectId)!;
    rebuildPersonaAppearancesFromChapters(personas, knowledge.chapters);

    const personaBootstrap = await this.bootstrapPersonasAfterImport(projectId, imported, {
      autoExtractRelationEvents: options?.autoExtractRelationEvents ?? true,
    });

    this.relinkRelationEventsForProject(projectId);
    await this.persistStateAndAwaitPgSync({
      type: 'project-knowledge',
      projectId,
      ...(boundLegacySnapshots ? { includePersonas: true } : {}),
    });
    await this.persistStateAndAwaitPgSync({ type: 'personas', projectId });

    return {
      importedCount: imported.length,
      chapters: imported.map((chapter) => ({
        chapterNo: chapter.chapterNo,
        title: chapter.title,
        content: chapter.content,
        summary: chapter.summary,
        summarySource: chapter.summarySource,
        summaryUpdatedAt: chapter.summaryUpdatedAt,
        updatedAt: chapter.updatedAt,
        isLocked: chapter.isLocked,
      })),
      personaBootstrap,
    };
  }

  async parseChapterStructuredInfo(
    projectId: string,
    chapterNo: number,
    body:
      | {
          mode: 'workbench';
          goal?: string;
          pov?: string;
          mustInclude?: string[];
          avoid?: string[];
        }
      | { mode: 'chapter' },
    userId?: string
  ) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const knowledge = this.knowledgeStore.get(projectId)!;
    if (this.migrateOrphanWorkbenchStructuredChapters(knowledge)) {
      this.persistState();
    }
    const chapter = knowledge.chapters.find((item) => item.chapterNo === chapterNo);
    const workbenchDrafts = this.ensureWorkbenchStructuredDrafts(knowledge);

    if (!chapter && body.mode !== 'workbench') {
      throw new NotFoundException(`未找到第 ${chapterNo} 章`);
    }

    let sourceText = '';
    if (body.mode === 'workbench') {
      const parts = [
        body.goal?.trim(),
        body.pov?.trim(),
        ...(body.mustInclude ?? []).map(String).filter(Boolean),
        ...(body.avoid ?? []).map((a) => `避免:${String(a).trim()}`).filter(Boolean),
      ].filter(Boolean);
      sourceText = parts.join('\n');
    } else {
      sourceText = chapter!.content ?? '';
    }

    if (!sourceText.trim()) {
      throw new BadRequestException(
        '解析源文本为空：请先填写本章目标（工作台）或章节正文（章节模块）。'
      );
    }

    const knowledgeDocs = this.documentsService.findAll(projectId);

    try {
      const { data } = await axios.post(
        `${this.getRagOrchestratorUrl()}/api/parse/structured-info`,
        {
          mode: body.mode,
          ...this.afterSaveUsage('structured-info'),
          sourceText: sourceText.slice(0, 50000),
        },
        { timeout: 120000 }
      );

      let matchingText =
        typeof data?.matchingText === 'string' ? data.matchingText.trim().slice(0, 2000) : '';
      const rawKeywords: unknown[] = Array.isArray(data?.keywords) ? data.keywords : [];
      const aiKeywords = rawKeywords
        .map((item) => (typeof item === 'string' ? item.trim() : ''))
        .filter((s): s is string => Boolean(s))
        .slice(0, 40);

      let keywords = [...new Set(aiKeywords)];
      let personaKeywordSupplements: string[] | undefined;

      if (isPersonaKeywordSupplementEnabled()) {
        const personaCards = knowledgeDocs
          .filter((doc) => doc.docType === 'persona_card')
          .map((doc) => ({ id: doc.id, title: doc.title, docType: doc.docType }));
        const supplement = supplementPersonaKeywordsFromSource(
          sourceText,
          personaCards,
          aiKeywords
        );
        keywords = supplement.mergedKeywords;
        if (supplement.supplementedKeywords.length > 0) {
          personaKeywordSupplements = supplement.supplementedKeywords;
        }
      }

      if (!matchingText.trim() && keywords.length > 0) {
        matchingText = keywords.join(' ').slice(0, 2000);
      }
      if (!matchingText.trim() && sourceText.trim()) {
        matchingText = sourceText.replace(/\s+/g, ' ').trim().slice(0, 400);
      }

      const narrativeSummary =
        typeof data?.narrativeSummary === 'string' ? data.narrativeSummary.trim() : undefined;

      const structuredInfo: ChapterStructuredInfoPersisted = {
        matchingText,
        keywords,
        ...(personaKeywordSupplements?.length ? { personaKeywordSupplements } : {}),
        narrativeSummary: narrativeSummary || undefined,
        parseSource: body.mode,
        parsedAt: new Date().toISOString(),
      };

      const now = new Date();
      if (chapter) {
        if (
          body.mode === 'chapter' &&
          (knowledge.chapters.find((item) => item.chapterNo === chapterNo) !== chapter ||
            chapter.content !== sourceText)
        ) {
          throw chapterEditConflict(chapterNo);
        }
        chapter.structuredInfo = structuredInfo;
        // 结构化解析不改正文：仅在可确认摘要基于当前正文时补齐依据版本。
        if (
          !chapter.summaryContentVersion &&
          chapter.contentHash &&
          this.canConfirmLegacySummary(chapter)
        ) {
          chapter.summaryContentVersion = chapter.contentHash;
        }
        chapter.updatedAt = now;
        delete workbenchDrafts[chapterNo];
        this.persistState();
        return { chapter, structuredInfo: chapter.structuredInfo };
      }

      workbenchDrafts[chapterNo] = structuredInfo;
      this.persistState();
      return {
        chapter: {
          chapterNo,
          title: `第${chapterNo}章`,
          content: '',
          summary: '',
          updatedAt: now.toISOString(),
        },
        structuredInfo,
      };
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      const message = await resolveUpstreamFailureMessage(error, '结构化信息解析失败');
      throw new BadGatewayException(message);
    }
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

    const normalizedChapterNo = Number(chapterNo);
    if (!Number.isFinite(normalizedChapterNo) || normalizedChapterNo <= 0) {
      throw new BadRequestException('chapterNo 必须为正整数');
    }

    const knowledge = this.knowledgeStore.get(projectId)!;
    const chapter = knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!chapter) {
      throw new NotFoundException(`未找到章节: ${normalizedChapterNo}`);
    }

    if (!chapter.content.trim()) {
      throw new BadRequestException('章节正文为空，无法生成摘要');
    }

    const job = this.createSummaryJobRecord(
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

    const knowledge = this.knowledgeStore.get(projectId)!;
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

    const job = this.createSummaryJobRecord(
      projectId,
      'batch',
      chapters.map((chapter) => chapter.chapterNo),
      null
    );
    return this.runSummaryJob(projectId, job, chapters);
  }

  getSummaryJob(projectId: string, jobId: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const jobs = this.summarizeJobsStore.get(projectId)!;
    const job = jobs.find((item) => item.id === jobId);
    if (!job) {
      throw new NotFoundException(`未找到摘要任务: ${jobId}`);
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
      const chapter = pool[i]!;
      if (source === 'existing') {
        const summary = chapter.summary?.trim();
        if (!summary) {
          skipped += 1;
          chapters.push({ chapterNo: chapter.chapterNo, status: 'skipped' });
          continue;
        }
      } else if (!chapter.content.trim()) {
        skipped += 1;
        chapters.push({ chapterNo: chapter.chapterNo, status: 'skipped' });
        continue;
      }

      if (source === 'content_fallback') {
        const summaryFields = resolveChapterSummaryOnContentWrite({
          content: chapter.content,
          existing: chapter,
          now,
        });
        chapter.summary = summaryFields.summary;
        chapter.summarySource = summaryFields.summarySource;
        chapter.summaryUpdatedAt = summaryFields.summaryUpdatedAt;
        if (summaryFields.summarySource === 'fallback') {
          // 无 contentHash 的旧章按当前正文补算哈希，避免随后的 updatedAt 变更造成自我失效。
          const contentVersion = chapter.contentHash ?? hashChapterContent(chapter.content);
          chapter.contentHash = contentVersion;
          chapter.summaryContentVersion = contentVersion;
        }
        chapter.updatedAt = now;
      }

      try {
        await this.indexChapterSummaryVectorWithRateLimit(projectId, chapter, {
          throttleBefore: i > 0,
        });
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
          chapterNo: chapter.chapterNo,
          status: 'failed',
          error: error instanceof Error ? error.message : '向量索引失败',
        });
      }
    }

    if (indexed > 0 || source === 'content_fallback') {
      knowledge.indexVersion += 1;
      knowledge.lastIndexedAt = now;
      this.persistState();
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

  async generateChapterRelationEvents(projectId: string, chapterNo: number, userId?: string) {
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
    const chapter = knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!chapter) {
      throw new NotFoundException(`未找到章节: ${normalizedChapterNo}`);
    }

    if (!chapter.content.trim()) {
      throw new BadRequestException('章节正文为空，无法生成关系事件');
    }

    const sourceContent = chapter.content;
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
          content: chapter.content,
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
      knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo) !== chapter ||
      chapter.content !== sourceContent
    ) {
      throw chapterEditConflict(normalizedChapterNo);
    }
    const projectEvents = this.relationEventsStore.get(projectId)!;
    const projectPersonas = this.personasStore.get(projectId)!;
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

    if (createdEvents.length > 0 || removedCount > 0) {
      this.persistState();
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

    const events = this.relationEventsStore
      .get(projectId)!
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

    return events;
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
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const normalized = this.normalizeRelationEventInput(projectId, payload);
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

    this.relationEventsStore.get(projectId)!.push(event);
    linkRelationEventToPersonas(event, this.personasStore.get(projectId)!);
    this.persistState();
    return event;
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
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const events = this.relationEventsStore.get(projectId)!;
    const event = events.find((item) => item.id === eventId && !item.deletedAt);
    if (!event) {
      throw new NotFoundException(`未找到关系事件: ${eventId}`);
    }

    unlinkRelationEventFromPersonas(eventId, this.personasStore.get(projectId)!);
    const normalized = this.normalizeRelationEventInput(projectId, payload, event.protagonist);
    Object.assign(event, normalized, { updatedAt: new Date() });
    linkRelationEventToPersonas(event, this.personasStore.get(projectId)!);
    this.persistState();
    return event;
  }

  deleteRelationEvent(projectId: string, eventId: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const events = this.relationEventsStore.get(projectId)!;
    const event = events.find((item) => item.id === eventId && !item.deletedAt);
    if (!event) {
      throw new NotFoundException(`未找到关系事件: ${eventId}`);
    }

    event.deletedAt = new Date();
    event.updatedAt = new Date();
    unlinkRelationEventFromPersonas(eventId, this.personasStore.get(projectId)!);
    this.persistState();
    return { id: event.id };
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
  ): WritingStyleSample {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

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

    const settings = this.settingsStore.get(projectId)!;
    const samples = sanitizeWritingStyleSamples(settings.writingStyleSamples);
    if (samples.length >= WRITING_STYLE_SAMPLES_MAX_PER_PROJECT) {
      throw new BadRequestException(
        `文风样本库已满（最多 ${WRITING_STYLE_SAMPLES_MAX_PER_PROJECT} 条）`
      );
    }

    const sample = createWritingStyleSampleRecord(validated.data);
    settings.writingStyleSamples = [...samples, sample];
    settings.updatedAt = new Date();
    this.persistState();
    return { ...sample };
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
  ): WritingStyleSample {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const settings = this.settingsStore.get(projectId)!;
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
      updatedAt: new Date().toISOString(),
    };
    samples[index] = next;
    settings.writingStyleSamples = samples;
    settings.updatedAt = new Date();
    this.persistState();
    return { ...next };
  }

  deleteWritingStyleSample(projectId: string, sampleId: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const settings = this.settingsStore.get(projectId)!;
    const samples = sanitizeWritingStyleSamples(settings.writingStyleSamples);
    const next = samples.filter((item) => item.id !== sampleId);
    if (next.length === samples.length) {
      throw new NotFoundException(`未找到文风样本: ${sampleId}`);
    }
    settings.writingStyleSamples = next;
    settings.updatedAt = new Date();
    this.persistState();
    return { id: sampleId };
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
  ): ProjectWritingStyleGuide {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
    this.ensureProjectState(projectId);

    const validated = validateWritingStyleGuideInput(payload);
    if (!validated.ok) {
      throw new BadRequestException({ code: 1346, msg: validated.message });
    }

    const settings = this.settingsStore.get(projectId)!;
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

    const now = new Date().toISOString();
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
    settings.updatedAt = new Date();
    this.persistState();
    return sanitizeWritingStyleGuide(next);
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
    }
  ): Promise<void> {
    if (userId) {
      this.checkAccess(projectId, userId, ['owner', 'editor']);
    }
    this.getProjectOrThrow(projectId);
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
      userId
    );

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
        { responseType: 'stream' }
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
    const storedChapter = knowledge.chapters.find((item) => item.chapterNo === normalizedChapterNo);
    if (!storedChapter) {
      throw new NotFoundException(`未找到第${normalizedChapterNo}章`);
    }
    const chapter = { ...storedChapter };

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
      ensureChapterVersionMatches(normalizedChapterNo, expected, chapter.updatedAt);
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

    const now = new Date();
    const summaryFields = resolveChapterSummaryOnOptimizeApply({
      preserveSummary: payload.preserveSummary,
      content: safeDraftText,
      existing: chapter,
      now,
    });

    const previousHash = chapter.contentHash ?? hashChapterContent(chapter.content);
    const nextHash = hashChapterContent(safeDraftText);
    const includePersonas =
      previousHash !== nextHash &&
      this.bindLegacyPersonaSnapshots(projectId, normalizedChapterNo, previousHash);
    Object.assign(
      chapter,
      captureChapterHistory(
        chapter,
        { title: chapter.title, content: safeDraftText },
        'optimization',
        now
      )
    );
    chapter.content = safeDraftText;
    chapter.contentHash = nextHash;
    chapter.summary = summaryFields.summary;
    chapter.summarySource = summaryFields.summarySource;
    chapter.summaryUpdatedAt = summaryFields.summaryUpdatedAt;
    if (summaryFields.reindexSummaryVector) {
      chapter.summaryContentVersion = discussionContentVersion({
        contentHash: chapter.contentHash,
        updatedAt: chapter.updatedAt,
      });
    }
    chapter.updatedAt = now;
    await segmentApplyHooks?.onPrepared({ contentHash: nextHash, updatedAt: now.toISOString() });
    const expectedChapterText = { title: storedChapter.title, content: storedChapter.content };
    try {
      await this.persistStateAndAwaitPgSync({
        type: 'chapter',
        projectId,
        chapterNo: normalizedChapterNo,
        stagedChapter: chapter,
        expectedChapterText,
        ...(includePersonas ? { includePersonas } : {}),
      });
    } catch (error) {
      if (error instanceof ChapterEditConflictError) throw chapterEditConflict(normalizedChapterNo);
      throw error;
    }
    segmentApplyHooks?.onCommitted();
    Object.assign(storedChapter, chapter);
    knowledge.indexVersion += 1;

    const settingsForApply = this.settingsStore.get(projectId)!;
    if (settingsForApply.updatePersonaOnSave !== false) {
      await this.syncPersonaGraphFromChapter(
        projectId,
        normalizedChapterNo,
        safeDraftText,
        chapter.title
      );
      await this.persistStateAndAwaitPgSync({ type: 'personas', projectId });
    }
    this.relinkRelationEventsForProject(projectId);

    if (summaryFields.reindexSummaryVector) {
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

  addMember(projectId: string, userId: string, role: 'editor' | 'viewer') {
    this.checkAccess(projectId, userId, ['owner']);

    const existing = this.members.find((m) => m.projectId === projectId && m.userId === userId);
    if (existing) {
      existing.role = role;
      existing.createdAt = new Date();
    } else {
      this.members.push({
        userId,
        projectId,
        role,
        createdAt: new Date(),
      });
    }

    this.persistState();
    return this.members.filter((m) => m.projectId === projectId);
  }

  removeMember(projectId: string, userId: string, currentUserId: string) {
    this.checkAccess(projectId, currentUserId, ['owner']);

    const index = this.members.findIndex((m) => m.projectId === projectId && m.userId === userId);
    if (index !== -1) {
      this.members.splice(index, 1);
      this.persistState();
    }

    return this.members.filter((m) => m.projectId === projectId);
  }

  getMembers(projectId: string, userId?: string) {
    if (userId) {
      this.checkAccess(projectId, userId);
    }
    return this.members.filter((m) => m.projectId === projectId);
  }

  checkAccess(projectId: string, userId: string, allowedRoles?: ('owner' | 'editor' | 'viewer')[]) {
    this.assertProjectId(projectId);
    const member = this.members.find((m) => m.projectId === projectId && m.userId === userId);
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

  private writeJsonMirror(payload: PersistedProjectState) {
    const targetDir = dirname(this.storagePath);
    if (!existsSync(targetDir)) {
      mkdirSync(targetDir, { recursive: true });
    }
    const tempPath = `${this.storagePath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tempPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', flag: 'wx' });
      renameSync(tempPath, this.storagePath);
    } finally {
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath);
      } catch {
        // Preserve the original write or rename error.
      }
    }
  }

  private persistState() {
    const payload = this.buildPersistedPayload();
    if (usePostgresPersistence()) {
      void this.pgSyncQueue
        .enqueue(() => syncWorkspaceToPostgres(this.prisma, payload))
        .catch((err) => console.error('[persistence] workspace PG 同步失败', err));
      return;
    }
    this.writeJsonMirror(payload);
  }

  /** 关键写操作：持久化完成后再返回（PG 或 JSON 二选一）；PG 经串行队列 */
  private async persistStateAndAwaitPgSync(
    scope: WorkspacePgSyncScope = { type: 'full' }
  ): Promise<void> {
    const payload = this.buildPersistedPayload(scope.type === 'chapter' ? scope : undefined);
    if (!usePostgresPersistence()) {
      this.writeJsonMirror(payload);
      return;
    }

    try {
      await this.pgSyncQueue.enqueue(async () => {
        if (
          (scope.type === 'chapter' || scope.type === 'project-knowledge') &&
          scope.includePersonas
        ) {
          // 先写旧快照的来源，再保存新正文。两个写操作在同一队列项内按顺序执行。
          await syncPersonasToPostgres(
            this.prisma,
            scope.projectId,
            payload.personas[scope.projectId] ?? []
          );
        }
        switch (scope.type) {
          case 'full':
            await syncWorkspaceToPostgres(this.prisma, payload);
            break;
          case 'chapter': {
            const knowledge = payload.knowledge[scope.projectId];
            const chapter = knowledge?.chapters.find((item) => item.chapterNo === scope.chapterNo);
            if (!chapter) {
              throw new Error(
                `[persistence] 无法同步章节：project=${scope.projectId} chapter=${scope.chapterNo}`
              );
            }
            await upsertChapterInPostgres(
              this.prisma,
              scope.projectId,
              chapter,
              {
                outlineSummary: knowledge?.outlineSummary,
                indexVersion: knowledge?.indexVersion,
                lastIndexedAt: knowledge?.lastIndexedAt ?? null,
              },
              scope.expectedChapterText
            );
            break;
          }
          case 'project-knowledge': {
            const knowledge = payload.knowledge[scope.projectId];
            if (!knowledge) {
              break;
            }
            await syncProjectChaptersToPostgres(this.prisma, scope.projectId, knowledge.chapters, {
              outlineSummary: knowledge.outlineSummary,
              indexVersion: knowledge.indexVersion,
              lastIndexedAt: knowledge.lastIndexedAt ?? null,
            });
            break;
          }
          case 'outline': {
            const knowledge = payload.knowledge[scope.projectId];
            await updateProjectOutlineInPostgres(
              this.prisma,
              scope.projectId,
              knowledge?.outlineSummary ?? ''
            );
            break;
          }
          case 'personas': {
            await syncPersonasToPostgres(
              this.prisma,
              scope.projectId,
              payload.personas[scope.projectId] ?? []
            );
            break;
          }
        }
      });
    } catch (err) {
      if (!(err instanceof ChapterEditConflictError)) {
        console.error('[persistence] workspace PG 同步失败', err);
      }
      throw err;
    }
  }

  private buildPersistedPayload(
    chapterScope?: Extract<WorkspacePgSyncScope, { type: 'chapter' }>
  ): PersistedProjectState {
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

    for (const [projectId, settings] of this.settingsStore.entries()) {
      this.patchSettingsDefaults(settings);
      payload.settings[projectId] = serializeProjectSettingsForJsonMirror({
        ...settings,
        activePersonaId: settings.activePersonaId ?? null,
      });
    }

    for (const [projectId, personas] of this.personasStore.entries()) {
      payload.personas[projectId] = personas.map((persona) => ({
        ...persona,
        createdAt: persona.createdAt.toISOString(),
        updatedAt: persona.updatedAt.toISOString(),
      }));
    }

    for (const [projectId, knowledge] of this.knowledgeStore.entries()) {
      const staged = chapterScope?.projectId === projectId ? chapterScope.stagedChapter : undefined;
      const draftEntries = Object.entries(knowledge.workbenchStructuredByChapter ?? {}).filter(
        ([key]) =>
          !staged || !chapterScope?.consumeWorkbenchDraft || key !== String(staged.chapterNo)
      );
      payload.knowledge[projectId] = {
        outlineSummary: knowledge.outlineSummary,
        chapters: knowledge.chapters.map((saved) => {
          const chapter = staged?.chapterNo === saved.chapterNo ? staged : saved;
          return {
            ...chapter,
            updatedAt: chapter.updatedAt.toISOString(),
            summaryUpdatedAt: chapter.summaryUpdatedAt?.toISOString(),
          };
        }),
        ...(draftEntries.length > 0
          ? { workbenchStructuredByChapter: Object.fromEntries(draftEntries) }
          : {}),
        indexVersion: knowledge.indexVersion,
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
      const parsed = JSON.parse(raw) as PersistedProjectState;
      return this.mapPersistedToRuntime(parsed);
    } catch {
      return null;
    }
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
          {
            systemPromptText: value.systemPromptText,
            activePersonaId: value.activePersonaId,
            chapterSummaryPromptCount: clampChapterSummaryPromptCount(
              value.chapterSummaryPromptCount
            ),
            chapterSummaryMemoryCount: clampChapterSummaryMemoryCount(
              value.chapterSummaryMemoryCount
            ),
            priorChapterTailChars: clampPriorChapterTailChars(
              value.priorChapterTailChars ?? DEFAULT_PRIOR_CHAPTER_TAIL_CHARS
            ),
            contextExcerptMaxChars: clampContextExcerptMaxChars(
              value.contextExcerptMaxChars ?? DEFAULT_CONTEXT_EXCERPT_MAX_CHARS
            ),
            outlineMaxChars: clampOutlineMaxChars(
              value.outlineMaxChars ?? DEFAULT_OUTLINE_MAX_CHARS
            ),
            personaProfileMaxChars: clampPersonaProfileMaxChars(
              value.personaProfileMaxChars ?? DEFAULT_PERSONA_PROFILE_MAX_CHARS
            ),
            relationMemoMaxChars: clampRelationMemoMaxChars(
              value.relationMemoMaxChars ?? DEFAULT_RELATION_MEMO_MAX_CHARS
            ),
            generationTemperature: clampGenerationTemperature(value.generationTemperature),
            updatePersonaOnSave: value.updatePersonaOnSave ?? true,
            generateRelationEventsOnSave: value.generateRelationEventsOnSave ?? true,
            parseStructuredInfoOnSave: value.parseStructuredInfoOnSave ?? true,
            chapterOptimizeSegmentCharSize: clampChapterOptimizeSegmentCharSize(
              value.chapterOptimizeSegmentCharSize ?? DEFAULT_CHAPTER_OPTIMIZE_SEGMENT_CHAR_SIZE
            ),
            contentSafetyScanEnabled: value.contentSafetyScanEnabled ?? true,
            contentSafetyCustomRules: sanitizeProjectContentSafetyRules(
              value.contentSafetyCustomRules
            ),
            chapterReviewRules: sanitizeProjectChapterReviewRules(value.chapterReviewRules),
            writingStyleSamples: sanitizeWritingStyleSamples(value.writingStyleSamples),
            writingStyleGuide: sanitizeWritingStyleGuide(value.writingStyleGuide),
            generationWritingModel:
              value.generationWritingModel === undefined
                ? null
                : value.generationWritingModel === null
                  ? null
                  : normalizeGenerationModelId(value.generationWritingModel),
            generationUtilityModel:
              value.generationUtilityModel === undefined
                ? null
                : value.generationUtilityModel === null
                  ? null
                  : normalizeGenerationModelId(value.generationUtilityModel),
            writingGenerationTemperature:
              value.writingGenerationTemperature === undefined
                ? null
                : value.writingGenerationTemperature === null
                  ? null
                  : resolveWritingGenerationTemperatureOverride(value.writingGenerationTemperature),
            updatedAt: new Date(value.updatedAt),
          },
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
            chapters: (knowledge.chapters || []).map((chapter) => ({
              ...chapter,
              contentHash:
                typeof chapter.contentHash === 'string'
                  ? chapter.contentHash
                  : hashChapterContent(chapter.content),
              summarySource: chapter.summarySource as ChapterSummarySource | undefined,
              updatedAt: new Date(chapter.updatedAt),
              summaryUpdatedAt: chapter.summaryUpdatedAt
                ? new Date(chapter.summaryUpdatedAt)
                : undefined,
              isLocked: chapter.isLocked === true,
            })),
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
          (jobs || []).map((job) => ({
            id: job.id,
            projectId: job.projectId,
            scope: job.scope as SummaryJobScope,
            chapterNo: job.chapterNo,
            status: job.status as SummaryJobStatus,
            totalChapters: job.totalChapters,
            processedChapters: job.processedChapters,
            chapterNos: job.chapterNos ?? [],
            summaries: (job.summaries || []).map((s) => ({
              chapterNo: s.chapterNo,
              summary: s.summary,
              summarySource: (s.summarySource === 'llm'
                ? 'llm'
                : 'fallback') as ChapterSummarySource,
            })),
            createdAt: new Date(job.createdAt),
            completedAt: job.completedAt ? new Date(job.completedAt) : null,
            errorMessage: job.errorMessage,
          })),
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
    this.projects.splice(0, this.projects.length, ...restored.projects);
    this.members.splice(0, this.members.length, ...restored.members);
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
    chapterTitle?: string
  ): Promise<{ stateUpdated: boolean; stateFailed: boolean }> {
    const personas = this.personasStore.get(projectId)!;
    if (personas.length === 0) {
      return { stateUpdated: false, stateFailed: false };
    }
    const sourceContentHash = hashChapterContent(chapterContent);
    const isCurrentChapterContent = () =>
      this.getChapterRecordForPipeline(projectId, chapterNo)?.content === chapterContent;
    if (!isCurrentChapterContent()) {
      return { stateUpdated: false, stateFailed: true };
    }

    const roster = personas.map((persona) => ({ id: persona.id, name: persona.name }));
    let batchApplied = false;
    let stateUpdated = false;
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
            return { stateUpdated, stateFailed: true };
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
              stateUpdated = stateUpdated || fallback.stateUpdated;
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
            stateUpdated = true;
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
          stateUpdated = stateUpdated || fallback.stateUpdated;
          stateFailed = stateFailed || fallback.stateFailed;
        }
        batchApplied = true;
      }
    } catch {
      batchApplied = false;
    }

    if (!batchApplied) {
      if (!isCurrentChapterContent()) {
        return { stateUpdated, stateFailed: true };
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
        stateUpdated = stateUpdated || fallback.stateUpdated;
        stateFailed = stateFailed || fallback.stateFailed;
      }
    }

    return { stateUpdated, stateFailed: stateFailed || !isCurrentChapterContent() };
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
        { timeout: 90000 }
      );

      return parseExtractedPersonaState(String(data?.content || '').trim());
    } catch {
      return null;
    }
  }

  private createSummaryJobRecord(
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

    const jobs = this.summarizeJobsStore.get(projectId)!;
    jobs.unshift(job);
    this.persistState();
    return job;
  }

  private async runSummaryJob(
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

    try {
      for (let i = 0; i < chapters.length; i++) {
        const chapterNo = chapters[i]!.chapterNo;
        let chapter = knowledge.chapters.find((item) => item.chapterNo === chapterNo);
        if (!chapter) {
          job.summaries.push({
            chapterNo,
            summary: '',
            summarySource: 'fallback',
            skipped: true,
            reason: '章节已不存在',
          });
          job.processedChapters += 1;
          continue;
        }
        const preparedChapter = chapter;
        const isManual = chapter.summarySource === 'manual';
        const versionBefore = chapterSummaryFingerprint(chapter.summary ?? '');
        const updatedAtBefore = chapter.updatedAt.getTime();
        const sourceBefore = chapter.summarySource;
        const summaryUpdatedAtBefore = chapter.summaryUpdatedAt?.getTime();
        if (isManual) {
          const versionMatches =
            options?.expectedVersion === chapterSummaryFingerprint(chapter.summary ?? '');
          const chapterVersionMatches =
            !options?.expectedChapterUpdatedAt ||
            options.expectedChapterUpdatedAt === chapter.updatedAt.toISOString();
          if (!options?.confirmReplace || !versionMatches || !chapterVersionMatches) {
            job.summaries.push({
              chapterNo: chapter.chapterNo,
              summary: chapter.summary,
              summarySource: 'manual',
              skipped: true,
              reason:
                !versionMatches || !chapterVersionMatches
                  ? '摘要或章节版本已变化'
                  : '需要显式确认替换人工摘要',
            });
            job.processedChapters += 1;
            continue;
          }
        }
        const inputFingerprint = summaryInputFingerprint(chapter);
        const summaryBasis = () =>
          JSON.stringify([
            summaryInputFingerprint(preparedChapter),
            preparedChapter.summaryInputFingerprint,
            preparedChapter.summary,
            preparedChapter.summarySource,
            preparedChapter.summaryUpdatedAt?.getTime(),
          ]);
        let expectedBasis = summaryBasis();
        const isCurrentBasis = () =>
          this.knowledgeStore.get(projectId)?.chapters.includes(preparedChapter) === true &&
          summaryBasis() === expectedBasis;
        if (
          job.scope === 'batch' &&
          chapter.summarySource === 'llm' &&
          chapter.summary?.trim() &&
          validateChapterSummaryTemplate(chapter.summary).valid &&
          chapter.summaryInputFingerprint === inputFingerprint
        ) {
          if (chapter.summaryIdentityPending) {
            try {
              await this.extractAndMergeIdentityRelationsFromChapter(projectId, chapter, {
                throwOnRequestFailure: true,
                isCurrent: isCurrentBasis,
                operationId: job.id,
                onUsage: (usage) => {
                  job.operationUsage = usage;
                },
              });
              if (isCurrentBasis()) {
                chapter.summaryIdentityPending = false;
                await this.persistStateAndAwaitPgSync();
              }
            } catch {
              // 保留待重试状态。
            }
          }
          if (chapter.summaryIndexPending) {
            await this.indexChapterSummaryVectorWithRateLimit(projectId, chapter, {
              throttleBefore: i > 0,
            });
            if (isCurrentBasis()) {
              chapter.summaryIndexPending = false;
              await this.persistStateAndAwaitPgSync();
            }
          }
          job.summaries.push({
            chapterNo: chapter.chapterNo,
            summary: chapter.summary,
            summarySource: 'llm',
            skipped: true,
            reason: chapter.summaryIdentityPending
              ? '摘要已复用，身份关系抽取待重试'
              : '摘要输入未变化，已复用',
          });
          job.processedChapters += 1;
          continue;
        }
        const result = await this.summarizeChapterContent(chapter, projectId, job.id, (usage) => {
          job.operationUsage = usage;
        });
        // 必须回到权威 store 重新取章：入参 chapter 可能是调用方传入的副本。
        const current = this.knowledgeStore
          .get(projectId)
          ?.chapters.find((item) => item.chapterNo === chapterNo);
        const changedWhileGenerating =
          !current ||
          current !== preparedChapter ||
          summaryInputFingerprint(current) !== inputFingerprint ||
          chapterSummaryFingerprint(current.summary ?? '') !== versionBefore ||
          current.updatedAt.getTime() !== updatedAtBefore ||
          current.summarySource !== sourceBefore ||
          (current.summaryUpdatedAt?.getTime() ?? -1) !== (summaryUpdatedAtBefore ?? -1) ||
          (current.summarySource === 'manual' && options?.confirmReplace !== true);
        if (changedWhileGenerating) {
          job.summaries.push({
            chapterNo: chapter.chapterNo,
            summary: current?.summary ?? chapter.summary,
            summarySource: current?.summarySource ?? chapter.summarySource ?? 'fallback',
            skipped: true,
            reason: '摘要或章节版本在生成期间已变化',
          });
          job.processedChapters += 1;
          continue;
        }
        // 后续写回一律落在权威对象上，避免副本与 store 分叉。
        chapter = current;
        if (result.skipped) {
          job.summaries.push({
            chapterNo: chapter.chapterNo,
            summary: chapter.summary,
            summarySource: chapter.summarySource ?? 'fallback',
            skipped: true,
            reason: result.reason ?? '摘要更新未应用',
          });
          job.processedChapters += 1;
          continue;
        }
        // 显式替换人工摘要时，模型结果必须通过三行模板校验；失败保留原文工摘要。
        if (isManual && result.summarySource !== 'llm') {
          job.summaries.push({
            chapterNo: chapter.chapterNo,
            summary: chapter.summary,
            summarySource: 'manual',
            skipped: true,
            reason: 'AI 摘要未通过模板校验，已保留人工摘要',
          });
          job.processedChapters += 1;
          continue;
        }
        chapter.summary = result.summary;
        chapter.summarySource = result.summarySource;
        chapter.summaryInputFingerprint =
          result.summarySource === 'llm' ? inputFingerprint : undefined;
        chapter.summaryIndexPending = true;
        chapter.summaryIdentityPending = result.summarySource === 'llm';
        updatedAny = true;
        chapter.summaryUpdatedAt = new Date();
        chapter.updatedAt = new Date();
        chapter.summaryContentVersion = discussionContentVersion({
          contentHash: chapter.contentHash,
          updatedAt: chapter.updatedAt,
        });
        expectedBasis = summaryBasis();
        await this.persistStateAndAwaitPgSync();
        if (chapter.summaryIdentityPending) {
          try {
            await this.extractAndMergeIdentityRelationsFromChapter(projectId, chapter, {
              throwOnRequestFailure: true,
              isCurrent: isCurrentBasis,
              operationId: job.id,
              onUsage: (usage) => {
                job.operationUsage = usage;
              },
            });
            if (isCurrentBasis()) {
              chapter.summaryIdentityPending = false;
              await this.persistStateAndAwaitPgSync();
            }
          } catch {
            // 留待下次批量任务重试。
          }
        }
        await this.indexChapterSummaryVectorWithRateLimit(projectId, chapter, {
          throttleBefore: i > 0,
        });
        if (isCurrentBasis()) {
          chapter.summaryIndexPending = false;
          await this.persistStateAndAwaitPgSync();
        }
        job.summaries.push({
          chapterNo: chapter.chapterNo,
          summary: result.summary,
          summarySource: result.summarySource,
          ...(chapter.summaryIdentityPending ? { reason: '身份关系抽取待重试' } : {}),
        });
        job.processedChapters += 1;
      }

      if (updatedAny) {
        knowledge.indexVersion += 1;
        knowledge.lastIndexedAt = new Date();
      }
      job.status = 'completed';
      job.completedAt = new Date();
    } catch (error) {
      job.status = 'failed';
      job.errorMessage = error instanceof Error ? error.message : '摘要生成失败';
      job.completedAt = new Date();
    }

    this.persistState();
    return job;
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
  ): Promise<void> {
    const summary = chapter.summary?.trim();
    if (!summary) {
      return;
    }
    const title = chapter.title;
    const chapterNo = chapter.chapterNo;
    const basis = JSON.stringify([
      summaryInputFingerprint(chapter),
      chapter.summary,
      chapter.summarySource,
      chapter.summaryUpdatedAt?.getTime(),
    ]);
    const queue = (this.summaryIndexQueue ??= createAsyncSerialQueue());
    await queue.enqueue(async () => {
      const current = this.knowledgeStore
        .get(projectId)
        ?.chapters.find((item) => item.chapterNo === chapterNo);
      if (
        current !== chapter ||
        JSON.stringify([
          summaryInputFingerprint(current),
          current.summary,
          current.summarySource,
          current.summaryUpdatedAt?.getTime(),
        ]) !== basis
      )
        return;
      await axios.post(
        `${this.getRagOrchestratorUrl()}/api/projects/${projectId}/chapters/${chapterNo}/index-summary`,
        { title, summary },
        { timeout: 30000 }
      );
    });
  }

  /** 批量写入向量库时限速 + 可重试（单章保存仍走 indexChapterSummaryVector） */
  private async indexChapterSummaryVectorWithRateLimit(
    projectId: string,
    chapter: ChapterRecord,
    options?: { throttleBefore?: boolean }
  ): Promise<void> {
    if (options?.throttleBefore) {
      await sleep(resolveChapterSummaryIndexDelayMs());
    }

    const maxRetries = resolveChapterSummaryIndexMaxRetries();
    const retryBaseMs = resolveChapterSummaryIndexRetryBaseMs();
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        await this.indexChapterSummaryVector(projectId, chapter);
        return;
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

  private async extractAndMergeIdentityRelationsFromChapter(
    projectId: string,
    chapter: ChapterRecord,
    options?: {
      throwOnRequestFailure?: boolean;
      isCurrent?: () => boolean;
      operationId?: string;
      onUsage?: (usage: AuthorOperationUsageSnapshot) => void;
    }
  ): Promise<void> {
    if (!chapter.content.trim()) {
      return;
    }

    const personas = this.personasStore.get(projectId) ?? [];
    const personaNames = personas.map((item) => item.name).filter(Boolean);
    if (personaNames.length < 2) {
      return;
    }

    let candidates;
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
      candidates = parseExtractedIdentityRelationCandidates(
        response.data?.relations ?? response.data
      );
    } catch (error) {
      if (
        axios.isAxiosError<{ operationUsage?: AuthorOperationUsageSnapshot }>(error) &&
        error.response?.data?.operationUsage
      )
        options?.onUsage?.(error.response.data.operationUsage);
      if (options?.throwOnRequestFailure) throw error;
      return;
    }

    if (candidates.length === 0 || (options?.isCurrent && !options.isCurrent())) {
      return;
    }

    const existing = this.identityRelationsStore.get(projectId) ?? [];
    const merged = mergeIdentityRelationCandidates({
      projectId,
      chapterNo: chapter.chapterNo,
      existing,
      candidates,
      personas,
    });

    if (merged.addedCount === 0 && merged.updatedCount === 0) {
      return;
    }

    this.identityRelationsStore.set(projectId, merged.records);
    this.persistState();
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

  private ensureProjectState(projectId: string) {
    if (!this.settingsStore.has(projectId)) {
      this.settingsStore.set(projectId, {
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
        updatedAt: new Date(),
      });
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
    } else if (!this.knowledgeStore.get(projectId)!.workbenchStructuredByChapter) {
      this.knowledgeStore.get(projectId)!.workbenchStructuredByChapter = {};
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

  /** 将历史误创建的空章节（仅 workbench 结构化）迁回草稿，避免章节列表出现空章 */
  private migrateOrphanWorkbenchStructuredChapters(knowledge: KnowledgeRecord): boolean {
    const drafts = this.ensureWorkbenchStructuredDrafts(knowledge);
    const retained: ChapterRecord[] = [];

    for (const chapter of knowledge.chapters) {
      const defaultTitle = `第${chapter.chapterNo}章`;
      const isOrphanWorkbenchStructured =
        !chapter.content?.trim() &&
        chapter.structuredInfo?.parseSource === 'workbench' &&
        (!chapter.title?.trim() || chapter.title.trim() === defaultTitle);

      if (isOrphanWorkbenchStructured && chapter.structuredInfo) {
        drafts[chapter.chapterNo] = chapter.structuredInfo;
        continue;
      }
      retained.push(chapter);
    }

    const changed = retained.length !== knowledge.chapters.length;
    knowledge.chapters = retained;
    return changed;
  }

  private buildOrchestratorChapterContexts(
    knowledge: KnowledgeRecord,
    settings: { priorChapterTailChars: number; contextExcerptMaxChars: number }
  ) {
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

    for (const chapter of knowledge.chapters) {
      byNo.set(chapter.chapterNo, {
        chapterNo: chapter.chapterNo,
        title: chapter.title,
        summary: chapter.summary || '',
        content: chapter.content,
        contentTail: sliceContentTail(chapter.content, tailK),
        structuredMatchingText: resolveStructuredMatchingTextForSync(chapter.structuredInfo ?? {}),
        contentHash: chapter.contentHash,
        ...(chapter.summaryContentVersion
          ? { summaryContentVersion: chapter.summaryContentVersion }
          : {}),
        updatedAt: chapter.updatedAt.toISOString(),
      });
    }

    for (const [key, draft] of Object.entries(knowledge.workbenchStructuredByChapter ?? {})) {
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
    const project = this.projects.find((item) => item.id === projectId);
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
      { responseType: 'stream', timeout: 0, ...(input.signal ? { signal: input.signal } : {}) }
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
        { responseType: 'stream', ...(input.signal ? { signal: input.signal } : {}) }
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
        { responseType: 'stream', timeout: 0, ...(input.signal ? { signal: input.signal } : {}) }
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
      { responseType: 'stream' }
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

  private async syncProjectContextToOrchestrator(
    projectId: string,
    settings: ProjectSettings,
    personas: PersonaRecord[],
    knowledge: KnowledgeRecord,
    usedRelationEvents: UsedRelationEventRecord[] = [],
    actingUserId?: string,
    signal?: AbortSignal
  ) {
    const activePersona =
      personas.find((item) => item.id === settings.activePersonaId) ||
      personas.find((item) => item.status === 'published') ||
      null;

    const docs = this.documentsService.findAll(projectId);

    const personaConsistencyNotes = this.buildPersonaGraphConsistencyNotes(projectId, personas);
    const identityRelations = this.identityRelationsStore.get(projectId) ?? [];
    const identityRelationMemory = buildIdentityRelationMemoryBlock(identityRelations, personas);

    const userId = this.resolveActingUserIdForSync(projectId, actingUserId);
    let userGenerationPreferences: ReturnType<AuthService['getGenerationPreferences']> | undefined;
    if (userId) {
      try {
        userGenerationPreferences = this.authService.getGenerationPreferences(userId);
      } catch {
        // 用户偏好缺失时不阻断上下文同步
      }
    }

    try {
      await axios.post(
        `${this.getRagOrchestratorUrl()}/api/projects/${projectId}/context`,
        {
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
        },
        { timeout: 120_000, ...(signal ? { signal } : {}) }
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

  private relinkRelationEventsForProject(projectId: string) {
    const personas = this.personasStore.get(projectId)!;
    const events = this.relationEventsStore.get(projectId)!.filter((event) => !event.deletedAt);
    relinkAllRelationEvents(personas, events);
  }

  private buildPersonaGraphConsistencyNotes(
    projectId: string,
    personas: PersonaRecord[]
  ): Array<{ level: 'warning'; message: string }> {
    const knowledge = this.knowledgeStore.get(projectId);
    if (!knowledge || knowledge.chapters.length === 0) {
      return [];
    }
    const maxChapterNo = Math.max(...knowledge.chapters.map((chapter) => chapter.chapterNo));
    const warnings = detectAbsentPersonaWarnings(personas, maxChapterNo);
    return buildAbsentPersonaConsistencyNotes(warnings);
  }

  private async bootstrapPersonasAfterImport(
    projectId: string,
    importedChapters: ChapterRecord[],
    options?: { autoExtractRelationEvents?: boolean }
  ): Promise<ChapterImportPersonaBootstrap> {
    const knowledge = this.knowledgeStore.get(projectId)!;
    const personas = this.personasStore.get(projectId)!;
    const existingNames = personas.map((persona) => persona.name);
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
            undefined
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

    const createdPersonas: Array<{ id: string; name: string }> = [];
    const roster = () => personas.map((persona) => ({ id: persona.id, name: persona.name }));
    for (const rawName of candidateNames) {
      const name = rawName.trim();
      if (!name || existingNames.some((item) => item.trim() === name)) {
        continue;
      }
      const chapterHits = countChapterAppearancesForName(knowledge.chapters, name, roster());
      if (chapterHits < IMPORT_AUTO_PERSONA_MIN_CHAPTER_COUNT) {
        continue;
      }

      const now = new Date();
      const persona: PersonaRecord = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name,
        profile: '由导入小说自动创建，请补充详细设定',
        state: '待更新',
        status: 'draft',
        ...createEmptyPersonaGraphFields(),
        createdAt: now,
        updatedAt: now,
      };
      personas.push(persona);
      existingNames.push(name);
      createdPersonas.push({ id: persona.id, name: persona.name });
    }

    rebuildPersonaAppearancesFromChapters(personas, knowledge.chapters);

    const suspectedNameConflicts = findSimilarPersonaNameConflicts(
      [...candidateNames],
      personas.map((persona) => persona.name)
    );

    return {
      createdPersonaCount: createdPersonas.length,
      createdRelationEventCount,
      suspectedNameConflicts,
      createdPersonas,
    };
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
    selectedEventIds?: string[]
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
    const events = this.relationEventsStore.get(projectId)!;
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
