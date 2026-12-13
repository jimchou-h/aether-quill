import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import {
  mergeSegmentDraftTexts,
  type ChapterOptimizeChapterRef,
  type ChapterOptimizeUsedRelationEvent,
  type PlotContextResult,
  type Segment,
} from './chapter-optimize.util';
import {
  REVIEW_CANCELLED_BEFORE_START,
  createReviewSessionRepository,
  type ReviewKey,
  type ReviewSessionRecord,
  type ReviewSessionRepository,
} from './chapter-review-session.repository';
import type { SegmentReviewSession } from './chapter-segment-review';
import type { ContinuityStateSnapshot } from './direct-rewrite-continuity-state';
import type { buildFrozenWritingStyleGuide } from './writing-style-guide.util';

export interface SegmentReviewCallbacks {
  onSegmentStart: (info: {
    pendingOriginal: string;
    segmentIndex: number;
    segmentTotal: number;
    operationId: string;
  }) => void;
  onContent: (text: string) => void;
  onStage?: (stage: 'draft' | 'continuity') => void;
}

export interface SegmentReviewSnapshot {
  projectId: string;
  normalizedChapterNo: number;
  chapterRef: Omit<ChapterOptimizeChapterRef, 'updatedAt'> & { updatedAt: string };
  segments: Segment[];
  plot: PlotContextResult;
  instruction: string;
  appearingCharacters?: string[];
  relationEventRefs: ChapterOptimizeUsedRelationEvent[];
  operationId: string;
  traceId: string;
  chapterSummaryForRetrieval: string;
  writingStyleGuide: ReturnType<typeof buildFrozenWritingStyleGuide>;
}
export interface SegmentReviewRuntimeCheckpoint {
  states: ContinuityStateSnapshot[];
  tails: Array<{ raw: string; allowed: string[]; timeline: string; requireTimeline: boolean }>;
}
export interface PersistedSegmentReviewCheckpoint {
  snapshot?: SegmentReviewSnapshot;
  runtime?: SegmentReviewRuntimeCheckpoint;
  session?: SegmentReviewSession;
  attemptId?: string;
  activeRevision?: number;
  attemptFingerprint?: string;
  applyFingerprint?: string;
  activeKind?: string;
  cancelId?: string;
  cancelRevision?: number;
  retryId?: string;
  retryRevision?: number;
  applyPrepared?: { contentHash: string; updatedAt: string };
  postprocessWarning?: string;
  requestHash?: string;
}

export type SegmentReviewRecord = ReviewSessionRecord<null, PersistedSegmentReviewCheckpoint>;
export type SegmentReviewRepository = ReviewSessionRepository<
  null,
  PersistedSegmentReviewCheckpoint
>;

export function createSegmentReviewRepository(prisma: PrismaClient): SegmentReviewRepository {
  return createReviewSessionRepository(
    prisma,
    join(process.cwd(), 'data', 'chapter-review-sessions.json')
  );
}

export function toSegmentReviewView(record: SegmentReviewRecord) {
  const session = record.checkpoint.session;
  const pendingOriginal =
    session?.pending && Array.isArray(session.segments) && Array.isArray(session.confirmed)
      ? session.segments[session.confirmed.length]
      : undefined;
  let status = record.status;
  if (status === REVIEW_CANCELLED_BEFORE_START) status = 'cancelled';
  else if (status === 'waiting' && session && !session.pending) status = 'complete';
  return {
    id: record.id,
    revision: record.revision,
    status,
    baseUpdatedAt: record.baseUpdatedAt,
    operationId: record.checkpoint.snapshot?.traceId ?? record.operationId,
    confirmed: session?.confirmed ?? [],
    pending: session?.pending ?? '',
    ...(typeof pendingOriginal === 'string' && pendingOriginal ? { pendingOriginal } : {}),
    changes: session?.changes ?? [],
    stateKnown: session?.stateKnown ?? false,
    inheritedState: session?.inheritedState ?? '',
    timelineOptions: session?.timelineOptions ?? [],
    segmentTotal: session?.segmentTotal ?? 0,
    ...(status === 'complete' && session
      ? {
          chapterOriginal: record.checkpoint.snapshot?.chapterRef?.content,
          completedDraft: mergeSegmentDraftTexts(session.confirmed),
        }
      : {}),
    canRetry:
      record.status === 'failed' && record.checkpoint.activeKind !== 'apply' && Boolean(session),
  };
}

export function segmentReviewStartKey(
  projectId: string,
  chapterNo: number,
  userId: string,
  startRequestId: string,
  chapterId?: string
): ReviewKey {
  const id = createHash('sha256')
    .update(JSON.stringify([projectId, chapterId ?? chapterNo, userId, startRequestId]))
    .digest('hex');
  return { id, projectId, chapterNo, userId, chapterId };
}
