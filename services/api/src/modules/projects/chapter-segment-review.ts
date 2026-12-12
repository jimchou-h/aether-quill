import { randomUUID } from 'node:crypto';
import {
  isContinuityStateField,
  type ContinuityStateChange,
} from './direct-rewrite-continuity-state';

export interface SegmentReviewView {
  id: string;
  confirmed: string[];
  pending: string;
  pendingOriginal?: string;
  segmentTotal: number;
  changes: ContinuityStateChange[];
  stateKnown: boolean;
  inheritedState: string;
  timelineOptions: Array<{ id: string; label: string }>;
}

export interface SegmentReviewSession extends Omit<SegmentReviewView, 'pendingOriginal'> {
  segments: string[];
  busy: boolean;
  confirmedChanges: ContinuityStateChange[][];
  confirmedUnknown: boolean[];
}

/** Controls model calls independently of the transport; waiting does not keep a request open. */
export class ChapterSegmentReview {
  private readonly sessions = new Map<string, SegmentReviewSession>();

  constructor(
    private readonly generate: (input: {
      original: string;
      previousDraft?: string;
      index: number;
      previousChanges?: ContinuityStateChange[];
      previousStateUnknown?: boolean;
    }) => Promise<
      | string
      | {
          text: string;
          changes: ContinuityStateChange[];
          stateKnown: boolean;
          inheritedState?: string;
          timelineOptions?: Array<{ id: string; label: string }>;
        }
    >
  ) {}

  snapshot(id: string): SegmentReviewSession {
    const session = this.sessions.get(id);
    if (!session) throw new Error('未找到逐段改写');
    return structuredClone({ ...session, busy: false });
  }

  restore(session: SegmentReviewSession): void {
    this.sessions.set(session.id, structuredClone({ ...session, busy: false }));
  }

  async start(segments: string[], id: string = randomUUID()): Promise<SegmentReviewView> {
    if (segments.length < 2) throw new Error('逐段确认需要至少两段');
    const generated = await this.generate({
      original: segments[0]!,
      previousDraft: undefined,
      index: 0,
    });
    const pending = typeof generated === 'string' ? generated : generated.text;
    const session: SegmentReviewSession = {
      id,
      segments: [...segments],
      confirmed: [],
      pending,
      busy: false,
      segmentTotal: segments.length,
      changes: typeof generated === 'string' ? [] : generated.changes,
      stateKnown: typeof generated === 'string' ? false : generated.stateKnown,
      inheritedState: typeof generated === 'string' ? '' : (generated.inheritedState ?? ''),
      timelineOptions: typeof generated === 'string' ? [] : (generated.timelineOptions ?? []),
      confirmedChanges: [],
      confirmedUnknown: [],
    };
    this.sessions.set(session.id, session);
    return this.view(session);
  }

  prepareConfirmation(
    id: string,
    text: string,
    expectedIndex: number,
    changes?: ContinuityStateChange[],
    stateUnknown = false
  ): void {
    const session = this.sessions.get(id);
    const acceptedChanges = this.validateConfirmation(session, text, expectedIndex, changes);
    session!.pending = text;
    session!.changes = acceptedChanges.map((change) => ({ ...change }));
    session!.stateKnown = !stateUnknown;
  }

  private validateConfirmation(
    session: SegmentReviewSession | undefined,
    text: string,
    expectedIndex: number,
    changes?: ContinuityStateChange[]
  ): ContinuityStateChange[] {
    if (
      !session ||
      session.busy ||
      !session.pending ||
      session.confirmed.length !== expectedIndex ||
      !text.trim()
    )
      throw new Error('无法确认当前段');
    const acceptedChanges = changes ?? session.changes;
    if (
      !Array.isArray(acceptedChanges) ||
      acceptedChanges.some(
        (change) =>
          !change ||
          typeof change.subject !== 'string' ||
          !change.subject.trim() ||
          typeof change.value !== 'string' ||
          !change.value.trim() ||
          !isContinuityStateField(change.field) ||
          typeof change.evidence !== 'string' ||
          !change.evidence ||
          change.evidence.length > 120 ||
          !text.includes(change.evidence)
      )
    )
      throw new Error('状态依据不在本段正文中');
    const timelineOptions = session.timelineOptions ?? [];
    if (
      timelineOptions.length &&
      acceptedChanges.some(
        (change) =>
          !change.timeline || !timelineOptions.some((option) => option.id === change.timeline)
      )
    ) {
      throw new Error('请为跨转场状态选择有效时间线');
    }
    return acceptedChanges;
  }

