/** 项目内可启用的自然语言审稿规则（文笔优化「AI 验收」使用） */
export interface ProjectChapterReviewRule {
  id: string;
  /** 规则正文：描述判断条件与保留情形 */
  text: string;
  /** 可选示例：帮助模型区分该改与不该改 */
  example?: string;
  enabled: boolean;
}
