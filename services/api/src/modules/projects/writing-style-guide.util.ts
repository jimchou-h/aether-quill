import {
  buildWritingStyleGuidePromptBlock,
  buildWritingStyleGuidePromptBlockWithSelection,
  isWritingStyleGuideScope,
  resolveWritingStyleGuideBlock,
  selectWritingStyleGuideEntriesForTask,
  WRITING_STYLE_GUIDE_CHARACTER_NAME_MAX_LENGTH,
  WRITING_STYLE_GUIDE_EXCEPTION_MAX_LENGTH,
  WRITING_STYLE_GUIDE_EXTRACT_MAX_CHAPTERS,
  WRITING_STYLE_GUIDE_POV_MAX_LENGTH,
  WRITING_STYLE_GUIDE_QUOTE_MAX_LENGTH,
  WRITING_STYLE_GUIDE_REASON_MAX_LENGTH,
  WRITING_STYLE_GUIDE_TEXT_MAX_LENGTH,
  isWritingStyleSampleSceneType,
  type ProjectWritingStyleGuide,
  type WritingStyleGuideEntry,
  type WritingStyleGuideEvidence,
  type WritingStyleGuideScope,
  type WritingStyleSampleSceneType,
} from '@aether-quill/config';

export {
  buildWritingStyleGuidePromptBlock,
  resolveWritingStyleGuideBlock,
  selectWritingStyleGuideEntriesForTask,
};

export const WRITING_STYLE_GUIDE_EXTRACT_TEMPLATE_KEY = 'chapter.writing-style.extract';

/** 多调用任务开始时冻结的文风指南块；随每次上游调用下发，运行中不改。 */
export interface FrozenWritingStyleGuideBlock {
  version: number;
  entryIds: string[];
  block: string;
}

export function buildFrozenWritingStyleGuide(
  guide: ProjectWritingStyleGuide,
  templateKey: string
): FrozenWritingStyleGuideBlock {
  const entries = selectWritingStyleGuideEntriesForTask({ guide, templateKey });
  const selection = entries.length
    ? buildWritingStyleGuidePromptBlockWithSelection({ guide, entries })
    : undefined;
  return {
    version: guide.version,
    entryIds: selection?.includedEntries.map((entry) => entry.id) ?? [],
    block: selection?.block ?? '',
  };
}

export const WRITING_STYLE_GUIDE_SYSTEM_PROMPT = [
  '你是一位资深小说编辑，正在从作者选定的已保存章节中提炼可复用的本书文风偏好。',
  'ONLY：输出严格 JSON；禁止输出正文、解释或 Markdown 代码块。',
  '输出结构：{"suggestions":[{"action":"add|replace|merge|evidence","baseEntryId":"非增补时必填","text":"可执行的写法要求","scope":"book|scene|pov|character","sceneType":"dialogue|action|intimate|atmosphere","pov":"叙述视角","characterId":"可选稳定角色 id","characterName":"角色名","exception":"可选保留情形","reason":"为何值得沿用","confidence":"high|low","evidence":{"chapterNo":1,"paragraph":3,"quote":"逐字引文","observation":"引文说明了什么"}}]}',
  '硬约束：',
  '1) 只依据【选定章节】原文与【当前指南】判断，不得引入章节之外的情节、人物或写作偏好；',
  '2) 每条建议必须带 chapterNo、paragraph 与逐字连续 quote；paragraph 是【章节原文】中 [n] 的 n；',
  '3) 同一句在章节中出现多次时，必须用 before / after 逐字复制该处紧邻的前后文来区分；无法唯一定位的建议不要输出；',
  '4) text 写可执行的写法要求，聚焦叙述视角与距离、句段节奏、情绪与意象、角色对白等表达方式；不得把来源章节的具体情节、人名或意象写成要求；',
  '5) scope=scene 必须给 sceneType；scope=pov 必须给 pov；scope=character 必须给出本章出场角色的 characterName 或已提供的稳定 characterId；其余用 book；',
  '6) 只适合某场景、视角或角色的写法必须声明对应 scope，不要推广成全书要求；例外写入 exception；',
  '7) 同范围同写法的新例子用 evidence；同范围内相似写法有可合并的新细节或例外用 merge，text 给出合并写法；不同范围分别保留。替换、合并、补证据都必须给出已有条目的 baseEntryId。勿重复输出本轮相同偏好；无新写法或证据时返回 {"suggestions":[]}；',
  '8) 允许 confidence=low 表达观察有价值但适用范围存疑；不得编造证据。',
].join('\n');

