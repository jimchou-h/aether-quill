import { Prisma } from '@prisma/client';
import type {
  Chapter as ChapterRow,
  PrismaClient,
  ProjectSettings as ProjectSettingsRow,
  SummaryJob as SummaryJobRow,
} from '@prisma/client';
import { isDeepStrictEqual } from 'node:util';
import type {
  ChapterStructuredInfoPersisted,
  PersistedProjectState,
} from '../modules/projects/persisted-workspace.types';
import type { PersonaRecord, RelationEventRecord } from '../modules/projects/projects.service';
import { isLegacyWorkbenchChapter } from '../modules/projects/workbench-legacy-draft';
import { identifyChapter } from '../modules/projects/chapter-directory';
import { normalizePersonaGraphFields } from '../modules/projects/persona-graph.util';
import { resolveRelationEventActors } from '../modules/projects/relation-event.util';
import {
  DEFAULT_CHAPTER_SUMMARY_MEMORY_COUNT,
  DEFAULT_CHAPTER_SUMMARY_PROMPT_COUNT,
  DEFAULT_GENERATION_TEMPERATURE,
} from '../modules/projects/project-settings.util';
import {
  applyProjectSettingsJsonExtensions,
  pickProjectSettingsJsonExtensions,
} from '../modules/projects/project-settings.extensions';
import {
  parseIdentityRelationsFromPg,
  parseWorkbenchStructuredFromPg,
  serializeIdentityRelationsForPg,
  serializeWorkbenchStructuredForPg,
} from './workspace-pg-extensions.util';

export type PersistedChapter = PersistedProjectState['knowledge'][string]['chapters'][number];
type PersistedPersona = PersistedProjectState['personas'][string][number];
type PersistedRelationEvent = PersistedProjectState['relationEvents'][string][number];
type PersistedProjectSettings = PersistedProjectState['settings'][string];
export type PersistedSummaryJob = PersistedProjectState['summarizeJobs'][string][number];

export async function lockProjectDerivedState(tx: Prisma.TransactionClient, projectId: string) {
  const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM projects WHERE id = ${projectId} FOR NO KEY UPDATE
  `;
  return locked ? tx.project.findUnique({ where: { id: locked.id } }) : null;
}

export async function readLockedDerivedChapter(
  tx: Prisma.TransactionClient,
  projectId: string,
  chapterNo: number
) {
  const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM chapters WHERE project_id = ${projectId} AND chapter_no = ${chapterNo} FOR NO KEY UPDATE
  `;
  return locked ? tx.chapter.findUnique({ where: { id: locked.id } }) : null;
}

export async function writeWorkbenchDraftKeyInPostgres(
  tx: Prisma.TransactionClient,
  projectId: string,
  chapterNo: number,
  draft: ChapterStructuredInfoPersisted
): Promise<void> {
  const key = String(chapterNo);
  const value = JSON.stringify(draft);
  await tx.$executeRaw`
    UPDATE projects SET workbench_structured_json = jsonb_set(
      CASE WHEN jsonb_typeof(workbench_structured_json) = 'object'
        THEN workbench_structured_json ELSE '{}'::jsonb END,
      ARRAY[${key}::text], ${value}::jsonb, true
    ) WHERE id = ${projectId}
  `;
}

