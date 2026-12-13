import type {
  ProjectContentSafetyRule,
  ProjectWritingStyleGuide,
  UserGenerationPreferences,
  WritingStyleSample,
} from '@aether-quill/config';
import type { PersonaContextPayload } from './persona-snapshot';

interface ContextChapter {
  chapterNo: number;
  title: string;
  summary: string;
  content?: string;
  contentTail?: string;
  /** 由 API 同步：章节已解析的结构化匹配文本，用于知识库标题匹配 */
  structuredMatchingText?: string;
  /** 正文版本：摘要未改但正文已改时，已采纳的旧依据必须失效 */
  contentHash?: string;
  /** 摘要记录的依据版本：与当前正文版本一致时视为摘要基于当前正文 */
  summaryContentVersion?: string;
  updatedAt?: string;
}

export interface KnowledgeDocumentPayload {
  id: string;
  title: string;
  content: string;
  docType?: string;
  personaId?: string | null;
}

export interface ProjectContext {
  systemPromptText: string;
  /** 项目已发布 task prompt（templateKey → system 文本） */
  taskPrompts?: Record<string, string>;
  personaProfile: string;
  outlineSummary: string;
  chapters: ContextChapter[];
  /** 叙事上下文注入：当前章之前最近 N 章摘要（0 不注入） */
  chapterSummaryPromptCount: number;
  /** 语义记忆池：向量检索历史章节摘要条数 */
  chapterSummaryMemoryCount: number;
  priorChapterTailChars: number;
  contextExcerptMaxChars: number;
  outlineMaxChars: number;
  personaProfileMaxChars: number;
  relationMemoMaxChars: number;
  /** 主生成链路采样温度 */
  generationTemperature: number;
  /** 项目级写作模型覆盖 */
  generationWritingModel?: string | null;
  /** 项目级工具模型覆盖 */
  generationUtilityModel?: string | null;
  /** 写作级温度覆盖 */
  writingGenerationTemperature?: number | null;
  /** 用户全局生成偏好（厂商/模型/温度，按 writing/utility 档） */
  userGenerationPreferences?: UserGenerationPreferences;
  /** 是否对 AI 正文执行内容安全硬规则扫描 */
  contentSafetyScanEnabled?: boolean;
  /** 项目自定义禁用词 */
  contentSafetyCustomRules?: ProjectContentSafetyRule[];
  /** 项目知识库文档全文列表，用于标题匹配后整文注入 */
  knowledgeDocuments?: KnowledgeDocumentPayload[];
  selectedRelationMemory?: string;
  identityRelationMemory?: string;
  usedRelationEvents?: Array<{
    id: string;
    protagonist: string;
    counterparty: string;
    summary: string;
    evidenceSnippet?: string;
    chapterNo?: number | null;
  }>;
  personas?: PersonaContextPayload[];
  /** 项目文风样本库（写作类任务注入 few-shot 参照） */
  writingStyleSamples?: WritingStyleSample[];
  /** 作者确认的项目文风指南（所有正文与章节大纲生成任务注入） */
  writingStyleGuide?: ProjectWritingStyleGuide;
  updatedAt: string;
}
