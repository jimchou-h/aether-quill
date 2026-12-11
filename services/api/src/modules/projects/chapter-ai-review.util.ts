import {
  computeChapterReviewRuleSignature,
  computeChapterReviewRulesVersion,
  type ProjectChapterReviewRule,
} from '@aether-quill/config';

export const CHAPTER_AI_REVIEW_TEMPLATE_KEY = 'chapter.optimize.ai-review';
export const CHAPTER_AI_REVIEW_FIX_TEMPLATE_KEY = 'chapter.optimize.ai-review-fix';

/** 每条 finding 附带的前后邻文长度，供「保留此处」在偏移变化后重新匹配。 */
export const CHAPTER_AI_REVIEW_CONTEXT_CHARS = 30;
export const CHAPTER_AI_REVIEW_DRAFT_MAX_LENGTH = 200000;
export const CHAPTER_AI_REVIEW_FINDINGS_MAX = 100;
export const CHAPTER_AI_REVIEW_FIX_MAX_ITEMS = 20;
const QUOTE_MIN_LENGTH = 2;
const REASON_MAX_LENGTH = 1000;
const INSTRUCTION_MAX_LENGTH = 2000;

export const CHAPTER_AI_REVIEW_SYSTEM_PROMPT = [
  '你是一位资深小说编辑，正在按项目审稿规则检查作者当前完整的章节工作稿。',
  'ONLY：输出严格 JSON；禁止输出正文、方案、解释或 Markdown 代码块。',
  '输出结构：{"findings":[{"ruleId":"规则 id","paragraph":1,"quote":"工作稿逐字原句","reason":"命中原因","instruction":"建议怎么改","confidence":"high|low","before":"可选前文","after":"可选后文"}]}',
  '硬约束：',
  '1) 只依据【项目验收规则】检查；规则没有命中的问题不要上报，不要引入规则之外的文笔偏好；',
  '2) quote 必须是工作稿中逐字连续的原文片段，不得改写、概括、拼接或补字；',
  '3) paragraph 必须是对应片段所在【工作稿】行号（即 [n] 的 n）；',
  '4) 同一句在工作稿中出现多次时，必须给 before 与 after：分别逐字复制该处前后紧邻的一小段原文，用它说明是哪一处；',
  '5) 只报证据充分、能唯一定位的命中；句子有歧义、判断依赖站不住或无法确定位置时 confidence 填 low；',
  '6) 没有命中必须返回 {"findings":[]}，禁止凑数；',
  '7) 规则要求保留的情形（如反例、示例中说明不该改的写法）不得上报。',
].join('\n');

export const CHAPTER_AI_REVIEW_FIX_SYSTEM_PROMPT = [
  '你是一位资深小说编辑，正在按验收结论对作者章节工作稿做定点修复。',
  'ONLY：输出严格 JSON；禁止输出正文、解释或 Markdown 代码块。',
  '输出结构：{"fixes":[{"findingId":"所选发现的 findingId","replacement":"该处替换后的完整文字"}]}',
  '硬约束：',
  '1) 只为【所选修复项】中的每个 findingId 返回且只返回一条 fixes，不得新增或遗漏；',
  '2) replacement 只替换该项【原文】范围，不得包含范围外的原文、前后文或批注；',
  '3) 保持原文人称、时态、人物名与叙事视角；除非修复要求，不得改动相邻句子；',
  '4) 改到规则要求即可，不要顺带润色未选中的段落；',
  '5) 需要删除该段文字时 replacement 返回空字符串；禁止输出占位语、解释或标点注释；',
  '6) 严格输出合法 JSON，不要输出任何 JSON 之外的文字。',
].join('\n');

export interface ChapterReviewParagraph {
  index: number;
  startOffset: number;
  endOffset: number;
  text: string;
}

export interface ChapterAiReviewFinding {
  findingId: string;
  ruleId: string;
  ruleText: string;
  ruleSignature: string;
  paragraph: number;
  quote: string;
  startOffset: number;
  endOffset: number;
  reason: string;
  instruction: string;
  confidence: 'high';
  beforeContext: string;
  afterContext: string;
}

export interface ChapterAiReviewUnverifiedItem {
  ruleId: string;
  ruleText: string;
  quote: string;
  paragraph: number | null;
  reason: string;
}