export interface WritingStyleGuideChapterSnapshot {
  chapterNo: number;
  title: string;
  content: string;
  contentHash: string;
  updatedAt: string;
}

export interface WritingStyleGuideSuggestion {
  suggestionId: string;
  action: 'add' | 'replace' | 'merge' | 'evidence';
  baseEntryId?: string;
  text: string;
  scope: WritingStyleGuideScope;
  sceneType?: WritingStyleSampleSceneType;
  pov?: string;
  characterId?: string;
  characterName?: string;
  exception?: string;
  reason: string;
  confidence: 'high' | 'low';
  evidence: WritingStyleGuideEvidence;
}

export interface WritingStyleGuideUnverifiedItem {
  chapterNo: number | null;
  quote: string;
  reason: string;
}

export interface WritingStyleGuideParseResult {
  suggestions: WritingStyleGuideSuggestion[];
  unverified: WritingStyleGuideUnverifiedItem[];
  discarded: number;
  /** 模型响应是否为带 suggestions 数组的合法 JSON 结构 */
  payloadValid: boolean;
}

interface RawSuggestion {
  action?: unknown;
  baseEntryId?: unknown;
  text?: unknown;
  scope?: unknown;
  sceneType?: unknown;
  pov?: unknown;
  characterId?: unknown;
  characterName?: unknown;
  exception?: unknown;
  reason?: unknown;
  confidence?: unknown;
  evidence?: unknown;
  before?: unknown;
  after?: unknown;
}

export interface WritingStyleGuideExpectedChapterVersion {
  contentHash?: string;
  updatedAt?: string;
}

export function assertWritingStyleGuideExtractRequest(input: unknown): {
  chapterNos: number[];
  expectedVersions: Map<number, WritingStyleGuideExpectedChapterVersion>;
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('提取请求格式无效');
  }
  const raw = (input as { chapterNos?: unknown }).chapterNos;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('请选择一到三章已保存正文');
  }
  if (raw.length > WRITING_STYLE_GUIDE_EXTRACT_MAX_CHAPTERS) {
    throw new Error(`一次最多选择 ${WRITING_STYLE_GUIDE_EXTRACT_MAX_CHAPTERS} 章`);
  }
  const chapterNos: number[] = [];
  for (const value of raw) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw new Error('章节号必须为正整数');
    }
    if (chapterNos.includes(value)) {
      throw new Error(`章节号重复：${value}`);
    }
    chapterNos.push(value);
  }

  const expectedVersions = new Map<number, WritingStyleGuideExpectedChapterVersion>();
  const seenVersionChapters = new Set<number>();
  const rawVersions = (input as { chapterVersions?: unknown }).chapterVersions;
  if (rawVersions !== undefined) {
    if (!Array.isArray(rawVersions)) {
      throw new Error('chapterVersions 必须是数组');
    }
    for (const item of rawVersions) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error('章节版本格式无效');
      }
      const row = item as { chapterNo?: unknown; contentHash?: unknown; updatedAt?: unknown };
      const chapterNo = row.chapterNo;
      if (
        typeof chapterNo !== 'number' ||
        !Number.isInteger(chapterNo) ||
        !chapterNos.includes(chapterNo)
      ) {
        throw new Error('章节版本引用了未选择的章节');
      }
      if (seenVersionChapters.has(chapterNo)) {
        throw new Error(`章节版本重复：${chapterNo}`);
      }
      seenVersionChapters.add(chapterNo);
      const contentHash = typeof row.contentHash === 'string' ? row.contentHash.trim() : undefined;
      const updatedAt = typeof row.updatedAt === 'string' ? row.updatedAt.trim() : undefined;
      if (!contentHash && !updatedAt) {
        continue;
      }
      expectedVersions.set(chapterNo, {
        ...(contentHash ? { contentHash } : {}),
        ...(updatedAt ? { updatedAt } : {}),
      });
    }
  }
  return { chapterNos, expectedVersions };
}

