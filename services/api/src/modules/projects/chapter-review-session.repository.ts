import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Prisma, PrismaClient } from '@prisma/client';
import { usePostgresPersistence } from '../../persistence/use-postgres';

export type ReviewScope = {
  projectId: string;
  chapterNo: number;
  chapterId?: string;
  userId: string;
};
export type ReviewKey = ReviewScope & { id: string };
export const REVIEW_CANCELLED_BEFORE_START = 'cancelled-before-start';
export type ReviewSessionRecord<S, C> = ReviewKey & {
  revision: number;
  status: string;
  baseUpdatedAt: string;
  baseContentHash: string;
  operationId: string;
  snapshot: S;
  checkpoint: C;
  createdAt: string;
  updatedAt: string;
};
export type ReviewSessionPatch<S, C> = Partial<
  Pick<ReviewSessionRecord<S, C>, 'status' | 'snapshot' | 'checkpoint'>
>;
export interface ReviewSessionRepository<S, C> {
  create(record: ReviewSessionRecord<S, C>): Promise<ReviewSessionRecord<S, C>>;
  get(key: ReviewKey): Promise<ReviewSessionRecord<S, C> | null>;
  findLatest(scope: ReviewScope): Promise<ReviewSessionRecord<S, C> | null>;
  findIdentityCandidates(
    scope: ReviewScope,
    baseUpdatedAt: string,
    id?: string,
    includeBound?: boolean
  ): Promise<ReviewSessionRecord<S, C>[]>;
  bind(
    key: ReviewKey,
    revision: number,
    chapterId: string
  ): Promise<ReviewSessionRecord<S, C> | null>;
  save(
    key: ReviewKey,
    expectedRevision: number,
    patch: ReviewSessionPatch<S, C>
  ): Promise<ReviewSessionRecord<S, C> | null>;
}
const queues = new Map<string, Promise<unknown>>();
function serial<T>(file: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(file) ?? Promise.resolve();
  const next = previous.then(task, task);
  const settled = next.then(
    () => undefined,
    () => undefined
  );
  queues.set(file, settled);
  void settled.then(() => {
    if (queues.get(file) === settled) queues.delete(file);
  });
  return next;
}
function matches(record: ReviewKey, scope: ReviewScope) {
  return (
    record.projectId === scope.projectId &&
    record.userId === scope.userId &&
    (scope.chapterId
      ? record.chapterId === scope.chapterId
      : !record.chapterId && record.chapterNo === scope.chapterNo)
  );
}
function latestFirst(
  left: ReviewSessionRecord<unknown, unknown>,
  right: ReviewSessionRecord<unknown, unknown>
) {
  return right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id);
}
export class FileReviewSessionRepository<S, C> implements ReviewSessionRepository<S, C> {
  private readonly file: string;
  constructor(file: string) {
    this.file = path.resolve(file);
  }
  private async read(): Promise<ReviewSessionRecord<S, C>[]> {
    try {
      const value: unknown = JSON.parse(await readFile(this.file, 'utf8'));
      if (!Array.isArray(value)) throw new Error('Invalid review session storage');
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
  private async write(records: ReviewSessionRecord<S, C>[]): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(records), { encoding: 'utf8', flag: 'wx' });
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(temp, this.file);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (
            process.platform !== 'win32' ||
            (code !== 'EPERM' && code !== 'EBUSY') ||
            attempt >= 4
          ) {
            throw error;
          }
          await delay(20);
        }
      }
    } finally {
      await unlink(temp).catch(() => undefined);
    }
  }
  create(record: ReviewSessionRecord<S, C>): Promise<ReviewSessionRecord<S, C>> {
    return serial(this.file, async () => {
      const records = await this.read();
      if (records.some((r) => r.id === record.id)) throw new Error('Review session already exists');
      const copy = structuredClone(record);
      records.push(copy);
      await this.write(records);
      return structuredClone(copy);
    });
  }
  get(key: ReviewKey): Promise<ReviewSessionRecord<S, C> | null> {
    return serial(
      this.file,
      async () => (await this.read()).find((r) => r.id === key.id && matches(r, key)) ?? null
    );
  }
  findLatest(scope: ReviewScope): Promise<ReviewSessionRecord<S, C> | null> {
    return serial(
      this.file,
      async () =>
        (await this.read())
          .filter((r) => r.status !== REVIEW_CANCELLED_BEFORE_START && matches(r, scope))
          .sort(latestFirst)[0] ?? null
    );
  }
  findIdentityCandidates(
    scope: ReviewScope,
    baseUpdatedAt: string,
    id?: string,
    includeBound = false
  ) {
    return serial(this.file, async () =>
      (await this.read())
        .filter(
          (record) =>
            record.projectId === scope.projectId &&
            record.userId === scope.userId &&
            (id === undefined || record.id === id) &&
            (record.chapterId
              ? includeBound && record.chapterId === scope.chapterId
              : (record.chapterNo === scope.chapterNo || record.baseUpdatedAt === baseUpdatedAt) &&
                (includeBound || record.status !== REVIEW_CANCELLED_BEFORE_START))
        )
        .sort(latestFirst)
    );
  }
  bind(key: ReviewKey, revision: number, chapterId: string) {
    return serial(this.file, async () => {
      const records = await this.read();
      const record = records.find(
        (entry) =>
          entry.id === key.id &&
          !entry.chapterId &&
          matches(entry, key) &&
          entry.revision === revision
      );
      if (!record) return null;
      record.chapterId = chapterId;
      await this.write(records);
      return structuredClone(record);
    });
  }
  save(
    key: ReviewKey,
    expectedRevision: number,
    patch: ReviewSessionPatch<S, C>
  ): Promise<ReviewSessionRecord<S, C> | null> {
    return serial(this.file, async () => {
      const records = await this.read();
      const i = records.findIndex(
        (r) => r.id === key.id && matches(r, key) && r.revision === expectedRevision
      );
      if (i < 0) return null;
      const result = {
        ...records[i]!,
        ...structuredClone(patch),
        revision: expectedRevision + 1,
        updatedAt: new Date().toISOString(),
      };
      records[i] = result;
      await this.write(records);
      return structuredClone(result);
    });
  }
}