export interface ChapterAiReviewParseResult {
  findings: ChapterAiReviewFinding[];
  unverified: ChapterAiReviewUnverifiedItem[];
  /** 模型返回但无法核实、也没有进入待确认的条目数。 */
  discarded: number;
}

export interface ChapterAiReviewRequest {
  draftText: string;
  appearingCharacters?: string[];
}

interface RawFinding {
  ruleId: string;
  paragraph: number | null;
  quote: string;
  reason: string;
  instruction: string;
  confidence: 'high' | 'low';
  before: string;
  after: string;
}

function extractJsonPayload(raw: unknown): unknown {
  let payload = raw;
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const jsonText = fenced ? fenced[1].trim() : trimmed;
    try {
      payload = JSON.parse(jsonText);
    } catch {
      const objectMatch = jsonText.match(/\{[\s\S]*\}/);
      if (!objectMatch) {
        return undefined;
      }
      try {
        payload = JSON.parse(objectMatch[0]);
      } catch {
        return undefined;
      }
    }
  }
  return payload;
}

/** 按行切段并记录 UTF-16 绝对偏移；空行不编号。 */
export function splitChapterReviewParagraphs(draftText: string): ChapterReviewParagraph[] {
  const paragraphs: ChapterReviewParagraph[] = [];
  let lineStart = 0;
  let lineIndex = 0;
  const lines = draftText.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed) {
      const leading = line.length - line.trimStart().length;
      const startOffset = lineStart + leading;
      lineIndex += 1;
      paragraphs.push({
        index: lineIndex,
        startOffset,
        endOffset: startOffset + trimmed.length,
        text: trimmed,
      });
    }
    lineStart += line.length + 1;
  }
  return paragraphs;
}

export function assertChapterAiReviewRequest(input: {
  draftText?: unknown;
  appearingCharacters?: unknown;
}): ChapterAiReviewRequest {
  const draftText = typeof input.draftText === 'string' ? input.draftText : '';
  if (!draftText.trim()) {
    throw new Error('工作稿不能为空，请先生成或填写完整正文');
  }
  if (draftText.length > CHAPTER_AI_REVIEW_DRAFT_MAX_LENGTH) {
    throw new Error(`工作稿超过 ${CHAPTER_AI_REVIEW_DRAFT_MAX_LENGTH} 字，无法一次验收`);
  }
  const appearingCharacters = Array.isArray(input.appearingCharacters)
    ? input.appearingCharacters
        .filter((name): name is string => typeof name === 'string')
        .map((name) => name.trim())
        .filter((name) => name.length > 0)
    : undefined;
  return {
    draftText,
    ...(appearingCharacters?.length ? { appearingCharacters } : {}),
  };
}

export function buildChapterAiReviewUserPrompt(input: {
  chapterNo: number;
  title: string;
  draftText: string;
  rules: ProjectChapterReviewRule[];
  appearingCharacters?: string[];
}): string {
  const sections: string[] = [];
  sections.push(`【验收目标】第${input.chapterNo}章「${input.title}」完整工作稿`);
  if (input.appearingCharacters?.length) {
    sections.push(`【本章出场角色】${input.appearingCharacters.join('、')}`);
  }

  const enabledRules = input.rules.filter((rule) => rule.enabled && rule.text.trim());
  const ruleLines = enabledRules.map((rule, index) => {
    const lines = [`${index + 1}. ruleId=${rule.id}`, `规则：${rule.text.trim()}`];
    if (rule.example?.trim()) {
      lines.push(`示例：${rule.example.trim()}`);
    }
    return lines.join('\n');
  });
  sections.push(`【项目验收规则】\n${ruleLines.join('\n')}`);

  const paragraphs = splitChapterReviewParagraphs(input.draftText);
  const paragraphText = paragraphs.map((item) => `[${item.index}] ${item.text}`).join('\n');
  sections.push(`【工作稿】\n${paragraphText}`);

  sections.push(
    [
      '【输出要求】',
      '只输出 JSON：{"findings":[{"ruleId":"规则 id","paragraph":1,"quote":"逐字原句","reason":"命中原因","instruction":"建议怎么改","confidence":"high|low","before":"可选前文","after":"可选后文"}]}',
      'quote 必须逐字出现在工作稿中；paragraph 用 [n] 的编号；同一原句多处出现时用 before/after 区分；没有命中返回 {"findings":[]}。',
    ].join('\n')
  );
  return sections.join('\n\n');
}

