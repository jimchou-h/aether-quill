import {
  getResolvedRagInfrastructureEnv,
  type ResolvedGenerationCallProfile,
} from '@aether-quill/config';
import type { ProjectContext } from '../context/project-context';
import type { NarrativeContextMeta } from '../context/narrative-context';
import { resolveDiscussionSourceEvidence } from '../context/discussion-source-evidence';
import {
  buildEmbeddingRetrievalQuery,
  buildRetrievalQuery,
  buildStructuredKnowledgeEvidence,
  getKnowledgeRetrievalStatus,
  resolveChapterScopedEmbeddingQuery,
  retrieveKnowledgeForDraft,
  WRITE_CHAPTER_DRAFT_TEMPLATE_KEY,
  type DraftCitation,
  type KnowledgeRetrievalStatus,
} from '../retrieval/knowledge-retrieval';
import { mergeTitleAndVectorEvidence } from '../retrieval/hybrid-knowledge-merge';
import {
  documentRetrievalErrorDetails,
  type DocumentReadCredentials,
} from '../retrieval/document-batch-client';
import type { VectorStore } from '../retrieval/vector-store';
import type { Reranker } from '../retrieval/reranker';
import type { GenerationContext } from './generation.service';
import { buildWorkbenchDraftUserPrompt, type WriteChapterTaskFields } from './write-chapter-prompt';

const WRITE_CHAPTER_DRAFT_SYSTEM_PROMPT = [
  '你是一位专业小说写作助手，正在根据作者已确认的章节大纲撰写本章正文。',
  '硬约束：',
  '1) 必须严格遵循 <chapter-outline> 中已确认的章节大纲结构与节拍；',
  '2) 必须满足写作目标、视角、必须包含与避免项；',
  '3) 保持与【参考上下文】及【检索证据】（如有）一致；',
  '4) 若大纲的开场细节与已写的人物章末状态冲突，以已写事实确定开场，继续执行大纲的后续情节。作者明确安排时间跳转或新变化时，写清必要的过渡；',
  '5) 直接输出小说正文，不要输出大纲、说明或 Markdown 标题。',
].join('\n');

type DraftGenerationContext = GenerationContext & { narrativeMeta?: NarrativeContextMeta };

interface WorkbenchDraftContextOptions {
  selectedDocumentFilter?: ReadonlySet<string>;
  evidenceDocumentIds?: string[];
  appearingCharacters?: string[];
  discussionEvidenceText: string;
  discussionEvidenceChapterNos: number[];
  staleDiscussionChapterNos: number[];
  templateKey: string;
}

type PreparationEvent =
  | { event: 'error'; data: string }
  | { event: 'building_prompt' }
  | ({ event: 'sources_changed'; data: string } & ReturnType<
      typeof resolveDiscussionSourceEvidence
    >['meta']);

interface WorkbenchDraftPreparation {
  projectId: string;
  chapterNo: number;
  goal: string;
  pov: string;
  task: Partial<WriteChapterTaskFields> & Record<string, unknown>;
  confirmedOutlineText: string;
  citations: unknown;
  discussionSources: Parameters<typeof resolveDiscussionSourceEvidence>[0]['refs'];
  discussionStaleChapterNos: unknown;
  selectedDocumentFilter?: ReadonlySet<string>;
  context: ProjectContext;
  apiBaseUrl: string;
  documentCredentials?: DocumentReadCredentials;
  vectorStore: VectorStore;
  reranker: Reranker;
  signal: AbortSignal;
  emit(event: PreparationEvent): void;
  resolveProfile(): ResolvedGenerationCallProfile;
  getGenerationContext(
    projectId: string,
    chapterNo: number | undefined,
    options: WorkbenchDraftContextOptions
  ): Promise<DraftGenerationContext>;
  applyWritingStyleSamplesToContext(
    generationContext: GenerationContext,
    project: ProjectContext,
    template: string,
    chapterNo?: number
  ): string[];
  applyWritingStyleGuideToContext(
    generationContext: GenerationContext,
    project: ProjectContext,
    template: string
  ): { version: number; entryIds: string[] } | null;
}