type Row = {
  id: string;
  projectId: string;
  chapterNo: number;
  chapterId: string | null;
  userId: string;
  revision: number;
  status: string;
  baseUpdatedAt: Date;
  baseContentHash: string;
  operationId: string;
  snapshotJson: unknown;
  checkpointJson: unknown;
  createdAt: Date;
  updatedAt: Date;
};
function fromRow<S, C>(row: Row): ReviewSessionRecord<S, C> {
  return {
    id: row.id,
    projectId: row.projectId,
    chapterNo: row.chapterNo,
    ...(row.chapterId ? { chapterId: row.chapterId } : {}),
    userId: row.userId,
    revision: row.revision,
    status: row.status,
    baseUpdatedAt: row.baseUpdatedAt.toISOString(),
    baseContentHash: row.baseContentHash,
    operationId: row.operationId,
    snapshot: row.snapshotJson as S,
    checkpoint: row.checkpointJson as C,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
function pgScope(scope: ReviewScope): Prisma.ChapterReviewSessionWhereInput {
  return {
    projectId: scope.projectId,
    userId: scope.userId,
    ...(scope.chapterId
      ? { chapterId: scope.chapterId }
      : { chapterId: null, chapterNo: scope.chapterNo }),
  };
}
export class PgReviewSessionRepository<S, C> implements ReviewSessionRepository<S, C> {
  constructor(private readonly prisma: PrismaClient) {}
  async create(record: ReviewSessionRecord<S, C>) {
    const row = await this.prisma.chapterReviewSession.create({
      data: {
        id: record.id,
        projectId: record.projectId,
        chapterNo: record.chapterNo,
        chapterId: record.chapterId,
        userId: record.userId,
        revision: record.revision,
        status: record.status,
        baseUpdatedAt: new Date(record.baseUpdatedAt),
        baseContentHash: record.baseContentHash,
        operationId: record.operationId,
        snapshotJson: record.snapshot as Prisma.InputJsonValue,
        checkpointJson: record.checkpoint as Prisma.InputJsonValue,
        createdAt: new Date(record.createdAt),
        updatedAt: new Date(record.updatedAt),
      },
    });
    return fromRow<S, C>(row);
  }
  async get(key: ReviewKey) {
    const row = await this.prisma.chapterReviewSession.findFirst({
      where: { ...pgScope(key), id: key.id },
    });
    return row ? fromRow<S, C>(row) : null;
  }
  async findLatest(scope: ReviewScope) {
    const row = await this.prisma.chapterReviewSession.findFirst({
      where: { ...pgScope(scope), status: { not: REVIEW_CANCELLED_BEFORE_START } },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    });
    return row ? fromRow<S, C>(row) : null;
  }
  async findIdentityCandidates(
    scope: ReviewScope,
    baseUpdatedAt: string,
    id?: string,
    includeBound = false
  ) {
    const unbound: Prisma.ChapterReviewSessionWhereInput = {
      chapterId: null,
      OR: [{ chapterNo: scope.chapterNo }, { baseUpdatedAt: new Date(baseUpdatedAt) }],
      ...(!includeBound ? { status: { not: REVIEW_CANCELLED_BEFORE_START } } : {}),
    };
    const rows = await this.prisma.chapterReviewSession.findMany({
      where: {
        id,
        projectId: scope.projectId,
        userId: scope.userId,
        ...(includeBound ? { OR: [unbound, { chapterId: scope.chapterId }] } : unbound),
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    });
    return rows.map((row) => fromRow<S, C>(row));
  }
  async bind(key: ReviewKey, revision: number, chapterId: string) {
    return this.prisma.$transaction(async (tx) => {
      const result = await tx.chapterReviewSession.updateMany({
        where: { ...pgScope(key), id: key.id, chapterId: null, revision },
        data: { chapterId },
      });
      if (result.count !== 1) return null;
      return fromRow<S, C>(
        await tx.chapterReviewSession.findUniqueOrThrow({ where: { id: key.id } })
      );
    });
  }
  async save(key: ReviewKey, expectedRevision: number, patch: ReviewSessionPatch<S, C>) {
    return this.prisma.$transaction(async (tx) => {
      const where = { ...pgScope(key), id: key.id };
      const result = await tx.chapterReviewSession.updateMany({
        where: { ...where, revision: expectedRevision },
        data: {
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(patch.snapshot !== undefined
            ? { snapshotJson: patch.snapshot as Prisma.InputJsonValue }
            : {}),
          ...(patch.checkpoint !== undefined
            ? { checkpointJson: patch.checkpoint as Prisma.InputJsonValue }
            : {}),
          revision: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      if (result.count !== 1) return null;
      const row = await tx.chapterReviewSession.findFirstOrThrow({ where });
      return fromRow<S, C>(row);
    });
  }
}
export function createReviewSessionRepository<S, C>(
  prisma: PrismaClient,
  file: string
): ReviewSessionRepository<S, C> {
  return usePostgresPersistence()
    ? new PgReviewSessionRepository(prisma)
    : new FileReviewSessionRepository(file);
}