function buildCurrentGuideLines(guide: ProjectWritingStyleGuide | undefined): string[] {
  const entries = guide?.entries ?? [];
  if (!entries.length) {
    return ['【当前指南】无'];
  }
  const lines = [`【当前指南 v${guide?.version ?? 0}】`];
  entries.forEach((entry, index) => {
    const scope =
      entry.scope === 'character'
        ? `character（${entry.characterName || entry.characterId || '未命名'}）`
        : entry.scope === 'scene'
          ? `scene（${entry.sceneType ?? ''}）`
          : entry.scope === 'pov'
            ? `pov（${entry.pov ?? ''}）`
            : 'book';
    lines.push(
      `${index + 1}. entryId=${entry.id} scope=${scope} 写法：${entry.text}${
        entry.exception ? `；例外：${entry.exception}` : ''
      }`
    );
  });
  return lines;
}

export function buildWritingStyleGuideExtractUserPrompt(input: {
  chapters: WritingStyleGuideChapterSnapshot[];
  guide?: ProjectWritingStyleGuide;
}): string {
  const sections: string[] = [];
  sections.push('【提取目标】从下列已保存章节提炼可复用的本书文风偏好，并与当前指南比较。');
  sections.push(buildCurrentGuideLines(input.guide).join('\n'));

  for (const chapter of input.chapters) {
    const lines = chapter.content.split('\n');
    const paragraphLines: string[] = [];
    let index = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      index += 1;
      paragraphLines.push(`[${index}] ${trimmed}`);
    }
    sections.push(
      [
        `【章节原文】第${chapter.chapterNo}章「${chapter.title}」`,
        `版本：contentHash=${chapter.contentHash} updatedAt=${chapter.updatedAt}`,
        paragraphLines.join('\n'),
      ].join('\n')
    );
  }

  sections.push(
    [
      '【输出要求】',
      '只输出 JSON：{"suggestions":[{"action":"add|replace|merge|evidence","baseEntryId":"非增补时必填","text":"写法","scope":"book|scene|pov|character","sceneType":"可选","pov":"可选","characterId":"可选","characterName":"可选","exception":"可选","reason":"理由","confidence":"high|low","evidence":{"chapterNo":1,"paragraph":1,"quote":"逐字引文","observation":"观察"},"before":"可选前文","after":"可选后文"}]}',
      '同范围的已有写法只有新例子时用 evidence，有新的写法细节或例外时用 merge。非增补时提供已有条目 id，保持相同适用范围。本轮相同偏好只写一次。quote 必须逐字定位；没有新写法或证据时返回 {"suggestions":[]}。',
    ].join('\n')
  );
  return sections.join('\n\n');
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

function trimmedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const text = value.trim();
  return text && text.length <= maxLength ? text : undefined;
}

function paragraphLines(
  content: string
): Array<{ index: number; startOffset: number; text: string }> {
  const result: Array<{ index: number; startOffset: number; text: string }> = [];
  let lineStart = 0;
  let index = 0;
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed) {
      const leading = line.length - line.trimStart().length;
      index += 1;
      result.push({ index, startOffset: lineStart + leading, text: trimmed });
    }
    lineStart += line.length + 1;
  }
  return result;
}

function countOccurrences(text: string, quote: string): number {
  let count = 0;
  let index = text.indexOf(quote);
  while (index >= 0) {
    count += 1;
    index = text.indexOf(quote, index + 1);
  }
  return count;
}

