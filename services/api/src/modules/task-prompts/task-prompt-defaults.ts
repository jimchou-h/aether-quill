import {
  CHAPTER_OPTIMIZE_DIRECT_DRAFT_SYSTEM_PROMPT,
  CHAPTER_OPTIMIZE_DIRECT_DRAFT_TEMPLATE_KEY,
  CHAPTER_OPTIMIZE_DRAFT_SYSTEM_PROMPT,
  CHAPTER_OPTIMIZE_DRAFT_TEMPLATE_KEY,
  CHAPTER_OPTIMIZE_PLAN_SYSTEM_PROMPT,
  CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY,
  CHAPTER_OPTIMIZE_PLOT_CONTEXT_SYSTEM_PROMPT,
  CHAPTER_OPTIMIZE_PLOT_CONTEXT_TEMPLATE_KEY,
} from '../projects/chapter-optimize.util';
import {
  CHAPTER_AUTO_LOOP_DRAFT_SYSTEM_PROMPT,
  CHAPTER_AUTO_LOOP_DRAFT_TEMPLATE_KEY,
  CHAPTER_AUTO_LOOP_PLAN_SYSTEM_PROMPT,
  CHAPTER_AUTO_LOOP_PLAN_TEMPLATE_KEY,
} from '../projects/chapter-auto-loop.util';
import {
  CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_PROSE_SYSTEM_PROMPT,
  CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_PROSE_TEMPLATE_KEY,
  CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SCENE_SYSTEM_PROMPT,
  CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SCENE_TEMPLATE_KEY,
  CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SEX_SYSTEM_PROMPT,
  CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SEX_TEMPLATE_KEY,
  CHAPTER_OPTIMIZE_WORKBENCH_FIX_SPAN_SYSTEM_PROMPT,
  CHAPTER_OPTIMIZE_WORKBENCH_FIX_SPAN_TEMPLATE_KEY,
  CHAPTER_OPTIMIZE_WORKBENCH_PLAN_SCENE_SYSTEM_PROMPT,
  CHAPTER_OPTIMIZE_WORKBENCH_PLAN_SCENE_TEMPLATE_KEY,
  CHAPTER_OPTIMIZE_WORKBENCH_REVIEW_SYSTEM_PROMPT,
  CHAPTER_OPTIMIZE_WORKBENCH_REVIEW_TEMPLATE_KEY,
} from '../projects/chapter-optimize-workbench.util';
import {
  CHAPTER_AI_REVIEW_SYSTEM_PROMPT,
  CHAPTER_AI_REVIEW_TEMPLATE_KEY,
  CHAPTER_AI_REVIEW_FIX_SYSTEM_PROMPT,
  CHAPTER_AI_REVIEW_FIX_TEMPLATE_KEY,
} from '../projects/chapter-ai-review.util';
import {
  WRITING_STYLE_GUIDE_EXTRACT_TEMPLATE_KEY,
  WRITING_STYLE_GUIDE_SYSTEM_PROMPT,
} from '../projects/writing-style-guide.util';
import {
  CHAPTER_REFINEMENT_INSPECT_SYSTEM_PROMPT,
  CHAPTER_REFINEMENT_INSPECT_TEMPLATE_KEY,
  CHAPTER_REFINEMENT_PLAN_SYSTEM_PROMPT,
  CHAPTER_REFINEMENT_PLAN_TEMPLATE_KEY,
  CHAPTER_REFINEMENT_REPAIR_SYSTEM_PROMPT,
  CHAPTER_REFINEMENT_REPAIR_TEMPLATE_KEY,
  CHAPTER_REFINEMENT_REVIEW_SYSTEM_PROMPT,
  CHAPTER_REFINEMENT_REVIEW_TEMPLATE_KEY,
  CHAPTER_REFINEMENT_REWRITE_SYSTEM_PROMPT,
  CHAPTER_REFINEMENT_REWRITE_TEMPLATE_KEY,
} from '../projects/chapter-refinement.util';

export interface TaskPromptDefinition {
  templateKey: string;
  name: string;
  defaultText: string;
}

import {
  NEXT_CHAPTER_DISCUSSION_TEMPLATE_KEY,
  NEXT_CHAPTER_DISCUSSION_TASK_INSTRUCTION,
} from '../projects/next-chapter-discussion.prompt.util';