function sliceContext(draftText: string, start: number, end: number) {
  return {
    beforeContext: draftText.slice(Math.max(0, start - CHAPTER_AI_REVIEW_CONTEXT_CHARS), start),
    afterContext: draftText.slice(
      end,
      Math.min(draftText.length, end + CHAPTER_AI_REVIEW_CONTEXT_CHARS)
    ),
  };
}

function locateQuote(
  draftText: string,
  quote: string,
  paragraph: number | null,
  before: string,
  after: string,
  paragraphs: ChapterReviewParagraph[]
): number | null {
  const positions: number[] = [];
  let from = 0;
  for (;;) {
    const found = draftText.indexOf(quote, from);
    if (found < 0) {
      break;
    }
    positions.push(found);
    from = found + 1;
    if (positions.length > 50) {
      break;
    }
  }
  if (positions.length === 0) {
    return null;
  }
  if (positions.length === 1) {
    return positions[0]!;
  }

  let candidates = positions;
  const paragraphInfo =
    paragraph === null ? undefined : paragraphs.find((item) => item.index === paragraph);
  if (paragraphInfo) {
    const insideParagraph = candidates.filter(
      (position) => position >= paragraphInfo.startOffset && position < paragraphInfo.endOffset
    );
    if (insideParagraph.length > 0) {
      candidates = insideParagraph;
    }
  }

  if (before || after) {
    const squash = (value: string) => value.replace(/\s+/g, '');
    const expectedBefore = squash(before);
    const expectedAfter = squash(after);
    const matched = candidates.filter((position) => {
      const actualBefore = draftText.slice(Math.max(0, position - before.length * 2 - 4), position);
      const actualAfter = draftText.slice(
        position + quote.length,
        position + quote.length + after.length * 2 + 4
      );
      return (
        (!expectedBefore || squash(actualBefore).endsWith(expectedBefore)) &&
        (!expectedAfter || squash(actualAfter).startsWith(expectedAfter))
      );
    });
    // 模型同时给出段落与邻文却互相矛盾时不得回退到段落推断，否则会定位到错误的一处。
    candidates = matched;
  }

  return candidates.length === 1 ? candidates[0]! : null;
}

/** 用于区分「模型没命中任何问题」与「输出不是合法 JSON」。 */
export function hasChapterAiReviewPayload(raw: unknown): boolean {
  const payload = extractJsonPayload(raw);
  if (Array.isArray(payload)) {
    return true;
  }
  return (
    !!payload &&
    typeof payload === 'object' &&
    Array.isArray((payload as { findings?: unknown }).findings)
  );
}

function extractRawFindingItems(raw: unknown): unknown[] {
  const payload = extractJsonPayload(raw);
  if (Array.isArray(payload)) {
    return payload;
  }
  return payload &&
    typeof payload === 'object' &&
    Array.isArray((payload as { findings?: unknown[] }).findings)
    ? (payload as { findings: unknown[] }).findings
    : [];
}

function readRawFindings(raw: unknown): RawFinding[] {
  const items = extractRawFindingItems(raw);

  const parsed: RawFinding[] = [];
  for (const entry of items) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const ruleId = typeof record.ruleId === 'string' ? record.ruleId.trim() : '';
    const quote = typeof record.quote === 'string' ? record.quote.trim() : '';
    if (!ruleId || !quote) {
      continue;
    }
    const paragraphRaw = record.paragraph;
    const paragraph =
      typeof paragraphRaw === 'number' && Number.isInteger(paragraphRaw) && paragraphRaw > 0
        ? paragraphRaw
        : null;
    const confidence = record.confidence === 'low' ? 'low' : 'high';
    parsed.push({
      ruleId,
      paragraph,
      quote,
      reason:
        typeof record.reason === 'string' ? record.reason.trim().slice(0, REASON_MAX_LENGTH) : '',
      instruction:
        typeof record.instruction === 'string'
          ? record.instruction.trim().slice(0, INSTRUCTION_MAX_LENGTH)
          : '',
      confidence,
      before: typeof record.before === 'string' ? record.before.trim() : '',
      after: typeof record.after === 'string' ? record.after.trim() : '',
    });
  }
  return parsed;
}

