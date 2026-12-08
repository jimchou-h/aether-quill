import type { DiscussionPersonaCardReportItem } from '../services/api';

/** 单轮可勾选的角色卡数量上限，与 OpenAPI maxItems 及服务端一致。 */
export const DISCUSSION_PERSONA_CARD_MAX_COUNT = 12;

export interface DiscussionPersonaCardOption {
  id: string;
  title: string;
}

const STATUSES = new Set(['included', 'partial', 'excluded']);
const REASONS = new Set(['budget', 'unavailable']);

const STATUS_TEXT: Record<DiscussionPersonaCardReportItem['status'], string> = {
  included: '完整带入',
  partial: '节选带入',
  excluded: '未带入',
};

const REASON_TEXT: Record<NonNullable<DiscussionPersonaCardReportItem['reason']>, string> = {
  budget: '超出本轮预算',
  unavailable: '卡片不可用',
};

/** 去空白、去重并按上限截断，保持勾选顺序。 */
export function normalizePersonaCardIds(ids: unknown): string[] {
  const raw = Array.isArray(ids) ? ids : [];
  const out: string[] = [];
  for (const value of raw) {
    const id = String(value ?? '').trim();
    if (!id || out.includes(id)) {
      continue;
    }
    out.push(id);
    if (out.length >= DISCUSSION_PERSONA_CARD_MAX_COUNT) {
      break;
    }
  }
  return out;
}

/** 归一化服务端报告；非数组表示无法确认是否入模，界面须显示暂无结果。 */
export function normalizePersonaCardReport(raw: unknown): DiscussionPersonaCardReportItem[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const out: DiscussionPersonaCardReportItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const candidate = item as Record<string, unknown>;
    const cardId = String(candidate.cardId ?? '').trim();
    const status = String(candidate.status ?? '');
    if (!cardId || !STATUSES.has(status)) {
      continue;
    }
    const reason = String(candidate.reason ?? '');
    out.push({
      cardId,
      ...(typeof candidate.title === 'string' && candidate.title ? { title: candidate.title } : {}),
      status: status as DiscussionPersonaCardReportItem['status'],
      ...(REASONS.has(reason)
        ? { reason: reason as NonNullable<DiscussionPersonaCardReportItem['reason']> }
        : {}),
      chars: Number.isFinite(Number(candidate.chars)) ? Number(candidate.chars) : 0,
    });
  }
  return out;
}

/**
 * 选项来自已做项目鉴权的接口，只含标识与名称；
 * 卡片内容由服务端按勾选读取最新版本，不经通用文档列表下发。
 */
export function listPersonaCardOptions(payload: unknown): DiscussionPersonaCardOption[] {
  const cards =
    payload && typeof payload === 'object' && Array.isArray((payload as { cards?: unknown }).cards)
      ? ((payload as { cards: unknown[] }).cards ?? [])
      : [];
  const out: DiscussionPersonaCardOption[] = [];
  for (const raw of cards) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const card = raw as Record<string, unknown>;
    const id = String(card.id ?? '').trim();
    if (!id || out.some((option) => option.id === id)) {
      continue;
    }
    out.push({ id, title: String(card.title ?? '').trim() || '未命名角色卡' });
  }
  return out;
}

export function formatPersonaCardReport(
  report: readonly DiscussionPersonaCardReportItem[] | null | undefined
): string {
  if (!report) {
    return '暂无结果';
  }
  if (report.length === 0) {
    return '本次未带入角色卡';
  }
  return report
    .map((item) => {
      const name = item.title ?? '未知卡片';
      if (item.status === 'excluded') {
        return `${name}：${STATUS_TEXT.excluded}（${REASON_TEXT[item.reason ?? 'unavailable']}）`;
      }
      return `${name}：${STATUS_TEXT[item.status]}（${item.chars} 字）`;
    })
    .join('；');
}
