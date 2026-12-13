import type { Prisma } from '@prisma/client';
import type { StructuredParseAttempt } from '../modules/projects/persisted-workspace.types';

type StructuredParseReader = Pick<Prisma.TransactionClient, '$queryRaw'>;
type TaskRow = Omit<StructuredParseAttempt, 'updatedAt' | 'expiresAt' | 'errorMessage'> & {
  updatedAt: Date;
  expiresAt: Date;
  errorMessage: string | null;
};

export async function listStructuredParseAttempts(
  db: StructuredParseReader,
  projectId: string
): Promise<StructuredParseAttempt[]> {
  const rows = await db.$queryRaw<TaskRow[]>`
    SELECT chapter_no AS "chapterNo", target, mode, status, attempt_id AS "attemptId",
           updated_at AS "updatedAt", expires_at AS "expiresAt", error_message AS "errorMessage"
    FROM structured_parse_tasks WHERE project_id = ${projectId}
    ORDER BY chapter_no, target
  `;
  return rows.map(({ updatedAt, expiresAt, errorMessage, ...row }) => ({
    ...row,
    updatedAt: updatedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    ...(errorMessage ? { errorMessage } : {}),
  }));
}

export async function startStructuredParseAttempt(
  tx: Prisma.TransactionClient,
  projectId: string,
  attempt: StructuredParseAttempt
) {
  await tx.$executeRaw`
    INSERT INTO structured_parse_tasks
      (project_id, chapter_no, target, mode, status, attempt_id, updated_at, expires_at)
    VALUES (${projectId}, ${attempt.chapterNo}, ${attempt.target}, ${attempt.mode}, 'processing',
            ${attempt.attemptId}, ${new Date(attempt.updatedAt)}, ${new Date(attempt.expiresAt)})
    ON CONFLICT (project_id, chapter_no, target) DO UPDATE SET
      mode = excluded.mode, status = excluded.status, attempt_id = excluded.attempt_id,
      updated_at = excluded.updated_at, expires_at = excluded.expires_at, error_message = NULL
  `;
}

export async function finishStructuredParseAttempt(
  tx: Prisma.TransactionClient,
  projectId: string,
  attempt: StructuredParseAttempt
): Promise<boolean> {
  const changed = await tx.$executeRaw`
    UPDATE structured_parse_tasks
    SET status = ${attempt.status}, updated_at = ${new Date(attempt.updatedAt)},
        error_message = ${attempt.errorMessage ?? null}
    WHERE project_id = ${projectId} AND chapter_no = ${attempt.chapterNo} AND target = ${attempt.target}
      AND attempt_id = ${attempt.attemptId} AND status = 'processing'
      AND (${attempt.status} = 'failed' OR expires_at > (clock_timestamp() AT TIME ZONE 'UTC'))
  `;
  return changed === 1;
}
