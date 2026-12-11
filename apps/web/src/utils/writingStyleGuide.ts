import type {
  ChapterItem,
  WritingStyleGuideEntry,
  WritingStyleGuideEvidence,
  WritingStyleGuideScope,
  WritingStyleGuideSuggestion,
  WritingStyleSampleSceneType,
} from '../services/api';

export interface GuideReviewRule {
  id: string;
  text: string;
  example?: string;
  enabled: boolean;
}

export const CHAPTER_REVIEW_RULES_MAX = 50;
export const WRITING_STYLE_GUIDE_MAX_ENTRIES = 20;
export const WRITING_STYLE_GUIDE_TEXT_MAX_LENGTH = 500;
export const WRITING_STYLE_GUIDE_EXCEPTION_MAX_LENGTH = 500;
export const WRITING_STYLE_GUIDE_POV_MAX_LENGTH = 40;
export const WRITING_STYLE_GUIDE_CHARACTER_NAME_MAX_LENGTH = 40;
export const WRITING_STYLE_GUIDE_EXTRACT_MAX_CHAPTERS = 3;

export const WRITING_STYLE_GUIDE_SCOPE_OPTIONS: Array<{
  value: WritingStyleGuideScope;
  label: string;
}> = [
  { value: 'book', label: '全书' },
  { value: 'scene', label: '指定场景' },
  { value: 'pov', label: '指定视角' },
  { value: 'character', label: '指定角色' },
];

export const WRITING_STYLE_GUIDE_SCENE_OPTIONS: Array<{
  value: WritingStyleSampleSceneType;
  label: string;
}> = [
  { value: 'dialogue', label: '对白戏' },
  { value: 'action', label: '动作戏' },
  { value: 'intimate', label: '亲密戏' },
  { value: 'atmosphere', label: '心理氛围' },
];

export interface GuideDraftSuggestion extends WritingStyleGuideEntry {
  suggestionId: string;
  action: WritingStyleGuideSuggestion['action'];
  baseEntryId?: string;
  reason: string;
  confidence: 'high' | 'low';
  accepted: boolean;
}

export type GuideEvidenceFreshness = 'current' | 'stale' | 'missing';