export function parseChapterAiReviewFindings(
  raw: unknown,
  input: {
    draftText: string;
    rules: ProjectChapterReviewRule[];
  }
): ChapterAiReviewParseResult {
  const ruleById = new Map(input.rules.map((rule) => [rule.id, rule]));
  const paragraphs = splitChapterReviewParagraphs(input.draftText);

  const findings: ChapterAiReviewFinding[] = [];
  const unverified: ChapterAiReviewUnverifiedItem[] = [];
  const seenFindings = new Set<string>();
  const seenUnverified = new Set<string>();

  for (const rawFinding of readRawFindings(raw)) {
    if (findings.length >= CHAPTER_AI_REVIEW_FINDINGS_MAX) {
      break;
    }
    const rule = ruleById.get(rawFinding.ruleId);
    if (!rule || !rule.enabled) {
      continue;
    }
    const ruleText = rule.text.trim();

    if (rawFinding.quote.length < QUOTE_MIN_LENGTH) {
      continue;
    }

    const located = locateQuote(
      input.draftText,
      rawFinding.quote,
      rawFinding.paragraph,
      rawFinding.before,
      rawFinding.after,
      paragraphs
    );
    if (located === null) {
      const key = `${rule.id}\u0000${rawFinding.paragraph ?? ''}\u0000${rawFinding.quote}`;
      if (!seenUnverified.has(key)) {
        seenUnverified.add(key);
        unverified.push({
          ruleId: rule.id,
          ruleText,
          quote: rawFinding.quote,
          paragraph: rawFinding.paragraph,
          reason: '无法在当前工作稿中唯一定位这处原文，请核对后手动检查',
        });
      }
      continue;
    }
    if (rawFinding.confidence === 'low') {
      const key = `${rule.id}\u0000${rawFinding.paragraph ?? ''}\u0000${rawFinding.quote}`;
      if (!seenUnverified.has(key)) {
        seenUnverified.add(key);
        unverified.push({
          ruleId: rule.id,
          ruleText,
          quote: rawFinding.quote,
          paragraph: rawFinding.paragraph,
          reason: rawFinding.reason || '证据不足，暂不作为可修复项',
        });
      }
      continue;
    }

    const endOffset = located + rawFinding.quote.length;
    const dedupeKey = `${rule.id}\u0000${located}\u0000${endOffset}`;
    if (seenFindings.has(dedupeKey)) {
      continue;
    }
    seenFindings.add(dedupeKey);
    const context = sliceContext(input.draftText, located, endOffset);
    findings.push({
      findingId: `f${findings.length + 1}`,
      ruleId: rule.id,
      ruleText,
      ruleSignature: computeChapterReviewRuleSignature(rule),
      paragraph: rawFinding.paragraph ?? 0,
      quote: rawFinding.quote,
      startOffset: located,
      endOffset,
      reason: rawFinding.reason,
      instruction: rawFinding.instruction,
      confidence: 'high',
      beforeContext: context.beforeContext,
      afterContext: context.afterContext,
    });
  }

  findings.sort(
    (left, right) => left.startOffset - right.startOffset || left.ruleId.localeCompare(right.ruleId)
  );
  findings.forEach((finding, index) => {
    finding.findingId = `f${index + 1}`;
  });

  return {
    findings,
    unverified,
    discarded: Math.max(
      0,
      extractRawFindingItems(raw).length - findings.length - unverified.length
    ),
  };
}

export interface ChapterAiReviewFixSelection {
  findingId: string;
  ruleId: string;
  quote: string;
  startOffset: number;
  endOffset: number;
  reason?: string;
  instruction?: string;
}

export interface ChapterAiReviewFixRequest {
  draftText: string;
  rulesVersion: string;
  items: ChapterAiReviewFixSelection[];
}

export interface ChapterAiReviewFixApplied {
  findingId: string;
  startOffset: number;
  endOffset: number;
  replacement: string;
}

