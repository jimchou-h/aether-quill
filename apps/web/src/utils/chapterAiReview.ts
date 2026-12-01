export interface AiReviewFindingRange {
  startOffset: number;
  endOffset: number;
  quote: string;
}

/** 迟到或跨稿结果不得当作当前稿的验收结果。 */
export function isAiReviewResultCurrent(input: {
  requestDraft: string;
  currentDraft: string;
  requestChapterNo: number;
  currentChapterNo: number | undefined;
}): boolean {
  return (
    input.requestDraft === input.currentDraft && input.requestChapterNo === input.currentChapterNo
  );
}

/** 偏移与原文仍一致时才允许把清单项当作可执行定位。 */
export function isAiReviewFindingLocatable(
  finding: AiReviewFindingRange,
  draftText: string
): boolean {
  if (finding.startOffset < 0 || finding.endOffset <= finding.startOffset) {
    return false;
  }
  if (finding.endOffset > draftText.length) {
    return false;
  }
  return draftText.slice(finding.startOffset, finding.endOffset) === finding.quote;
}

/** 只有当前稿仍等于本轮修复结果时才允许撤销，避免覆盖之后的手改或重生成。 */
export function canUndoAiReviewFix(input: {
  fixAfterText: string | null | undefined;
  currentDraft: string;
}): boolean {
  return typeof input.fixAfterText === 'string' && input.fixAfterText === input.currentDraft;
}
