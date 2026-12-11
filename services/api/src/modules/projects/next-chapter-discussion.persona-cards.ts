/**
 * 手动勾选角色卡的组装：按勾选顺序读取当前项目的最新卡片，纳入单卡与整体预算，
 * 并按实际入模内容生成带入报告。标题行、区块头与分隔符都计入预算，
 * 因此最终区块长度不会超过整体上限。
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
export type DiscussionPersonaCardReason = 'budget' | 'unavailable';

export interface DiscussionPersonaCardReportItem {
  cardId: string;
  /** 仅本项目可读的卡片返回名称；不可用卡片不返回名称与内容。 */
  title?: string;
  status: DiscussionPersonaCardStatus;
  reason?: DiscussionPersonaCardReason;
  /** 实际进入最终模型请求的该卡片区块字符数（含标题行）。 */
  chars: number;
}

export interface DiscussionPersonaCardsAssembly {
  blockText: string;
  report: DiscussionPersonaCardReportItem[];
}

const BLOCK_HEADER = '【作者选中的角色卡·人物设定】（作者手动勾选，非检索结果）';
const BLOCK_SEPARATOR = '\n\n';
const CARD_PREFIX = '角色卡：';
const PARTIAL_SUFFIX = '（节选）';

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
  /** 已写入区块的字符数（含区块头与分隔符）。 */
  let used = 0;

  for (const cardId of normalizeDiscussionPersonaCardIds(input.requestedIds)) {
    const card = byId.get(cardId);
    if (!card) {
      report.push({ cardId, status: 'excluded', reason: 'unavailable', chars: 0 });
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

    const titleLine = `${CARD_PREFIX}${card.title}`;
    const reserved =
      blocks.length === 0
        ? BLOCK_HEADER.length + BLOCK_SEPARATOR.length
        : used + BLOCK_SEPARATOR.length;
    const allowed = Math.min(perCardMax, totalMax - reserved);
    const fullContentMax = allowed - titleLine.length - 1;
    const excludedByBudget = () => {
      report.push({ cardId, title: card.title, status: 'excluded', reason: 'budget', chars: 0 });
    };
    if (fullContentMax <= 0) {
      excludedByBudget();
      continue;
    }

    let partial = false;
    let injected = content;
    if (content.length > fullContentMax) {
      const partialContentMax = fullContentMax - PARTIAL_SUFFIX.length;
      if (partialContentMax <= 0) {
        excludedByBudget();
        continue;
      }
      partial = true;
      injected = content.slice(0, partialContentMax).trimEnd();
    }

    const block = `${titleLine}${partial ? PARTIAL_SUFFIX : ''}\n${injected}`;
    blocks.push(block);
    used = reserved + block.length;
    report.push({
      cardId,
      title: card.title,
      status: partial ? 'partial' : 'included',
      chars: block.length,
    });
  }

  return {
    blockText: blocks.length > 0 ? [BLOCK_HEADER, ...blocks].join(BLOCK_SEPARATOR) : '',
    report,
  };
}