export async function prepareWorkbenchDraft(input: WorkbenchDraftPreparation) {
  const {
    projectId,
    chapterNo,
    goal,
    pov,
    task,
    confirmedOutlineText,
    citations,
    discussionSources,
    discussionStaleChapterNos,
    selectedDocumentFilter,
    context,
    apiBaseUrl,
    documentCredentials,
    vectorStore,
    reranker,
    signal,
    emit,
    resolveProfile,
    getGenerationContext,
    applyWritingStyleSamplesToContext,
    applyWritingStyleGuideToContext,
  } = input;

  const fallbackQuery = buildRetrievalQuery(task);
  const kbCtx = {
    chapterNo,
    chapters: context.chapters.map((c) => ({
      chapterNo: c.chapterNo,
      structuredMatchingText: c.structuredMatchingText,
    })),
    knowledgeDocuments: context.knowledgeDocuments ?? [],
  };

  let structuredRetrieval: ReturnType<typeof buildStructuredKnowledgeEvidence>;
  try {
    structuredRetrieval = buildStructuredKnowledgeEvidence(chapterNo, kbCtx);
  } catch (error) {
    console.error('Knowledge retrieval failed:', error);
    const errorMsg = error instanceof Error ? error.message : 'Knowledge retrieval failed';
    emit({ event: 'error', data: errorMsg });
    return;
  }

  const retrievalQuery = structuredRetrieval.retrievalSkippedNoStructured
    ? fallbackQuery
    : structuredRetrieval.query.trim() || fallbackQuery;

  let resolvedCitations: DraftCitation[] = Array.isArray(citations) ? [...citations] : [];
  let retrievedEvidence = '';
  let retrievedChunkIds: string[] = [];
  let retrievedFullDocuments: Array<Record<string, unknown>> = [];
  let draftRetrievalMode = 'structured';
  let draftRetrievalStatus: KnowledgeRetrievalStatus = 'no_match';
  let draftVectorIds: string[] = [];
  let draftDualHits: string[] = [];
  let draftEvidenceIds = structuredRetrieval.evidenceDocumentIds;

  try {
    let vectorPart: Awaited<ReturnType<typeof retrieveKnowledgeForDraft>> | null = null;
    let vectorUnavailable = false;
    try {
      const ragEnv = getResolvedRagInfrastructureEnv();
      vectorPart = await retrieveKnowledgeForDraft(
        vectorStore,
        reranker,
        projectId,
        retrievalQuery,
        {
          topK: ragEnv.retrievalTopK,
          topN: ragEnv.rerankTopN,
          minScore: ragEnv.retrievalMinScore,
          apiBaseUrl: apiBaseUrl,
          documentCredentials: documentCredentials,
          signal: signal,
          enrichFullDocuments: true,
          embeddingQuery:
            resolveChapterScopedEmbeddingQuery(
              { chapters: context.chapters },
              chapterNo,
              chapterNo
            )?.trim() ||
            buildEmbeddingRetrievalQuery(fallbackQuery, context, {
              task: task,
            }),
        }
      );
    } catch (vectorError) {
      console.error('Draft vector supplement failed:', documentRetrievalErrorDetails(vectorError));
      vectorUnavailable = true;
    }
    if (signal.aborted) return;

    const merged = mergeTitleAndVectorEvidence(
      structuredRetrieval,
      vectorPart,
      undefined,
      selectedDocumentFilter
    );
    draftRetrievalMode = merged.retrievalMode;
    draftRetrievalStatus = getKnowledgeRetrievalStatus(
      merged.evidenceDocumentIds.length > 0,
      vectorUnavailable || vectorPart?.vectorUnavailable === true
    );
    draftVectorIds = merged.vectorDocumentIds;
    draftDualHits = merged.dualHitDocumentIds;
    draftEvidenceIds = merged.evidenceDocumentIds;
    retrievedEvidence = merged.evidenceText;
    retrievedChunkIds = merged.chunks
      .filter((c) => merged.evidenceDocumentIds.includes(c.documentId))
      .map((c) => c.id)
      .filter((id) => Boolean(id?.trim()));
    const evidenceDocSet = new Set(merged.evidenceDocumentIds);
    retrievedFullDocuments = (merged.fullDocuments ?? [])
      .filter((d) => evidenceDocSet.has(d.documentId))
      .map((d) => ({ ...d }));
    if (resolvedCitations.length === 0) {
      resolvedCitations = merged.citations;
    }
  } catch (error) {
    console.error('Knowledge retrieval assembly failed:', documentRetrievalErrorDetails(error));
    draftRetrievalStatus = 'degraded';
  }

  emit({ event: 'building_prompt' });

  const resolvedProfile = resolveProfile();
  const discussionResolution = resolveDiscussionSourceEvidence({
    refs: discussionSources,
    chapters: context.chapters.map((chapter) => ({
      chapterNo: chapter.chapterNo,
      title: chapter.title,
      summary: chapter.summary,
      ...(chapter.contentHash ? { contentHash: chapter.contentHash } : {}),
      ...(chapter.summaryContentVersion
        ? { summaryContentVersion: chapter.summaryContentVersion }
        : {}),
      ...(chapter.updatedAt ? { updatedAt: chapter.updatedAt } : {}),
    })),
    targetChapterNo: chapterNo,
    outlineText: confirmedOutlineText,
    // chapterSummaryMemoryCount 只约束自动召回；作者已采纳的来源不受其限制。
    maxChapters: Math.max(3, context.chapterSummaryMemoryCount),
  });
  if (discussionResolution.meta.discussion_sources_changed) {
    emit({
      event: 'sources_changed',
      data: '部分讨论来源已变化或被大纲删除，已使用当前可核实材料',
      ...discussionResolution.meta,
    });
  }

  const staleChapterNos = [
    ...new Set([
      ...discussionResolution.staleChapterNos,
      ...(Array.isArray(discussionStaleChapterNos)
        ? discussionStaleChapterNos.map(Number).filter((n: number) => Number.isFinite(n) && n > 0)
        : []),
    ]),
  ];

  const generationContext = await getGenerationContext(
    projectId,
    chapterNo > 0 ? chapterNo : undefined,
    {
      selectedDocumentFilter,
      evidenceDocumentIds:
        selectedDocumentFilter && retrievedEvidence.trim()
          ? retrievedFullDocuments
              .filter(
                (doc) =>
                  doc.docType === 'persona_card' &&
                  typeof doc.documentId === 'string' &&
                  draftEvidenceIds.includes(doc.documentId) &&
                  typeof doc.content === 'string' &&
                  Boolean(doc.content.trim())
              )
              .map((doc) => String(doc.documentId))
          : undefined,
      appearingCharacters: Array.isArray(task.appearingCharacters)
        ? task.appearingCharacters.map(String).filter((n: string) => n.trim().length >= 2)
        : undefined,
      discussionEvidenceText: discussionResolution.blockText,
      discussionEvidenceChapterNos: discussionResolution.chapterNos,
      staleDiscussionChapterNos: staleChapterNos,
      templateKey: WRITE_CHAPTER_DRAFT_TEMPLATE_KEY,
    }
  );
  if (signal.aborted) return;
  const draftNarrativeMeta = generationContext.narrativeMeta;
  generationContext.retrievedEvidence = retrievedEvidence.trim() || undefined;
  generationContext.taskSystemPrompt = WRITE_CHAPTER_DRAFT_SYSTEM_PROMPT;

  const injectedStyleSampleIds = applyWritingStyleSamplesToContext(
    generationContext,
    context,
    WRITE_CHAPTER_DRAFT_TEMPLATE_KEY,
    chapterNo > 0 ? chapterNo : undefined
  );
  const injectedStyleGuide = applyWritingStyleGuideToContext(
    generationContext,
    context,
    WRITE_CHAPTER_DRAFT_TEMPLATE_KEY
  );

  const prompt = buildWorkbenchDraftUserPrompt(
    {
      chapterNo,
      goal,
      pov,
      mustInclude: Array.isArray(task.mustInclude) ? task.mustInclude : [],
      avoid: Array.isArray(task.avoid) ? task.avoid : [],
      targetWords: task.targetWords,
      appearingCharacters: Array.isArray(task.appearingCharacters) ? task.appearingCharacters : [],
    },
    confirmedOutlineText
  );

  return {
    draftNarrativeMeta,
    generationContext,
    prompt,
    resolvedProfile,
    resolvedCitations,
    draftRetrievalStatus,
    draftEvidenceIds,
    missingStructuredContext: structuredRetrieval.retrievalSkippedNoStructured,
    traceContext: {
      citations: resolvedCitations,
      retrieval_query: retrievalQuery,
      retrieved_chunk_ids: retrievedChunkIds,
      full_documents: retrievedFullDocuments,
      retrieval_mode: draftRetrievalMode,
      title_matched_document_ids: structuredRetrieval.titleMatchedDocumentIds,
      vector_document_ids: draftVectorIds,
      evidence_document_ids: draftEvidenceIds,
      dual_hit_document_ids: draftDualHits,
      retrieval_skipped_no_structured:
        structuredRetrieval.retrievalSkippedNoStructured === true && draftVectorIds.length === 0,
      ...(injectedStyleSampleIds.length > 0
        ? { writing_style_sample_ids: injectedStyleSampleIds }
        : {}),
      ...(injectedStyleGuide
        ? {
            writing_style_guide_version: injectedStyleGuide.version,
            writing_style_guide_entry_ids: injectedStyleGuide.entryIds,
          }
        : {}),
      ...(draftNarrativeMeta || {}),
      ...discussionResolution.meta,
    },
  };
}
