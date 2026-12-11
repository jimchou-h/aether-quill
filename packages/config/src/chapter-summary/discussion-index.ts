/**
 * 下一章讨论用的章节摘要派生索引。
 *
 * 索引只从既有三行摘要派生，与整章摘要向量索引隔离：
 * - 「未收线」→ 伏笔条目（open_thread）
 * - 「人物」→ 人物条目（character）
 * 每个条目携带来源章号与摘要指纹，消费方必须复核指纹后才能当成已写事实。
 */

import { createHash } from 'node:crypto';
import {
  CHAPTER_SUMMARY_LABEL_CHARACTERS,
  CHAPTER_SUMMARY_LABEL_OPEN_THREADS,
  CHAPTER_SUMMARY_PENDING_PLACEHOLDER,
  parseChapterSummaryTemplate,
} from './index';

export type DiscussionIndexKind = 'open_thread' | 'character';

export interface ChapterSummaryIndexEntry {
  projectId: string;
  chapterNo: number;
  kind: DiscussionIndexKind;
  field: 'openThreads' | 'characters';
  text: string;
  /** 人物条目的名称，伏笔条目为 undefined */
  name?: string;
  summaryFingerprint: string;
}

export interface DiscussionChapterInput {
  chapterNo: number;
  title?: string;
  summary: string;
  content?: string;
  summaryUpdatedAt?: Date | string;
  /** 保存摘要时记录的正文版本；有值时优先用它判断摘要是否基于当前正文。 */
  summaryContentVersion?: string;
  summarySource?: string;
  /** 正文版本：摘要未变但正文已改时，旧依据同样失效 */
  contentHash?: string;
  updatedAt?: Date | string;
}

/** 同一时刻在不同存储层可能是 Date 或 ISO 字符串，统一成可比较的版本。 */
export function discussionContentVersion(chapter: {
  contentHash?: string;
  updatedAt?: Date | string;
}): string | undefined {
  if (chapter.contentHash) {
    return chapter.contentHash;
  }
  if (!chapter.updatedAt) {
    return undefined;
  }
  const date = chapter.updatedAt instanceof Date ? chapter.updatedAt : new Date(chapter.updatedAt);
  return Number.isFinite(date.getTime()) ? date.toISOString() : String(chapter.updatedAt);
}

export interface DiscussionEvidenceRef {
  chapterNo: number;
  field: 'openThreads' | 'characters';
  kind: DiscussionIndexKind;
  fingerprint: string;
  hits: string[];
  /** 生成引用时的章节正文版本；刷新后与当前章节不一致即失效。 */
  contentVersion?: string;
  /** 分条向量命中：复核时仍校验指纹与正文版本，但要求大纲未被改动。 */
  semantic?: boolean;
  /** 采纳时的大纲指纹；语义引用仅在该大纲版本下有效。 */
  outlineDigest?: string;
}

const SKIP_TOKENS = new Set(['无', '待补全', '暂无', '暂无摘要', '无。', '待补全。']);

/** 分条向量命中的最低余弦相似度；低于此值的命中视为噪声。 */
export const DISCUSSION_SEMANTIC_MIN_SCORE = 0.2;

/** 分条索引在共享 Qdrant 集合中的 doc_type；普通知识库检索必须排除。 */
export const DISCUSSION_SUMMARY_ENTRY_DOC_TYPE = 'discussion_summary_entry';

/** 摘要内容指纹：与来源摘要文本一一对应，摘要被人工纠正后旧引用立即失效。 */
export function chapterSummaryFingerprint(summary: string): string {
  return createHash('sha256')
    .update(String(summary ?? '').trim())
    .digest('hex')
    .slice(0, 16);
}

/**
 * 大纲版本指纹：忽略标点与空白差异。
 * 仅改句号/感叹号不应让仍相关的事实依据失效；剧情走向变化会改变指纹。
 */
