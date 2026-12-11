export interface DiscussionChapterRef {
  chapterNo: unknown;
}

/** 下一待写章：空书为 1，稀疏章号取最大已保存章号加一。 */
export function nextUnsavedChapterNo(chapters: DiscussionChapterRef[]): number {
  const saved = chapters
    .map((chapter) => Math.trunc(Number(chapter.chapterNo)))
    .filter((value) => Number.isFinite(value) && value > 0);
  return saved.length > 0 ? Math.max(...saved) + 1 : 1;
}

/**
 * 面板打开时决定目标章：会话里锁定的目标章只要仍是待写章就沿用；
 * 已被另一入口保存或章节回退导致不再是待写章时重新计算，避免讨论已存在或不存在的章。
 */
export function resolveDiscussionTarget(input: {
  lockedTargetChapterNo: number | null;
  chapters: DiscussionChapterRef[];
}): number {
  const next = nextUnsavedChapterNo(input.chapters);
  const locked = Math.trunc(Number(input.lockedTargetChapterNo));
  return Number.isFinite(locked) && locked === next ? locked : next;
}

/**
 * 面板打开瞬间的目标：已有锁定章沿用，不因本地章节列表滞后而临时改章；
 * 没有锁定时才按本地待写章给出，最终以服务端确认为准。
 */
export function resolveProvisionalDiscussionTarget(
  lockedTargetChapterNo: number | null,
  chapters: DiscussionChapterRef[]
): number {
  const locked = Math.trunc(Number(lockedTargetChapterNo));
  return Number.isFinite(locked) && locked > 0 ? locked : nextUnsavedChapterNo(chapters);
}

/**
 * 重开面板时以服务端目标为准：其它入口可能已保存新章，本地章节列表会滞后。
 * 服务端目标有效时直接采用，请求失败（传 null）或值无效时回退本地待写章。
 */
export function resolveServerDiscussionTarget(
  serverTargetChapterNo: number | null | undefined,
  chapters: DiscussionChapterRef[]
): number {
  const server = Math.trunc(Number(serverTargetChapterNo));
  if (Number.isFinite(server) && server > 0) {
    return server;
  }
  return nextUnsavedChapterNo(chapters);
}

export type DiscussionTargetStatus = 'idle' | 'loading' | 'confirmed' | 'error';

/** 服务端确认目标章后才开放发送、整理与采纳；作者仍可先输入。 */
export function isDiscussionTargetReady(status: DiscussionTargetStatus): boolean {
  return status === 'confirmed';
}

/**
 * 晚到的目标响应只在面板仍打开、请求未被作废、账号与项目均未切换时可应用；
 * 收起、切项目、退出登录、重新打开都走同一判断。
 */
export function isDiscussionTargetResponseCurrent(input: {
  requestId: number;
  activeRequestId: number;
  openedUserId: string;
  currentUserId: string;
  openedProjectId: string;
  currentProjectId: string;
  open: boolean;
}): boolean {
  return (
    input.open &&
    input.requestId === input.activeRequestId &&
    input.openedUserId === input.currentUserId &&
    input.openedProjectId === input.currentProjectId
  );
}

export type DiscussionSessionStatus = 'idle' | 'loading' | 'ready' | 'error';

/** 查无记录（null/undefined）是合法空会话；只有取到其它 key 的记录才丢弃。 */
export function canApplyDiscussionRestore(
  restoredKey: string | null | undefined,
  savedKey: string
): boolean {
  return !restoredKey || restoredKey === savedKey;
}

/**
 * 发送、整理与采纳必须同时满足：目标章已由服务端确认，且本地旧会话已读取完成。
 * 账号未知时读取不会开始，状态保持 loading，因此写入始终被挡住。
 */
export function isDiscussionWriteReady(
  sessionStatus: DiscussionSessionStatus,
  targetPending: boolean
): boolean {
  return !targetPending && sessionStatus === 'ready';
}

/**
 * 只有账号、目标章与旧会话全部就绪后才允许写存档；
 * 读取期间的任何快照都不能覆盖旧记录。
 */
export function shouldPersistDiscussionSnapshot(input: {
  userId: string;
  detached: boolean;
  targetPending: boolean;
  sessionStatus: DiscussionSessionStatus;
}): boolean {
  return (
    Boolean(input.userId) &&
    !input.detached &&
    isDiscussionWriteReady(input.sessionStatus, input.targetPending)
  );
}

/** 重开面板后目标章发生变化时的提示文案；未变化或首次打开返回 null。 */
export function buildDiscussionTargetChangeNotice(
  previous: number | null,
  resolved: number
): string | null {
  if (previous === null || !Number.isFinite(previous) || previous === resolved) {
    return null;
  }
  return `下一章目标已更新为第 ${resolved} 章`;
}