export function readSummaryJobRow(row: SummaryJobRow): PersistedSummaryJob {
  const summaries = Array.isArray(row.summariesJson)
    ? (row.summariesJson.filter(
        (entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
      ) as unknown as PersistedSummaryJob['summaries'])
    : [];
  return {
    id: row.id,
    projectId: row.projectId,
    scope: row.scope,
    chapterNo: row.chapterNo,
    status: row.status,
    totalChapters: row.totalChapters,
    processedChapters: row.processedChapters,
    chapterNos: Array.isArray(row.chapterNosJson) ? (row.chapterNosJson as number[]) : [],
    summaries: summaries.map(({ chapterNo, summary, summarySource, skipped, reason }) => ({
      chapterNo,
      summary,
      summarySource:
        summarySource === 'llm' || summarySource === 'manual' ? summarySource : 'fallback',
      ...(typeof skipped === 'boolean' ? { skipped } : {}),
      ...(typeof reason === 'string' ? { reason } : {}),
    })),
    ...(row.operationUsage
      ? { operationUsage: row.operationUsage as unknown as PersistedSummaryJob['operationUsage'] }
      : {}),
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    errorMessage: row.errorMessage,
  };
}

function summaryJobProgressData(job: PersistedSummaryJob) {
  return {
    status: job.status,
    processedChapters: job.processedChapters,
    summariesJson: job.summaries as Prisma.InputJsonValue,
    ...(job.operationUsage ? { operationUsage: job.operationUsage as Prisma.InputJsonValue } : {}),
    completedAt: job.completedAt ? new Date(job.completedAt) : null,
    errorMessage: job.errorMessage,
  };
}

function summaryJobCreateData(job: PersistedSummaryJob, projectId = job.projectId) {
  return {
    id: job.id,
    projectId,
    scope: job.scope,
    chapterNo: job.chapterNo,
    totalChapters: job.totalChapters,
    chapterNosJson: job.chapterNos as Prisma.InputJsonValue,
    createdAt: new Date(job.createdAt),
    ...summaryJobProgressData(job),
  };
}

export async function commitSummaryJobInPostgres(
  tx: Prisma.TransactionClient,
  job: PersistedSummaryJob,
  create: boolean
): Promise<void> {
  if (create) {
    await tx.summaryJob.create({ data: summaryJobCreateData(job) });
    return;
  }
  const saved = await tx.summaryJob.updateMany({
    where: { id: job.id, projectId: job.projectId, status: 'processing' },
    data: summaryJobProgressData(job),
  });
  if (saved.count !== 1) throw new Error('Summary job no longer processing');
}

export async function renewSummaryJobLease(
  client: Prisma.TransactionClient,
  projectId: string,
  jobId: string,
  create = false
): Promise<boolean> {
  const updated = await client.$executeRaw`
    UPDATE summary_jobs
    SET run_lease_until = CURRENT_TIMESTAMP + INTERVAL '3 minutes'
    WHERE project_id = ${projectId} AND id = ${jobId} AND status = 'processing'
      AND (${create} OR run_lease_until > CURRENT_TIMESTAMP)
  `;
  return updated === 1;
}

export async function failExpiredSummaryJobs(
  client: Prisma.TransactionClient,
  errorMessage: string,
  scope?: { projectId: string; jobId: string }
): Promise<Array<{ id: string; completedAt: Date }>> {
  const target = scope
    ? Prisma.sql`AND project_id = ${scope.projectId} AND id = ${scope.jobId}`
    : Prisma.empty;
  return client.$queryRaw`
    UPDATE summary_jobs
    SET status = 'failed', error_message = ${errorMessage}, completed_at = CURRENT_TIMESTAMP,
        run_lease_until = NULL
    WHERE status = 'processing' AND (run_lease_until IS NULL OR run_lease_until <= CURRENT_TIMESTAMP)
      ${target}
    RETURNING id, completed_at AS "completedAt"
  `;
}

export function readProjectSettingsRow(row: ProjectSettingsRow): PersistedProjectSettings {
  const settings: PersistedProjectSettings = {
    systemPromptText: row.systemPromptText,
    activePersonaId: row.activePersonaId,
    chapterSummaryPromptCount: row.chapterSummaryPromptCount,
    chapterSummaryMemoryCount: row.chapterSummaryMemoryCount,
    generationTemperature: row.generationTemperature,
    updatedAt: row.updatedAt.toISOString(),
  };
  applyProjectSettingsJsonExtensions(
    settings,
    pickProjectSettingsJsonExtensions(
      row.settingsExtensions as Parameters<typeof pickProjectSettingsJsonExtensions>[0]
    )
  );
  return settings;
}

export function buildProjectSettingsData(settings: PersistedProjectSettings) {
  return {
    systemPromptText: settings.systemPromptText,
    activePersonaId: settings.activePersonaId,
    chapterSummaryPromptCount:
      settings.chapterSummaryPromptCount ?? DEFAULT_CHAPTER_SUMMARY_PROMPT_COUNT,
    chapterSummaryMemoryCount:
      settings.chapterSummaryMemoryCount ?? DEFAULT_CHAPTER_SUMMARY_MEMORY_COUNT,
    generationTemperature: settings.generationTemperature ?? DEFAULT_GENERATION_TEMPERATURE,
    settingsExtensions: pickProjectSettingsJsonExtensions(settings),
    updatedAt: new Date(settings.updatedAt),
  };
}

export async function persistProjectSettingsInPostgres(
  tx: Prisma.TransactionClient,
  projectId: string,
  settings: PersistedProjectSettings,
  prior?: { settings: PersistedProjectSettings; rawExtensions: Prisma.JsonValue }
): Promise<void> {
  const data = buildProjectSettingsData(settings);
  if (!prior) {
    const values = {
      ...data,
      settingsExtensions: data.settingsExtensions as Prisma.InputJsonValue,
    };
    await tx.projectSettings.upsert({
      where: { projectId },
      create: { projectId, ...values },
      update: values,
    });
    return;
  }

  const previous = buildProjectSettingsData(prior.settings);
  const update: Prisma.ProjectSettingsUncheckedUpdateInput = {
    updatedAt: data.updatedAt,
    ...(data.systemPromptText !== previous.systemPromptText
      ? { systemPromptText: data.systemPromptText }
      : {}),
    ...(data.activePersonaId !== previous.activePersonaId
      ? { activePersonaId: data.activePersonaId }
      : {}),
    ...(data.chapterSummaryPromptCount !== previous.chapterSummaryPromptCount
      ? { chapterSummaryPromptCount: data.chapterSummaryPromptCount }
      : {}),
    ...(data.chapterSummaryMemoryCount !== previous.chapterSummaryMemoryCount
      ? { chapterSummaryMemoryCount: data.chapterSummaryMemoryCount }
      : {}),
    ...(data.generationTemperature !== previous.generationTemperature
      ? { generationTemperature: data.generationTemperature }
      : {}),
  };
  const nextExtensions: Record<string, unknown> = data.settingsExtensions;
  const previousExtensions: Record<string, unknown> = previous.settingsExtensions;
  const raw = prior.rawExtensions;
  const extensions: Record<string, unknown> =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  for (const key of new Set([...Object.keys(previousExtensions), ...Object.keys(nextExtensions)])) {
    const value = nextExtensions[key];
    if (JSON.stringify(value) === JSON.stringify(previousExtensions[key])) continue;
    if (value === undefined) delete extensions[key];
    else extensions[key] = value;
    update.settingsExtensions = extensions as Prisma.InputJsonValue;
  }
  await tx.projectSettings.update({ where: { projectId }, data: update });
}

/** 全量 workspace 同步（章节多、体积大） */
export const WORKSPACE_PG_FULL_TX_OPTIONS = {
  maxWait: 30_000,
  timeout: 300_000,
} as const;

/** 单章 upsert / 小范围更新 */
export const WORKSPACE_PG_CHAPTER_TX_OPTIONS = {
  maxWait: 10_000,
  timeout: 60_000,
} as const;

export const CHAPTER_CREATE_MANY_BATCH_SIZE = 40;

export type SavedChapterText = { title: string; content: string };
export type FormalChapterBasis =
  | { type: 'absent' }
  | ({
      type: 'existing';
      chapterId?: string;
      chapterHistoryId?: string;
      updatedAt?: Date;
    } & SavedChapterText);

export class ChapterEditConflictError extends Error {}

export async function createManyInBatches<T>(
  rows: T[],
  batchSize: number,
  createBatch: (batch: T[]) => Promise<unknown>
): Promise<void> {
  for (let index = 0; index < rows.length; index += batchSize) {
    await createBatch(rows.slice(index, index + batchSize));
  }
}

export function buildChapterRow(
  projectId: string,
  chapter: PersistedChapter
): Prisma.ChapterCreateManyInput {
  return {
    ...(chapter.chapterId ? { id: chapter.chapterId } : {}),
    projectId,
    chapterHistoryId: chapter.chapterHistoryId ?? null,
    ...(chapter.savedVersions
      ? { savedVersions: chapter.savedVersions as unknown as Prisma.InputJsonValue }
      : {}),
    chapterNo: chapter.chapterNo,
    title: chapter.title,
    content: chapter.content,
    summary: chapter.summary ?? '',
    summarySource: chapter.summarySource ?? null,
    summaryUpdatedAt: chapter.summaryUpdatedAt ? new Date(chapter.summaryUpdatedAt) : null,
    summaryContentVersion: chapter.summaryContentVersion ?? null,
    summaryInputFingerprint: chapter.summaryInputFingerprint ?? null,
    summaryIndexPending: chapter.summaryIndexPending === true,
    summaryIdentityPending: chapter.summaryIdentityPending === true,
    ...(chapter.structuredInfo !== undefined && chapter.structuredInfo !== null
      ? { structuredInfo: chapter.structuredInfo as unknown as Prisma.InputJsonValue }
      : {}),
    updatedAt: new Date(chapter.updatedAt),
    isLocked: chapter.isLocked === true,
  };
}

export function readPersistedChapterRow(row: ChapterRow): PersistedChapter {
  return {
    chapterId: row.id,
    chapterHistoryId: row.chapterHistoryId ?? undefined,
    savedVersions: Array.isArray(row.savedVersions)
      ? (row.savedVersions as unknown as PersistedChapter['savedVersions'])
      : undefined,
    chapterNo: row.chapterNo,
    title: row.title,
    content: row.content,
    summary: row.summary,
    summarySource: row.summarySource ?? undefined,
    summaryUpdatedAt: row.summaryUpdatedAt?.toISOString(),
    summaryContentVersion: row.summaryContentVersion ?? undefined,
    summaryInputFingerprint: row.summaryInputFingerprint ?? undefined,
    summaryIndexPending: row.summaryIndexPending || undefined,
    summaryIdentityPending: row.summaryIdentityPending || undefined,
    structuredInfo:
      row.structuredInfo &&
      typeof row.structuredInfo === 'object' &&
      !Array.isArray(row.structuredInfo)
        ? (row.structuredInfo as unknown as ChapterStructuredInfoPersisted)
        : undefined,
    updatedAt: row.updatedAt.toISOString(),
    isLocked: row.isLocked,
  };
}

export async function upsertChapterInPostgres(
  prisma: PrismaClient,
  projectId: string,
  chapter: PersistedChapter,
  projectPatch?: {
    outlineSummary?: string;
    indexVersion?: number;
    lastIndexedAt?: string | null;
    incrementIndexVersion?: boolean;
  },
  basis?: SavedChapterText | FormalChapterBasis,
  effects?: { legacyPersonaContentHash?: string; workbenchDraft?: ChapterStructuredInfoPersisted }
): Promise<{
  chapterNo: number;
  chapterId?: string;
  structuredInfo?: ChapterStructuredInfoPersisted;
  indexVersion?: number;
}> {
  const row = buildChapterRow(projectId, chapter);
  return prisma.$transaction(async (tx) => {
    const createOnly = Boolean(basis && 'type' in basis && basis.type === 'absent');
    let { chapterId, chapterNo } = chapter;
    let indexVersion: number | undefined;
    let structuredInfo = chapter.structuredInfo;
    let draftToConsume = effects?.workbenchDraft;
    if (createOnly) {
      const project = await lockProjectDerivedState(tx, projectId);
      if (!project) throw new ChapterEditConflictError('Project no longer exists');
      const currentDraft = parseWorkbenchStructuredFromPg(project.workbenchStructuredJson)?.[
        chapter.chapterNo
      ];
      if (!structuredInfo && currentDraft) {
        structuredInfo = currentDraft;
        draftToConsume = currentDraft;
        row.structuredInfo = currentDraft as unknown as Prisma.InputJsonValue;
      }
    }
    if (projectPatch) {
      const savedProject = await tx.project.update({
        where: { id: projectId },
        data: {
          ...(projectPatch.outlineSummary !== undefined
            ? { outlineSummary: projectPatch.outlineSummary }
            : {}),
          ...(projectPatch.incrementIndexVersion
            ? { indexVersion: { increment: 1 } }
            : projectPatch.indexVersion !== undefined
              ? { indexVersion: projectPatch.indexVersion }
              : {}),
          ...(projectPatch.lastIndexedAt !== undefined
            ? {
                lastIndexedAt: projectPatch.lastIndexedAt
                  ? new Date(projectPatch.lastIndexedAt)
                  : null,
              }
            : {}),
        },
      });
      if (projectPatch.incrementIndexVersion) indexVersion = savedProject.indexVersion;
    } else if ((effects?.workbenchDraft || effects?.legacyPersonaContentHash) && !createOnly) {
      // Graph commits lock the parent before the chapter. Draft cleanup also touches both rows.
      await tx.$queryRaw`SELECT id FROM projects WHERE id = ${projectId} FOR NO KEY UPDATE`;
    }
    const update = {
      chapterHistoryId: row.chapterHistoryId,
      savedVersions: row.savedVersions,
      title: row.title,
      content: row.content,
      summary: row.summary,
      summarySource: row.summarySource,
      summaryUpdatedAt: row.summaryUpdatedAt,
      summaryContentVersion: row.summaryContentVersion,
      summaryInputFingerprint: row.summaryInputFingerprint,
      summaryIndexPending: row.summaryIndexPending,
      summaryIdentityPending: row.summaryIdentityPending,
      structuredInfo: row.structuredInfo,
      updatedAt: row.updatedAt,
      ...(basis && 'type' in basis ? {} : { isLocked: row.isLocked }),
    };
    if (basis && 'type' in basis && basis.type === 'absent') {
      const existing = await readLockedDerivedChapter(tx, projectId, chapter.chapterNo);
      if (existing) {
        if (!isLegacyWorkbenchChapter(existing)) {
          throw new ChapterEditConflictError('Chapter already exists');
        }
        structuredInfo ??= existing.structuredInfo as unknown as ChapterStructuredInfoPersisted;
        const promoted = await tx.chapter.updateMany({
          where: { id: existing.id, projectId, chapterNo: chapter.chapterNo },
          data: { ...update, structuredInfo: structuredInfo as unknown as Prisma.InputJsonValue },
        });
        if (promoted.count !== 1) throw new ChapterEditConflictError('Chapter already exists');
        chapterId = existing.id;
      } else {
        const { count } = await tx.chapter.createMany({ data: [row], skipDuplicates: true });
        if (count !== 1) throw new ChapterEditConflictError('Chapter already exists');
      }
    } else if (basis) {
      const stableId = 'type' in basis ? basis.chapterId : undefined;
      const { count } = await tx.chapter.updateMany({
        where: {
          projectId,
          ...(stableId ? { id: stableId } : { chapterNo }),
          title: basis.title,
          content: basis.content,
          ...('type' in basis
            ? { chapterHistoryId: basis.chapterHistoryId, updatedAt: basis.updatedAt }
            : {}),
        },
        data: update,
      });
      if (count !== 1) throw new ChapterEditConflictError('Saved chapter basis changed');
      if (stableId) {
        const saved = await tx.chapter.findUniqueOrThrow({
          where: { id: stableId },
          select: { chapterNo: true },
        });
        chapterId = stableId;
        chapterNo = saved.chapterNo;
      }
    } else {
      await tx.chapter.upsert({
        where: { projectId_chapterNo: { projectId, chapterNo: chapter.chapterNo } },
        create: row,
        update,
      });
    }

    if (effects?.legacyPersonaContentHash) {
      await tx.$executeRaw`
        UPDATE personas SET chapter_states = (
          SELECT jsonb_agg(CASE
            WHEN state->'chapterNo' = to_jsonb(${chapterNo}::int)
              AND coalesce(state->>'sourceContentHash', '') = ''
            THEN jsonb_set(state, '{sourceContentHash}', to_jsonb(${effects.legacyPersonaContentHash}::text))
            ELSE state END ORDER BY ordinal)
          FROM jsonb_array_elements(personas.chapter_states) WITH ORDINALITY AS entry(state, ordinal)
        )
        WHERE project_id = ${projectId} AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(personas.chapter_states) = 'array'
              THEN personas.chapter_states ELSE '[]'::jsonb END
          ) AS entry(state)
          WHERE state->'chapterNo' = to_jsonb(${chapterNo}::int)
            AND coalesce(state->>'sourceContentHash', '') = ''
        )
      `;
    }
    if (draftToConsume) {
      const key = String(chapterNo);
      const draft = JSON.stringify(draftToConsume);
      await tx.$executeRaw`
        UPDATE projects SET workbench_structured_json = workbench_structured_json - ${key}::text
        WHERE id = ${projectId} AND workbench_structured_json -> ${key}::text = ${draft}::jsonb
      `;
    }
    return {
      chapterId,
      chapterNo,
      structuredInfo,
      ...(indexVersion !== undefined ? { indexVersion } : {}),
    };
  }, WORKSPACE_PG_CHAPTER_TX_OPTIONS);
}

export async function updateProjectOutlineInPostgres(
  prisma: PrismaClient,
  projectId: string,
  outlineSummary: string
): Promise<void> {
  await prisma.project.update({
    where: { id: projectId },
    data: { outlineSummary },
  });
}

export async function persistChapterDirectoryChanges(
  tx: Prisma.TransactionClient,
  projectId: string,
  before: PersistedChapter[],
  after: PersistedChapter[],
  rewrittenChapterIds: ReadonlySet<string>
) {
  const beforeById = new Map(
    before.map((chapter) => [identifyChapter(projectId, chapter), chapter])
  );
  const afterById = new Map(after.map((chapter) => [identifyChapter(projectId, chapter), chapter]));

  for (const [id, chapter] of beforeById) {
    if (afterById.has(id)) continue;
    const removed = await tx.chapter.deleteMany({
      where: { projectId, id, updatedAt: new Date(chapter.updatedAt) },
    });
    if (removed.count !== 1) throw new ChapterEditConflictError('Chapter changed before deletion');
  }

  // Free occupied display numbers without changing any formal body or revision.
  const taken = new Set(before.map(({ chapterNo }) => chapterNo));
  let temporaryNo = -1;
  for (const [id, chapter] of afterById) {
    const original = beforeById.get(id);
    if (!original || original.chapterNo === chapter.chapterNo) continue;
    while (taken.has(temporaryNo)) temporaryNo -= 1;
    const moved = await tx.chapter.updateMany({
      where: { projectId, id },
      data: { chapterNo: temporaryNo },
    });
    if (moved.count !== 1) throw new ChapterEditConflictError('Chapter changed before renumbering');
    temporaryNo -= 1;
  }

  for (const [id, chapter] of afterById) {
    const original = beforeById.get(id);
    if (!original) {
      const created = await tx.chapter.createMany({
        data: [{ ...buildChapterRow(projectId, chapter), id }],
        skipDuplicates: true,
      });
      if (created.count !== 1) throw new ChapterEditConflictError('Chapter already exists');
      continue;
    }
    const rewritten = rewrittenChapterIds.has(id);
    const structuredInfoChanged = !isDeepStrictEqual(
      original.structuredInfo,
      chapter.structuredInfo
    );
    if (!rewritten && original.chapterNo === chapter.chapterNo && !structuredInfoChanged) continue;
    const row = buildChapterRow(projectId, chapter);
    const formalFields = { ...row, projectId: undefined, id: undefined, isLocked: undefined };
    const updated = await tx.chapter.updateMany({
      where: {
        projectId,
        id,
        ...(rewritten ? { updatedAt: new Date(original.updatedAt) } : {}),
      },
      data: rewritten
        ? formalFields
        : {
            ...(original.chapterNo !== chapter.chapterNo ? { chapterNo: chapter.chapterNo } : {}),
            ...(structuredInfoChanged
              ? { structuredInfo: row.structuredInfo ?? Prisma.JsonNull }
              : {}),
          },
    });
    if (updated.count !== 1)
      throw new ChapterEditConflictError('Chapter changed before directory update');
  }
}

export async function syncPersonasToPostgres(
  prisma: PrismaClient,
  projectId: string,
  personas: PersistedPersona[]
): Promise<void> {
  await prisma.$transaction(
    (tx) => writePersonaRows(tx, projectId, personas),
    WORKSPACE_PG_FULL_TX_OPTIONS
  );
}

export interface ProjectGraph {
  personas: PersonaRecord[];
  relationEvents: RelationEventRecord[];
}

export interface GraphRecordChanges<T> {
  created: T[];
  updated: Array<{ before: T; after: T }>;
  removed: T[];
}

export function graphRecordChanges<T extends { id: string }>(
  before: T[],
  after: T[]
): GraphRecordChanges<T> {
  const remaining = new Map(before.map((row) => [row.id, row]));
  const changes: GraphRecordChanges<T> = { created: [], updated: [], removed: [] };
  for (const row of after) {
    const prior = remaining.get(row.id);
    remaining.delete(row.id);
    if (!prior) changes.created.push(row);
    else if (!isDeepStrictEqual(prior, row)) changes.updated.push({ before: prior, after: row });
  }
  changes.removed = [...remaining.values()];
  return changes;
}

export function changedGraphFields<T extends object>(before: T, after: T): Partial<T> {
  const changes: Partial<T> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof T>) {
    if (!isDeepStrictEqual(before[key], after[key])) changes[key] = after[key];
  }
  return changes;
}

