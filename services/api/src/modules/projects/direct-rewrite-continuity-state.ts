export const CONTINUITY_STATE_OPEN = '<continuity-state>';
export const CONTINUITY_STATE_CLOSE = '</continuity-state>';

export const CONTINUITY_STATE_FIELD_LABELS = {
  presence: '在场或离场',
  location: '人物位置',
  posture: '姿态',
  body: '身体状况',
  clothing: '衣着',
  holder: '物品持有人',
  object_location: '物品位置',
  object_state: '物品状态',
  unfinished_action: '尚未完成的动作',
} as const;
const ALLOWED_FIELDS = new Set(Object.keys(CONTINUITY_STATE_FIELD_LABELS));

export function isContinuityStateField(field: string): boolean {
  return ALLOWED_FIELDS.has(field);
}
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

/** Fill omitted timelines only when exact anchors and evidence uniquely determine their scope. */
export function repairMissingContinuityTimelines(input: {
  raw: string;
  prose: string;
  scopes: Array<ContinuityBoundary & { beforeTimeline: string; afterTimeline: string }>;
  allowedTimelines: ReadonlySet<string>;
  defaultTimeline: string;
}): string | undefined {
  if (!input.scopes.length) return undefined;
  let parsed: { changes?: unknown };
  try {
    parsed = JSON.parse(input.raw) as { changes?: unknown };
  } catch {
    return undefined;
  }
  if (!parsed || !Array.isArray(parsed.changes) || !parsed.changes.length) return undefined;
  const uniquePosition = (value: string): number => {
    const position = input.prose.indexOf(value);
    return position >= 0 && input.prose.indexOf(value, position + 1) < 0 ? position : -1;
  };
  let previousEnd = 0;
  const anchors: Array<{ start: number; end: number; before: string; after: string }> = [];
  for (const scope of input.scopes) {
    if (!scope.anchor) return undefined;
    if (anchors.length && anchors[anchors.length - 1]!.after !== scope.beforeTimeline)
      return undefined;
    const start = uniquePosition(scope.anchor);
    if (start < previousEnd) return undefined;
    const end = start + scope.anchor.length;
    anchors.push({ start, end, before: scope.beforeTimeline, after: scope.afterTimeline });
    previousEnd = end;
  }
  let repaired = false;
  const changes: unknown[] = [];
  for (const raw of parsed.changes) {
    if (!raw || typeof raw !== 'object') return undefined;
    const item = raw as Record<string, unknown>;
    if (item.timeline !== undefined && typeof item.timeline !== 'string') return undefined;
    const evidence = typeof item.evidence === 'string' ? item.evidence.trim() : '';
    if (!evidence) return undefined;
    const start = uniquePosition(evidence);
    if (start < 0) return undefined;
    const end = start + evidence.length;
    let timeline = anchors[0]!.before;
    for (const anchor of anchors) {
      if (end <= anchor.start) break;
      if (start < anchor.end) return undefined;
      timeline = anchor.after;
    }
    const explicit = typeof item.timeline === 'string' ? item.timeline.trim() : '';
    if (explicit && explicit !== timeline) return undefined;
    changes.push({ ...item, timeline });
    if (!explicit) repaired = true;
  }
  if (!repaired) return undefined;
  const result = JSON.stringify({ ...parsed, changes });
  return validateContinuityStateTail(
    result,
    input.prose,
    input.allowedTimelines,
    input.defaultTimeline,
    true
  ).status === 'valid'
    ? result
    : undefined;
}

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
      !isContinuityStateField(field) ||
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

/** Review-only recovery; the original result remains authoritative if extraction fails. */
export async function recoverContinuityStateTail(input: {
  raw: string;
  prose: string;
  allowedTimelines: ReadonlySet<string>;
  defaultTimeline: string;
  requireTimeline: boolean;
  establishFacts: boolean;
  extract: () => Promise<string>;
}): Promise<{ raw: string; validation: ContinuityTailValidation }> {
  const validate = (raw: string) =>
    validateContinuityStateTail(
      raw,
      input.prose,
      input.allowedTimelines,
      input.defaultTimeline,
      input.requireTimeline
    );
  const original = validate(input.raw);
  if (original.status === 'valid' || (original.status === 'valid-empty' && !input.establishFacts)) {
    return { raw: input.raw, validation: original };
  }
  try {
    const raw = await input.extract();
    const validation = validate(raw);
    if (validation.status !== 'invalid') return { raw, validation };
  } catch {
    // The draft remains usable; preserve the original known/unknown state.
  }
  return { raw: input.raw, validation: original };
}

function continuityStateKey(timeline: string, subject: string, field: string): string {
  return JSON.stringify([timeline, subject, field]);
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
    // Rebuild keys so older file checkpoints with NUL separators can be saved in PostgreSQL.
    for (const [, value] of snapshot.entries) {
      state.entries.set(continuityStateKey(value.timeline, value.subject, value.field), {
        ...value,
      });
    }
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
      this.entries.set(continuityStateKey(timeline, change.subject, change.field), {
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
      this.entries.set(continuityStateKey(targetTimeline, entry.subject, entry.field), {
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
