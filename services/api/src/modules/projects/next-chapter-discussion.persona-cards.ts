/**
 * 手动勾选角色卡的组装：按勾选顺序读取当前项目的最新卡片，去重后纳入单卡与整体预算，
 * 并按实际入模内容生成带入报告。
 */

import {
  DISCUSSION_PERSONA_CARD_MAX_CHARS,
  DISCUSSION_PERSONA_CARD_MAX_COUNT,
  DISCUSSION_PERSONA_CARDS_MAX_CHARS,
} from '@aether-quill/config';

export interface DiscussionPersonaCardSource {
  id: string;
  title: string;
  content: string;
  personaId?: string | null;
}

export type DiscussionPersonaCardStatus = 'included' | 'partial' | 'excluded';
export type DiscussionPersonaCardReason = 'budget' | 'duplicate' | 'unavailable';

export interface DiscussionPersonaCardReportItem {
  cardId: string;
  /** 仅本项目可读的卡片返回名称；不可用卡片不返回名称与内容。 */
  title?: string;
  status: DiscussionPersonaCardStatus;
  reason?: DiscussionPersonaCardReason;
  chars: number;
}

export interface DiscussionPersonaCardsAssembly {
  blockText: string;
  report: DiscussionPersonaCardReportItem[];
}

/** 归一化勾选：去空白、去重并按上限截断，保持勾选顺序。 */
export function normalizeDiscussionPersonaCardIds(
  ids: unknown,
  maxCount = DISCUSSION_PERSONA_CARD_MAX_COUNT
): string[] {
  const raw = Array.isArray(ids) ? ids : [];
  const out: string[] = [];
  for (const value of raw) {
    const id = String(value ?? '').trim();
    if (!id || out.includes(id)) {
      continue;
    }
    out.push(id);
    if (out.length >= maxCount) {
      break;
    }
  }
  return out;
}

export function assembleDiscussionPersonaCards(input: {
  requestedIds: string[];
  cards: DiscussionPersonaCardSource[];
  perCardMaxChars?: number;
  totalMaxChars?: number;
}): DiscussionPersonaCardsAssembly {
  const perCardMax = input.perCardMaxChars ?? DISCUSSION_PERSONA_CARD_MAX_CHARS;
  const totalMax = input.totalMaxChars ?? DISCUSSION_PERSONA_CARDS_MAX_CHARS;
  const byId = new Map(input.cards.map((card) => [card.id, card]));
  const report: DiscussionPersonaCardReportItem[] = [];
  const blocks: string[] = [];
  const usedPersonaIds = new Set<string>();
  let remaining = totalMax;

  for (const cardId of normalizeDiscussionPersonaCardIds(input.requestedIds)) {
    const card = byId.get(cardId);
    if (!card) {
      report.push({ cardId, status: 'excluded', reason: 'unavailable', chars: 0 });
      continue;
    }
    const personaId = card.personaId?.trim();
    if (personaId && usedPersonaIds.has(personaId)) {
      report.push({ cardId, title: card.title, status: 'excluded', reason: 'duplicate', chars: 0 });
      continue;
    }
    const content = String(card.content ?? '').trim();
    if (!content) {
      report.push({
        cardId,
        title: card.title,
        status: 'excluded',
        reason: 'unavailable',
        chars: 0,
      });
      continue;
    }
    if (remaining <= 0) {
      report.push({ cardId, title: card.title, status: 'excluded', reason: 'budget', chars: 0 });
      continue;
    }
    const allowed = Math.min(perCardMax, remaining);
    const partial = content.length > allowed;
    const injected = partial ? content.slice(0, allowed) : content;
    if (personaId) {
      usedPersonaIds.add(personaId);
    }
    remaining -= injected.length;
    report.push({
      cardId,
      title: card.title,
      status: partial ? 'partial' : 'included',
      chars: injected.length,
    });
    blocks.push(`角色卡：${card.title}${partial ? '（节选）' : ''}\n${injected}`);
  }

  return {
    blockText:
      blocks.length > 0
        ? ['【作者选中的角色卡·人物设定】（作者手动勾选，非检索结果）', ...blocks].join('\n\n')
        : '',
    report,
  };
}