export async function loadProjectGraphFromPostgres(
  tx: Prisma.TransactionClient,
  projectId: string
): Promise<ProjectGraph> {
  const personas = await tx.persona.findMany({
    where: { projectId },
    orderBy: { createdAt: 'asc' },
  });
  const events = await tx.relationEvent.findMany({
    where: { projectId },
    orderBy: { createdAt: 'asc' },
  });
  return {
    personas: personas.map((row) => ({
      id: row.id,
      name: row.name,
      profile: row.profile,
      state: row.state.trim() ? row.state : '待更新',
      tone: row.tone ?? undefined,
      constraints: (row.constraints as string[] | null) ?? undefined,
      status: row.status as PersonaRecord['status'],
      ...normalizePersonaGraphFields({
        relationEventIds: (row.relationEventIds as string[]) ?? [],
        appearedChapterNos: (row.appearedChapterNos as number[]) ?? [],
        lastAppearedChapterNo: row.lastAppearedChapterNo,
      }),
      chapterStates: Array.isArray(row.chapterStates)
        ? (row.chapterStates as unknown as PersonaRecord['chapterStates'])
        : undefined,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })),
    relationEvents: events.map((row) => {
      const protagonist = row.protagonist.trim() || '主角';
      const counterparty = row.counterparty.trim();
      return {
        ...row,
        protagonist,
        counterparty,
        actors: resolveRelationEventActors(row.actors, protagonist, counterparty),
        evidenceSnippet: row.evidenceSnippet ?? undefined,
      };
    }),
  };
}

