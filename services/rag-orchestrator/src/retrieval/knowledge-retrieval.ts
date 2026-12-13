/**
 * 知识检索编排 — query 构造、向量检索、结构化标题匹配
 *
 * 两套证据路径：
 *
 * 1. **向量路径** `retrieveKnowledgeForDraft`
 *    invalidate → embed → Qdrant topK → rerank topN →（可选）按 document 聚合拉全文 enrich
 *
 * 2. **结构化路径** `buildStructuredKnowledgeEvidence`
 *    章节 `structuredMatchingText` ↔ 知识库文档标题打分 → 命中角色卡全文（匹配即全量）
 *    + 其他文档段落裁剪 → 其它文档走 token 预算，角色卡不截断
 *
 * Query 分层：
 * - `buildGenerationRetrievalQuery`：rerank/展示用，可含大纲摘要
 * - `buildEmbeddingRetrievalQuery` / `resolveChapterScopedEmbeddingQuery`：仅任务意图进 embedding
 */

import {
  getResolvedRagInfrastructureEnv,
  isWritingStyleInjectionTemplateKey,
} from '@aether-quill/config';
import { clampKnowledgeDocQuota } from '../context/generation-preferences';
import type { DocumentReadCredentials } from './document-batch-client';
import { Reranker } from './reranker';
import {
  enrichVectorRetrieval,
  buildFullDocumentsFromTitleMatches,
  type RetrievalFullDocument,
} from './retrieval-enrichment';
import { formatCroppedDocumentContent, pickTopParagraphs } from './paragraph-crop';
import {
  assembleStructuredEvidenceText,
  formatKnowledgeEvidenceBlock,
} from './persona-card-evidence';
import { resolveEvidenceTokenBudget, trimEvidencePreferPersonaCards } from './token-budget';
import { normalizeKnowledgeDocumentsForRetrieval } from './knowledge-doc-type';
import { scoreTitleAgainstMatchingText } from './title-match-score';
import { ChunkWithEmbedding } from './types';
import { VectorStore } from './vector-store';

export type { RetrievalFullDocument };

export interface DraftCitation {
  sourceType: string;
  sourceId: string;
  snippet: string;
}

export interface KnowledgeRetrievalResult {
  chunks: ChunkWithEmbedding[];
  citations: DraftCitation[];
  evidenceText: string;
  query: string;
  fullDocuments?: RetrievalFullDocument[];
  vectorUnavailable?: boolean;
}

export type KnowledgeRetrievalStatus = 'matched' | 'no_match' | 'degraded';

export function getKnowledgeRetrievalStatus(
  hasMatches: boolean,
  vectorUnavailable: boolean
): KnowledgeRetrievalStatus {
  if (vectorUnavailable) return 'degraded';
  return hasMatches ? 'matched' : 'no_match';
}

/** 供 /api/generate 检索：用户 prompt +（可选）任务字段 + 项目侧摘要，单次拼接即 V1「query rewrite」 */
export function buildGenerationRetrievalQuery(
  userPrompt: string,
  projectCtx: { outlineSummary: string; personaProfile: string },
  extraContext?: Record<string, unknown>
): string {
  const parts: string[] = [];
  const trimmed = userPrompt.trim();
  if (trimmed) {
    parts.push(trimmed);
  }

  const task = extraContext?.task;
  const isTaskObject = typeof task === 'object' && task !== null && !Array.isArray(task);

  if (isTaskObject) {
    const tail = buildRetrievalQuery(task as Record<string, unknown>);
    if (tail.trim()) {
      parts.push(tail.trim());
    }
  } else {
    if (projectCtx.outlineSummary.trim()) {
      parts.push(projectCtx.outlineSummary.trim().slice(0, 800));
    }
    if (projectCtx.personaProfile.trim() && projectCtx.personaProfile !== '未配置人物设定') {
      parts.push(projectCtx.personaProfile.trim().slice(0, 500));
    }
  }

  return parts.join('\n\n');
}

/** 与 API `chapter-optimize.util` 及 prompt-templates 模板 key 保持一致 */
export const CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY = 'chapter.optimize.plan';
export const CHAPTER_OPTIMIZE_DRAFT_TEMPLATE_KEY = 'chapter.optimize.draft';
export const CHAPTER_OPTIMIZE_DIRECT_DRAFT_TEMPLATE_KEY = 'chapter.optimize.direct-draft';
export const CHAPTER_OPTIMIZE_LOOP_PLAN_TEMPLATE_KEY = 'chapter.optimize.loop.plan';
export const CHAPTER_OPTIMIZE_LOOP_DRAFT_TEMPLATE_KEY = 'chapter.optimize.loop.draft';
export const CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SEX_TEMPLATE_KEY =
  'chapter.optimize.workbench-draft-sex';
