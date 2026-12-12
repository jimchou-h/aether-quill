export function extractPlotSegmentSources(prompt: string, expected: number): string[] | null {
  const outer = prompt.match(
    /<chapter-original-with-segments>\n([\s\S]*?)\n<\/chapter-original-with-segments>/g
  );
  if (!outer || outer.length !== 1) return null;
  const body = outer[0]!.slice(
    '<chapter-original-with-segments>\n'.length,
    -'\n</chapter-original-with-segments>'.length
  );
  const parts = [
    ...body.matchAll(/<segment index="(\d+)" paragraphs="\d+-\d+">\n([\s\S]*?)\n<\/segment>/g),
  ];
  if (parts.length !== expected || parts.map((m) => m[0]).join('\n') !== body) return null;
  if (
    parts.some(
      (m, i) =>
        Number(m[1]) !== i + 1 || m[2]!.includes('<segment ') || m[2]!.includes('</segment>')
    )
  )
    return null;
  return parts.map((m) => m[2]!);
}

/** Mirror the API's completeness checks; boundary anchors are interpreted by its parser. */
export function isCompletePlotContext(
  raw: string,
  expected: number,
  sources?: string[] | null
): boolean {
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
    if (!sources || sources.length !== expected) return false;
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
      if (Array.isArray(segment.continuityBoundaries)) {
        for (const boundary of segment.continuityBoundaries) {
          if (!boundary || typeof boundary !== 'object') continue;
          const anchor = typeof boundary.anchor === 'string' ? boundary.anchor.trim() : '';
          if (
            !['time-jump', 'scene-change', 'flashback', 'return'].includes(String(boundary.kind)) ||
            !anchor ||
            anchor.length > 80
          )
            continue;
          const source = sources[segmentIndex - 1]!;
          const first = source.indexOf(anchor);
          if (first < 0 || source.indexOf(anchor, first + anchor.length) >= 0) return false;
        }
      }
      seen.add(segmentIndex);
    }
    return seen.size === expected;
  } catch {
    return false;
  }
}