export async function persistProjectGraphChanges(
  tx: Prisma.TransactionClient,
  projectId: string,
  personas: GraphRecordChanges<PersonaRecord>,
  events: GraphRecordChanges<RelationEventRecord>
): Promise<void> {
  for (const row of personas.created) {
    await tx.persona.create({ data: { id: row.id, projectId, ...personaColumns(row) } });
  }
  for (const { before, after } of personas.updated) {
    const data = changedGraphFields(personaColumns(before), personaColumns(after));
    if (Object.keys(data).length === 0) continue;
    const result = await tx.persona.updateMany({ where: { id: after.id, projectId }, data });
    if (result.count !== 1) throw new Error('Persona changed before persistence');
  }
  for (const row of events.created) {
    await tx.relationEvent.create({
      data: { id: row.id, projectId, ...relationEventColumns(row) },
    });
  }
  for (const { before, after } of events.updated) {
    const data = changedGraphFields(relationEventColumns(before), relationEventColumns(after));
    if (Object.keys(data).length === 0) continue;
    const result = await tx.relationEvent.updateMany({ where: { id: after.id, projectId }, data });
    if (result.count !== 1) throw new Error('Relationship event changed before persistence');
  }
  if (events.removed.length) {
    await tx.relationEvent.deleteMany({
      where: { projectId, id: { in: events.removed.map(({ id }) => id) } },
    });
  }
  if (personas.removed.length) {
    await tx.persona.deleteMany({
      where: { projectId, id: { in: personas.removed.map(({ id }) => id) } },
    });
  }
}