export const CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_PROSE_TEMPLATE_KEY =
  'chapter.optimize.workbench-draft-prose';
export const CHAPTER_OPTIMIZE_WORKBENCH_REVIEW_TEMPLATE_KEY = 'chapter.optimize.workbench-review';
export const CHAPTER_OPTIMIZE_WORKBENCH_FIX_SPAN_TEMPLATE_KEY =
  'chapter.optimize.workbench-fix-span';

/** 智能精修（AQ-381）：全链路 5 个模板 key */
export const CHAPTER_REFINEMENT_INSPECT_TEMPLATE_KEY = 'chapter.refinement.inspect';
export const CHAPTER_REFINEMENT_PLAN_TEMPLATE_KEY = 'chapter.refinement.plan';
export const CHAPTER_REFINEMENT_REWRITE_TEMPLATE_KEY = 'chapter.refinement.rewrite';
export const CHAPTER_REFINEMENT_REVIEW_TEMPLATE_KEY = 'chapter.refinement.review';
export const CHAPTER_REFINEMENT_REPAIR_TEMPLATE_KEY = 'chapter.refinement.repair';

/** 智能精修：诊断／规划／检查为 utility，改写／补修为 writing */
export function isChapterRefinementTemplateKey(templateKey: string): boolean {
  const tk = templateKey.trim();
  return (
    tk === CHAPTER_REFINEMENT_INSPECT_TEMPLATE_KEY ||
    tk === CHAPTER_REFINEMENT_PLAN_TEMPLATE_KEY ||
    tk === CHAPTER_REFINEMENT_REWRITE_TEMPLATE_KEY ||
    tk === CHAPTER_REFINEMENT_REVIEW_TEMPLATE_KEY ||
    tk === CHAPTER_REFINEMENT_REPAIR_TEMPLATE_KEY
  );
}

export function isWorkbenchOptimizeTemplateKey(templateKey: string): boolean {
  const tk = templateKey.trim();
  return (
    tk === CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SEX_TEMPLATE_KEY ||
    tk === CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_PROSE_TEMPLATE_KEY ||
    tk === CHAPTER_OPTIMIZE_WORKBENCH_REVIEW_TEMPLATE_KEY ||
    tk === CHAPTER_OPTIMIZE_WORKBENCH_FIX_SPAN_TEMPLATE_KEY
  );
}

/** 章节优化全链路模板（plan / draft / direct-draft / auto-loop / workbench） */
export function isChapterOptimizeTemplateKey(templateKey: string): boolean {
  const tk = templateKey.trim();
  return (
    tk === CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY ||
    tk === CHAPTER_OPTIMIZE_DRAFT_TEMPLATE_KEY ||
    tk === CHAPTER_OPTIMIZE_DIRECT_DRAFT_TEMPLATE_KEY ||
    tk === CHAPTER_OPTIMIZE_LOOP_PLAN_TEMPLATE_KEY ||
    tk === CHAPTER_OPTIMIZE_LOOP_DRAFT_TEMPLATE_KEY ||
    isWorkbenchOptimizeTemplateKey(tk)
  );
}

