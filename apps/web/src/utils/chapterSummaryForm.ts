/** 章节摘要三行表单与来源版本指纹（与服务端 sha256 前 16 位一致）。 */

export interface ChapterSummaryForm {
  plot: string;
  characters: string;
  openThreads: string;
}

const LABEL_PLOT = '情节';
const LABEL_CHARACTERS = '人物';
const LABEL_OPEN_THREADS = '未收线';

export function parseChapterSummaryForm(raw: string): ChapterSummaryForm {
  // 标签必须在行首：情节正文里出现「人物：」时不能把人物栏改成那句话。
  const pick = (label: string) => {
    const match = String(raw ?? '').match(new RegExp(`^${label}[：:][ \\t]*([^\\n\\r]+)`, 'mu'));
    return (match?.[1] ?? '').replace(/\s+/g, ' ').trim();
  };
  return {
    plot: pick(LABEL_PLOT),
    characters: pick(LABEL_CHARACTERS),
    openThreads: pick(LABEL_OPEN_THREADS),
  };
}

export function formatChapterSummaryForm(form: ChapterSummaryForm): string {
  const compact = (value: string) =>
    String(value ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  return [
    `${LABEL_PLOT}：${compact(form.plot)}`,
    `${LABEL_CHARACTERS}：${compact(form.characters)}`,
    `${LABEL_OPEN_THREADS}：${compact(form.openThreads)}`,
  ].join('\n');
}

export function isValidChapterSummaryForm(form: ChapterSummaryForm): boolean {
  return Boolean(form.plot.trim() && form.characters.trim() && form.openThreads.trim());
}

export async function chapterSummaryVersion(summary: string): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    return undefined;
  }
  const digest = await subtle.digest(
    'SHA-256',
    new TextEncoder().encode(String(summary ?? '').trim())
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 16);
}
