import {
  formatWritingStyleSampleSceneType,
  isWritingStyleInjectionTemplateKey,
  isWritingStyleSampleSceneType,
  type WritingStyleSampleSceneType,
} from '../writing-style-samples';

export const WRITING_STYLE_GUIDE_SCOPES = ['book', 'scene', 'pov', 'character'] as const;
export type WritingStyleGuideScope = (typeof WRITING_STYLE_GUIDE_SCOPES)[number];

export const WRITING_STYLE_GUIDE_MAX_ENTRIES = 20;
export const WRITING_STYLE_GUIDE_TEXT_MAX_LENGTH = 500;
export const WRITING_STYLE_GUIDE_EXCEPTION_MAX_LENGTH = 500;
export const WRITING_STYLE_GUIDE_REASON_MAX_LENGTH = 500;
export const WRITING_STYLE_GUIDE_POV_MAX_LENGTH = 40;
export const WRITING_STYLE_GUIDE_CHARACTER_NAME_MAX_LENGTH = 40;
export const WRITING_STYLE_GUIDE_QUOTE_MAX_LENGTH = 300;
export const WRITING_STYLE_GUIDE_OBSERVATION_MAX_LENGTH = 500;
export const WRITING_STYLE_GUIDE_ID_MAX_LENGTH = 64;
export const WRITING_STYLE_GUIDE_BLOCK_MAX_ENTRIES = 20;
export const WRITING_STYLE_GUIDE_EXTRACT_MAX_CHAPTERS = 3;
export const WRITING_STYLE_GUIDE_EXTRACT_MAX_TOTAL_CHARS = 60000;

const SCOPE_SET = new Set<string>(WRITING_STYLE_GUIDE_SCOPES);

export function isWritingStyleGuideScope(value: string): value is WritingStyleGuideScope {
  return SCOPE_SET.has(value);
}

/** 已确认条目的来源快照；章节后续变化时保留历史证据，不再回写。 */
export interface WritingStyleGuideEvidence {
  chapterNo: number;
  chapterTitle: string;
  chapterUpdatedAt: string;
  contentHash: string;
  quote: string;
  startOffset: number;
  endOffset: number;
  observation?: string;
}

export interface WritingStyleGuideEntry {
  id: string;
  /** 可执行的写法要求 */
  text: string;
  scope: WritingStyleGuideScope;
  sceneType?: WritingStyleSampleSceneType;
  pov?: string;
  characterId?: string;
  characterName?: string;
  exception?: string;
  source: 'extracted' | 'manual';
  evidence?: WritingStyleGuideEvidence;
  additionalEvidence?: WritingStyleGuideEvidence[];
  createdAt: string;
  updatedAt: string;
}

export interface ProjectWritingStyleGuide {
  version: number;
  entries: WritingStyleGuideEntry[];
  updatedAt: string | null;
}

export function emptyWritingStyleGuide(): ProjectWritingStyleGuide {
  return { version: 0, entries: [], updatedAt: null };
}

function trimmed(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const text = value.trim();
  return text && text.length <= maxLength ? text : undefined;
}

