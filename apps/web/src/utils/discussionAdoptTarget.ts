/** 讨论大纲采纳目标：确认框与冲突重试都必须沿用发起时锁定的项目和章号。 */

export interface DiscussionAdoptTarget {
  projectId: string;
  chapterNo: number;
}

/**
 * 固定采纳目标。确认框打开期间页面项目可能变化，重试不能再读取当前路由参数，
 * 否则会把原项目的大纲发到新项目。
 */
export function lockDiscussionAdoptTarget(
  projectId: string,
  chapterNo: number
): DiscussionAdoptTarget {
  return {
    projectId: String(projectId ?? ''),
    chapterNo: Math.trunc(Number(chapterNo)),
  };
}

/** 页面是否已切离采纳时锁定的项目。 */
export function isAdoptTargetProjectStale(
  target: DiscussionAdoptTarget,
  currentProjectId: string
): boolean {
  return target.projectId !== String(currentProjectId ?? '');
}