function personaColumns(per: PersistedPersona | PersonaRecord) {
  return {
    name: per.name,
    profile: per.profile,
    state: per.state?.trim() ? per.state : '待更新',
    tone: per.tone ?? null,
    constraints: per.constraints ?? Prisma.JsonNull,
    status: per.status,
    relationEventIds: per.relationEventIds ?? [],
    appearedChapterNos: per.appearedChapterNos ?? [],
    lastAppearedChapterNo: per.lastAppearedChapterNo ?? null,
    chapterStates: (per.chapterStates as unknown as Prisma.InputJsonValue) ?? Prisma.JsonNull,
    createdAt: new Date(per.createdAt),
    updatedAt: new Date(per.updatedAt),
  };
}

function relationEventColumns(event: PersistedRelationEvent | RelationEventRecord) {
  return {
    protagonist: event.protagonist,
    counterparty: event.counterparty,
    actors: event.actors,
    summary: event.summary,
    evidenceSnippet: event.evidenceSnippet ?? null,
    chapterNo: event.chapterNo,
    protagonistPersonaId: event.protagonistPersonaId ?? null,
    counterpartyPersonaId: event.counterpartyPersonaId ?? null,
    createdAt: new Date(event.createdAt),
    updatedAt: new Date(event.updatedAt),
    deletedAt: event.deletedAt ? new Date(event.deletedAt) : null,
  };
}