function readPositiveInt(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/** 无窗号或只有一窗时视为整章/末窗。 */
export function isLastOptimizeWindow(extra?: Record<string, unknown>): boolean {
  const windowTotal = readPositiveInt(extra?.windowTotal);
  if (windowTotal <= 1) {
    return true;
  }
  const windowIndex = readPositiveInt(extra?.windowIndex);
  return windowIndex > 0 && windowIndex === windowTotal;
}

/**
 * 【下章衔接】只给「整章方案/正文」和「末窗改写」。
 * 自动循环复诊必须只对当前窗 <indexed-chapter> 出条目；非末窗改写也不是章末，不能看下一章开头。
 * extra.includeNextChapterHead 为显式布尔时优先生效。
 */
export function shouldIncludeNextChapterHead(input: {
  templateKey: string;
  extra?: Record<string, unknown>;
}): boolean {
  const extra = input.extra;
  if (extra && Object.prototype.hasOwnProperty.call(extra, 'includeNextChapterHead')) {
    return extra.includeNextChapterHead === true;
  }
  const tk = input.templateKey.trim();
  if (tk === CHAPTER_OPTIMIZE_LOOP_PLAN_TEMPLATE_KEY) {
    return false;
  }
  // 智能精修在冻结章节内部按范围改写，不注入下一章开头
  if (isChapterRefinementTemplateKey(tk)) {
    return false;
  }
  if (isWorkbenchOptimizeTemplateKey(tk)) {
    return false;
  }
  if (tk === CHAPTER_OPTIMIZE_LOOP_DRAFT_TEMPLATE_KEY) {
    return isLastOptimizeWindow(extra);
  }
  return isChapterOptimizeTemplateKey(tk);
}

/** 按场成稿不注入近期章节摘要 / 语义记忆：范围内原文 + 前后只读衔接已够。 */
export function shouldIncludePriorChapterNarrative(templateKey: string): boolean {
  // 智能精修使用 run 冻结的参考材料，不注入近期摘要或语义记忆。
  if (isChapterRefinementTemplateKey(templateKey)) {
    return false;
  }
  // 下一章讨论由 API 端按话题、预算和章号组装材料；编排器不再重复注入近期/语义摘要。
  if (templateKey.trim() === 'next_chapter_discussion') {
    return false;
  }
  return !isWorkbenchOptimizeTemplateKey(templateKey);
}

/**
 * 下一章讨论的角色卡只经作者勾选注入一次：通用标题匹配与向量检索的角色卡结果
 * 必须从普通证据中滤除，避免同一张卡在最终模型请求里出现两次。
 */
export function shouldExcludePersonaCardEvidence(templateKey: string): boolean {
  return templateKey.trim() === 'next_chapter_discussion';
}

/** 写作工作台两阶段：大纲 / 正文（AQ-217~AQ-219） */
export const WRITE_CHAPTER_OUTLINE_TEMPLATE_KEY = 'write.chapter.outline';
export const WRITE_CHAPTER_DRAFT_TEMPLATE_KEY = 'write.chapter';

/**
 * 这些任务的 user prompt 含 `<chapter-original>` 全文。
 * 检索必须改走短 query（要求 + 摘要），禁止把整章送进 embedding / 词法重排。
 */
export function shouldUseChapterOptimizeRetrievalQuery(templateKey: string): boolean {
  const tk = templateKey.trim();
  return (
    isChapterRefinementTemplateKey(tk) ||
    tk === CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY ||
    tk === CHAPTER_OPTIMIZE_DRAFT_TEMPLATE_KEY ||
    tk === CHAPTER_OPTIMIZE_DIRECT_DRAFT_TEMPLATE_KEY ||
    tk === CHAPTER_OPTIMIZE_LOOP_PLAN_TEMPLATE_KEY ||
    tk === CHAPTER_OPTIMIZE_LOOP_DRAFT_TEMPLATE_KEY ||
    tk === CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SEX_TEMPLATE_KEY ||
    tk === CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_PROSE_TEMPLATE_KEY ||
    tk === CHAPTER_OPTIMIZE_WORKBENCH_REVIEW_TEMPLATE_KEY ||
    tk === CHAPTER_OPTIMIZE_WORKBENCH_FIX_SPAN_TEMPLATE_KEY ||
    tk === WRITE_CHAPTER_OUTLINE_TEMPLATE_KEY
  );
}

/** 实验室重跑：字段存在且为 string 时冻住检索，不再打向量库。 */
export function readFrozenRetrievedEvidence(extra?: Record<string, unknown>): string | undefined {
  if (!extra || !Object.prototype.hasOwnProperty.call(extra, 'frozenRetrievedEvidence')) {
    return undefined;
  }
  const value = extra.frozenRetrievedEvidence;
  return typeof value === 'string' ? value : '';
}

/** 实验室重跑：字段存在且为 string 时覆盖项目 systemPromptText，不改仓库全局默认。 */
export function readProjectSystemPromptOverride(
  extra?: Record<string, unknown>
): string | undefined {
  if (!extra || !Object.prototype.hasOwnProperty.call(extra, 'projectSystemPromptOverride')) {
    return undefined;
  }
  const value = extra.projectSystemPromptOverride;
  return typeof value === 'string' ? value : '';
}

/**
 * F4：精修 run 冻结的实际参考材料（人物 / 知识 / 文风样本文本与来源）。
 *
 * 由 API 的精修网关随请求下发（`extra.frozenReferenceMaterials`）。存在时 orchestrator
 * 直接使用冻结文本组装最终消息，不再从当前 projectCtx 检索证据或重新选择文风样本——
 * 运行中修改角色卡 / 知识文档 / 样本不会改变已冻结的 run。
 */
export interface FrozenReferenceMaterials {
  materials: Array<{
    kind: 'persona' | 'knowledge' | 'style';
    id: string;
    title: string;
    text: string;
    /** C4：文风样本来源章节号（仅 style） */
    sourceChapterNo?: number;
    /** C4：文风样本场景类型（仅 style） */
    sceneType?: string;
  }>;
  promptText: string;
  personaText: string;
  knowledgeText: string;
  styleSampleBlock: string;
  frozenAt: string;
}

/**
 * C4（R12）：冻结文风块只在**写作阶段**（rewrite / repair）注入；
 * inspect / plan / review 等 utility 调用一律不注入文风样本。
 */
export function pickFrozenStyleSampleBlock(
  templateKey: string,
  frozen: Pick<FrozenReferenceMaterials, 'styleSampleBlock'> | undefined
): string {
  const block = frozen?.styleSampleBlock ?? '';
  if (!block.trim()) {
    return '';
  }
  return isWritingStyleInjectionTemplateKey(templateKey) ? block : '';
}

export function readFrozenReferenceMaterials(
  extra?: Record<string, unknown>
): FrozenReferenceMaterials | undefined {
  if (!extra) {
    return undefined;
  }
  const value = extra.frozenReferenceMaterials;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const asString = (key: string): string =>
    typeof record[key] === 'string' ? (record[key] as string) : '';
  const asMaterials = (): FrozenReferenceMaterials['materials'] =>
    Array.isArray(record.materials)
      ? (record.materials as FrozenReferenceMaterials['materials'])
      : [];
  return {
    materials: asMaterials(),
    promptText: asString('promptText'),
    personaText: asString('personaText'),
    knowledgeText: asString('knowledgeText'),
    styleSampleBlock: asString('styleSampleBlock'),
    frozenAt: asString('frozenAt'),
  };
}

export function resolveGenerateRetrievalQuery(input: {
  templateKey: string;
  prompt: string;
  projectCtx: { outlineSummary: string; personaProfile: string };
  extra?: Record<string, unknown>;
}): string {
  const extra = input.extra;
  const instruction =
    typeof extra?.retrievalInstruction === 'string' ? extra.retrievalInstruction.trim() : '';
  if (shouldUseChapterOptimizeRetrievalQuery(input.templateKey) && instruction) {
    const chapterNoRaw = extra?.chapterNo;
    const chapterNo =
      typeof chapterNoRaw === 'number' && Number.isFinite(chapterNoRaw)
        ? chapterNoRaw
        : Number(chapterNoRaw);
    return buildChapterOptimizeRetrievalQuery(input.projectCtx, {
      chapterNo: Number.isFinite(chapterNo) && chapterNo > 0 ? chapterNo : 0,
      title:
        typeof extra?.retrievalChapterTitle === 'string' ? extra.retrievalChapterTitle.trim() : '',
      instruction,
      chapterSummary:
        typeof extra?.retrievalChapterSummary === 'string' ? extra.retrievalChapterSummary : '',
    });
  }
  return buildGenerationRetrievalQuery(input.prompt, input.projectCtx, extra);
}

export interface ChapterOptimizeRetrievalInput {
  chapterNo: number;
  title: string;
  instruction: string;
  /** 有摘要用摘要；无则由 API 传入正文前缀，勿含整章 */
  chapterSummary: string;
}

/**
 * 章节优化（plan/draft）向量检索：避免把 `<chapter-original>` 全文送进 embedding。
 */
export function buildChapterOptimizeRetrievalQuery(
  projectCtx: { outlineSummary: string; personaProfile: string },
  input: ChapterOptimizeRetrievalInput
): string {
  const title =
    input.title.trim() || (input.chapterNo > 0 ? `第${input.chapterNo}章` : '未命名章节');
  const parts: string[] = [
    `【章节优化检索】第${input.chapterNo}章「${title}」`,
    `【用户优化要求】\n${input.instruction.trim()}`,
  ];

  const sum = input.chapterSummary.trim();
  if (sum) {
    parts.push(`【本章摘要】\n${sum}`);
  }

  if (projectCtx.outlineSummary.trim()) {
    parts.push(projectCtx.outlineSummary.trim().slice(0, 800));
  }
  if (projectCtx.personaProfile.trim() && projectCtx.personaProfile !== '未配置人物设定') {
    parts.push(projectCtx.personaProfile.trim().slice(0, 500));
  }

  return parts.join('\n\n');
}

/**
 * 章节锚定（task 或 extra 的 chapterNo）时：向量 embedding 只用该章 `structuredMatchingText`，
 * 不把大纲/摘要/优化说明等拼进向量。无结构化则返回空串（跳过向量检索）。
 * 无章节锚点时返回 `undefined`，由调用方对向量使用完整 `retrievalQuery`。
 */
export function resolveChapterScopedEmbeddingQuery(
  projectCtx: { chapters: Array<{ chapterNo: number; structuredMatchingText?: string }> },
  taskChapterNo: number,
  extraChapterNo: number
): string | undefined {
  const ch =
    Number.isFinite(taskChapterNo) && taskChapterNo > 0
      ? taskChapterNo
      : Number.isFinite(extraChapterNo) && extraChapterNo > 0
        ? extraChapterNo
        : 0;
  if (ch <= 0) {
    return undefined;
  }
  const st = projectCtx.chapters.find((c) => c.chapterNo === ch)?.structuredMatchingText?.trim();
  return st ?? '';
}

/** 语义章节记忆 embedding 输入上限（适配 BGE ~512 tokens，中文留余量） */
export const MEMORY_CHAPTER_SUMMARY_EMBED_MAX_CHARS = 480;

/** 无 structuredMatchingText 时，摘要 / prompt 降级截取长度 */
export const MEMORY_CHAPTER_SUMMARY_FALLBACK_CHARS = 400;

export type MemoryChapterSummaryChapterRef = {
  chapterNo: number;
  structuredMatchingText?: string;
  summary?: string;
};

/**
 * 语义章节记忆向量检索用的 embedding query。
 * 有章节锚点时优先本章 structuredMatchingText，与知识库向量策略对齐；禁止拼整段大纲/人物。
 */
export function resolveMemoryChapterSummaryEmbeddingQuery(input: {
  currentChapterNo?: number;
  chapters: MemoryChapterSummaryChapterRef[];
  fallbackPrompt?: string;
}): string {
  const ch =
    Number.isFinite(input.currentChapterNo) && (input.currentChapterNo ?? 0) > 0
      ? Math.trunc(input.currentChapterNo as number)
      : 0;

  let raw = '';
  if (ch > 0) {
    const chapter = input.chapters.find((c) => c.chapterNo === ch);
    const structured = chapter?.structuredMatchingText?.trim();
    if (structured) {
      raw = structured;
    } else {
      const summary = chapter?.summary?.trim();
      if (summary) {
        raw = summary.slice(0, MEMORY_CHAPTER_SUMMARY_FALLBACK_CHARS);
      }
    }
  }

  if (!raw) {
    const fb = input.fallbackPrompt?.trim();
    if (fb) {
      raw = fb.slice(0, MEMORY_CHAPTER_SUMMARY_FALLBACK_CHARS);
    }
  }

  return raw.slice(0, MEMORY_CHAPTER_SUMMARY_EMBED_MAX_CHARS);
}

function appendAppearingCharacters(parts: string[], task: Record<string, unknown>): void {
  if (Array.isArray(task.appearingCharacters)) {
    const chars = task.appearingCharacters.map(String).filter(Boolean);
    if (chars.length > 0) {
      parts.push(chars.join(' '));
    }
  }
}

/**
 * 向量 embedding 用检索 query：聚焦任务意图，不拼全量大纲/人物档案。
 */
export function buildRetrievalQuery(task: Record<string, unknown>): string {
  const parts: string[] = [];
  const goal = typeof task.goal === 'string' ? task.goal.replace(/\\n/g, '\n') : '';
  if (goal.trim()) {
    parts.push(goal.trim());
  }

  if (Array.isArray(task.mustInclude)) {
    const includes = task.mustInclude.map(String).filter(Boolean);
    if (includes.length > 0) {
      parts.push(includes.join(' '));
    }
  }

  appendAppearingCharacters(parts, task);

  if (Array.isArray(task.avoid)) {
    const avoid = task.avoid.map(String).filter(Boolean);
    if (avoid.length > 0) {
      parts.push(`避免: ${avoid.join(' ')}`);
    }
  }

  if (typeof task.pov === 'string' && task.pov.trim()) {
    parts.push(task.pov.trim());
  }

  return parts.join('\n');
}

/**
 * 无章节锚定时的 embedding query：用户 prompt + 任务字段，不含大纲/人物全文。
 */
export function buildEmbeddingRetrievalQuery(
  userPrompt: string,
  projectCtx: { outlineSummary: string; personaProfile: string },
  extraContext?: Record<string, unknown>
): string {
  const parts: string[] = [];
  const trimmed = userPrompt.trim();
  if (trimmed) {
    parts.push(trimmed);
  }

  const task = extraContext?.task;
  const isTaskObject = typeof task === 'object' && task !== null && !Array.isArray(task);
  if (isTaskObject) {
    const tail = buildRetrievalQuery(task as Record<string, unknown>);
    if (tail.trim()) {
      parts.push(tail.trim());
    }
  }

  return parts.join('\n\n');
}

export function resolveRetrievalMinScore(explicit?: number): number {
  if (explicit !== undefined) {
    return explicit;
  }
  try {
    return getResolvedRagInfrastructureEnv().retrievalMinScore;
  } catch {
    const raw = process.env.RETRIEVAL_MIN_SCORE;
    if (raw === undefined || raw.trim() === '') {
      return 0.2;
    }
    const n = Number.parseFloat(raw);
    return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 0.2;
  }
}

/** chunk 元数据里的文档类型（与 doc-aggregator 的读取口径一致）。 */
function readChunkDocType(chunk: ChunkWithEmbedding): string {
  const meta = chunk.metadata ?? {};
  const raw = meta.doc_type ?? meta.document_type ?? meta.docType;
  return String(raw ?? '').trim();
}

/** 讨论类任务滤除角色卡证据时使用：命中角色卡的 chunk 不参与普通证据。 */
export function isPersonaCardChunk(chunk: ChunkWithEmbedding): boolean {
  return readChunkDocType(chunk) === 'persona_card';
}

export function formatEvidence(chunks: ChunkWithEmbedding[]): string {
  if (chunks.length === 0) {
    return '';
  }

  return chunks
    .map((chunk, index) => {
      const title =
        typeof chunk.metadata?.docTitle === 'string' ? chunk.metadata.docTitle : '未命名文档';
      const cid = chunk.id?.trim() || `chunk-${index + 1}`;
      return `[证据${index + 1}] chunk_id=${cid} doc=${title}\n${chunk.content.trim()}`;
    })
    .join('\n\n');
}

export function chunksToCitations(chunks: ChunkWithEmbedding[]): DraftCitation[] {
  return chunks.map((chunk) => ({
    sourceType: 'document',
    sourceId: chunk.documentId,
    snippet: chunk.content.trim().slice(0, 200),
  }));
}

export async function retrieveKnowledgeForDraft(
  vectorStore: VectorStore,
  reranker: Reranker,
  projectId: string,
  query: string,
  options?: {
    topK?: number;
    topN?: number;
    minScore?: number;
    /** 仅用于向量 embedding；未传则与 `query` 相同 */
    embeddingQuery?: string;
    apiBaseUrl?: string;
    documentCredentials?: DocumentReadCredentials;
    signal?: AbortSignal;
    enrichFullDocuments?: boolean;
    /** 命中角色卡的 chunk 不进入普通证据（讨论类任务只用作者勾选的卡片）。 */
    excludePersonaCardDocs?: boolean;
    /**
     * 权威角色卡文档标识：文档被改成角色卡而旧索引仍是普通类型时，
     * 仅靠 chunk 元数据识别不到，必须按标识排除。
     */
    excludePersonaCardDocumentIds?: string[];
    /** API 当前可检索的非角色卡文档；空集合时不使用旧索引中的任何文档。 */
    currentDiscussionDocumentIds?: ReadonlySet<string>;
  }
): Promise<KnowledgeRetrievalResult> {
  const trimmed = query.trim();
  if (!trimmed) {
    return { chunks: [], citations: [], evidenceText: '', query: trimmed, fullDocuments: [] };
  }

  const topK = options?.topK ?? 30;
  const topN = options?.topN ?? 10;

  const embedOpt = options?.embeddingQuery;
  let vectorUnavailable = false;
  const retrieved = await vectorStore.retrieve({
    query: trimmed,
    projectId,
    documentCredentials: options?.documentCredentials,
    signal: options?.signal,
    onUnavailable: () => {
      vectorUnavailable = true;
    },
    topK,
    minScore: resolveRetrievalMinScore(options?.minScore),
    ...(embedOpt !== undefined ? { embeddingQuery: embedOpt } : {}),
  });
  const excludedDocumentIds = new Set(
    (options?.excludePersonaCardDocumentIds ?? [])
      .map((id) => String(id ?? '').trim())
      .filter(Boolean)
  );
  const currentDocumentIds = options?.currentDiscussionDocumentIds;
  const candidates = options?.excludePersonaCardDocs
    ? retrieved.filter((chunk) => {
        const documentId = String(chunk.documentId ?? '').trim();
        return (
          !isPersonaCardChunk(chunk) &&
          !excludedDocumentIds.has(documentId) &&
          (!currentDocumentIds || currentDocumentIds.has(documentId))
        );
      })
    : retrieved;
  const reranked = reranker.rerank(trimmed, candidates, topN);

  const shouldEnrich = options?.enrichFullDocuments !== false && Boolean(options?.apiBaseUrl);
  if (shouldEnrich && options?.apiBaseUrl) {
    const enriched = await enrichVectorRetrieval(options.apiBaseUrl, projectId, trimmed, reranked, {
      maxDocs: topN,
      documentCredentials: options.documentCredentials,
    });
    return {
      chunks: enriched.chunks,
      citations: chunksToCitations(enriched.chunks),
      evidenceText: enriched.evidenceText || formatEvidence(reranked),
      query: trimmed,
      fullDocuments: enriched.fullDocuments,
      ...(vectorUnavailable ? { vectorUnavailable: true } : {}),
    };
  }

  return {
    chunks: reranked,
    citations: chunksToCitations(reranked),
    evidenceText: formatEvidence(reranked),
    query: trimmed,
    fullDocuments: [],
    ...(vectorUnavailable ? { vectorUnavailable: true } : {}),
  };
}

/** 知识库文档（用于标题匹配后整文注入） */
export interface KnowledgeDocumentForMatch {
  id: string;
  title: string;
  content: string;
  docType?: string;
}

export const PERSONA_CARD_DOC_TYPE = 'persona_card';

/** 标题匹配：角色卡按命中全量注入；其它文档仍走配额（默认 10） */
export const TITLE_MATCHED_PERSONA_DOC_TOP_N = clampKnowledgeDocQuota(
  process.env.PERSONA_CARD_DOC_QUOTA
);
export const TITLE_MATCHED_OTHER_DOC_TOP_N = clampKnowledgeDocQuota(process.env.OTHER_DOC_QUOTA);

/** @deprecated 使用独立配额；保留兼容 */
export const TITLE_MATCHED_FULL_DOC_TOP_N =
  TITLE_MATCHED_PERSONA_DOC_TOP_N + TITLE_MATCHED_OTHER_DOC_TOP_N;

function normalizeKnowledgeDocType(docType: string | undefined): string {
  const raw = (docType || 'other').trim();
  return raw || 'other';
}

function isPersonaCardDoc(docType: string | undefined): boolean {
  return normalizeKnowledgeDocType(docType) === PERSONA_CARD_DOC_TYPE;
}

export { scoreTitleAgainstMatchingText } from './title-match-score';

export function pickTopTitleMatchedDocuments(
  matchingText: string,
  docs: KnowledgeDocumentForMatch[],
  topN = TITLE_MATCHED_FULL_DOC_TOP_N
): KnowledgeDocumentForMatch[] {
  if (!matchingText.trim() || docs.length === 0) {
    return [];
  }

  const ranked = [...docs]
    .map((doc) => ({
      doc,
      score: scoreTitleAgainstMatchingText(matchingText, doc.title),
    }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || a.doc.title.localeCompare(b.doc.title));

  const seen = new Set<string>();
  const out: KnowledgeDocumentForMatch[] = [];
  for (const row of ranked) {
    if (seen.has(row.doc.id)) {
      continue;
    }
    seen.add(row.doc.id);
    out.push(row.doc);
    if (out.length >= topN) {
      break;
    }
  }
  return out;
}

export function formatFullDocumentKnowledgeEvidence(docs: KnowledgeDocumentForMatch[]): string {
  if (docs.length === 0) {
    return '';
  }
  return docs
    .map((d, index) => {
      return `[知识全文${index + 1}] document_id=${d.id} title=${d.title}\n${d.content.trim()}`;
    })
    .join('\n\n');
}

export interface ChapterKbContextInput {
  chapterNo: number;
  chapters: Array<{
    chapterNo: number;
    structuredMatchingText?: string;
  }>;
  knowledgeDocuments: KnowledgeDocumentForMatch[];
}

export type StructuredKnowledgeRetrievalResult = KnowledgeRetrievalResult & {
  retrievalSkippedNoStructured?: boolean;
  titleMatchedDocumentIds: string[];
  /** 经 token 预算裁剪后实际写入 `evidenceText` 的文档 id */
  evidenceDocumentIds: string[];
};

/**
 * 章节草稿：依赖章节已解析的 `structuredMatchingText`；无则跳过知识库证据。
 * 有则按标题匹配取 TopN 篇文档**全文**作为证据（不走向量 chunk）。
 */
export function buildStructuredKnowledgeEvidence(
  chapterNo: number,
  kbCtx: ChapterKbContextInput,
  quotas?: { personaTopN?: number; otherTopN?: number }
): StructuredKnowledgeRetrievalResult {
  const ch = kbCtx.chapters.find((c) => c.chapterNo === chapterNo);
  const matchingText = ch?.structuredMatchingText?.trim() ?? '';
  const knowledgeDocuments = normalizeKnowledgeDocumentsForRetrieval(kbCtx.knowledgeDocuments);

  if (!matchingText) {
    return {
      chunks: [],
      citations: [],
      evidenceText: '',
      query: '',
      retrievalSkippedNoStructured: true,
      titleMatchedDocumentIds: [],
      evidenceDocumentIds: [],
    };
  }

  const otherTopN = quotas?.otherTopN ?? TITLE_MATCHED_OTHER_DOC_TOP_N;
  const personaDocs = knowledgeDocuments.filter((d) => isPersonaCardDoc(d.docType));
  const otherDocs = knowledgeDocuments.filter((d) => !isPersonaCardDoc(d.docType));
  const personaPicked = pickTopTitleMatchedDocuments(matchingText, personaDocs, personaDocs.length);
  const otherPicked = pickTopTitleMatchedDocuments(matchingText, otherDocs, otherTopN);
  const picked = [...personaPicked, ...otherPicked];

  const fullDocuments: RetrievalFullDocument[] = [
    ...buildFullDocumentsFromTitleMatches(matchingText, personaPicked, PERSONA_CARD_DOC_TYPE),
    ...otherPicked.map((d, index) => {
      const paragraphs = pickTopParagraphs(d.content, matchingText, 3);
      const cropped = paragraphs.join('\n\n') || d.content.trim().slice(0, 1200);
      return {
        documentId: d.id,
        title: d.title,
        content: cropped,
        docType: normalizeKnowledgeDocType(d.docType),
        matchedSections: paragraphs.length > 0 ? ['paragraph_crop'] : ['title_match'],
        reason: `标题匹配后段落裁剪（排名第 ${index + 1}）`,
        docScore: 0.8 - index * 0.001,
        hitChunkIds: paragraphs.map((_, i) => `crop:${d.id}:${i}`),
      };
    }),
  ];

  const evidenceBlocks = fullDocuments.map((d, index) => formatKnowledgeEvidenceBlock(d, index));

  const budget = resolveEvidenceTokenBudget();
  const { texts: trimmedBlocks, includedIndices } = trimEvidencePreferPersonaCards(
    fullDocuments,
    evidenceBlocks,
    budget
  );
  const evidenceText = assembleStructuredEvidenceText(
    fullDocuments,
    includedIndices,
    trimmedBlocks
  );
  const evidenceDocumentIds = includedIndices
    .map((i) => fullDocuments[i]?.documentId)
    .filter(Boolean);

  const chunks: ChunkWithEmbedding[] = picked.map((d, i) => {
    const isPersona = isPersonaCardDoc(d.docType);
    const content = isPersona
      ? d.content
      : pickTopParagraphs(d.content, matchingText, 3).join('\n\n') || d.content.slice(0, 1200);
    return {
      id: isPersona ? `doc-full:${d.id}` : `doc-crop:${d.id}`,
      documentId: d.id,
      content,
      embedding: [],
      metadata: {
        docTitle: d.title,
        docType: normalizeKnowledgeDocType(d.docType),
        evidenceKind: isPersona ? 'full_document_by_title' : 'paragraph_crop_by_title',
      },
      score: 1 - i * 0.001,
    };
  });

  return {
    chunks,
    citations: chunksToCitations(chunks),
    evidenceText,
    query: matchingText,
    titleMatchedDocumentIds: picked.map((d) => d.id),
    evidenceDocumentIds,
    fullDocuments,
  };
}

export { formatCroppedDocumentContent, pickTopParagraphs };
