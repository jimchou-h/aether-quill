/**
 * 下一章讨论的角色卡带入报告与权威文档标识。
 *
 * 报告由 API 按作者勾选组装后随请求下发（`discussionPersonaCardReport`），
 * 编排器只在模型调用成功结束后原样回传：链路没跑通时不得声称「已带入」。
 * 权威标识（`discussionPersonaCardDocumentIds`）用于把当前项目的角色卡
 * 从通用检索证据中排除，避免旧索引或旧上下文把卡正文再带入一次。
 */

export type DiscussionPersonaCardStatus = 'included' | 'partial' | 'excluded';
export type DiscussionPersonaCardReason = 'budget' | 'unavailable';

export interface DiscussionPersonaCardReportItem {
  cardId: string;
  title?: string;
  status: DiscussionPersonaCardStatus;
  reason?: DiscussionPersonaCardReason;
  chars: number;
}

const STATUSES: DiscussionPersonaCardStatus[] = ['included', 'partial', 'excluded'];
const REASONS: DiscussionPersonaCardReason[] = ['budget', 'unavailable'];

function normalizeReportItem(raw: unknown): DiscussionPersonaCardReportItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const item = raw as Record<string, unknown>;
  const cardId = typeof item.cardId === 'string' ? item.cardId.trim() : '';
  if (!cardId) {
    return null;
  }
  const status = STATUSES.find((candidate) => candidate === item.status);
  if (!status) {
    return null;
  }
  const reason = REASONS.find((candidate) => candidate === item.reason);
  const charsRaw = Number(item.chars);
  const chars = Number.isFinite(charsRaw) && charsRaw > 0 ? Math.trunc(charsRaw) : 0;
  const title = typeof item.title === 'string' && item.title.trim() ? item.title : undefined;
  return {
    cardId,
    ...(title ? { title } : {}),
    status,
    ...(reason ? { reason } : {}),
    chars,
  };
}

/** 读取待确认报告；字段缺失或不是数组时返回 null（无法确认是否入模）。 */
export function readDiscussionPersonaCardReport(
  extra?: Record<string, unknown>
): DiscussionPersonaCardReportItem[] | null {
  const raw = extra?.discussionPersonaCardReport;
  if (!Array.isArray(raw)) {
    return null;
  }
  return raw
    .map(normalizeReportItem)
    .filter((item): item is DiscussionPersonaCardReportItem => item !== null);
}

/** 读取当前项目的角色卡文档标识；缺失时返回空数组。 */
export function readDiscussionPersonaCardDocumentIds(extra?: Record<string, unknown>): string[] {
  return [...(readDocumentIds(extra?.discussionPersonaCardDocumentIds) ?? [])];
}

/** 空数组表示项目没有可检索文档，字段缺失时兼容旧 API。 */
export function readDiscussionCurrentDocumentIds(
  extra?: Record<string, unknown>
): ReadonlySet<string> | undefined {
  return readDocumentIds(extra?.discussionCurrentDocumentIds);
}

function readDocumentIds(raw: unknown): ReadonlySet<string> | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  return new Set(
    raw.map((value) => (typeof value === 'string' ? value.trim() : '')).filter(Boolean)
  );
}

/**
 * 只有模型调用成功结束才回传报告；报告为空数组表示「确认未带入」，
 * 报告为 null 表示无法确认（界面按暂无结果处理）。
 */
export function resolveDiscussionPersonaCardConfirmation(input: {
  report: DiscussionPersonaCardReportItem[] | null;
  modelCallSucceeded: boolean;
}): { personaCards?: DiscussionPersonaCardReportItem[] } {
  if (!input.modelCallSucceeded || input.report === null) {
    return {};
  }
  return { personaCards: input.report };
}