async function writePersonaRows(
  tx: Prisma.TransactionClient,
  projectId: string,
  personas: PersistedPersona[]
) {
  for (const per of personas) {
    const data = personaColumns(per);
    await tx.persona.upsert({
      where: { id: per.id },
      create: { id: per.id, projectId, ...data },
      update: data,
    });
  }
}

export async function loadWorkspaceFromPostgres(
  prisma: PrismaClient
): Promise<PersistedProjectState | null> {
  const count = await prisma.project.count();
  if (count === 0) {
    return null;
  }

  const rows = await prisma.project.findMany({
    include: {
      members: { orderBy: { createdAt: 'asc' } },
      settings: true,
      personas: { orderBy: { createdAt: 'asc' } },
      chapters: { orderBy: { chapterNo: 'asc' } },
      indexJobs: { orderBy: { createdAt: 'desc' } },
      summaryJobs: { orderBy: { createdAt: 'desc' } },
      relationEvents: { orderBy: { createdAt: 'asc' } },
    },
    orderBy: { createdAt: 'asc' },
  });

  const projects = rows.map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  }));

  const members: PersistedProjectState['members'] = [];
  const settings: PersistedProjectState['settings'] = {};
  const personas: PersistedProjectState['personas'] = {};
  const knowledge: PersistedProjectState['knowledge'] = {};
  const indexJobs: PersistedProjectState['indexJobs'] = {};
  const summarizeJobs: PersistedProjectState['summarizeJobs'] = {};
  const relationEvents: PersistedProjectState['relationEvents'] = {};

  const identityRelations: PersistedProjectState['identityRelations'] = {};

  for (const p of rows) {
    for (const m of p.members) {
      members.push({
        userId: m.userId,
        projectId: m.projectId,
        role: m.role as 'owner' | 'editor' | 'viewer',
        createdAt: m.createdAt.toISOString(),
      });
    }

    if (p.settings) {
      settings[p.id] = readProjectSettingsRow(p.settings);
    }

    const workbenchStructuredByChapter = parseWorkbenchStructuredFromPg(p.workbenchStructuredJson);

    personas[p.id] = p.personas.map((per) => ({
      id: per.id,
      name: per.name,
      profile: per.profile,
      state: per.state,
      tone: per.tone ?? undefined,
      constraints: (per.constraints as string[] | null) ?? undefined,
      status: per.status as 'draft' | 'published',
      relationEventIds: (per.relationEventIds as string[]) ?? [],
      appearedChapterNos: (per.appearedChapterNos as number[]) ?? [],
      lastAppearedChapterNo: per.lastAppearedChapterNo ?? null,
      chapterStates: Array.isArray(per.chapterStates)
        ? (per.chapterStates as PersistedProjectState['personas'][string][number]['chapterStates'])
        : undefined,
      createdAt: per.createdAt.toISOString(),
      updatedAt: per.updatedAt.toISOString(),
    }));

    knowledge[p.id] = {
      outlineSummary: p.outlineSummary,
      chapters: p.chapters.map(readPersistedChapterRow),
      ...(workbenchStructuredByChapter ? { workbenchStructuredByChapter } : {}),
      indexVersion: p.indexVersion,
      lastIndexedAt: p.lastIndexedAt ? p.lastIndexedAt.toISOString() : null,
    };

    indexJobs[p.id] = p.indexJobs.map((j) => ({
      id: j.id,
      projectId: j.projectId,
      mode: j.mode,
      status: j.status,
      totalChapters: j.totalChapters,
      processedChapters: j.processedChapters,
      createdAt: j.createdAt.toISOString(),
      completedAt: j.completedAt ? j.completedAt.toISOString() : null,
      errorMessage: j.errorMessage,
    }));

    summarizeJobs[p.id] = p.summaryJobs.map(readSummaryJobRow);

    relationEvents[p.id] = p.relationEvents.map((e) => ({
      id: e.id,
      projectId: e.projectId,
      protagonist: e.protagonist,
      counterparty: e.counterparty,
      actors: (e.actors as string[]) ?? [],
      summary: e.summary,
      evidenceSnippet: e.evidenceSnippet ?? undefined,
      chapterNo: e.chapterNo,
      protagonistPersonaId: e.protagonistPersonaId ?? null,
      counterpartyPersonaId: e.counterpartyPersonaId ?? null,
      createdAt: e.createdAt.toISOString(),
      updatedAt: e.updatedAt.toISOString(),
      deletedAt: e.deletedAt ? e.deletedAt.toISOString() : null,
    }));

    identityRelations[p.id] = parseIdentityRelationsFromPg(p.identityRelationsJson);
  }

  return {
    projects,
    members,
    settings,
    personas,
    knowledge,
    indexJobs,
    summarizeJobs,
    relationEvents,
    identityRelations,
  };
}

