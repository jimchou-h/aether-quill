import { ConflictException } from '@nestjs/common';
import type {
  ReviewKey,
  ReviewSessionRecord,
  ReviewSessionRepository,
} from './chapter-review-session.repository';

/** Claims one model request by revision and discards any result superseded while in flight. */
export async function runReviewAttempt<
  S,
  C extends {
    attemptId?: string;
    activeRevision?: number;
    attemptFingerprint?: string;
    activeKind?: string;
  },
>(
  repository: ReviewSessionRepository<S, C>,
  key: ReviewKey,
  revision: number,
  attemptId: string,
  generate: (record: ReviewSessionRecord<S, C>) => Promise<C>,
  fingerprint = '',
  prepare?: (record: ReviewSessionRecord<S, C>) => C
): Promise<ReviewSessionRecord<S, C>> {
  const current = await repository.get(key);
  if (
    current &&
    (current.status === 'waiting' || current.status === 'generating') &&
    current.checkpoint.attemptId === attemptId &&
    current.checkpoint.activeRevision === revision
  ) {
    if (current.checkpoint.attemptFingerprint !== fingerprint)
      throw new ConflictException('操作标识已用于不同请求');
    return current;
  }
  if (!current || current.revision !== revision || current.status !== 'waiting')
    throw new ConflictException('会话已变更');
  const claimed = await repository.save(key, revision, {
    status: 'generating',
    checkpoint: {
      ...(prepare ? prepare(current) : current.checkpoint),
      attemptId,
      activeRevision: revision,
      attemptFingerprint: fingerprint,
      activeKind: 'generation',
    },
  });
  if (!claimed) throw new ConflictException('会话已变更');
  let result: ReviewSessionRecord<S, C> | null;
  try {
    const checkpoint = await generate(claimed);
    result = await repository.save(key, claimed.revision, {
      status: 'waiting',
      checkpoint: {
        ...checkpoint,
        attemptId,
        activeRevision: revision,
        attemptFingerprint: fingerprint,
      },
    });
  } catch (error) {
    // Keep the prepared checkpoint if either generation or its final write fails.
    await repository.save(key, claimed.revision, { status: 'failed' }).catch(() => undefined);
    throw error;
  }
  if (!result) throw new ConflictException('会话已变更，迟到结果已丢弃');
  return result;
}

export async function cancelReviewAttempt<
  S,
  C extends {
    activeRevision?: number;
    activeKind?: string;
    cancelId?: string;
    cancelRevision?: number;
  },
>(
  repository: ReviewSessionRepository<S, C>,
  key: ReviewKey,
  revision: number,
  clientRequestId?: string
): Promise<ReviewSessionRecord<S, C>> {
  const current = await repository.get(key);
  if (
    current?.status === 'cancelled' &&
    clientRequestId &&
    current.checkpoint.cancelId === clientRequestId &&
    current.checkpoint.cancelRevision === revision
  )
    return current;
  if (
    !current ||
    (current.revision !== revision &&
      !(current.status === 'generating' && current.checkpoint.activeRevision === revision))
  )
    throw new ConflictException('会话已变更');
  if (current.status === 'generating' && current.checkpoint.activeKind === 'apply')
    throw new ConflictException('正在应用，无法取消');
  const cancelled = await repository.save(key, current.revision, {
    status: 'cancelled',
    checkpoint: { ...current.checkpoint, cancelId: clientRequestId, cancelRevision: revision },
  });
  if (!cancelled) throw new ConflictException('会话已变更');
  return cancelled;
}
