import type { ChapterStructuredInfoPersisted } from './persisted-workspace.types';

interface WorkbenchChapterBasis {
  chapterNo: number;
  title?: string;
  content?: string;
  summary?: string;
  isLocked?: boolean;
  chapterHistoryId?: string | null;
  savedVersions?: unknown;
  structuredInfo?: unknown;
}

type WorkbenchDrafts = Record<number, ChapterStructuredInfoPersisted>;
type ChapterWithStructuredInfo = WorkbenchChapterBasis & {
  structuredInfo?: ChapterStructuredInfoPersisted;
};

/** Old workbench parsing used to create a placeholder chapter before any formal save. */
export function isLegacyWorkbenchChapter(chapter: WorkbenchChapterBasis): boolean {
  const info = chapter.structuredInfo;
  const hasHistory =
    Boolean(chapter.chapterHistoryId) ||
    (chapter.savedVersions != null &&
      (!Array.isArray(chapter.savedVersions) || chapter.savedVersions.length > 0));
  const title = chapter.title?.trim();
  return (
    !chapter.content?.trim() &&
    !chapter.summary?.trim() &&
    !chapter.isLocked &&
    !hasHistory &&
    (!title || title === `第${chapter.chapterNo}章`) &&
    !!info &&
    typeof info === 'object' &&
    'parseSource' in info &&
    info.parseSource === 'workbench'
  );
}

export function projectWorkbenchKnowledge<T extends ChapterWithStructuredInfo>(knowledge: {
  chapters: T[];
  workbenchStructuredByChapter?: WorkbenchDrafts;
}): { chapters: T[]; workbenchStructuredByChapter: WorkbenchDrafts } {
  const workbenchStructuredByChapter = { ...knowledge.workbenchStructuredByChapter };
  const chapters = knowledge.chapters.filter((chapter) => {
    if (!isLegacyWorkbenchChapter(chapter) || !chapter.structuredInfo) return true;
    workbenchStructuredByChapter[chapter.chapterNo] ??= chapter.structuredInfo;
    return false;
  });
  return { chapters, workbenchStructuredByChapter };
}

export function findWorkbenchDraft(
  chapters: ChapterWithStructuredInfo[],
  drafts: WorkbenchDrafts | undefined,
  chapterNo: number
): ChapterStructuredInfoPersisted | undefined {
  return (
    drafts?.[chapterNo] ??
    chapters.find((chapter) => chapter.chapterNo === chapterNo && isLegacyWorkbenchChapter(chapter))
      ?.structuredInfo
  );
}