export async function syncWorkspaceToPostgres(
  prisma: PrismaClient,
  payload: PersistedProjectState,
  mode: 'migration' | 'runtime' = 'migration'
): Promise<void> {
  if (payload.projects.length === 0) {
    if (mode === 'migration') await prisma.project.deleteMany();
    return;
  }

  await prisma.$transaction(async (tx) => {
    if (mode === 'migration') {
      await tx.project.deleteMany({ where: { id: { notIn: payload.projects.map((p) => p.id) } } });
    }

    const projectIds: string[] = [];
    for (const p of payload.projects) {
      const k = payload.knowledge[p.id];
      const workspace = {
        indexVersion: k?.indexVersion ?? 0,
        lastIndexedAt: k?.lastIndexedAt ? new Date(k.lastIndexedAt) : null,
        ...(mode === 'migration'
          ? {
              outlineSummary: k?.outlineSummary ?? '',
              workbenchStructuredJson:
                serializeWorkbenchStructuredForPg(k?.workbenchStructuredByChapter) ??
                Prisma.JsonNull,
              identityRelationsJson: serializeIdentityRelationsForPg(
                payload.identityRelations[p.id]
              ),
            }
          : {}),
      };
      if (mode === 'runtime') {
        const updated = await tx.project.updateMany({ where: { id: p.id }, data: workspace });
        if (updated.count > 0) projectIds.push(p.id);
        continue;
      }

      const metadata = {
        name: p.name,
        description: p.description ?? '',
        updatedAt: new Date(p.updatedAt),
      };
      await tx.project.upsert({
        where: { id: p.id },
        create: {
          id: p.id,
          createdAt: new Date(p.createdAt),
          ...metadata,
          ...workspace,
        },
        update: { ...metadata, ...workspace },
      });
      projectIds.push(p.id);
    }

    if (projectIds.length === 0) return;

    if (mode === 'migration') {
      await tx.projectMember.deleteMany({ where: { projectId: { in: projectIds } } });
      const memberRows = payload.members
        .filter((m) => projectIds.includes(m.projectId))
        .map((m) => ({
          userId: m.userId,
          projectId: m.projectId,
          role: m.role,
          createdAt: new Date(m.createdAt),
        }));
      if (memberRows.length > 0) {
        await tx.projectMember.createMany({ data: memberRows });
      }
      for (const projectId of projectIds) {
        const settings = payload.settings[projectId];
        if (settings) await persistProjectSettingsInPostgres(tx, projectId, settings);
      }
    }

    if (mode === 'migration') {
      await tx.persona.deleteMany({ where: { projectId: { in: projectIds } } });
      const personaRows = projectIds.flatMap((projectId) =>
        (payload.personas[projectId] ?? []).map((persona) => ({
          id: persona.id,
          projectId,
          ...personaColumns(persona),
        }))
      );
      if (personaRows.length > 0) await tx.persona.createMany({ data: personaRows });
    }

    if (mode === 'migration') {
      await tx.chapter.deleteMany({ where: { projectId: { in: projectIds } } });
      const chapterRows: Prisma.ChapterCreateManyInput[] = [];
      for (const pid of projectIds) {
        const k = payload.knowledge[pid];
        for (const ch of k?.chapters ?? []) {
          chapterRows.push({ ...buildChapterRow(pid, ch), id: identifyChapter(pid, ch) });
        }
      }
      if (chapterRows.length > 0) {
        await createManyInBatches(chapterRows, CHAPTER_CREATE_MANY_BATCH_SIZE, (batch) =>
          tx.chapter.createMany({ data: batch })
        );
      }
    }

    await tx.indexJob.deleteMany({ where: { projectId: { in: projectIds } } });
    const indexRows: Prisma.IndexJobCreateManyInput[] = [];
    for (const pid of projectIds) {
      for (const j of payload.indexJobs[pid] ?? []) {
        indexRows.push({
          id: j.id,
          projectId: pid,
          mode: j.mode,
          status: j.status,
          totalChapters: j.totalChapters,
          processedChapters: j.processedChapters,
          createdAt: new Date(j.createdAt),
          completedAt: j.completedAt ? new Date(j.completedAt) : null,
          errorMessage: j.errorMessage,
        });
      }
    }
    if (indexRows.length > 0) {
      await tx.indexJob.createMany({ data: indexRows });
    }

    if (mode === 'migration') {
      await tx.summaryJob.deleteMany({ where: { projectId: { in: projectIds } } });
      const summaryRows = projectIds.flatMap((projectId) =>
        (payload.summarizeJobs[projectId] ?? []).map((job) => summaryJobCreateData(job, projectId))
      );
      if (summaryRows.length > 0) await tx.summaryJob.createMany({ data: summaryRows });
    }

    if (mode === 'migration') {
      await tx.relationEvent.deleteMany({ where: { projectId: { in: projectIds } } });
      const relationRows = projectIds.flatMap((projectId) =>
        (payload.relationEvents[projectId] ?? []).map((event) => ({
          id: event.id,
          projectId,
          ...relationEventColumns(event),
        }))
      );
      if (relationRows.length > 0) await tx.relationEvent.createMany({ data: relationRows });
    }
  }, WORKSPACE_PG_FULL_TX_OPTIONS);
}