function createId(prefix: string): string {
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${random}`;
}

export function createGuideEntryId(): string {
  return createId('guide');
}

export function scopeLabel(
  entry: Pick<
    WritingStyleGuideEntry,
    'scope' | 'sceneType' | 'pov' | 'characterName' | 'characterId'
  >
): string {
  if (entry.scope === 'scene') {
    const scene = WRITING_STYLE_GUIDE_SCENE_OPTIONS.find((item) => item.value === entry.sceneType);
    return `场景：${scene?.label ?? entry.sceneType ?? '未指定'}`;
  }
  if (entry.scope === 'pov') {
    return `视角：${entry.pov || '未指定'}`;
  }
  if (entry.scope === 'character') {
    return `角色：${entry.characterName || entry.characterId || '未指定'}`;
  }
  return '全书';
}

/** 归一化作用域字段：切换范围时清掉不适用字段，避免保存出无法匹配的条目。 */
export function normalizeGuideScopeFields(input: {
  scope: WritingStyleGuideScope;
  sceneType?: WritingStyleSampleSceneType;
  pov?: string;
  characterId?: string;
  characterName?: string;
}): Pick<WritingStyleGuideEntry, 'scope' | 'sceneType' | 'pov' | 'characterId' | 'characterName'> {
  if (input.scope === 'scene') {
    return { scope: 'scene', ...(input.sceneType ? { sceneType: input.sceneType } : {}) };
  }
  if (input.scope === 'pov') {
    return { scope: 'pov', ...(input.pov?.trim() ? { pov: input.pov.trim() } : {}) };
  }
  if (input.scope === 'character') {
    return {
      scope: 'character',
      ...(input.characterId?.trim() ? { characterId: input.characterId.trim() } : {}),
      ...(input.characterName?.trim() ? { characterName: input.characterName.trim() } : {}),
    };
  }
  return { scope: 'book' };
}

export function suggestionToDraft(suggestion: WritingStyleGuideSuggestion): GuideDraftSuggestion {
  const now = new Date().toISOString();
  return {
    id: createGuideEntryId(),
    suggestionId: suggestion.suggestionId,
    action: suggestion.action,
    ...(suggestion.baseEntryId ? { baseEntryId: suggestion.baseEntryId } : {}),
    text: suggestion.text,
    ...normalizeGuideScopeFields({
      scope: suggestion.scope,
      sceneType: suggestion.sceneType,
      pov: suggestion.pov,
      characterId: suggestion.characterId,
      characterName: suggestion.characterName,
    }),
    ...(suggestion.exception ? { exception: suggestion.exception } : {}),
    source: 'extracted',
    evidence: { ...suggestion.evidence },
    createdAt: now,
    updatedAt: now,
    reason: suggestion.reason,
    confidence: suggestion.confidence,
    accepted: false,
  };
}

export function draftToEntry(draft: GuideDraftSuggestion): WritingStyleGuideEntry {
  return {
    id: draft.id,
    text: draft.text.trim(),
    ...normalizeGuideScopeFields(draft),
    ...(draft.exception?.trim() ? { exception: draft.exception.trim() } : {}),
    source: draft.source,
    ...(draft.evidence ? { evidence: { ...draft.evidence } } : {}),
    createdAt: draft.createdAt,
    updatedAt: new Date().toISOString(),
  };
}

function appendGuideEvidence(
  entry: WritingStyleGuideEntry,
  evidence: WritingStyleGuideEvidence | undefined
): WritingStyleGuideEntry {
  if (!evidence) return entry;
  const previous = [entry.evidence, ...(entry.additionalEvidence ?? [])];
  const duplicate = previous.some(
    (item) =>
      item?.chapterNo === evidence.chapterNo &&
      item.contentHash === evidence.contentHash &&
      item.startOffset === evidence.startOffset &&
      item.endOffset === evidence.endOffset &&
      item.quote === evidence.quote
  );
  if (duplicate) return entry;
  return {
    ...entry,
    ...(entry.evidence
      ? { additionalEvidence: [...(entry.additionalEvidence ?? []), evidence] }
      : { evidence }),
    updatedAt: new Date().toISOString(),
  };
}

function appendEntryEvidence(
  entry: WritingStyleGuideEntry,
  source: WritingStyleGuideEntry
): WritingStyleGuideEntry {
  return [source.evidence, ...(source.additionalEvidence ?? [])].reduce(
    (current, evidence) => appendGuideEvidence(current, evidence),
    entry
  );
}

export function mergeGuideDrafts(
  baseEntries: WritingStyleGuideEntry[],
  drafts: GuideDraftSuggestion[]
): WritingStyleGuideEntry[] {
  const accepted = drafts.filter((draft) => draft.accepted);
  const replacedIds = new Set(
    accepted
      .filter((draft) => draft.action === 'replace' && draft.baseEntryId)
      .map((draft) => draft.baseEntryId as string)
  );
  const entries = baseEntries.filter((entry) => !replacedIds.has(entry.id));
  const baseById = new Map(baseEntries.map((entry) => [entry.id, entry]));
  for (const draft of accepted) {
    if (draft.action === 'add' || draft.action === 'replace') {
      const base = draft.action === 'replace' ? baseById.get(draft.baseEntryId ?? '') : undefined;
      // replace 沿用原条目 id，已加入验收规则的条目不会因改写而失联。
      let entry: WritingStyleGuideEntry = base
        ? { ...draftToEntry(draft), id: base.id, createdAt: base.createdAt }
        : draftToEntry(draft);
      if (base) {
        // 换写法时旧证据转为补充证据，保留可追溯来源且不静默丢失。
        entry = appendEntryEvidence(entry, base);
      }
      if (entries.some((current) => current.id === entry.id)) {
        continue;
      }
      // 替换必须保留原条目 id；并入另一条会吞掉被替换条目的 id，使其验收规则失联。
      const duplicateIndex = base
        ? -1
        : entries.findIndex(
            (current) =>
              current.text === entry.text &&
              current.exception === entry.exception &&
              JSON.stringify(normalizeGuideScopeFields(current)) ===
                JSON.stringify(normalizeGuideScopeFields(entry))
          );
      if (duplicateIndex === -1) entries.push(entry);
      else entries[duplicateIndex] = appendEntryEvidence(entries[duplicateIndex]!, entry);
      continue;
    }
    const index = entries.findIndex((entry) => entry.id === draft.baseEntryId);
    if (index === -1) continue;
    const current = entries[index]!;
    const merged =
      draft.action === 'merge'
        ? {
            ...current,
            text: draft.text.trim(),
            exception: draft.exception?.trim() || undefined,
            updatedAt: new Date().toISOString(),
          }
        : current;
    entries[index] = appendGuideEvidence(merged, draft.evidence);
  }
  return entries;
}

export function validateGuideEntries(entries: WritingStyleGuideEntry[]): string {
  if (entries.length > WRITING_STYLE_GUIDE_MAX_ENTRIES) {
    return `文风指南最多 ${WRITING_STYLE_GUIDE_MAX_ENTRIES} 条`;
  }
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    const text = entry.text.trim();
    if (!text) {
      return `第 ${index + 1} 条指南写法不能为空`;
    }
    if (text.length > WRITING_STYLE_GUIDE_TEXT_MAX_LENGTH) {
      return `第 ${index + 1} 条指南超过 ${WRITING_STYLE_GUIDE_TEXT_MAX_LENGTH} 字`;
    }
    if (entry.scope === 'scene' && !entry.sceneType) {
      return `第 ${index + 1} 条指南缺少场景类型`;
    }
    if (entry.scope === 'pov' && !entry.pov?.trim()) {
      return `第 ${index + 1} 条指南缺少叙述视角`;
    }
    if (entry.scope === 'character' && !entry.characterId?.trim() && !entry.characterName?.trim()) {
      return `第 ${index + 1} 条指南缺少绑定角色`;
    }
    if (entry.source === 'extracted' && !entry.evidence) {
      return `第 ${index + 1} 条提取指南缺少来源证据`;
    }
  }
  return '';
}

export function evidenceFreshness(
  evidence: WritingStyleGuideEvidence,
  chapter: Pick<ChapterItem, 'updatedAt' | 'contentHash'> | undefined
): GuideEvidenceFreshness {
  if (!chapter) {
    return 'missing';
  }
  if (chapter.contentHash && evidence.contentHash) {
    return chapter.contentHash === evidence.contentHash ? 'current' : 'stale';
  }
  return chapter.updatedAt === evidence.chapterUpdatedAt ? 'current' : 'stale';
}

export function buildReviewRuleFromEntry(entry: WritingStyleGuideEntry): GuideReviewRule {
  const exception = entry.exception?.trim();
  return {
    id: reviewRuleIdForEntry(entry.id),
    text: exception ? `${entry.text.trim()}（例外：${exception}）` : entry.text.trim(),
    enabled: true,
  };
}

export function reviewRuleIdForEntry(entryId: string): string {
  const prefix = 'rule-guide-';
  const maxLength = 64;
  const direct = `${prefix}${entryId}`;
  if (direct.length <= maxLength) {
    return direct;
  }
  let hash = 5381;
  for (let index = 0; index < entryId.length; index += 1) {
    hash = ((hash * 33) ^ entryId.charCodeAt(index)) >>> 0;
  }
  const suffix = hash.toString(36);
  const head = entryId.slice(0, maxLength - prefix.length - suffix.length - 1);
  return `${prefix}${head}-${suffix}`;
}

export function findReviewRuleForEntry(
  rules: GuideReviewRule[] | undefined,
  entryId: string
): GuideReviewRule | undefined {
  const target = reviewRuleIdForEntry(entryId);
  return (rules ?? []).find((rule) => rule.id === target);
}

/** 章节选择：1-3 章，且必须有已保存正文。 */
export function toggleExtractChapter(selected: number[], chapterNo: number): number[] {
  if (selected.includes(chapterNo)) {
    return selected.filter((value) => value !== chapterNo);
  }
  if (selected.length >= WRITING_STYLE_GUIDE_EXTRACT_MAX_CHAPTERS) {
    return selected;
  }
  return [...selected, chapterNo];
}
