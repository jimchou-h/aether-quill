export function resolveSegmentRewritePosition(
  templateKey: string,
  extra?: Record<string, unknown>
): { first: boolean; last: boolean } | undefined {
  if (
    !['chapter.optimize.draft', 'chapter.optimize.direct-draft'].includes(templateKey.trim()) ||
    extra?.task !== 'chapter.optimize.segment'
  )
    return undefined;
  const index = extra.segmentIndex;
  const total = extra.segmentTotal;
  if (
    typeof index !== 'number' ||
    typeof total !== 'number' ||
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(total) ||
    total <= 1 ||
    index < 0 ||
    index >= total
  )
    return undefined;
  return { first: index === 0, last: index === total - 1 };
}
