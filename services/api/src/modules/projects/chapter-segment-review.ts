import { randomUUID } from 'node:crypto';

export interface SegmentReviewView {
  id: string;
  confirmed: string[];
  pending: string;
  segmentTotal: number;
}

interface SegmentReviewSession extends SegmentReviewView {
  segments: string[];
  busy: boolean;
}

/** Controls model calls independently of the transport; waiting does not keep a request open. */
export class ChapterSegmentReview {
  private readonly sessions = new Map<string, SegmentReviewSession>();

  constructor(
    private readonly generate: (input: {
      original: string;
      previousDraft?: string;
      index: number;
    }) => Promise<string>
  ) {}

  async start(segments: string[]): Promise<SegmentReviewView> {
    if (segments.length < 2) throw new Error('逐段确认需要至少两段');
    const pending = await this.generate({
      original: segments[0]!,
      previousDraft: undefined,
      index: 0,
    });
    const session: SegmentReviewSession = {
      id: randomUUID(),
      segments: [...segments],
      confirmed: [],
      pending,
      busy: false,
      segmentTotal: segments.length,
    };
    this.sessions.set(session.id, session);
    return this.view(session);
  }

  async confirm(id: string, text: string, expectedIndex: number): Promise<SegmentReviewView> {
    const session = this.sessions.get(id);
    if (
      !session ||
      session.busy ||
      !session.pending ||
      session.confirmed.length !== expectedIndex ||
      !text.trim()
    )
      throw new Error('无法确认当前段');
    session.busy = true;
    try {
      const nextIndex = session.confirmed.length + 1;
      const pending =
        nextIndex < session.segments.length
          ? await this.generate({
              original: session.segments[nextIndex]!,
              previousDraft: text,
              index: nextIndex,
            })
          : '';
      session.confirmed.push(text);
      session.pending = pending;
      return this.view(session);
    } finally {
      session.busy = false;
    }
  }

  private view(session: SegmentReviewSession): SegmentReviewView {
    return {
      id: session.id,
      confirmed: [...session.confirmed],
      pending: session.pending,
      segmentTotal: session.segmentTotal,
    };
  }
}