function locateEvidence(input: {
  chapter: WritingStyleGuideChapterSnapshot;
  paragraph: number;
  quote: string;
  before: string;
  after: string;
}): { startOffset: number; endOffset: number } | { reason: string } {
  const content = input.chapter.content;
  const paragraphs = paragraphLines(content);
  const target = paragraphs.find((item) => item.index === input.paragraph);
  if (!target) {
    return { reason: `第${input.chapter.chapterNo}章没有第 ${input.paragraph} 段` };
  }
  const totalHits = countOccurrences(content, input.quote);
  if (totalHits === 0) {
    return { reason: `引文不在第${input.chapter.chapterNo}章原文中` };
  }
  if (!target.text.includes(input.quote)) {
    return { reason: `引文不在第 ${input.paragraph} 段中` };
  }
  if (totalHits === 1) {
    const startOffset = content.indexOf(input.quote);
    return { startOffset, endOffset: startOffset + input.quote.length };
  }

  const localStart = target.text.indexOf(input.quote);
  let offsetInParagraph = localStart;
  let hitsInParagraph = 0;
  while (offsetInParagraph >= 0) {
    hitsInParagraph += 1;
    offsetInParagraph = target.text.indexOf(input.quote, offsetInParagraph + 1);
  }
  const matchesContext = (startOffset: number) => {
    const beforeOk =
      !input.before ||
      content.slice(Math.max(0, startOffset - input.before.length), startOffset) === input.before;
    const afterStart = startOffset + input.quote.length;
    const afterOk =
      !input.after || content.slice(afterStart, afterStart + input.after.length) === input.after;
    return beforeOk && afterOk;
  };

  if (hitsInParagraph === 1) {
    const startOffset = target.startOffset + localStart;
    return { startOffset, endOffset: startOffset + input.quote.length };
  }
  if (input.before || input.after) {
    const matches: number[] = [];
    let searchFrom = 0;
    let hit = content.indexOf(input.quote, searchFrom);
    while (hit >= 0) {
      if (matchesContext(hit)) {
        matches.push(hit);
      }
      searchFrom = hit + 1;
      hit = content.indexOf(input.quote, searchFrom);
    }
    if (matches.length === 1) {
      return { startOffset: matches[0]!, endOffset: matches[0]! + input.quote.length };
    }
  }
  return { reason: '同一引文在某章出现多次且无法唯一定位' };
}

function sameGuideScope(
  left: Pick<
    WritingStyleGuideEntry,
    'scope' | 'sceneType' | 'pov' | 'characterId' | 'characterName'
  >,
  right: typeof left
): boolean {
  if (left.scope !== right.scope) return false;
  if (left.scope === 'scene') return left.sceneType === right.sceneType;
  if (left.scope === 'pov') return left.pov === right.pov;
  if (left.scope === 'character') {
    return left.characterId && right.characterId
      ? left.characterId === right.characterId
      : Boolean(left.characterName && left.characterName === right.characterName);
  }
  return true;
}

