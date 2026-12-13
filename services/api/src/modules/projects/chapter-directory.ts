import { createHash } from 'node:crypto';

export interface ChapterDirectoryEntry {
  chapterId?: string;
  chapterNo: number;
}

export interface ChapterDirectoryVersionedEntry extends ChapterDirectoryEntry {
  chapterId: string;
  updatedAt: string;
}

export function legacyChapterId(projectId: string, chapterNo: number): string {
  return `legacy-${createHash('sha256')
    .update(JSON.stringify([projectId, chapterNo]))
    .digest('hex')}`;
}

export function identifyChapter(projectId: string, chapter: ChapterDirectoryEntry): string {
  return chapter.chapterId || legacyChapterId(projectId, chapter.chapterNo);
}

export function getChapterDirectoryVersion(projectId: string, chapters: ChapterDirectoryEntry[]) {
  const orderedEntries = [...chapters]
    .sort((left, right) => left.chapterNo - right.chapterNo)
    .map((chapter) => [identifyChapter(projectId, chapter), chapter.chapterNo]);
  return createHash('sha256').update(JSON.stringify(orderedEntries)).digest('hex');
}
