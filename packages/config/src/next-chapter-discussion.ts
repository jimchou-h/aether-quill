/**
 * 整理章节大纲的输出预算。
 * 与章节优化方案类任务（2048）对齐；旧值 1200 低于草案接收上限，容易被截断。
 */
export const DISCUSSION_OUTLINE_MAX_OUTPUT_TOKENS = 2048;

/** 讨论回复的基础输出额度，思考额度由编排器另外预留。 */
export const DISCUSSION_CHAT_MAX_OUTPUT_TOKENS = 6144;

/** 单轮可勾选的角色卡数量上限，与 OpenAPI maxItems 一致。 */
export const DISCUSSION_PERSONA_CARD_MAX_COUNT = 12;

/** 单张角色卡进入最终模型请求的字符上限，超出部分按节选带入。 */
export const DISCUSSION_PERSONA_CARD_MAX_CHARS = 1_200;

/** 本轮所有角色卡的整体字符预算，与自动匹配的旧章预算分别计算。 */
export const DISCUSSION_PERSONA_CARDS_MAX_CHARS = 4_000;