function readFixSelection(entry: unknown, index: number): ChapterAiReviewFixSelection {
  const invalid = new Error(`第 ${index + 1} 项修复选区无效，请重新定位后再修复`);
  if (!entry || typeof entry !== 'object') {
    throw invalid;
  }
  const record = entry as Record<string, unknown>;
  const findingId = typeof record.findingId === 'string' ? record.findingId.trim() : '';
  const ruleId = typeof record.ruleId === 'string' ? record.ruleId.trim() : '';
  const quote = typeof record.quote === 'string' ? record.quote : '';
  const startOffset = record.startOffset;
  const endOffset = record.endOffset;
  if (
    !findingId ||
    !ruleId ||
    !quote ||
    !Number.isInteger(startOffset) ||
    !Number.isInteger(endOffset) ||
    (startOffset as number) < 0 ||
    (endOffset as number) <= (startOffset as number)
  ) {
    throw invalid;
  }
  return {
    findingId,
    ruleId,
    quote,
    startOffset: startOffset as number,
    endOffset: endOffset as number,
    ...(typeof record.reason === 'string' && record.reason.trim()
      ? { reason: record.reason.trim().slice(0, REASON_MAX_LENGTH) }
      : {}),
    ...(typeof record.instruction === 'string' && record.instruction.trim()
      ? { instruction: record.instruction.trim().slice(0, INSTRUCTION_MAX_LENGTH) }
      : {}),
  };
}

export function assertChapterAiReviewFixRequest(input: {
  draftText?: unknown;
  rulesVersion?: unknown;
  items?: unknown;
}): ChapterAiReviewFixRequest {
  const draftText = typeof input.draftText === 'string' ? input.draftText : '';
  if (!draftText.trim()) {
    throw new Error('工作稿不能为空，请先生成或填写完整正文');
  }
  if (draftText.length > CHAPTER_AI_REVIEW_DRAFT_MAX_LENGTH) {
    throw new Error(`工作稿超过 ${CHAPTER_AI_REVIEW_DRAFT_MAX_LENGTH} 字，无法一次修复`);
  }
  const rulesVersion = typeof input.rulesVersion === 'string' ? input.rulesVersion.trim() : '';
  if (!rulesVersion) {
    throw new Error('缺少规则版本，请重新验收后再修复');
  }
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new Error('请先勾选要修复的验收项');
  }
  if (input.items.length > CHAPTER_AI_REVIEW_FIX_MAX_ITEMS) {
    throw new Error(`一次最多修复 ${CHAPTER_AI_REVIEW_FIX_MAX_ITEMS} 处，请减少勾选`);
  }
  const items = input.items.map((entry, index) => readFixSelection(entry, index));
  return { draftText, rulesVersion, items };
}

/** 返回 null 表示可以继续调用模型；否则为拒绝原因。 */
export function validateChapterAiReviewFixSelections(input: {
  request: ChapterAiReviewFixRequest;
  rules: ProjectChapterReviewRule[];
}): string | null {
  const currentVersion = computeChapterReviewRulesVersion(input.rules);
  if (input.request.rulesVersion !== currentVersion) {
    return '验收规则已更新，请重新验收后再修复';
  }

  const ruleById = new Map(
    input.rules
      .filter((rule) => rule.enabled && rule.text.trim())
      .map((rule) => [rule.id, rule] as const)
  );
  const seenFindingIds = new Set<string>();
  for (const item of input.request.items) {
    if (seenFindingIds.has(item.findingId)) {
      return '所选修复项存在重复编号，请刷新后重试';
    }
    seenFindingIds.add(item.findingId);
    if (!ruleById.has(item.ruleId)) {
      return '所选问题对应的规则已停用或删除，请重新验收';
    }
    if (
      item.endOffset > input.request.draftText.length ||
      input.request.draftText.slice(item.startOffset, item.endOffset) !== item.quote
    ) {
      return '所选范围与当前工作稿不一致，请重新定位后再修复';
    }
  }

  const ordered = [...input.request.items].sort(
    (left, right) => left.startOffset - right.startOffset
  );
  let lastEnd = -1;
  for (const item of ordered) {
    if (item.startOffset < lastEnd) {
      return '所选范围存在重叠，请调整勾选后重试';
    }
    lastEnd = item.endOffset;
  }
  return null;
}