export function parseWritingStyleGuideSuggestions(
  raw: unknown,
  input: {
    chapters: WritingStyleGuideChapterSnapshot[];
    guide?: ProjectWritingStyleGuide;
    knownCharacters?: Array<{ id: string; name: string }>;
  }
): WritingStyleGuideParseResult {
  const suggestions: WritingStyleGuideSuggestion[] = [];
  const unverified: WritingStyleGuideUnverifiedItem[] = [];
  let discarded = 0;
  const payload = extractJsonPayload(raw) as { suggestions?: unknown } | undefined;
  if (!payload || !Array.isArray(payload.suggestions)) {
    return { suggestions, unverified, discarded, payloadValid: false };
  }
  const chapterMap = new Map(input.chapters.map((chapter) => [chapter.chapterNo, chapter]));
  const guideEntries = input.guide?.entries ?? [];
  const guideEntriesById = new Map(guideEntries.map((entry) => [entry.id, entry]));

  payload.suggestions.forEach((item, index) => {
    if (!item || typeof item !== 'object') {
      discarded += 1;
      return;
    }
    const row = item as RawSuggestion;
    const quote = trimmedString(
      (row.evidence as { quote?: unknown } | undefined)?.quote,
      WRITING_STYLE_GUIDE_QUOTE_MAX_LENGTH
    );
    const chapterNoRaw = (row.evidence as { chapterNo?: unknown } | undefined)?.chapterNo;
    const chapterNo =
      typeof chapterNoRaw === 'number' && Number.isInteger(chapterNoRaw) ? chapterNoRaw : null;
    const fail = (reason: string) => {
      discarded += 1;
      unverified.push({
        chapterNo,
        quote: quote ?? '',
        reason,
      });
    };

    const text = trimmedString(row.text, WRITING_STYLE_GUIDE_TEXT_MAX_LENGTH);
    const scopeRaw = typeof row.scope === 'string' ? row.scope.trim() : '';
    if (!text) {
      fail('建议缺少有效的写法要求');
      return;
    }
    if (!isWritingStyleGuideScope(scopeRaw)) {
      fail('建议缺少有效适用范围');
      return;
    }
    const chapter = chapterNo === null ? undefined : chapterMap.get(chapterNo);
    if (!chapter) {
      fail('建议引用的章节不在本轮选择中');
      return;
    }
    const paragraphRaw = (row.evidence as { paragraph?: unknown } | undefined)?.paragraph;
    const paragraph =
      typeof paragraphRaw === 'number' && Number.isInteger(paragraphRaw) ? paragraphRaw : NaN;
    if (!Number.isInteger(paragraph) || paragraph < 1) {
      fail('建议缺少有效段落编号');
      return;
    }
    if (!quote) {
      fail('建议缺少可核实的逐字引文');
      return;
    }
    const before = typeof row.before === 'string' && row.before.trim() ? row.before.trim() : '';
    const after = typeof row.after === 'string' && row.after.trim() ? row.after.trim() : '';
    const located = locateEvidence({
      chapter,
      paragraph,
      quote,
      before,
      after,
    });
    if ('reason' in located) {
      fail(located.reason);
      return;
    }

    const sceneType =
      typeof row.sceneType === 'string' && isWritingStyleSampleSceneType(row.sceneType)
        ? row.sceneType
        : undefined;
    const pov = trimmedString(row.pov, WRITING_STYLE_GUIDE_POV_MAX_LENGTH);
    let characterId = trimmedString(row.characterId, 64);
    let characterName = trimmedString(
      row.characterName,
      WRITING_STYLE_GUIDE_CHARACTER_NAME_MAX_LENGTH
    );
    if (scopeRaw === 'scene' && !sceneType) {
      fail('场景建议缺少有效场景类型');
      return;
    }
    if (scopeRaw === 'pov' && !pov) {
      fail('视角建议缺少叙述视角');
      return;
    }
    if (scopeRaw === 'character') {
      const known = characterId
        ? input.knownCharacters?.find((item) => item.id === characterId)
        : undefined;
      if (characterId && !known) {
        if (!characterName) {
          fail('角色建议引用了未知角色 id');
          return;
        }
        // 无法确认的 id 不写入指南，保留可核对的角色名
        characterId = undefined;
      }
      if (!characterName && known) {
        characterName = known.name.trim().slice(0, WRITING_STYLE_GUIDE_CHARACTER_NAME_MAX_LENGTH);
      }
      if (!characterName) {
        fail('角色建议缺少绑定角色');
        return;
      }
    }

    let action: WritingStyleGuideSuggestion['action'] =
      row.action === 'replace' || row.action === 'merge' || row.action === 'evidence'
        ? row.action
        : 'add';
    const scope = { scope: scopeRaw, sceneType, pov, characterId, characterName };
    const exception = trimmedString(row.exception, WRITING_STYLE_GUIDE_EXCEPTION_MAX_LENGTH);
    const requestedBaseId = trimmedString(row.baseEntryId, 64);
    let baseEntry = requestedBaseId ? guideEntriesById.get(requestedBaseId) : undefined;
    if (action !== 'add' && !baseEntry) {
      fail('替换、合并或补证据建议未引用现有指南条目');
      return;
    }
    if ((action === 'merge' || action === 'evidence') && !sameGuideScope(scope, baseEntry!)) {
      fail('合并或补证据建议与现有条目的适用范围不同');
      return;
    }
    if (action === 'add') {
      baseEntry = guideEntries.find(
        (entry) =>
          entry.text === text && entry.exception === exception && sameGuideScope(scope, entry)
      );
      if (baseEntry) action = 'evidence';
    }
    if (
      action === 'replace' &&
      baseEntry &&
      baseEntry.text === text &&
      baseEntry.exception === exception &&
      sameGuideScope(scope, baseEntry)
    ) {
      action = 'evidence';
    }
    if (
      action === 'evidence' &&
      [baseEntry?.evidence, ...(baseEntry?.additionalEvidence ?? [])].some(
        (item) =>
          item?.chapterNo === chapter.chapterNo &&
          item.contentHash === chapter.contentHash &&
          item.startOffset === located.startOffset &&
          item.endOffset === located.endOffset &&
          item.quote === quote
      )
    ) {
      return;
    }

    const reason = trimmedString(row.reason, WRITING_STYLE_GUIDE_REASON_MAX_LENGTH);
    if (!reason) {
      fail('建议缺少观察理由');
      return;
    }
    const observation = trimmedString(
      (row.evidence as { observation?: unknown } | undefined)?.observation,
      500
    );
    const confidence = row.confidence === 'low' ? 'low' : 'high';
    const confirmedScope = action === 'merge' || action === 'evidence' ? baseEntry! : scope;
    suggestions.push({
      suggestionId: `suggestion-${index + 1}`,
      action,
      ...(baseEntry ? { baseEntryId: baseEntry.id } : {}),
      text,
      scope: confirmedScope.scope,
      ...(confirmedScope.scope === 'scene' && confirmedScope.sceneType
        ? { sceneType: confirmedScope.sceneType }
        : {}),
      ...(confirmedScope.scope === 'pov' && confirmedScope.pov ? { pov: confirmedScope.pov } : {}),
      ...(confirmedScope.scope === 'character' && confirmedScope.characterId
        ? { characterId: confirmedScope.characterId }
        : {}),
      ...(confirmedScope.scope === 'character' && confirmedScope.characterName
        ? { characterName: confirmedScope.characterName }
        : {}),
      ...(exception || (action === 'merge' && baseEntry?.exception)
        ? { exception: exception ?? baseEntry?.exception }
        : {}),
      reason,
      confidence,
      evidence: {
        chapterNo: chapter.chapterNo,
        chapterTitle: chapter.title,
        chapterUpdatedAt: chapter.updatedAt,
        contentHash: chapter.contentHash,
        quote,
        startOffset: located.startOffset,
        endOffset: located.endOffset,
        ...(observation ? { observation } : {}),
      },
    });
  });

  return { suggestions, unverified, discarded, payloadValid: true };
}

export function suggestionToEntry(
  suggestion: WritingStyleGuideSuggestion,
  now = new Date().toISOString()
): WritingStyleGuideEntry {
  const id =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? `guide-${crypto.randomUUID()}`
      : `guide-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return {
    id,
    text: suggestion.text,
    scope: suggestion.scope,
    ...(suggestion.sceneType ? { sceneType: suggestion.sceneType } : {}),
    ...(suggestion.pov ? { pov: suggestion.pov } : {}),
    ...(suggestion.characterId ? { characterId: suggestion.characterId } : {}),
    ...(suggestion.characterName ? { characterName: suggestion.characterName } : {}),
    ...(suggestion.exception ? { exception: suggestion.exception } : {}),
    source: 'extracted',
    evidence: { ...suggestion.evidence },
    createdAt: now,
    updatedAt: now,
  };
}