/** 指南会拼进 prompt 单行块，换行与连续空白需压平，避免伪造新的指令行。 */
function singleLine(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const text = value.replace(/\s+/g, ' ').trim();
  return text && text.length <= maxLength ? text : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function normalizeScopeFields(input: {
  scope: WritingStyleGuideScope;
  sceneType?: WritingStyleSampleSceneType;
  pov?: string;
  characterId?: string;
  characterName?: string;
}): Pick<WritingStyleGuideEntry, 'scope' | 'sceneType' | 'pov' | 'characterId' | 'characterName'> {
  if (input.scope === 'scene' && input.sceneType) {
    return { scope: input.scope, sceneType: input.sceneType };
  }
  if (input.scope === 'pov' && input.pov) {
    return { scope: input.scope, pov: input.pov };
  }
  if (input.scope === 'character' && (input.characterId || input.characterName)) {
    return {
      scope: input.scope,
      ...(input.characterId ? { characterId: input.characterId } : {}),
      ...(input.characterName ? { characterName: input.characterName } : {}),
    };
  }
  return { scope: 'book' };
}

function sanitizeEvidence(raw: unknown): WritingStyleGuideEvidence | undefined {
  if (!raw || typeof raw !== 'object') {
    return undefined;
  }
  const row = raw as Record<string, unknown>;
  const chapterNo = positiveInteger(row.chapterNo);
  const chapterTitle = trimmed(row.chapterTitle, 200);
  const chapterUpdatedAt = trimmed(row.chapterUpdatedAt, 80);
  const contentHash = trimmed(row.contentHash, 128);
  const quote = trimmed(row.quote, WRITING_STYLE_GUIDE_QUOTE_MAX_LENGTH);
  const startOffset = nonNegativeInteger(row.startOffset);
  const endOffset = nonNegativeInteger(row.endOffset);
  if (
    chapterNo === undefined ||
    !chapterTitle ||
    !chapterUpdatedAt ||
    !contentHash ||
    !quote ||
    startOffset === undefined ||
    endOffset === undefined ||
    endOffset <= startOffset
  ) {
    return undefined;
  }
  const observation = trimmed(row.observation, WRITING_STYLE_GUIDE_OBSERVATION_MAX_LENGTH);
  return {
    chapterNo,
    chapterTitle,
    chapterUpdatedAt,
    contentHash,
    quote,
    startOffset,
    endOffset,
    ...(observation ? { observation } : {}),
  };
}

function sanitizeAdditionalEvidence(raw: unknown): WritingStyleGuideEvidence[] {
  return Array.isArray(raw) ? raw.flatMap((item) => sanitizeEvidence(item) ?? []) : [];
}

export function sanitizeWritingStyleGuideEntries(raw: unknown): WritingStyleGuideEntry[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const entries: WritingStyleGuideEntry[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const row = item as Record<string, unknown>;
    const id = trimmed(row.id, WRITING_STYLE_GUIDE_ID_MAX_LENGTH);
    const text = singleLine(row.text, WRITING_STYLE_GUIDE_TEXT_MAX_LENGTH);
    const scopeRaw = typeof row.scope === 'string' ? row.scope.trim() : '';
    if (!id || !text || !isWritingStyleGuideScope(scopeRaw) || seenIds.has(id)) {
      continue;
    }
    const sceneType =
      typeof row.sceneType === 'string' && isWritingStyleSampleSceneType(row.sceneType)
        ? row.sceneType
        : undefined;
    const pov = singleLine(row.pov, WRITING_STYLE_GUIDE_POV_MAX_LENGTH);
    const characterId = singleLine(row.characterId, WRITING_STYLE_GUIDE_ID_MAX_LENGTH);
    const characterName = singleLine(
      row.characterName,
      WRITING_STYLE_GUIDE_CHARACTER_NAME_MAX_LENGTH
    );
    const source = row.source === 'extracted' ? 'extracted' : 'manual';
    const evidence = sanitizeEvidence(row.evidence);
    const additionalEvidence = sanitizeAdditionalEvidence(row.additionalEvidence);
    if (source === 'extracted' && !evidence) {
      continue;
    }
    const exception = singleLine(row.exception, WRITING_STYLE_GUIDE_EXCEPTION_MAX_LENGTH);
    const createdAt = trimmed(row.createdAt, 80) ?? new Date().toISOString();
    const updatedAt = trimmed(row.updatedAt, 80) ?? createdAt;
    seenIds.add(id);
    entries.push({
      id,
      text,
      ...normalizeScopeFields({ scope: scopeRaw, sceneType, pov, characterId, characterName }),
      ...(exception ? { exception } : {}),
      source,
      ...(evidence ? { evidence } : {}),
      ...(additionalEvidence.length ? { additionalEvidence } : {}),
      createdAt,
      updatedAt,
    });
  }
  return entries;
}

export function sanitizeWritingStyleGuide(raw: unknown): ProjectWritingStyleGuide {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return emptyWritingStyleGuide();
  }
  const row = raw as Record<string, unknown>;
  const version = nonNegativeInteger(row.version) ?? 0;
  const entries = sanitizeWritingStyleGuideEntries(row.entries);
  const updatedAt = trimmed(row.updatedAt, 80) ?? null;
  return { version, entries, updatedAt };
}

