import { randomUUID } from 'node:crypto';

export type SavedChapterVersion = {
  id: string;
  title: string;
  content: string;
  source: string;
  createdAt: string;
};
type HistoryChapter = {
  chapterHistoryId?: string;
  savedVersions?: SavedChapterVersion[];
  title: string;
  content: string;
  updatedAt: Date;
};

/** Returns staged history without mutating the live chapter before persistence succeeds. */
export function captureChapterHistory(
  chapter: HistoryChapter,
  next: { title: string; content: string },
  source: string,
  now = new Date()
): Pick<HistoryChapter, 'chapterHistoryId' | 'savedVersions'> {
  if (chapter.title === next.title && chapter.content === next.content) {
    return { chapterHistoryId: chapter.chapterHistoryId, savedVersions: chapter.savedVersions };
  }
  const savedVersions = [...(chapter.savedVersions ?? [])];
  if (savedVersions.length === 0) {
    savedVersions.push({
      id: randomUUID(),
      title: chapter.title,
      content: chapter.content,
      source: 'existing',
      createdAt: chapter.updatedAt.toISOString(),
    });
  }
  savedVersions.push({ id: randomUUID(), ...next, source, createdAt: now.toISOString() });
  return { chapterHistoryId: chapter.chapterHistoryId ?? randomUUID(), savedVersions };
}
