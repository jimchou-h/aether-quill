/**
 * 与 `data/project-workspaces.json` 落盘结构一致（供 PG 同步与迁移脚本共用）。
 */

import type { ProjectWritingStyleGuide } from '@aether-quill/config';

export interface StructuredParseTaskRecord {
  chapterNo: number;
  target: 'chapter' | 'workbench';
  mode: 'chapter' | 'workbench';
  status: 'processing' | 'completed' | 'failed';
  updatedAt: string;
  errorMessage?: string;
}

export interface StructuredParseAttempt extends StructuredParseTaskRecord {
  attemptId: string;
  expiresAt: string;
}

/** 章节侧持久化的结构化匹配信息（与 Prisma `Chapter.structuredInfo` 对齐） */
export interface ChapterStructuredInfoPersisted {
  matchingText: string;
  keywords?: string[];
  /** 规则层从正文匹配到的角色名（用于 sync 拼接 effectiveMatchingText） */
  personaKeywordSupplements?: string[];
  narrativeSummary?: string;
  parseSource?: 'workbench' | 'chapter';
  parsedAt?: string;
  lastError?: string;
  /** 从下一章讨论采纳时带入的、已复核的前文引用（刷新后仍可追溯）。 */
  /** 采纳时完整大纲的指纹，避免 narrativeSummary 截断影响生成前复核。 */
  discussionOutlineDigest?: string;
  discussionEvidenceRefs?: Array<{
    chapterNo: number;
    field: string;
    kind: string;
    fingerprint: string;
    hits: string[];
    contentVersion?: string;
    semantic?: boolean;
    outlineDigest?: string;
  }>;
}

export interface PersistedProjectState {
  structuredParseTasks?: Record<string, StructuredParseAttempt[]>;
  projects: Array<{
    id: string;
    name: string;
    description: string;
    createdAt: string;
    updatedAt: string;
  }>;
  members: Array<{
    userId: string;
    projectId: string;
    role: 'owner' | 'editor' | 'viewer';
    createdAt: string;
  }>;
  settings: Record<
    string,
    {
      systemPromptText: string;
      activePersonaId: string | null;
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
      contentSafetyCustomRules?: Array<{
        id: string;
        pattern: string;
        severity: 'low' | 'medium' | 'high';
        enabled: boolean;
      }>;
      chapterReviewRules?: Array<{
        id: string;
        text: string;
        example?: string;
        enabled: boolean;
      }>;
      writingStyleSamples?: Array<{
        id: string;
        text: string;
        sceneType: 'dialogue' | 'action' | 'intimate' | 'atmosphere';
        sourceChapterNo?: number;
        label?: string;
        createdAt: string;
        updatedAt: string;
      }>;
      writingStyleGuide?: ProjectWritingStyleGuide;
      generationWritingModel?: string | null;
      generationUtilityModel?: string | null;
      writingGenerationTemperature?: number | null;
      updatedAt: string;
    }
  >;
  personas: Record<
    string,
    Array<{
      id: string;
      name: string;
      profile: string;
      state: string;
      tone?: string;
      constraints?: string[];
      status: 'draft' | 'published';
      relationEventIds?: string[];
      appearedChapterNos?: number[];
      lastAppearedChapterNo?: number | null;
      chapterStates?: Array<{
        chapterNo: number;
        appeared: boolean;
        snapshot: {
          clothing?: string;
          appearance?: string;
          status?: string;
          location?: string;
          possessions?: string;
        };
        summaryLine: string;
        sourceContentHash?: string;
        updatedAt: string;
      }>;
      createdAt: string;
      updatedAt: string;
    }>
  >;
  knowledge: Record<
    string,
    {
      outlineSummary: string;
      chapters: Array<{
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
        summarySource?: string;
        summaryUpdatedAt?: string;
        summaryContentVersion?: string;
        summaryInputFingerprint?: string;
        summaryIndexPending?: boolean;
        summaryIdentityPending?: boolean;
        structuredInfo?: ChapterStructuredInfoPersisted;
        updatedAt: string;
        /** AQ-396 锁定标记；旧数据缺字段时按 false 恢复 */
        isLocked?: boolean;
      }>;
      /** 工作台预写章节的结构化匹配（未落正文前不占章节列表） */
      workbenchStructuredByChapter?: Record<string, ChapterStructuredInfoPersisted>;
      indexVersion: number;
      lastIndexedAt: string | null;
    }
  >;
  indexJobs: Record<
    string,
    Array<{
      id: string;
      projectId: string;
      mode: string;
      status: string;
      totalChapters: number;
      processedChapters: number;
      createdAt: string;
      completedAt: string | null;
      errorMessage: string | null;
    }>
  >;
  summarizeJobs: Record<
    string,
    Array<{
      id: string;
      projectId: string;
      scope: string;
      chapterNo: number | null;
      status: string;
      totalChapters: number;
      processedChapters: number;
      chapterNos: number[];
      summaries: Array<{
        chapterNo: number;
        summary: string;
        summarySource: string;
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
    }>
  >;
  relationEvents: Record<
    string,
    Array<{
      id: string;
      projectId: string;
      protagonist: string;
      counterparty: string;
      actors: string[];
      summary: string;
      evidenceSnippet?: string;
      chapterNo: number | null;
      protagonistPersonaId?: string | null;
      counterpartyPersonaId?: string | null;
      createdAt: string;
      updatedAt: string;
      deletedAt: string | null;
    }>
  >;
  identityRelations: Record<
    string,
    Array<{
      id: string;
      projectId: string;
      fromPersonaId: string;
      toPersonaId: string;
      relation: string;
      source: 'llm' | 'manual';
      chapterNo: number | null;
      evidenceSnippet?: string;
      createdAt: string;
      updatedAt: string;
    }>
  >;
}
