import type { ProjectChapterReviewRule } from './types';

export const CHAPTER_REVIEW_RULES_MAX = 50;
export const CHAPTER_REVIEW_RULE_TEXT_MAX_LENGTH = 2000;
export const CHAPTER_REVIEW_RULE_EXAMPLE_MAX_LENGTH = 1000;
export const CHAPTER_REVIEW_RULE_ID_MAX_LENGTH = 64;

function fnv1a64(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= BigInt(input.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

function normalizeRuleText(value: string): string {
  return value.trim();
}

function normalizeExample(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const example = value.trim();
  return example ? example : undefined;
}

/** 单条规则的身份：正文或示例任一变化都视为不同规则 */
export function computeChapterReviewRuleSignature(rule: {
  text: string;
  example?: string;
}): string {
  return `v1:${fnv1a64(`${normalizeRuleText(rule.text)}\u0000${normalizeExample(rule.example) ?? ''}`)}`;
}

/** 启用规则集合的稳定版本；用于修复前核对规则是否已变化 */
export function computeChapterReviewRulesVersion(
  rules: ProjectChapterReviewRule[] | undefined
): string {
  const signatures = (rules ?? [])
    .filter((rule) => rule.enabled && normalizeRuleText(rule.text).length > 0)
    .map((rule) => computeChapterReviewRuleSignature(rule))
    .sort();
  return `r1:${fnv1a64(signatures.join('\u0001'))}`;
}

export function selectEnabledChapterReviewRules(
  rules: ProjectChapterReviewRule[] | undefined
): ProjectChapterReviewRule[] {
  return (rules ?? []).filter((rule) => rule.enabled && normalizeRuleText(rule.text).length > 0);
}

export function sanitizeProjectChapterReviewRules(input: unknown): ProjectChapterReviewRule[] {
  if (!Array.isArray(input)) {
    return [];
  }

  const result: ProjectChapterReviewRule[] = [];
  const seenIds = new Set<string>();

  for (const item of input) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const row = item as Record<string, unknown>;
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    const text = typeof row.text === 'string' ? normalizeRuleText(row.text) : '';
    if (!id || !text) {
      continue;
    }
    if (id.length > CHAPTER_REVIEW_RULE_ID_MAX_LENGTH) {
      continue;
    }
    if (text.length > CHAPTER_REVIEW_RULE_TEXT_MAX_LENGTH) {
      continue;
    }
    const example = normalizeExample(row.example);
    if (example && example.length > CHAPTER_REVIEW_RULE_EXAMPLE_MAX_LENGTH) {
      continue;
    }
    if (seenIds.has(id)) {
      continue;
    }

    seenIds.add(id);
    result.push({
      id,
      text,
      ...(example ? { example } : {}),
      enabled: row.enabled !== false,
    });

    if (result.length >= CHAPTER_REVIEW_RULES_MAX) {
      break;
    }
  }

  return result;
}

export function validateProjectChapterReviewRulesInput(
  input: unknown
): { ok: true; rules: ProjectChapterReviewRule[] } | { ok: false; message: string } {
  if (input === undefined) {
    return { ok: true, rules: [] };
  }
  if (!Array.isArray(input)) {
    return { ok: false, message: 'chapterReviewRules 必须是数组' };
  }
  if (input.length > CHAPTER_REVIEW_RULES_MAX) {
    return { ok: false, message: `审稿规则最多 ${CHAPTER_REVIEW_RULES_MAX} 条` };
  }

  const seenIds = new Set<string>();
  const rules: ProjectChapterReviewRule[] = [];

  for (let index = 0; index < input.length; index += 1) {
    const item = input[index];
    if (!item || typeof item !== 'object') {
      return { ok: false, message: `第 ${index + 1} 条审稿规则格式无效` };
    }
    const row = item as Record<string, unknown>;
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    const text = typeof row.text === 'string' ? normalizeRuleText(row.text) : '';

    if (!id) {
      return { ok: false, message: `第 ${index + 1} 条审稿规则缺少 id` };
    }
    if (id.length > CHAPTER_REVIEW_RULE_ID_MAX_LENGTH) {
      return {
        ok: false,
        message: `第 ${index + 1} 条审稿规则 id 超过 ${CHAPTER_REVIEW_RULE_ID_MAX_LENGTH} 字`,
      };
    }
    if (!text) {
      return { ok: false, message: `第 ${index + 1} 条审稿规则正文不能为空` };
    }
    if (text.length > CHAPTER_REVIEW_RULE_TEXT_MAX_LENGTH) {
      return {
        ok: false,
        message: `第 ${index + 1} 条审稿规则超过 ${CHAPTER_REVIEW_RULE_TEXT_MAX_LENGTH} 字`,
      };
    }
    const example = normalizeExample(row.example);
    if (example && example.length > CHAPTER_REVIEW_RULE_EXAMPLE_MAX_LENGTH) {
      return {
        ok: false,
        message: `第 ${index + 1} 条审稿规则示例超过 ${CHAPTER_REVIEW_RULE_EXAMPLE_MAX_LENGTH} 字`,
      };
    }
    if (seenIds.has(id)) {
      return { ok: false, message: `审稿规则 id 重复：${id}` };
    }

    seenIds.add(id);
    rules.push({
      id,
      text,
      ...(example ? { example } : {}),
      enabled: row.enabled !== false,
    });
  }

  return { ok: true, rules };
}
