import type { DiscussionHistoryMessage } from '../services/api';

/** 与服务端采纳接口同一上限。 */
const ADOPT_GOAL_MAX_CHARS = 500;

/**
 * 采纳大纲时的本章目标：以整理接口返回的目标为准（服务端已按当前话题判定方向相关性）。
 * 旧存档没有目标时退回当前话题的最后一问，绝不回退面板里可能已过期的旧方向。
 */
export function resolveAdoptGoal(input: {
  outlineGoal?: string | null;
  // 只依赖角色与内容：面板传的是深层只读的响应式数组，这里不要求可变类型。
  messages: readonly Pick<DiscussionHistoryMessage, 'role' | 'content'>[];
}): string {
  const goal = String(input.outlineGoal ?? '').trim();
  if (goal) {
    return goal.slice(0, ADOPT_GOAL_MAX_CHARS);
  }
  const lastUser = [...input.messages].reverse().find((message) => message.role === 'user');
  return String(lastUser?.content ?? '')
    .trim()
    .slice(0, ADOPT_GOAL_MAX_CHARS);
}
