/**
 * 正文生成时的讨论来源复核：只使用作者在讨论中采纳、且当前仍可核实的前文依据。
 * 指纹或大纲相关性失效的来源被剔除，不把过期摘要当成已写事实。
 */

import {
  findStaleSummaryChapterNos,
  verifyDiscussionEvidenceRefs,
  type DiscussionChapterInput,
  type DiscussionEvidenceRef,
} from '@aether-quill/config';

export interface DiscussionSourceRef extends DiscussionEvidenceRef {}

export interface DiscussionSourceResolution {
  blockText: string;
  chapterNos: number[];
  /** 采纳依据所在章正文已变、摘要未重算：这些章的摘要不能再当已写事实注入。 */
  staleChapterNos: number[];
  meta: {
    discussion_sources_requested: number;
    discussion_sources_verified: number;
    discussion_sources_dropped: number;
    discussion_sources_changed: boolean;
    discussion_source_chapter_nos: number[];
  };
}

export function resolveDiscussionSourceEvidence(input: {
  refs: DiscussionSourceRef[];
  chapters: DiscussionChapterInput[];
  targetChapterNo: number;
  outlineText: string;
  maxChapters?: number;
  maxChars?: number;
}): DiscussionSourceResolution {
  const refs = Array.isArray(input.refs) ? input.refs : [];
  const verified = verifyDiscussionEvidenceRefs({
    refs,
    chapters: input.chapters,
    targetChapterNo: input.targetChapterNo,
    outlineText: input.outlineText,
    maxChapters: input.maxChapters ?? 3,
    maxChars: input.maxChars ?? 3000,
  });
  const chapterNos = verified.chapters.map((chapter) => chapter.chapterNo);
  return {
    blockText: verified.blockText,
    chapterNos,
    staleChapterNos: findStaleSummaryChapterNos(refs, input.chapters),
    meta: {
      discussion_sources_requested: refs.length,
      discussion_sources_verified: chapterNos.length,
      discussion_sources_dropped: refs.length - chapterNos.length,
      discussion_sources_changed: refs.length > chapterNos.length,
      discussion_source_chapter_nos: chapterNos,
    },
  };
}
