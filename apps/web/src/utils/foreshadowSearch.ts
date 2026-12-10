import { parseChapterSummaryForm } from './chapterSummaryForm';

export function findOpenThreads(summary: string | undefined, query: string): string {
  const text = parseChapterSummaryForm(summary ?? '').openThreads;
  const term = query.trim().toLowerCase();
  return term && text.toLowerCase().includes(term) ? text : '';
}