  async confirm(
    id: string,
    text: string,
    expectedIndex: number,
    changes?: ContinuityStateChange[],
    stateUnknown = false
  ): Promise<SegmentReviewView> {
    const session = this.sessions.get(id);
    const acceptedChanges = this.validateConfirmation(session, text, expectedIndex, changes);
    if (!session) throw new Error('无法确认当前段');
    session.busy = true;
    try {
      const nextIndex = session.confirmed.length + 1;
      const generated =
        nextIndex < session.segments.length
          ? await this.generate({
              original: session.segments[nextIndex]!,
              previousDraft: text,
              ...(changes ? { previousChanges: acceptedChanges } : {}),
              ...(stateUnknown ? { previousStateUnknown: true } : {}),
              index: nextIndex,
            })
          : '';
      session.confirmed.push(text);
      session.confirmedChanges.push(acceptedChanges.map((change) => ({ ...change })));
      session.confirmedUnknown.push(stateUnknown);
      session.pending = typeof generated === 'string' ? generated : generated.text;
      session.changes = typeof generated === 'string' ? [] : generated.changes;
      session.stateKnown = typeof generated === 'string' ? false : generated.stateKnown;
      session.inheritedState =
        typeof generated === 'string' ? '' : (generated.inheritedState ?? '');
      session.timelineOptions =
        typeof generated === 'string' ? [] : (generated.timelineOptions ?? []);
      return this.view(session);
    } finally {
      session.busy = false;
    }
  }

  async rewrite(id: string, expectedIndex: number): Promise<SegmentReviewView> {
    const session = this.sessions.get(id);
    if (
      !session ||
      session.busy ||
      !session.pending ||
      session.confirmed.length !== expectedIndex
    ) {
      throw new Error('无法重写当前段');
    }
    session.busy = true;
    try {
      const index = session.confirmed.length;
      const generated = await this.generate({
        original: session.segments[index]!,
        previousDraft: session.confirmed[index - 1],
        ...(index > 0 ? { previousChanges: session.confirmedChanges[index - 1] } : {}),
        ...(index > 0 && session.confirmedUnknown[index - 1] ? { previousStateUnknown: true } : {}),
        index,
      });
      session.pending = typeof generated === 'string' ? generated : generated.text;
      session.changes = typeof generated === 'string' ? [] : generated.changes;
      session.stateKnown = typeof generated === 'string' ? false : generated.stateKnown;
      session.inheritedState =
        typeof generated === 'string' ? '' : (generated.inheritedState ?? '');
      session.timelineOptions =
        typeof generated === 'string' ? [] : (generated.timelineOptions ?? []);
      return this.view(session);
    } finally {
      session.busy = false;
    }
  }

  private view(session: SegmentReviewSession): SegmentReviewView {
    const pendingOriginal = session.pending
      ? session.segments[session.confirmed.length]
      : undefined;
    return {
      id: session.id,
      confirmed: [...session.confirmed],
      pending: session.pending,
      ...(pendingOriginal ? { pendingOriginal } : {}),
      segmentTotal: session.segmentTotal,
      changes: session.changes.map((change) => ({ ...change })),
      stateKnown: session.stateKnown,
      inheritedState: session.inheritedState,
      timelineOptions: (session.timelineOptions ?? []).map((option) => ({ ...option })),
    };
  }
}
