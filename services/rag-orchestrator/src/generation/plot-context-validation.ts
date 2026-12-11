/** Mirror the API's completeness checks; boundary anchors are interpreted by its parser. */
export function isCompletePlotContext(raw: string, expected: number): boolean {
  if (!Number.isInteger(expected) || expected < 1) return false;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return false;
  try {
    const value: unknown = JSON.parse(raw.slice(start, end + 1));
    if (
      !value ||
      typeof value !== 'object' ||
      !('chapterSynopsis' in value) ||
      typeof value.chapterSynopsis !== 'string' ||
      !value.chapterSynopsis.trim() ||
      !('segments' in value) ||
      !Array.isArray(value.segments) ||
      value.segments.length !== expected
    )
      return false;
    const seen = new Set<number>();
    for (const segment of value.segments) {
      if (!segment || typeof segment !== 'object') return false;
      const { segmentIndex, plotChecklist } = segment;
      if (
        !Number.isInteger(segmentIndex) ||
        segmentIndex < 1 ||
        segmentIndex > expected ||
        seen.has(segmentIndex) ||
        !Array.isArray(plotChecklist) ||
        !plotChecklist.length ||
        !plotChecklist.every((line: unknown) => typeof line === 'string' && line.trim())
      )
        return false;
      seen.add(segmentIndex);
    }
    return seen.size === expected;
  } catch {
    return false;
  }
}
