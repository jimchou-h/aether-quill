export const CONTINUITY_STATE_OPEN = '<continuity-state>';
export const CONTINUITY_STATE_CLOSE = '</continuity-state>';

const ALLOWED_FIELDS = new Set([
  'presence',
  'location',
  'posture',
  'body',
  'clothing',
  'holder',
  'object_location',
  'object_state',
  'unfinished_action',
]);
const VOLATILE_FIELDS = new Set([
  'presence',
  'location',
  'posture',
  'clothing',
  'unfinished_action',
]);

export type ContinuityBoundaryKind = 'time-jump' | 'scene-change' | 'flashback' | 'return';
export interface ContinuityBoundary {
  kind: ContinuityBoundaryKind;
  anchor: string;
}
export interface ContinuityStateChange {
  subject: string;
  field: string;
  value: string;
  evidence: string;
  timeline?: string;
}
interface ContinuityStateEntry extends ContinuityStateChange {
  certainty: 'current' | 'last-known';
  sequence: number;
  timeline: string;
}
export interface ContinuityStateSnapshot {
  entries: Array<[string, ContinuityStateEntry]>;
  sequence: number;
  activeTimeline: string;
  returnTimelines: string[];
}
export type ContinuityTailValidation =
  | { status: 'valid-empty'; changes: [] }
  | { status: 'valid'; changes: ContinuityStateChange[] }
  | { status: 'invalid'; changes: [] };

export function validateContinuityStateTail(
  rawTail: string,
  acceptedProse: string,
  allowedTimelines: ReadonlySet<string>,
  defaultTimeline: string,
  requireTimeline = false
): ContinuityTailValidation {
  if (!rawTail.trim()) return { status: 'invalid', changes: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawTail.trim());
  } catch {
    return { status: 'invalid', changes: [] };
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !Array.isArray((parsed as { changes?: unknown }).changes)
  ) {
    return { status: 'invalid', changes: [] };
  }
  const rawChanges = (parsed as { changes: unknown[] }).changes;
  if (rawChanges.length === 0) return { status: 'valid-empty', changes: [] };
  if (rawChanges.length > 24) return { status: 'invalid', changes: [] };
  const changes: ContinuityStateChange[] = [];
  for (const raw of rawChanges) {
    if (!raw || typeof raw !== 'object') return { status: 'invalid', changes: [] };
    const item = raw as Record<string, unknown>;
    const subject = typeof item.subject === 'string' ? item.subject.trim() : '';
    const field = typeof item.field === 'string' ? item.field.trim() : '';
    const value = typeof item.value === 'string' ? item.value.trim() : '';
    const evidence = typeof item.evidence === 'string' ? item.evidence.trim() : '';
    const hasTimeline = typeof item.timeline === 'string' && item.timeline.trim().length > 0;
    const timeline = hasTimeline ? String(item.timeline).trim() : defaultTimeline;
    if (
      !subject ||
      !ALLOWED_FIELDS.has(field) ||
      !value ||
      !evidence ||
      evidence.length > 120 ||
      !acceptedProse.includes(evidence) ||
      !allowedTimelines.has(timeline)
    ) {
      return { status: 'invalid', changes: [] };
    }
    if (requireTimeline && !hasTimeline) return { status: 'invalid', changes: [] };
    changes.push({ subject, field, value, evidence, timeline });
  }
  return { status: 'valid', changes };
}

export class ContinuityStateStore {
  private readonly entries = new Map<string, ContinuityStateEntry>();
  private sequence = 0;
  private activeTimeline = 'main';
  private readonly returnTimelines: string[] = [];

  snapshot(): ContinuityStateSnapshot {
    return {
      entries: [...this.entries].map(([key, value]) => [key, { ...value }]),
      sequence: this.sequence,
      activeTimeline: this.activeTimeline,
      returnTimelines: [...this.returnTimelines],
    };
  }

  static restore(snapshot: ContinuityStateSnapshot): ContinuityStateStore {
    const state = new ContinuityStateStore();
    for (const [key, value] of snapshot.entries) state.entries.set(key, { ...value });
    state.sequence = snapshot.sequence;
    state.activeTimeline = snapshot.activeTimeline;
    state.returnTimelines.push(...snapshot.returnTimelines);
    return state;
  }

  clone(): ContinuityStateStore {
    const copy = new ContinuityStateStore();
    for (const [key, value] of this.entries) copy.entries.set(key, { ...value });
    copy.sequence = this.sequence;
    copy.activeTimeline = this.activeTimeline;
    copy.returnTimelines.push(...this.returnTimelines);
    return copy;
  }

