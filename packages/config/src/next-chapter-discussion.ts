/**
 * 整理章节大纲的输出预算。
 * 与章节优化方案类任务（2048）对齐；旧值 1200 低于草案接收上限，容易被截断。
 */
export const DISCUSSION_OUTLINE_MAX_OUTPUT_TOKENS = 2048;

/** 整理大纲草案的接收上限（字符），与 OpenAPI maxLength 及提示词输出规模一致。 */
export const DISCUSSION_OUTLINE_MAX_CHARS = 6_000;