export function buildChapterAiReviewFixUserPrompt(input: {
  chapterNo: number;
  title: string;
  draftText: string;
  rules: ProjectChapterReviewRule[];
  items: ChapterAiReviewFixSelection[];
}): string {
  const ruleById = new Map(input.rules.map((rule) => [rule.id, rule]));
  const sections: string[] = [];
  sections.push(`【修复目标】第${input.chapterNo}章「${input.title}」的所选工作稿片段`);

  const ruleIds = [...new Set(input.items.map((item) => item.ruleId))];
  const ruleLines = ruleIds.map((ruleId, index) => {
    const rule = ruleById.get(ruleId);
    if (!rule) {
      return `${index + 1}. ruleId=${ruleId}`;
    }
    const lines = [`${index + 1}. ruleId=${rule.id}`, `规则：${rule.text.trim()}`];
    if (rule.example?.trim()) {
      lines.push(`示例：${rule.example.trim()}`);
    }
    return lines.join('\n');
  });
  sections.push(`【项目验收规则】\n${ruleLines.join('\n')}`);

  const itemSections = input.items.map((item, index) => {
    const lines = [
      `第${index + 1}项 findingId=${item.findingId}`,
      `原文范围（UTF-16 [${item.startOffset}, ${item.endOffset})）：${item.quote}`,
    ];
    if (item.reason) {
      lines.push(`命中原因：${item.reason}`);
    }
    if (item.instruction) {
      lines.push(`建议：${item.instruction}`);
    }
    const before = input.draftText.slice(
      Math.max(0, item.startOffset - CHAPTER_AI_REVIEW_CONTEXT_CHARS),
      item.startOffset
    );
    const after = input.draftText.slice(
      item.endOffset,
      Math.min(input.draftText.length, item.endOffset + CHAPTER_AI_REVIEW_CONTEXT_CHARS)
    );
    if (before) {
      lines.push(`前文（只读）：${before}`);
    }
    if (after) {
      lines.push(`后文（只读）：${after}`);
    }
    return lines.join('\n');
  });
  sections.push(`【所选修复项】\n${itemSections.join('\n\n')}`);

  sections.push(
    [
      '【输出要求】',
      '只输出 JSON：{"fixes":[{"findingId":"所选发现的 findingId","replacement":"该处替换后的完整文字"}]}',
      '每个所选 findingId 必须恰好返回一条；只给替换后的文字，不要带范围外原文或解释。',
    ].join('\n')
  );
  return sections.join('\n\n');
}

export function parseChapterAiReviewFixResult(
  raw: unknown,
  items: ChapterAiReviewFixSelection[]
): { ok: true; replacements: Map<string, string> } | { ok: false; message: string } {
  const payload = extractJsonPayload(raw);
  const fixes =
    payload && typeof payload === 'object' && Array.isArray((payload as { fixes?: unknown }).fixes)
      ? ((payload as { fixes: unknown[] }).fixes ?? [])
      : null;
  if (!fixes) {
    return { ok: false, message: '修复未完成：模型未返回合法的修复结果，请重试' };
  }

  const expected = new Set(items.map((item) => item.findingId));
  const replacements = new Map<string, string>();
  for (const entry of fixes) {
    if (!entry || typeof entry !== 'object') {
      return { ok: false, message: '修复未完成：修复结果不完整，请重试' };
    }
    const record = entry as Record<string, unknown>;
    const findingId = typeof record.findingId === 'string' ? record.findingId.trim() : '';
    const replacement = record.replacement;
    if (!findingId || typeof replacement !== 'string' || !expected.has(findingId)) {
      return { ok: false, message: '修复未完成：修复结果不完整，请重试' };
    }
    if (replacements.has(findingId)) {
      return { ok: false, message: '修复未完成：修复结果存在重复项，请重试' };
    }
    replacements.set(findingId, replacement);
  }
  for (const findingId of expected) {
    if (!replacements.has(findingId)) {
      return { ok: false, message: '修复未完成：修复结果缺少所选条目，请重试' };
    }
  }
  return { ok: true, replacements };
}

/** 从后往前替换，保证较早范围的偏移仍然有效。 */
export function applyChapterAiReviewFixes(
  draftText: string,
  items: ChapterAiReviewFixSelection[],
  replacements: Map<string, string>
): { draftText: string; applied: ChapterAiReviewFixApplied[] } {
  const applied = [...items]
    .map((item) => ({
      findingId: item.findingId,
      startOffset: item.startOffset,
      endOffset: item.endOffset,
      replacement: replacements.get(item.findingId) ?? '',
    }))
    .sort((left, right) => left.startOffset - right.startOffset);

  let text = draftText;
  for (let index = applied.length - 1; index >= 0; index -= 1) {
    const item = applied[index]!;
    text = text.slice(0, item.startOffset) + item.replacement + text.slice(item.endOffset);
  }
  return { draftText: text, applied };
}