  beginSegment(
    boundaries: ContinuityBoundary[],
    segmentIndex: number,
    uncertain = false
  ): {
    startTimeline: string;
    endTimeline: string;
    allowedTimelines: Set<string>;
    boundaryScopes: Array<ContinuityBoundary & { beforeTimeline: string; afterTimeline: string }>;
  } {
    const startTimeline = this.activeTimeline;
    const allowedTimelines = new Set<string>([this.activeTimeline]);
    const boundaryScopes: Array<
      ContinuityBoundary & { beforeTimeline: string; afterTimeline: string }
    > = [];
    if (uncertain) this.markLastKnown(this.activeTimeline, true);
    for (const [index, boundary] of boundaries.entries()) {
      const beforeTimeline = this.activeTimeline;
      if (boundary.kind === 'time-jump' || boundary.kind === 'scene-change') {
        const nextTimeline = `main:${segmentIndex}:${index + 1}`;
        this.cloneTimelineAsLastKnown(this.activeTimeline, nextTimeline);
        this.activeTimeline = nextTimeline;
      } else if (boundary.kind === 'flashback') {
        this.returnTimelines.push(this.activeTimeline);
        this.activeTimeline = `flashback:${segmentIndex}:${index + 1}`;
      } else {
        this.activeTimeline = this.returnTimelines.pop() ?? 'main';
      }
      allowedTimelines.add(this.activeTimeline);
      boundaryScopes.push({ ...boundary, beforeTimeline, afterTimeline: this.activeTimeline });
    }
    return {
      startTimeline,
      endTimeline: this.activeTimeline,
      allowedTimelines,
      boundaryScopes,
    };
  }

  apply(
    rawTail: string,
    acceptedProse: string,
    allowedTimelines: ReadonlySet<string>,
    defaultTimeline: string,
    requireTimeline = false
  ): { status: ContinuityTailValidation['status']; mergedCount: number } {
    const validation = validateContinuityStateTail(
      rawTail,
      acceptedProse,
      allowedTimelines,
      defaultTimeline,
      requireTimeline
    );
    if (validation.status === 'invalid') {
      for (const timeline of allowedTimelines) this.markLastKnown(timeline, false);
      return { status: validation.status, mergedCount: 0 };
    }
    for (const change of validation.changes) {
      const timeline = change.timeline ?? this.activeTimeline;
      this.entries.set(`${timeline}\u0000${change.subject}\u0000${change.field}`, {
        ...change,
        timeline,
        certainty: timeline === this.activeTimeline ? 'current' : 'last-known',
        sequence: ++this.sequence,
      });
    }
    return { status: validation.status, mergedCount: validation.changes.length };
  }

  format(relevanceText: string, timelines: string[], maxChars = 2400): string {
    const uniqueTimelines = [...new Set(timelines)];
    const ordered = [...this.entries.values()]
      .filter((entry) => uniqueTimelines.includes(entry.timeline))
      .sort((a, b) => {
        const aRelevant = relevanceText.includes(a.subject) ? 1 : 0;
        const bRelevant = relevanceText.includes(b.subject) ? 1 : 0;
        return bRelevant - aRelevant || b.sequence - a.sequence;
      });
    const lines: string[] = [];
    let length = 0;
    for (const entry of ordered) {
      const label = uniqueTimelines.length > 1 ? `｜时空=${entry.timeline}` : '';
      const line = `- ${entry.subject}｜${entry.field}=${entry.value}｜${entry.certainty === 'current' ? '当前确认' : '最后已知'}${label}`;
      if (length + line.length + 1 > maxChars) break;
      lines.push(line);
      length += line.length + 1;
    }
    return lines.join('\n');
  }

  private markLastKnown(timeline: string, volatileOnly: boolean): void {
    for (const entry of this.entries.values()) {
      if (entry.timeline === timeline && (!volatileOnly || VOLATILE_FIELDS.has(entry.field))) {
        entry.certainty = 'last-known';
      }
    }
  }

  private cloneTimelineAsLastKnown(sourceTimeline: string, targetTimeline: string): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.timeline !== sourceTimeline) continue;
      this.entries.set(`${targetTimeline}\u0000${entry.subject}\u0000${entry.field}`, {
        ...entry,
        timeline: targetTimeline,
        certainty: 'last-known',
        sequence: ++this.sequence,
      });
    }
  }
}

export class ContinuityStateStreamFilter {
  private pending = '';
  private tail = '';
  private inTail = false;
  push(piece: string): string {
    if (this.inTail) {
      this.tail += piece;
      return '';
    }
    this.pending += piece;
    const markerIndex = this.pending.indexOf(CONTINUITY_STATE_OPEN);
    if (markerIndex >= 0) {
      const prose = this.pending.slice(0, markerIndex);
      this.tail = this.pending.slice(markerIndex + CONTINUITY_STATE_OPEN.length);
      this.pending = '';
      this.inTail = true;
      return prose;
    }
    const hold = CONTINUITY_STATE_OPEN.length - 1;
    if (this.pending.length <= hold) return '';
    const emit = this.pending.slice(0, -hold);
    this.pending = this.pending.slice(-hold);
    return emit;
  }
  finish(): { prose: string; tail: string } {
    if (!this.inTail) {
      const markerStart = this.pending.lastIndexOf('<');
      const prose =
        markerStart >= 0 && CONTINUITY_STATE_OPEN.startsWith(this.pending.slice(markerStart))
          ? this.pending.slice(0, markerStart)
          : this.pending;
      return { prose, tail: '' };
    }
    const close = this.tail.indexOf(CONTINUITY_STATE_CLOSE);
    return { prose: '', tail: close >= 0 ? this.tail.slice(0, close) : '' };
  }
}