/** 项目 task prompt 白名单（文笔优化三模式 + 按场成稿） */
export const TASK_PROMPT_DEFINITIONS: TaskPromptDefinition[] = [
  {
    templateKey: NEXT_CHAPTER_DISCUSSION_TEMPLATE_KEY,
    name: '下一章讨论',
    defaultText: NEXT_CHAPTER_DISCUSSION_TASK_INSTRUCTION,
  },
  {
    templateKey: CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY,
    name: '文笔优化 · 方案',
    defaultText: CHAPTER_OPTIMIZE_PLAN_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_OPTIMIZE_DRAFT_TEMPLATE_KEY,
    name: '文笔优化 · 正文',
    defaultText: CHAPTER_OPTIMIZE_DRAFT_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_OPTIMIZE_DIRECT_DRAFT_TEMPLATE_KEY,
    name: '文笔优化 · 直接正文',
    defaultText: CHAPTER_OPTIMIZE_DIRECT_DRAFT_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_OPTIMIZE_PLOT_CONTEXT_TEMPLATE_KEY,
    name: '文笔优化 · 情节梳理',
    defaultText: CHAPTER_OPTIMIZE_PLOT_CONTEXT_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_AUTO_LOOP_PLAN_TEMPLATE_KEY,
    name: '文笔优化 · 自动循环复诊',
    defaultText: CHAPTER_AUTO_LOOP_PLAN_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_AUTO_LOOP_DRAFT_TEMPLATE_KEY,
    name: '文笔优化 · 自动循环段落改写',
    defaultText: CHAPTER_AUTO_LOOP_DRAFT_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SEX_TEMPLATE_KEY,
    name: '文笔优化 · 按场成稿（感官加料）',
    defaultText: CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SEX_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_PROSE_TEMPLATE_KEY,
    name: '文笔优化 · 按场成稿（日常文笔）',
    defaultText: CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_PROSE_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_OPTIMIZE_WORKBENCH_REVIEW_TEMPLATE_KEY,
    name: '文笔优化 · 按场成稿检查',
    defaultText: CHAPTER_OPTIMIZE_WORKBENCH_REVIEW_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_OPTIMIZE_WORKBENCH_FIX_SPAN_TEMPLATE_KEY,
    name: '文笔优化 · 按场成稿点句修复',
    defaultText: CHAPTER_OPTIMIZE_WORKBENCH_FIX_SPAN_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_AI_REVIEW_TEMPLATE_KEY,
    name: '文笔优化 · AI 验收',
    defaultText: CHAPTER_AI_REVIEW_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_AI_REVIEW_FIX_TEMPLATE_KEY,
    name: '文笔优化 · AI 验收定点修复',
    defaultText: CHAPTER_AI_REVIEW_FIX_SYSTEM_PROMPT,
  },
  {
    templateKey: WRITING_STYLE_GUIDE_EXTRACT_TEMPLATE_KEY,
    name: '文风库 · 从章节提取指南',
    defaultText: WRITING_STYLE_GUIDE_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_OPTIMIZE_WORKBENCH_PLAN_SCENE_TEMPLATE_KEY,
    name: '文笔优化 · 按场创编方案',
    defaultText: CHAPTER_OPTIMIZE_WORKBENCH_PLAN_SCENE_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SCENE_TEMPLATE_KEY,
    name: '文笔优化 · 按场创编成稿',
    defaultText: CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SCENE_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_REFINEMENT_INSPECT_TEMPLATE_KEY,
    name: '智能精修 · 逐窗诊断',
    defaultText: CHAPTER_REFINEMENT_INSPECT_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_REFINEMENT_PLAN_TEMPLATE_KEY,
    name: '智能精修 · 整章规划',
    defaultText: CHAPTER_REFINEMENT_PLAN_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_REFINEMENT_REWRITE_TEMPLATE_KEY,
    name: '智能精修 · 范围改写',
    defaultText: CHAPTER_REFINEMENT_REWRITE_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_REFINEMENT_REVIEW_TEMPLATE_KEY,
    name: '智能精修 · 范围检查',
    defaultText: CHAPTER_REFINEMENT_REVIEW_SYSTEM_PROMPT,
  },
  {
    templateKey: CHAPTER_REFINEMENT_REPAIR_TEMPLATE_KEY,
    name: '智能精修 · 定点补修',
    defaultText: CHAPTER_REFINEMENT_REPAIR_SYSTEM_PROMPT,
  },
];

export function listTaskPromptTemplateKeys(): string[] {
  return TASK_PROMPT_DEFINITIONS.map((item) => item.templateKey);
}

export function isAllowedTaskPromptKey(templateKey: string): boolean {
  return TASK_PROMPT_DEFINITIONS.some((item) => item.templateKey === templateKey);
}

export function getTaskPromptDefinition(templateKey: string): TaskPromptDefinition | undefined {
  return TASK_PROMPT_DEFINITIONS.find((item) => item.templateKey === templateKey);
}

export function getWarehouseDefaultTaskPromptText(templateKey: string): string {
  const found = getTaskPromptDefinition(templateKey);
  if (!found) {
    throw new Error(`Unknown task prompt templateKey: ${templateKey}`);
  }
  return found.defaultText;
}
