export interface AiReviewFindingRange {
  startOffset: number;
  endOffset: number;
  quote: string;
}

export interface AiReviewKeepRecord {
  keepId: string;
  ruleId: string;
  ruleText: string;
  ruleSignature: string;
  quote: string;
  startOffset: number;
  endOffset: number;
}

export interface AiReviewAppliedRange {
  startOffset: number;
  endOffset: number;
  replacement: string;
}

/** 保留只在原句仍逐字落在映射位置时有效；句子或位置变化即失效。 */
export function isAiReviewKeepValid(keep: AiReviewKeepRecord, draftText: string): boolean {
  if (keep.startOffset < 0 || keep.endOffset <= keep.startOffset) {
    return false;
  }
  if (keep.endOffset > draftText.length) {
    return false;
  }
  return draftText.slice(keep.startOffset, keep.endOffset) === keep.quote;
}

/** 规则签名、原句和位置都一致才算同一处；单纯未勾选不构成保留。 */
export function isAiReviewFindingKept(
  finding: {
    ruleSignature: string;
    quote: string;
    startOffset: number;
    endOffset: number;
  },
  keeps: readonly AiReviewKeepRecord[]
): boolean {
  return keeps.some(
    (keep) =>
      keep.ruleSignature === finding.ruleSignature &&
      keep.quote === finding.quote &&
      keep.startOffset === finding.startOffset &&
      keep.endOffset === finding.endOffset
  );
}

/** 新清单按保留决定拆成可处理项与跳过项，重复句只跳过位置一致的那一处。 */
export function splitKeptAiReviewFindings<
  T extends { ruleSignature: string; quote: string; startOffset: number; endOffset: number },
>(findings: readonly T[], keeps: readonly AiReviewKeepRecord[]): { active: T[]; skipped: T[] } {
  const active: T[] = [];
  const skipped: T[] = [];
  for (const finding of findings) {
    if (isAiReviewFindingKept(finding, keeps)) {
      skipped.push(finding);
    } else {
      active.push(finding);
    }
  }
  return { active, skipped };
}

/** 修复或撤销后按前文长度差平移保留位置；与替换范围相交的保留直接失效。 */
export function shiftAiReviewKeeps(
  keeps: readonly AiReviewKeepRecord[],
  applied: readonly AiReviewAppliedRange[],
  direction: 1 | -1 = 1
): AiReviewKeepRecord[] {
  // 撤销时 keep 在修复后坐标，applied 在修复前坐标；先把替换窗口映射到修复后坐标再比较。
  const windows = [...applied]
    .sort((left, right) => left.startOffset - right.startOffset)
    .reduce<Array<{ startOffset: number; endOffset: number; delta: number }>>((list, item) => {
      const delta = item.replacement.length - (item.endOffset - item.startOffset);
      if (direction === 1) {
        list.push({ startOffset: item.startOffset, endOffset: item.endOffset, delta });
        return list;
      }
      const startOffset = item.startOffset + list.reduce((sum, prev) => sum + prev.delta, 0);
      list.push({ startOffset, endOffset: startOffset + item.replacement.length, delta });
      return list;
    }, []);

  const shifted: AiReviewKeepRecord[] = [];
  for (const keep of keeps) {
    let delta = 0;
    let overlaps = false;
    for (const item of windows) {
      if (item.startOffset < keep.endOffset && item.endOffset > keep.startOffset) {
        overlaps = true;
        break;
      }
      if (item.endOffset <= keep.startOffset) {
        delta += item.delta;
      }
    }
    if (overlaps) {
      continue;
    }
    const shift = delta * direction;
    shifted.push({
      ...keep,
      startOffset: keep.startOffset + shift,
      endOffset: keep.endOffset + shift,
    });
  }
  return shifted;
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

export type AiReviewRulesVersionState = 'current' | 'changed' | 'unknown';

/** 规则版本变化或无法确认时，本轮清单不得作为当前结果展示。 */
export function checkAiReviewRulesVersion(input: {
  resultVersion: string;
  currentVersion: string | null | undefined;
}): AiReviewRulesVersionState {
  if (!input.currentVersion) {
    return 'unknown';
  }
  return input.resultVersion === input.currentVersion ? 'current' : 'changed';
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