export function validateWritingStyleGuideInput(
  input: unknown
):
  | { ok: true; baseVersion: number; entries: WritingStyleGuideEntry[] }
  | { ok: false; message: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, message: '文风指南请求格式无效' };
  }
  const row = input as Record<string, unknown>;
  const baseVersion = nonNegativeInteger(row.baseVersion);
  if (baseVersion === undefined) {
    return { ok: false, message: 'baseVersion 须为非负整数' };
  }
  if (!Array.isArray(row.entries)) {
    return { ok: false, message: 'entries 必须是数组' };
  }
  if (row.entries.length > WRITING_STYLE_GUIDE_MAX_ENTRIES) {
    return { ok: false, message: `文风指南最多 ${WRITING_STYLE_GUIDE_MAX_ENTRIES} 条` };
  }

  const seenIds = new Set<string>();
  const entries: WritingStyleGuideEntry[] = [];
  for (let index = 0; index < row.entries.length; index += 1) {
    const rawEntry = row.entries[index];
    if (!rawEntry || typeof rawEntry !== 'object') {
      return { ok: false, message: `第 ${index + 1} 条指南格式无效` };
    }
    const entryRow = rawEntry as Record<string, unknown>;
    const id = trimmed(entryRow.id, WRITING_STYLE_GUIDE_ID_MAX_LENGTH);
    const text = singleLine(entryRow.text, WRITING_STYLE_GUIDE_TEXT_MAX_LENGTH);
    const scopeRaw = typeof entryRow.scope === 'string' ? entryRow.scope.trim() : '';
    if (!id) {
      return { ok: false, message: `第 ${index + 1} 条指南缺少 id` };
    }
    if (seenIds.has(id)) {
      return { ok: false, message: `指南 id 重复：${id}` };
    }
    if (!text) {
      return {
        ok: false,
        message: `第 ${index + 1} 条指南写法不能为空或超过 ${WRITING_STYLE_GUIDE_TEXT_MAX_LENGTH} 字`,
      };
    }
    if (!isWritingStyleGuideScope(scopeRaw)) {
      return { ok: false, message: `第 ${index + 1} 条指南适用范围无效` };
    }
    const sceneType =
      typeof entryRow.sceneType === 'string' && isWritingStyleSampleSceneType(entryRow.sceneType)
        ? entryRow.sceneType
        : undefined;
    const pov = singleLine(entryRow.pov, WRITING_STYLE_GUIDE_POV_MAX_LENGTH);
    const characterId = singleLine(entryRow.characterId, WRITING_STYLE_GUIDE_ID_MAX_LENGTH);
    const characterName = singleLine(
      entryRow.characterName,
      WRITING_STYLE_GUIDE_CHARACTER_NAME_MAX_LENGTH
    );
    if (scopeRaw === 'scene' && !sceneType) {
      return { ok: false, message: `第 ${index + 1} 条指南缺少有效场景类型` };
    }
    if (scopeRaw === 'pov' && !pov) {
      return { ok: false, message: `第 ${index + 1} 条指南缺少叙述视角` };
    }
    if (scopeRaw === 'character' && !characterId && !characterName) {
      return { ok: false, message: `第 ${index + 1} 条指南缺少绑定角色` };
    }
    const source = entryRow.source === 'extracted' ? 'extracted' : 'manual';
    const evidence = sanitizeEvidence(entryRow.evidence);
    const additionalEvidence = sanitizeAdditionalEvidence(entryRow.additionalEvidence);
    if (source === 'extracted' && !evidence) {
      return { ok: false, message: `第 ${index + 1} 条提取指南缺少可核实的来源证据` };
    }
    const exception = singleLine(entryRow.exception, WRITING_STYLE_GUIDE_EXCEPTION_MAX_LENGTH);
    const createdAt = trimmed(entryRow.createdAt, 80) ?? new Date().toISOString();
    const updatedAt = trimmed(entryRow.updatedAt, 80) ?? createdAt;
    seenIds.add(id);
    entries.push({
      id,
      text,
      ...normalizeScopeFields({ scope: scopeRaw, sceneType, pov, characterId, characterName }),
      ...(exception ? { exception } : {}),
      source,
      ...(evidence ? { evidence } : {}),
      ...(additionalEvidence.length ? { additionalEvidence } : {}),
      createdAt,
      updatedAt,
    });
  }
  return { ok: true, baseVersion, entries };
}

