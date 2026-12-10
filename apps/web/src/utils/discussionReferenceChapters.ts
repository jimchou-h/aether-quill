import type { DiscussionReferenceChapterReportItem } from '../services/api';

const SUMMARY_STATUS_LABELS = {
  included: '摘要已带入',
  partial: '摘要节选',
  missing: '暂无摘要',
  stale: '摘要待更新',
  budget: '摘要超出预算',
} as const;

function isSummaryStatus(value: unknown): value is keyof typeof SUMMARY_STATUS_LABELS {
  return typeof value === 'string' && Object.hasOwn(SUMMARY_STATUS_LABELS, value);
}

export function normalizeReferenceChapterNos(value: unknown): number[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return [...new Set(value.filter(isChapterNo))];
}

function isChapterNo(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function normalizeReferenceChapterReport(
  value: unknown
): DiscussionReferenceChapterReportItem[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const report: DiscussionReferenceChapterReportItem[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const { chapterNo, title, status, reason, chars, summaryStatus } = raw as Record<
      string,
      unknown
    >;
    if (
      !isChapterNo(chapterNo) ||
      (status !== 'included' && status !== 'partial' && status !== 'excluded')
    ) {
      continue;
    }
    report.push({
      chapterNo,
      status,
      ...(typeof title === 'string' ? { title } : {}),
      ...(reason === 'budget' || reason === 'unavailable' || reason === 'excerpt'
        ? { reason }
        : {}),
      ...(isSummaryStatus(summaryStatus) ? { summaryStatus } : {}),
      ...(typeof chars === 'number' && Number.isSafeInteger(chars) && chars >= 0 ? { chars } : {}),
    });
  }
  return report;
}

export function formatReferenceChapterReport(
  report: readonly DiscussionReferenceChapterReportItem[] | undefined
): string {
  if (!report) {
    return '暂无结果';
  }
  if (report.length === 0) {
    return '未带入参考章节';
  }
  return report
    .map(({ chapterNo, status, reason, summaryStatus }) => {
      const label =
        reason === 'excerpt'
          ? '正文摘录'
          : status === 'included'
            ? '完整带入'
            : status === 'partial'
              ? '节选'
              : reason === 'budget'
                ? '未带入，超出预算'
                : '未带入，不可用';
      const summary = summaryStatus ? `，${SUMMARY_STATUS_LABELS[summaryStatus]}` : '';
      return `第 ${chapterNo} 章（${label}${summary}）`;
    })
    .join('、');
}
