/** Fixed chapter summary template for continuity injection + memory embedding. */

export const CHAPTER_SUMMARY_LABEL_PLOT = '情节';
export const CHAPTER_SUMMARY_LABEL_CHARACTERS = '人物';
export const CHAPTER_SUMMARY_LABEL_OPEN_THREADS = '未收线';

/** Per-field hard limits; labels and newlines are not counted. */
export const CHAPTER_SUMMARY_FIELD_LIMITS = {
  plot: 200,
  characters: 180,
  openThreads: 240,
} as const;

export type ChapterSummaryField = keyof typeof CHAPTER_SUMMARY_FIELD_LIMITS;

/** Max excerpt length used inside the fallback `情节` field. */
export const CHAPTER_SUMMARY_FALLBACK_PLOT_MAX_CHARS = 120;

export const CHAPTER_SUMMARY_PENDING_PLACEHOLDER = '待补全';

export type ChapterSummaryFields = {
  plot: string;
  characters: string;
  openThreads: string;
};

function compactLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function formatChapterSummaryTemplate(fields: ChapterSummaryFields): string {
  return [
    `${CHAPTER_SUMMARY_LABEL_PLOT}：${compactLine(fields.plot)}`,
    `${CHAPTER_SUMMARY_LABEL_CHARACTERS}：${compactLine(fields.characters)}`,
    `${CHAPTER_SUMMARY_LABEL_OPEN_THREADS}：${compactLine(fields.openThreads)}`,
  ].join('\n');
}

function extractLabeledValue(raw: string, label: string): string | null {
  // 标签必须位于行首，避免字段正文里的「人物：」等标签串到别的栏。
  const pattern = new RegExp(`^${label}[：:][ \\t]*([^\\n\\r]+)`, 'mu');
  const match = raw.match(pattern);
  if (!match) {
    return null;
  }
  const value = compactLine(match[1] ?? '');
  return value || null;
}

/**
 * Parse free model output into the fixed three fields.
 * Returns null when any required label/value is missing.
 */
export function parseChapterSummaryTemplate(raw: string): ChapterSummaryFields | null {
  const text = String(raw ?? '').trim();
  if (!text) {
    return null;
  }

  const plot = extractLabeledValue(text, CHAPTER_SUMMARY_LABEL_PLOT);
  const characters = extractLabeledValue(text, CHAPTER_SUMMARY_LABEL_CHARACTERS);
  const openThreads = extractLabeledValue(text, CHAPTER_SUMMARY_LABEL_OPEN_THREADS);

  if (!plot || !characters || !openThreads) {
    return null;
  }

  return { plot, characters, openThreads };
}

/** 校验三栏格式与各自长度；超长字段单独列出，供调用方做一次定向精简。 */
export function validateChapterSummaryTemplate(raw: string): {
  fields: ChapterSummaryFields | null;
  overLimit: ChapterSummaryField[];
  valid: boolean;
} {
  const fields = parseChapterSummaryTemplate(raw);
  if (!fields) {
    return { fields: null, overLimit: [], valid: false };
  }
  const overLimit = (Object.keys(CHAPTER_SUMMARY_FIELD_LIMITS) as ChapterSummaryField[]).filter(
    (field) => fields[field].length > CHAPTER_SUMMARY_FIELD_LIMITS[field]
  );
  return { fields, overLimit, valid: overLimit.length === 0 };
}

/** Normalize model (or legacy) summary text into the fixed template. */
export function normalizeChapterSummary(raw: string): string | null {
  const { fields, valid } = validateChapterSummaryTemplate(raw);
  return valid && fields ? formatChapterSummaryTemplate(fields) : null;
}

/**
 * Rule-based fallback that keeps the same shape as LLM summaries.
 * Plot uses a short content excerpt; other fields mark pending semantic fill.
 */
export function buildFallbackChapterSummary(content: string): string {
  const compact = compactLine(content);
  if (!compact) {
    return formatChapterSummaryTemplate({
      plot: '暂无摘要（章节内容为空）',
      characters: CHAPTER_SUMMARY_PENDING_PLACEHOLDER,
      openThreads: CHAPTER_SUMMARY_PENDING_PLACEHOLDER,
    });
  }

  const plot =
    compact.length > CHAPTER_SUMMARY_FALLBACK_PLOT_MAX_CHARS
      ? `${compact.slice(0, CHAPTER_SUMMARY_FALLBACK_PLOT_MAX_CHARS)}...`
      : compact;

  return formatChapterSummaryTemplate({
    plot,
    characters: CHAPTER_SUMMARY_PENDING_PLACEHOLDER,
    openThreads: CHAPTER_SUMMARY_PENDING_PLACEHOLDER,
  });
}

/** Prompt fragment shared by the orchestrator utility call. */
export function buildChapterSummaryPromptRules(): string[] {
  return [
    '你是一位小说编辑，请为以下章节正文生成中文语义摘要。',
    '必须严格按以下三行模板输出（不得增减行、不得改标签、不得加标题/编号/Markdown）：',
    `${CHAPTER_SUMMARY_LABEL_PLOT}：……`,
    `${CHAPTER_SUMMARY_LABEL_CHARACTERS}：……`,
    `${CHAPTER_SUMMARY_LABEL_OPEN_THREADS}：……`,
    '字段要求（长度只按字段内容计算，标签和换行不计）：',
    `1. 情节：不超过 ${CHAPTER_SUMMARY_FIELD_LIMITS.plot} 字，1–2句，含主要冲突与结果`,
    `2. 人物：不超过 ${CHAPTER_SUMMARY_FIELD_LIMITS.characters} 字，角色名（状态/着装）；多名用分号分隔；无则写「无」`,
    `3. 未收线：不超过 ${CHAPTER_SUMMARY_FIELD_LIMITS.openThreads} 字，只记录本章新埋下或有实质进展、仍待后续解释或兑现的线索；无则写「无」`,
    '4. 未收线每条写清具体对象、本章新增事实，且新增事实可从正文核对；保留条件与否定关系，不补写正文未证实的结论',
    '5. 排除日常衣着、位置、时间衔接，没有新增事实的旧线索复述，以及无明确后续影响的计划',
    '6. 引用正文里的「人物：」等字样不算新标签；空行不能读入下一栏',
    '7. 只输出上述三行，不要其他说明',
  ];
}