/**
 * 所有产出正文或章节大纲的生成任务都消费文风指南；工具、审查、抽取类任务不注入。
 * 复用了文风样本的写作任务集合，再补上大纲与定点修复/审校修复。
 */
export function isWritingStyleGuideInjectionTemplateKey(templateKey: string): boolean {
  const key = templateKey.trim();
  if (isWritingStyleInjectionTemplateKey(key)) {
    return true;
  }
  return (
    key === 'write.chapter.outline' ||
    key === 'next_chapter_discussion' ||
    key === 'chapter.optimize.workbench-fix-span' ||
    key === 'chapter.optimize.ai-review-fix'
  );
}

const SCOPE_LABELS: Record<WritingStyleGuideScope, string> = {
  book: '全书',
  scene: '场景',
  pov: '视角',
  character: '角色',
};

function formatScopeLabel(entry: WritingStyleGuideEntry): string {
  if (entry.scope === 'character') {
    return `角色：${entry.characterName || entry.characterId || '未命名'}`;
  }
  if (entry.scope === 'scene') {
    return `场景：${entry.sceneType ? formatWritingStyleSampleSceneType(entry.sceneType) : '未标注'}`;
  }
  if (entry.scope === 'pov') {
    return `视角：${entry.pov || '未标注'}`;
  }
  return SCOPE_LABELS[entry.scope];
}

/**
 * 作者已确认的条目对所有写作任务无条件生效：scope 仅作为展示标签，
 * 不再按场景 / 视角 / 出场角色筛除。
 */
export function selectWritingStyleGuideEntriesForTask(input: {
  guide: ProjectWritingStyleGuide | undefined;
  templateKey: string;
}): WritingStyleGuideEntry[] {
  if (!isWritingStyleGuideInjectionTemplateKey(input.templateKey)) {
    return [];
  }
  return (input.guide?.entries ?? []).slice(0, WRITING_STYLE_GUIDE_BLOCK_MAX_ENTRIES);
}

export function buildWritingStyleGuidePromptBlockWithSelection(input: {
  guide: ProjectWritingStyleGuide;
  entries: WritingStyleGuideEntry[];
}): { block: string; includedEntries: WritingStyleGuideEntry[] } | undefined {
  if (!input.entries.length) {
    return undefined;
  }
  const headerLines: string[] = [
    `【项目文风指南 v${input.guide.version}】`,
    '以下为作者确认的本书写法，只用于表达方式与语感；不得把来源章节的人物、情节或具体意象当作当前章事实。',
  ];
  const includedEntries: WritingStyleGuideEntry[] = [];
  const lines: string[] = [...headerLines];
  for (const entry of input.entries) {
    const exception = entry.exception ? `（例外：${entry.exception}）` : '';
    lines.push(`- [${formatScopeLabel(entry)}] ${entry.text}${exception}`);
    includedEntries.push(entry);
  }
  if (!includedEntries.length) {
    return undefined;
  }
  return { block: lines.join('\n'), includedEntries };
}

export function buildWritingStyleGuidePromptBlock(input: {
  guide: ProjectWritingStyleGuide;
  entries: WritingStyleGuideEntry[];
}): string | undefined {
  return buildWritingStyleGuidePromptBlockWithSelection(input)?.block;
}

export function resolveWritingStyleGuideBlock(input: {
  guide: ProjectWritingStyleGuide | undefined;
  templateKey: string;
}): string | undefined {
  if (!input.guide) {
    return undefined;
  }
  return buildWritingStyleGuidePromptBlock({
    guide: input.guide,
    entries: selectWritingStyleGuideEntriesForTask(input),
  });
}