export function chapterOutlineFingerprint(outline: string): string {
  const normalized = String(outline ?? '')
    .toLowerCase()
    .replace(/[\s，。！？；：、,.!?;:…—–－_《》「」“”"'()（）【】]/gu, '');
  // 同步实现一份到 web，避免浏览器为同步输入引入异步 crypto。
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function splitField(value: string): string[] {
  const parts = value
    .split(/[；;]/u)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter((part) => part.length >= 2 && !SKIP_TOKENS.has(part.replace(/[。，,]$/u, '')));
  return parts.length > 0 ? parts : [];
}

function characterName(text: string): string | undefined {
  const match = text.match(/^([^\s（(：:，,]{2,12})/u);
  return match?.[1];
}

/** 从三行摘要派生伏笔/人物索引条目；粒度不足时保留整字段条目。 */
export function deriveChapterSummaryIndexEntries(input: {
  projectId: string;
  chapterNo: number;
  summary: string;
}): ChapterSummaryIndexEntry[] {
  const fields = parseChapterSummaryTemplate(input.summary);
  if (!fields) {
    return [];
  }
  const fingerprint = chapterSummaryFingerprint(input.summary);
  const entries: ChapterSummaryIndexEntry[] = [];

  for (const [field, kind, raw] of [
    ['openThreads', 'open_thread', fields.openThreads],
    ['characters', 'character', fields.characters],
  ] as const) {
    for (const text of splitField(raw)) {
      entries.push({
        projectId: input.projectId,
        chapterNo: input.chapterNo,
        kind,
        field,
        text,
        summaryFingerprint: fingerprint,
        ...(kind === 'character' && characterName(text) ? { name: characterName(text) } : {}),
      });
    }
  }
  return entries;
}

/** 中文 bigram + 连续字母数字，作为话题匹配的最小证据单元。 */
export function tokenizeDiscussionQuery(text: string): string[] {
  const normalized = String(text ?? '').toLowerCase();
  const tokens = new Set<string>();
  for (const run of normalized.match(/[a-z0-9]+/gu) ?? []) {
    if (run.length >= 2) {
      tokens.add(run);
    }
  }
  for (const run of normalized.match(/[\u4e00-\u9fff]+/gu) ?? []) {
    if (run.length === 1) {
      tokens.add(run);
    }
    for (let i = 0; i + 1 < run.length; i += 1) {
      tokens.add(run.slice(i, i + 2));
    }
    if (run.length > 2) {
      tokens.add(run);
    }
  }
  return [...tokens];
}

function scoreEntry(entry: ChapterSummaryIndexEntry, tokens: string[], queryText: string): number {
  const haystack = entry.text.toLowerCase();
  const name = entry.name?.toLowerCase() ?? '';
  let score = 0;
  let nonNameMatch = false;
  for (const token of tokens) {
    if (!haystack.includes(token)) {
      continue;
    }
    score += token.length >= 4 ? 2 : 1;
    if (!name.includes(token)) {
      nonNameMatch = true;
    }
  }
  // 仅人物名重合、与当轮动作/线索无关的旧章不作为证据。
  if (score === 0 || (name && !nonNameMatch)) {
    return 0;
  }
  if (name && queryText.toLowerCase().includes(name)) {
    score += 3;
  }
  return entry.kind === 'open_thread' ? score * 1.25 : score;
}

export interface DiscussionRecallHit {
  kind: DiscussionIndexKind;
  field: 'openThreads' | 'characters';
  text: string;
  name?: string;
  score: number;
  /** 由分条向量命中，复核时不再要求与大纲字面重合 */
  semantic?: boolean;
}

/**
 * 旧线索是否已无法用当前正文核实。摘要可能滞后于正文：正文只提到线索的部分词、
 * 或完全不含线索词（正文已被整体替换）时，都不能继续把它当成「已写事实」。
 */
export function isDiscussionHitRewrittenByContent(hitText: string, content: string): boolean {
  const tokens = tokenizeDiscussionQuery(hitText).filter((token) => token.length >= 2);
  if (tokens.length === 0) {
    return false;
  }
  const haystack = String(content ?? '').toLowerCase();
  const matched = tokens.filter((token) => haystack.includes(token)).length;
  return matched / tokens.length < 0.6;
}

export interface DiscussionRecallChapter {
  chapterNo: number;
  title: string;
  summary: string;
  plot: string;
  fingerprint: string;
  hits: DiscussionRecallHit[];
  score: number;
  contentVersion?: string;
  semantic?: boolean;
  outlineDigest?: string;
}

/** 分条向量检索返回的命中；指纹不匹配时必须丢弃。 */
export interface DiscussionSemanticHit {
  chapterNo: number;
  kind: DiscussionIndexKind;
  field: 'openThreads' | 'characters';
  text: string;
  fingerprint: string;
  score: number;
}

export interface DiscussionRecallResult {
  chapters: DiscussionRecallChapter[];
  blockText: string;
  meta: {
    autoLimit: number;
    candidateCount: number;
    selectedCount: number;
    explicitChapterNos: number[];
    budgetTruncated: boolean;
    degraded: boolean;
    semanticCount: number;
  };
}

function shortText(value: string, maxChars: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 3))}...`;
}

function chapterPlot(summary: string): string {
  const fields = parseChapterSummaryTemplate(summary);
  return fields?.plot ?? shortText(summary, 160);
}

function buildBlockText(
  chapters: DiscussionRecallChapter[],
  maxChars: number
): {
  text: string;
  truncated: boolean;
} {
  const blocks: string[] = [];
  for (const chapter of chapters) {
    const hits = chapter.hits
      .map((hit) => `- ${hit.field === 'openThreads' ? '未收线' : '人物'}：${hit.text}`)
      .join('\n');
    blocks.push(
      [
        `【历史线索·第${chapter.chapterNo}章${chapter.title ? `·${chapter.title}` : ''}】`,
        hits,
        `情节：${chapter.plot}`,
        `来源：第${chapter.chapterNo}章当前摘要（指纹 ${chapter.fingerprint}）`,
      ].join('\n')
    );
  }
  const joined = blocks.join('\n\n');
  if (joined.length <= maxChars) {
    return { text: joined, truncated: false };
  }
  return { text: shortText(joined, maxChars), truncated: true };
}

/**
 * 按本轮话题召回目标章之前的旧章材料。
 * 显式章号不受自动上限约束（上限为 0 时仍可读），但仍受目标章与预算限制。
 */
export function recallDiscussionChapterEvidence(input: {
  projectId: string;
  chapters: DiscussionChapterInput[];
  targetChapterNo: number;
  queryText: string;
  selectedDirection?: string;
  autoMemoryCount: number;
  explicitChapterNos?: number[];
  maxChars?: number;
  /** 分条向量召回；只有指纹与当前摘要一致时才参与评分。 */
  semanticHits?: DiscussionSemanticHit[];
  /** 正文复核：摘要未同步正文时丢弃无法定位的线索，不把旧事实带入生成。 */
  verifyAgainstContent?: boolean;
}): DiscussionRecallResult {
  const maxChars = Math.max(200, input.maxChars ?? 4000);
  const autoLimit = Math.min(10, Math.max(0, Math.trunc(input.autoMemoryCount) || 0));
  const queryText = `${input.queryText ?? ''}\n${input.selectedDirection ?? ''}`.trim();
  const tokens = tokenizeDiscussionQuery(queryText);
  const explicit = new Set(
    (input.explicitChapterNos ?? [])
      .map((value) => Math.trunc(Number(value)))
      .filter((value) => Number.isFinite(value) && value > 0 && value < input.targetChapterNo)
  );
  const usable = input.chapters.filter(
    (chapter) =>
      chapter.chapterNo > 0 && chapter.chapterNo < input.targetChapterNo && chapter.summary?.trim()
  );

  const byChapter = new Map<number, DiscussionRecallChapter>();
  let totalSemanticHits = 0;
  for (const chapter of usable) {
    const fingerprint = chapterSummaryFingerprint(chapter.summary);
    const entries = deriveChapterSummaryIndexEntries({
      projectId: input.projectId,
      chapterNo: chapter.chapterNo,
      summary: chapter.summary,
    });
    const hits: DiscussionRecallHit[] = [];
    let semanticCount = 0;
    for (const entry of entries) {
      const semanticScore = (input.semanticHits ?? [])
        .filter(
          (hit) =>
            hit.chapterNo === chapter.chapterNo &&
            hit.fingerprint === fingerprint &&
            hit.kind === entry.kind &&
            hit.field === entry.field &&
            hit.text === entry.text &&
            Number.isFinite(hit.score) &&
            hit.score >= DISCUSSION_SEMANTIC_MIN_SCORE
        )
        .reduce((total, hit) => total + Math.max(0, Number(hit.score) || 0), 0);
      if (semanticScore > 0) {
        semanticCount += 1;
      }
      // 语义命中按 6 倍权重量化：描述性指代不依赖字面重合即可进入证据池。
      const score = scoreEntry(entry, tokens, queryText) + semanticScore * 6;
      if (score > 0) {
        hits.push({
          kind: entry.kind,
          field: entry.field,
          text: entry.text,
          ...(entry.name ? { name: entry.name } : {}),
          score,
          ...(semanticScore > 0 ? { semantic: true } : {}),
        });
      }
    }
    totalSemanticHits += semanticCount;
    // 作者按当前正文确认的摘要直接采信；其余摘要才逐条用正文复核字面定位。
    const confirmedForCurrent =
      Boolean(chapter.summaryContentVersion) &&
      chapter.summaryContentVersion === discussionContentVersion(chapter);
    const verifiedHits =
      input.verifyAgainstContent && chapter.content?.trim() && !confirmedForCurrent
        ? hits.filter((hit) => !isDiscussionHitRewrittenByContent(hit.text, chapter.content!))
        : hits;
    if (verifiedHits.length === 0 && !explicit.has(chapter.chapterNo)) {
      continue;
    }
    const finalHits = verifiedHits === hits ? hits : verifiedHits;
    finalHits.sort(
      (a, b) => b.score - a.score || (a.kind === b.kind ? 0 : a.kind === 'open_thread' ? -1 : 1)
    );
    byChapter.set(chapter.chapterNo, {
      chapterNo: chapter.chapterNo,
      title: chapter.title ?? '',
      summary: chapter.summary,
      plot: chapterPlot(chapter.summary),
      fingerprint,
      hits: finalHits,
      score: finalHits.reduce((total, hit) => total + hit.score, 0),
      ...(semanticCount > 0 ? { semantic: true } : {}),
      ...(discussionContentVersion(chapter)
        ? { contentVersion: discussionContentVersion(chapter) }
        : {}),
    });
  }

  const autoChapters = [...byChapter.values()]
    .filter((chapter) => !explicit.has(chapter.chapterNo))
    .sort((a, b) => b.score - a.score || b.chapterNo - a.chapterNo)
    .slice(0, autoLimit);
  const explicitChapters = [...explicit]
    .map((chapterNo) => byChapter.get(chapterNo))
    .filter((chapter): chapter is DiscussionRecallChapter => Boolean(chapter));
  const selected = [...explicitChapters, ...autoChapters].sort((a, b) => a.chapterNo - b.chapterNo);

  // 统一预算：按章裁剪，超预算时从最不相关的一章开始移除。
  while (selected.length > 0) {
    const { text, truncated } = buildBlockText(selected, maxChars);
    if (!truncated) {
      return {
        chapters: selected,
        blockText: text,
        meta: {
          autoLimit,
          candidateCount: byChapter.size,
          selectedCount: selected.length,
          explicitChapterNos: [...explicit].sort((a, b) => a - b),
          budgetTruncated: false,
          degraded: false,
          semanticCount: totalSemanticHits,
        },
      };
    }
    if (selected.length === 1) {
      return {
        chapters: selected,
        blockText: text,
        meta: {
          autoLimit,
          candidateCount: byChapter.size,
          selectedCount: 1,
          explicitChapterNos: [...explicit].sort((a, b) => a - b),
          budgetTruncated: true,
          degraded: false,
          semanticCount: totalSemanticHits,
        },
      };
    }
    const worst = selected.reduce((min, chapter) => (chapter.score < min.score ? chapter : min));
    selected.splice(selected.indexOf(worst), 1);
  }

  return {
    chapters: [],
    blockText: '',
    meta: {
      autoLimit,
      candidateCount: byChapter.size,
      selectedCount: 0,
      explicitChapterNos: [...explicit].sort((a, b) => a - b),
      budgetTruncated: false,
      degraded: false,
      semanticCount: totalSemanticHits,
    },
  };
}

/** 按统一预算渲染历史线索块（服务端去重后重新组块时复用）。 */
export function buildDiscussionEvidenceBlock(
  chapters: DiscussionRecallChapter[],
  maxChars: number
): { text: string; truncated: boolean } {
  return buildBlockText(chapters, maxChars);
}

/** 从召回结果生成可随大纲交接的、有界引用标识。 */
export function buildDiscussionEvidenceRefs(
  chapters: DiscussionRecallChapter[],
  limit = 12
): DiscussionEvidenceRef[] {
  const refs: DiscussionEvidenceRef[] = [];
  for (const chapter of chapters) {
    for (const hit of chapter.hits.slice(0, 3)) {
      refs.push({
        chapterNo: chapter.chapterNo,
        field: hit.field,
        kind: hit.kind,
        fingerprint: chapter.fingerprint,
        hits: [hit.name, hit.text].filter((value): value is string => Boolean(value)),
        ...(chapter.contentVersion ? { contentVersion: chapter.contentVersion } : {}),
        ...(hit.semantic || chapter.semantic ? { semantic: true } : {}),
        ...(chapter.outlineDigest ? { outlineDigest: chapter.outlineDigest } : {}),
      });
    }
  }
  return refs.slice(0, Math.max(0, limit));
}

/**
 * 正文在采纳依据后发生变化、摘要却未重新生成的章节。
 *
 * 这类章的摘要仍能通过指纹校验，但当前正文可能已被整章替换，
 * 摘要里的旧伏笔不能再当作「已写事实」注入正文或讨论 Prompt。
 */
export function findStaleSummaryChapterNos(
  refs: DiscussionEvidenceRef[],
  chapters: DiscussionChapterInput[]
): number[] {
  const byNo = new Map(chapters.map((chapter) => [Math.trunc(Number(chapter.chapterNo)), chapter]));
  const stale = new Set<number>();
  for (const ref of refs ?? []) {
    const chapterNo = Math.trunc(Number(ref?.chapterNo));
    const chapter = byNo.get(chapterNo);
    if (!chapter || !Number.isFinite(chapterNo) || chapterNo <= 0 || !ref.contentVersion) {
      continue;
    }
    const current = discussionContentVersion(chapter);
    if (!current || current === ref.contentVersion) {
      continue;
    }
    // 作者已按当前正文重新保存摘要（即使原样重存），引用失效但摘要本身已确认。
    if (chapter.summaryContentVersion && chapter.summaryContentVersion === current) {
      continue;
    }
    // 摘要已在正文更新后重新生成（指纹变化）时，当前摘要就是最新版本。
    if (ref.fingerprint === chapterSummaryFingerprint(chapter.summary)) {
      stale.add(chapterNo);
    }
  }
  return [...stale].sort((a, b) => a - b);
}

function toEpoch(value?: Date | string): number | null {
  if (!value) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.getTime() : null;
}

/**
 * 摘要是否早于正文：这类摘要没有基于当前正文重新生成/核对。
 * 优先比较摘要记录的正文版本与当前正文版本（标题修改等非正文写入不会误判）；
 * 旧数据没有记录版本时退回时间戳比较。作者重新保存摘要即视为已确认。
 */
export function chapterSummaryPredatesContent(chapter: DiscussionChapterInput): boolean {
  if (!chapter.summary?.trim()) {
    return false;
  }
  const recorded = chapter.summaryContentVersion?.trim();
  if (recorded) {
    const current = discussionContentVersion(chapter);
    return Boolean(current) && recorded !== current;
  }
  const summaryAt = toEpoch(chapter.summaryUpdatedAt);
  const contentAt = toEpoch(chapter.updatedAt);
  return summaryAt !== null && contentAt !== null && summaryAt < contentAt;
}

export function findSummaryPredatingContentChapterNos(
  chapters: DiscussionChapterInput[]
): number[] {
  return (chapters ?? [])
    .filter((chapter) => chapterSummaryPredatesContent(chapter))
    .map((chapter) => Math.trunc(Number(chapter.chapterNo)))
    .filter((chapterNo) => Number.isFinite(chapterNo) && chapterNo > 0)
    .sort((a, b) => a - b);
}

/** 引用复核：目标章之前、摘要指纹一致、命中文本仍存在于当前摘要才可用。 */
export function verifyDiscussionEvidenceRefs(input: {
  refs: DiscussionEvidenceRef[];
  chapters: DiscussionChapterInput[];
  targetChapterNo: number;
  outlineText: string;
  maxChapters?: number;
  maxChars?: number;
  /** 默认按大纲复核；统一复核入口只校验来源，大纲相关性由调用方决定。 */
  requireOutlineMatch?: boolean;
  /** 摘要未随正文更新时，用当前正文逐条复核命中。 */
  verifyAgainstContent?: boolean;
}): DiscussionRecallResult {
  const requireOutlineMatch = input.requireOutlineMatch !== false;
  const maxChars = Math.max(200, input.maxChars ?? 3000);
  const limit = Math.min(10, Math.max(0, Math.trunc(input.maxChapters ?? 3) || 0));
  const byNo = new Map(input.chapters.map((chapter) => [chapter.chapterNo, chapter]));
  const outline = input.outlineText.toLowerCase();
  const chapters: DiscussionRecallChapter[] = [];
  for (const ref of input.refs ?? []) {
    const chapterNo = Math.trunc(Number(ref.chapterNo));
    const chapter = byNo.get(chapterNo);
    if (!chapter || chapterNo >= input.targetChapterNo || !chapter.summary?.trim()) {
      continue;
    }
    const fingerprint = chapterSummaryFingerprint(chapter.summary);
    if (ref.fingerprint !== fingerprint) {
      continue;
    }
    const currentContentVersion = discussionContentVersion(chapter);
    // 作者已按当前正文重存摘要时，旧引用的正文版本不再使其失效。
    const confirmedForCurrent =
      Boolean(chapter.summaryContentVersion) &&
      chapter.summaryContentVersion === currentContentVersion;
    if (
      !confirmedForCurrent &&
      ref.contentVersion &&
      currentContentVersion &&
      ref.contentVersion !== currentContentVersion
    ) {
      continue;
    }
    let hits = (ref.hits ?? []).filter((hit) => chapter.summary.includes(hit));
    // 作者已按当前正文重存摘要时，摘要就是权威依据：意译命中不再拿正文逐字剔除。
    if (input.verifyAgainstContent && chapter.content?.trim() && !confirmedForCurrent) {
      hits = hits.filter((hit) => !isDiscussionHitRewrittenByContent(hit, chapter.content!));
    }
    if (hits.length === 0) {
      continue;
    }
    const outlineMatched = hits.some((hit) =>
      tokenizeDiscussionQuery(hit).some((token) => token.length >= 2 && outline.includes(token))
    );
    if (requireOutlineMatch) {
      if (ref.semantic) {
        if (
          !ref.outlineDigest ||
          ref.outlineDigest !== chapterOutlineFingerprint(input.outlineText)
        ) {
          continue;
        }
      } else if (!outlineMatched) {
        continue;
      }
    }
    const existing = chapters.find((item) => item.chapterNo === chapterNo);
    if (existing) {
      for (const hit of hits) {
        if (!existing.hits.some((item) => item.text === hit)) {
          existing.hits.push({ kind: ref.kind, field: ref.field, text: hit, score: 1 });
        }
      }
      continue;
    }
    if (chapters.length >= limit) {
      continue;
    }
    chapters.push({
      chapterNo,
      title: chapter.title ?? '',
      summary: chapter.summary,
      plot: chapterPlot(chapter.summary),
      fingerprint,
      hits: hits.map((hit) => ({
        kind: ref.kind,
        field: ref.field,
        text: hit,
        score: 1,
        ...(ref.semantic ? { semantic: true } : {}),
      })),
      score: hits.length,
      ...(currentContentVersion ? { contentVersion: currentContentVersion } : {}),
      ...(ref.semantic ? { semantic: true } : {}),
      ...(ref.outlineDigest ? { outlineDigest: ref.outlineDigest } : {}),
    });
  }
  chapters.sort((a, b) => a.chapterNo - b.chapterNo);
  const { text, truncated } = buildBlockText(chapters, maxChars);
  return {
    chapters,
    blockText: text,
    meta: {
      autoLimit: limit,
      candidateCount: input.refs?.length ?? 0,
      selectedCount: chapters.length,
      explicitChapterNos: [],
      budgetTruncated: truncated,
      degraded: chapters.length === 0,
      semanticCount: 0,
    },
  };
}

export const DISCUSSION_INDEX_LABELS = {
  openThread: CHAPTER_SUMMARY_LABEL_OPEN_THREADS,
  character: CHAPTER_SUMMARY_LABEL_CHARACTERS,
  pending: CHAPTER_SUMMARY_PENDING_PLACEHOLDER,
} as const;
