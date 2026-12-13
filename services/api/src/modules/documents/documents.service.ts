import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import axios from 'axios';
import { ProjectsService } from '../projects/projects.service';
import { listDocumentIdsForProject } from '../projects/project-delete.util';
import {
  DocumentRecord,
  ChunkRecord,
  DocumentVersion,
  ReindexResult,
  IndexStatus,
  CommitIndexResultInput,
  DocumentIndexAssignment,
} from './documents.entity';
import { PrismaService } from '../../prisma/prisma.service';
import { usePostgresPersistence } from '../../persistence/use-postgres';
import {
  deleteDocumentFromPostgres,
  documentFromPostgres,
  loadDocumentsFromPostgres,
  syncSingleDocumentToPostgres,
  type DocumentWriteBasis,
  type PersistedDocumentsPayload,
  type RestoredDocumentsState,
} from '../../persistence/documents-pg-sync';
import { createAsyncSerialQueue } from '../../persistence/async-serial-queue';
import {
  DEFAULT_USER_DOC_TYPE,
  docTypeForIngestion,
  normalizeDocType,
} from './documents-type.util';
import { nextIndexStatusAfterContentChange } from './documents-index-status.util';

const ACTIVE_INDEX_STATUSES: string[] = ['pending', 'stale', 'indexing'];
type IndexRetentionDocument = Pick<
  DocumentRecord,
  'id' | 'publishedIndexAttemptId' | 'indexAttemptId'
> & { indexStatus: string };

interface PersistedDocumentState {
  documents: Array<{
    id: string;
    projectId: string;
    title: string;
    content: string;
    docType?: string;
    indexStatus: IndexStatus;
    version: number;
    indexAttemptId?: string | null;
    indexAttemptVersion?: number | null;
    publishedIndexAttemptId?: string | null;
    publishedIndexVersion?: number | null;
    versionedIndexing?: boolean;
    createdAt: string;
    updatedAt: string;
  }>;
  versions: Record<
    string,
    Array<{
      version: number;
      title: string;
      content: string;
      createdAt: string;
    }>
  >;
  chunks: Record<
    string,
    Array<{
      id: string;
      documentId: string;
      content: string;
      metadata: Record<string, unknown>;
      createdAt: string;
    }>
  >;
}

@Injectable()
export class DocumentsService implements OnModuleInit, OnModuleDestroy {
  private readonly storagePath = join(resolve(process.cwd()), 'data', 'documents.json');
  private readonly jsonDocumentSnapshotReadable: boolean = true;

  private readonly documents: DocumentRecord[] = [];
  private readonly versions = new Map<string, DocumentVersion[]>();
  private readonly chunks = new Map<string, ChunkRecord[]>();
  /** PG 全量同步串行队列：避免并发 fire-and-forget 旧快照覆盖新快照 */
  private readonly pgSyncQueue = createAsyncSerialQueue();
  private readonly documentOperations = new Map<string, Promise<void>>();

  private async serializeDocument<T>(id: string, action: () => Promise<T>): Promise<T> {
    const previous = this.documentOperations.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.documentOperations.set(id, current);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.documentOperations.get(id) === current) this.documentOperations.delete(id);
    }
  }

  /** 同文档保存后自动索引防抖 */
  private readonly reindexTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly dispatching = new Set<string>();
  private recoveryTimer?: ReturnType<typeof setInterval>;
  private recovering = false;
  private stopping = false;
  private static readonly REINDEX_DEBOUNCE_MS = 800;
  private static readonly DISPATCH_RETRY_MS = 12_000;

  constructor(
    private readonly projectsService: ProjectsService,
    private readonly prisma: PrismaService
  ) {
    if (usePostgresPersistence()) {
      return;
    }
    const restored = this.restoreStateFromDisk();
    this.jsonDocumentSnapshotReadable = restored !== undefined;
    if (restored) {
      this.applyRestored(restored);
    }
  }

  async onModuleInit() {
    await this.projectsService.persistenceReady;
    if (!usePostgresPersistence()) {
      await this.recoverJsonProjectDocumentCleanup();
    } else {
      try {
        const fromPg = await loadDocumentsFromPostgres(this.prisma);
        if (fromPg) this.applyRestored(fromPg);
      } catch (err) {
        console.error('[persistence] documents PG 初始化失败', err);
      }
    }
    this.recoveryTimer = setInterval(
      () => void this.recoverIndexDispatch(),
      DocumentsService.DISPATCH_RETRY_MS
    );
    this.recoveryTimer.unref();
    void this.recoverIndexDispatch();
  }

  onModuleDestroy(): void {
    this.stopping = true;
    clearInterval(this.recoveryTimer);
    for (const id of this.reindexTimers.keys()) this.clearAutoReindex(id);
  }

  private applyRestored(restored: RestoredDocumentsState) {
    this.documents.splice(0, this.documents.length, ...restored.documents);
    this.versions.clear();
    this.chunks.clear();
    this.hydrateMap(this.versions, restored.versions);
    this.hydrateMap(this.chunks, restored.chunks);
  }

  findAll(projectId: string): DocumentRecord[] {
    this.projectsService.findOne(projectId);
    return this.documents.filter((doc) => doc.projectId === projectId);
  }

  async readProjectDocuments(projectId: string, ids?: string[]): Promise<DocumentRecord[]> {
    if (!usePostgresPersistence()) {
      return this.findAll(projectId).filter((doc) => !ids || ids.includes(doc.id));
    }
    await this.assertCommittedProject(projectId);
    const rows = await this.prisma.document.findMany({
      where: { projectId, ...(ids && { id: { in: ids } }) },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(documentFromPostgres);
  }

  async readPublishedIndex(projectId: string) {
    if (!usePostgresPersistence()) {
      return this.findAll(projectId)
        .filter(
          ({ id, publishedIndexAttemptId }) =>
            publishedIndexAttemptId || this.chunks.get(id)?.length
        )
        .map(({ id, publishedIndexAttemptId }) => ({
          id,
          publishedIndexAttemptId: publishedIndexAttemptId ?? null,
        }));
    }
    await this.assertCommittedProject(projectId);
    return this.prisma.document.findMany({
      where: {
        projectId,
        OR: [{ publishedIndexAttemptId: { not: null } }, { chunks: { some: {} } }],
      },
      select: { id: true, publishedIndexAttemptId: true },
    });
  }

  async readRetainedIndexAttempts(projectId: string, documentIds: string[]) {
    const ids = [...new Set(documentIds)];
    let documents: IndexRetentionDocument[];
    if (usePostgresPersistence()) {
      documents = await this.prisma.$queryRaw<IndexRetentionDocument[]>`
        SELECT d.id, d.index_status AS "indexStatus",
          d.index_attempt_id AS "indexAttemptId",
          d.published_index_attempt_id AS "publishedIndexAttemptId"
        FROM documents d
        JOIN projects p ON p.id = d.project_id
        WHERE p.id = ${projectId} AND d.id IN (${Prisma.join(ids)})
      `;
    } else {
      try {
        documents = this.findAll(projectId).filter(({ id }) => ids.includes(id));
      } catch (error) {
        if (!(error instanceof NotFoundException)) throw error;
        return [];
      }
    }
    return documents.map(({ id, indexStatus, indexAttemptId, publishedIndexAttemptId }) => ({
      id,
      publishedIndexAttemptId: publishedIndexAttemptId ?? null,
      activeIndexAttemptId: ACTIVE_INDEX_STATUSES.includes(indexStatus)
        ? (indexAttemptId ?? null)
        : null,
    }));
  }

  private async assertCommittedProject(projectId: string): Promise<void> {
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: { id: true },
    });
    if (!project) throw new NotFoundException(`未找到项目: ${projectId}`);
  }

  async readDocument(documentId: string): Promise<DocumentRecord> {
    if (!usePostgresPersistence()) return this.findById(documentId);
    const row = await this.prisma.document.findUnique({ where: { id: documentId } });
    if (!row) throw new NotFoundException(`未找到文档: ${documentId}`);
    return documentFromPostgres(row);
  }

  private async loadCommittedDocument(documentId: string): Promise<DocumentRecord> {
    if (!usePostgresPersistence()) return this.findById(documentId);
    const restored = await loadDocumentsFromPostgres(this.prisma, { id: documentId });
    const current = restored?.documents[0];
    if (!restored || !current) throw new NotFoundException(`未找到文档: ${documentId}`);
    const cached = this.documents.find(({ id }) => id === documentId);
    if (cached) Object.assign(cached, current);
    else this.documents.push(current);
    this.versions.set(documentId, restored.versions[documentId]);
    this.chunks.set(documentId, restored.chunks[documentId]);
    return cached ?? current;
  }

  findByProject(projectId: string, documentId: string): DocumentRecord {
    this.projectsService.findOne(projectId);
    const doc = this.documents.find((d) => d.id === documentId && d.projectId === projectId);
    if (!doc) {
      throw new NotFoundException(`未找到文档: ${documentId}`);
    }
    return doc;
  }

  findById(documentId: string): DocumentRecord {
    const doc = this.documents.find((d) => d.id === documentId);
    if (!doc) {
      throw new NotFoundException(`未找到文档: ${documentId}`);
    }
    this.projectsService.findOne(doc.projectId);
    return doc;
  }

  checkProjectUserAccess(projectId: string, userId: string, write = false): void {
    this.projectsService.checkAccess(
      projectId,
      userId,
      write ? ['owner', 'editor'] : ['owner', 'editor', 'viewer']
    );
  }

  async withProjectUserAccess<T>(
    projectId: string,
    userId: string,
    write: boolean,
    action: () => T
  ): Promise<T> {
    const authorized = () => {
      this.checkProjectUserAccess(projectId, userId, write);
      return action();
    };
    if (!usePostgresPersistence()) return authorized();
    const run = await this.projectsService.prepareCommittedProjectAccess(projectId, userId);
    return run(authorized);
  }

  async withDocumentUserAccess<T>(
    documentId: string,
    userId: string,
    write: boolean,
    action: () => T
  ): Promise<T> {
    try {
      const doc = usePostgresPersistence()
        ? await this.prisma.document.findUnique({
            where: { id: documentId },
            select: { projectId: true },
          })
        : this.findById(documentId);
      if (!doc) throw new NotFoundException();
      return await this.withProjectUserAccess(doc.projectId, userId, write, action);
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
      throw new NotFoundException(`未找到文档: ${documentId}`);
    }
  }

  async create(
    projectId: string,
    payload: { title: string; content: string; docType?: string; personaId?: string | null }
  ): Promise<DocumentRecord> {
    this.projectsService.findOne(projectId);

    const title = payload.title?.trim();
    const content = payload.content?.trim();
    if (!title) {
      throw new BadRequestException('title 不能为空');
    }
    if (!content) {
      throw new BadRequestException('content 不能为空');
    }

    const now = new Date();
    const docType = normalizeDocType(payload.docType);
    const personaId = this.resolvePersonaIdForDocument(projectId, docType, payload.personaId);

    const doc: DocumentRecord = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      projectId,
      title,
      content,
      docType,
      personaId,
      indexStatus: 'pending',
      version: 1,
      createdAt: now,
      updatedAt: now,
      ...this.newIndexAttempt(1),
    };

    const history = [{ version: 1, title, content, createdAt: now }];
    await this.persistDocument(doc, history, undefined, () => {
      this.documents.push(doc);
      this.versions.set(doc.id, history);
    });
    this.scheduleAutoReindex(doc.id);
    return doc;
  }

  async update(
    documentId: string,
    payload: { title?: string; content?: string; docType?: string; personaId?: string | null }
  ): Promise<DocumentRecord> {
    return this.serializeDocument(documentId, () => this.updateSerial(documentId, payload));
  }

  private async updateSerial(
    documentId: string,
    payload: { title?: string; content?: string; docType?: string; personaId?: string | null }
  ): Promise<DocumentRecord> {
    const doc = await this.loadCommittedDocument(documentId);
    const next = { ...doc };

    const now = new Date();
    let contentChanged = false;
    if (payload.title !== undefined) {
      const nextTitle = payload.title.trim() || doc.title;
      if (nextTitle !== doc.title) {
        contentChanged = true;
      }
      next.title = nextTitle;
    }
    if (payload.content !== undefined) {
      if (payload.content !== doc.content) {
        contentChanged = true;
      }
      next.content = payload.content;
    }
    if (payload.docType !== undefined) {
      const nextType = normalizeDocType(payload.docType);
      if (nextType !== doc.docType) {
        contentChanged = true;
      }
      next.docType = nextType;
    }
    if (payload.personaId !== undefined) {
      next.personaId = this.resolvePersonaIdForDocument(
        doc.projectId,
        next.docType,
        payload.personaId
      );
    }

    next.version += 1;
    next.updatedAt = now;

    if (contentChanged) {
      Object.assign(next, this.newIndexAttempt(next.version));
      next.indexStatus = doc.publishedIndexAttemptId
        ? 'stale'
        : nextIndexStatusAfterContentChange(doc.indexStatus);
    }

    const docVersions = [...(this.versions.get(documentId) || [])];
    docVersions.push({
      version: next.version,
      title: next.title,
      content: next.content,
      createdAt: now,
    });
    await this.persistDocument(next, docVersions, doc, () => {
      Object.assign(doc, next);
      this.versions.set(documentId, docVersions);
    });
    if (contentChanged) {
      this.scheduleAutoReindex(documentId);
    }
    return doc;
  }

  commitPostgresProjectRemoval(projectId: string, commit: () => Promise<void>): Promise<void> {
    return this.pgSyncQueue.enqueue(async () => {
      await commit();
      this.forgetProjectDocuments(projectId);
    });
  }

  async recoverJsonProjectDocumentCleanup(): Promise<void> {
    // An unreadable snapshot cannot safely be compacted from the empty cache.
    if (!this.jsonDocumentSnapshotReadable) return;
    const projectIds = this.projectsService.getPendingJsonProjectDocumentCleanup();
    if (!projectIds.length) return;

    for (const projectId of projectIds) this.forgetProjectDocuments(projectId);
    try {
      await this.persistStateAndAwaitPgSync();
      this.projectsService.completeJsonProjectDocumentCleanup(projectIds);
    } catch (error) {
      // The workspace deletion is committed and the documents are no longer
      // visible. Keep its durable cleanup intent so restart can retry.
      console.error('[persistence] 已删除项目的文档文件清理待重试', error);
    }
  }

  private forgetProjectDocuments(projectId: string): void {
    const documentIds = listDocumentIdsForProject(this.documents, projectId);
    for (const documentId of documentIds) {
      this.clearAutoReindex(documentId);
      const index = this.documents.findIndex((doc) => doc.id === documentId);
      if (index !== -1) this.documents.splice(index, 1);
      this.versions.delete(documentId);
      this.chunks.delete(documentId);
    }
  }

  async remove(documentId: string): Promise<void> {
    return this.serializeDocument(documentId, () => this.removeSerial(documentId));
  }

  private async removeSerial(documentId: string): Promise<void> {
    await this.readDocument(documentId);
    const payload = this.buildPersistedPayload();
    payload.documents = payload.documents.filter(({ id }) => id !== documentId);
    delete payload.versions[documentId];
    delete payload.chunks[documentId];
    await this.persistStateAndAwaitPgSync({
      deletedDocumentIds: [documentId],
      payload,
      onPersisted: () => {
        this.clearAutoReindex(documentId);
        const index = this.documents.findIndex(({ id }) => id === documentId);
        if (index !== -1) this.documents.splice(index, 1);
        this.versions.delete(documentId);
        this.chunks.delete(documentId);
      },
    });
  }

  /** 保存后排队自动索引；同文档短时间多次保存合并为一次 */
  private scheduleAutoReindex(documentId: string): void {
    this.clearAutoReindex(documentId);
    const timer = setTimeout(() => {
      this.reindexTimers.delete(documentId);
      void this.dispatchIndex(documentId);
    }, DocumentsService.REINDEX_DEBOUNCE_MS);
    timer.unref();
    this.reindexTimers.set(documentId, timer);
  }

  private clearAutoReindex(documentId: string): void {
    const prev = this.reindexTimers.get(documentId);
    if (prev) {
      clearTimeout(prev);
      this.reindexTimers.delete(documentId);
    }
  }

  async reindex(documentId: string): Promise<ReindexResult> {
    await this.serializeDocument(documentId, async () => {
      const doc = await this.loadCommittedDocument(documentId);
      const next: DocumentRecord = {
        ...doc,
        ...this.newIndexAttempt(doc.version),
        indexStatus: 'indexing',
        updatedAt: new Date(),
      };
      await this.persistDocument(next, undefined, doc, () => Object.assign(doc, next));
      this.clearAutoReindex(documentId);
    });
    void this.dispatchIndex(documentId);
    return { documentId, indexStatus: 'indexing' };
  }

  private newIndexAttempt(version: number) {
    return { indexAttemptId: randomUUID(), indexAttemptVersion: version, versionedIndexing: true };
  }

  private async recoverIndexDispatch(): Promise<void> {
    if (this.recovering || this.stopping) return;
    this.recovering = true;
    try {
      const documents = usePostgresPersistence()
        ? await this.prisma.document.findMany({
            where: { indexStatus: { in: ACTIVE_INDEX_STATUSES } },
            select: { id: true },
          })
        : this.documents.filter(({ indexStatus }) => ACTIVE_INDEX_STATUSES.includes(indexStatus));
      for (let start = 0; start < documents.length && !this.stopping; start += 8) {
        await Promise.all(
          documents.slice(start, start + 8).map(({ id }) => this.dispatchIndex(id))
        );
      }
    } catch {
      console.warn('[documents] 无法读取待派发索引，将重试');
    } finally {
      this.recovering = false;
    }
  }

  private async dispatchIndex(documentId: string): Promise<void> {
    if (this.stopping || this.dispatching.has(documentId) || this.reindexTimers.has(documentId))
      return;
    this.dispatching.add(documentId);
    try {
      const assignment = await this.serializeDocument(documentId, async () => {
        const doc = await this.loadCommittedDocument(documentId);
        if (!ACTIVE_INDEX_STATUSES.includes(doc.indexStatus)) return;
        if (
          doc.indexStatus !== 'indexing' ||
          !doc.indexAttemptId ||
          doc.indexAttemptVersion == null
        ) {
          const attempt =
            doc.indexAttemptId && doc.indexAttemptVersion != null
              ? {}
              : this.newIndexAttempt(doc.version);
          const next: DocumentRecord = { ...doc, ...attempt, indexStatus: 'indexing' };
          await this.persistDocument(next, undefined, doc, () => Object.assign(doc, next));
        }
        return {
          projectId: doc.projectId,
          version: doc.indexAttemptVersion!,
          attemptId: doc.indexAttemptId!,
        };
      });
      if (!assignment || this.stopping) return;
      const workerUrl = process.env.WORKER_URL || 'http://localhost:3002';
      const workerToken = process.env.DOCS_WORKER_TOKEN?.trim();
      const response = await axios.post<{ job?: { status?: string } }>(
        `${workerUrl}/api/jobs`,
        {
          type: 'ingestion',
          targetType: 'document',
          targetId: documentId,
          mode: 'full',
          ...assignment,
        },
        { headers: { 'x-aq-worker-token': workerToken }, maxRedirects: 0, timeout: 5000 }
      );
      // BullMQ can finish its retries while the API is unavailable for the failure callback.
      if (response.data?.job?.status === 'failed') {
        await this.commitAssignedIndexResult(documentId, { ...assignment, status: 'failed' });
      }
    } catch (error) {
      // A timeout can follow a successful queue write. Retry the same identity.
      if (!(error instanceof NotFoundException) && !(error instanceof ConflictException)) {
        console.warn(`[documents] 索引派发待重试 document=${documentId}`);
      }
    } finally {
      this.dispatching.delete(documentId);
    }
  }

  getChunks(documentId: string): ChunkRecord[] {
    this.findById(documentId);
    return this.chunks.get(documentId) || [];
  }

  getVersions(documentId: string): DocumentVersion[] {
    this.findById(documentId);
    return this.versions.get(documentId) || [];
  }

  async readDocumentGraph(documentId: string) {
    if (!usePostgresPersistence()) {
      return { versions: this.getVersions(documentId), chunks: this.getChunks(documentId) };
    }
    const graph = await loadDocumentsFromPostgres(this.prisma, { id: documentId });
    if (!graph) throw new NotFoundException(`未找到文档: ${documentId}`);
    return { versions: graph.versions[documentId], chunks: graph.chunks[documentId] };
  }

  async batchGet(
    projectId: string,
    documentIds: string[]
  ): Promise<Array<{ id: string; title: string; content: string; type: string; docType: string }>> {
    const uniqueIds = [...new Set(documentIds.map((id) => id.trim()).filter(Boolean))].slice(0, 50);
    if (uniqueIds.length === 0) {
      throw new BadRequestException('documentIds 不能为空');
    }

    const docs = await this.readProjectDocuments(projectId, uniqueIds);
    const byId = new Map(docs.map((doc) => [doc.id, doc]));
    const out: Array<{
      id: string;
      title: string;
      content: string;
      type: string;
      docType: string;
    }> = [];
    for (const id of uniqueIds) {
      const doc = byId.get(id);
      if (!doc) {
        continue;
      }
      const docType = doc.docType ?? DEFAULT_USER_DOC_TYPE;
      out.push({
        id: doc.id,
        title: doc.title,
        content: doc.content,
        type: docTypeForIngestion(docType, doc.title, doc.content),
        docType,
      });
    }
    return out;
  }

  async commitIndexResult(
    documentId: string,
    payload: CommitIndexResultInput
  ): Promise<DocumentRecord> {
    return this.serializeDocument(documentId, () =>
      this.commitIndexResultSerial(documentId, payload)
    );
  }

  readIndexSource(documentId: string, assignment: DocumentIndexAssignment) {
    return this.serializeDocument(documentId, async () => {
      const doc = await this.readDocument(documentId);
      this.checkIndexAssignment(doc, assignment);
      if (usePostgresPersistence()) await this.assertCommittedProject(doc.projectId);
      const { id, projectId, title, content, docType } = doc;
      return {
        id,
        projectId,
        title,
        content,
        docType,
        version: assignment.version,
        indexAttemptId: assignment.attemptId,
        indexAttemptVersion: assignment.version,
      };
    });
  }

  commitAssignedIndexResult(
    documentId: string,
    payload: CommitIndexResultInput & DocumentIndexAssignment
  ): Promise<DocumentRecord> {
    return this.serializeDocument(documentId, async () => {
      const doc = await this.loadCommittedDocument(documentId);
      this.checkIndexAssignment(doc, payload);
      if (usePostgresPersistence()) await this.assertCommittedProject(doc.projectId);
      return this.commitIndexResultSerial(documentId, payload, doc);
    });
  }

  private checkIndexAssignment(doc: DocumentRecord, assignment: DocumentIndexAssignment): void {
    if (
      doc.projectId !== assignment.projectId ||
      doc.indexStatus !== 'indexing' ||
      !doc.indexAttemptId ||
      doc.indexAttemptId !== assignment.attemptId ||
      doc.indexAttemptVersion !== assignment.version
    ) {
      throw new NotFoundException('未找到当前索引任务');
    }
  }

  private async commitIndexResultSerial(
    documentId: string,
    payload: CommitIndexResultInput,
    committed?: DocumentRecord
  ): Promise<DocumentRecord> {
    const doc = committed ?? (await this.loadCommittedDocument(documentId));
    if (
      (doc.versionedIndexing || payload.attemptId !== undefined || payload.version !== undefined) &&
      (!doc.indexAttemptId ||
        payload.version !== doc.indexAttemptVersion ||
        payload.attemptId !== doc.indexAttemptId)
    ) {
      return doc;
    }
    const now = new Date();

    const nextDoc: DocumentRecord = {
      ...doc,
      indexAttemptId: null,
      indexAttemptVersion: null,
      indexStatus: payload.status === 'failed' ? 'failed' : 'completed',
      updatedAt: now,
      ...(payload.status === 'completed'
        ? { publishedIndexVersion: doc.indexAttemptVersion ?? null }
        : {}),
      ...(payload.status !== 'failed' && doc.indexAttemptId
        ? { publishedIndexAttemptId: doc.indexAttemptId }
        : {}),
    };
    const nextChunks =
      payload.status === 'failed'
        ? undefined
        : (payload.chunks || []).map((chunk) => {
            const metadata = { ...chunk.metadata };
            delete metadata.publishedIndexVersion;
            return {
              id: chunk.id,
              documentId,
              content: chunk.content,
              metadata: {
                ...metadata,
                ...(doc.indexAttemptVersion != null
                  ? { publishedIndexVersion: doc.indexAttemptVersion }
                  : {}),
                ...(chunk.embedding ? { embedding: chunk.embedding } : {}),
              },
              createdAt: now,
            };
          });
    const snapshot = this.buildPersistedPayload(nextDoc);
    if (nextChunks)
      snapshot.chunks[documentId] = nextChunks.map((chunk) => ({
        ...chunk,
        createdAt: chunk.createdAt.toISOString(),
      }));
    await this.persistStateAndAwaitPgSync({
      documentIds: [documentId],
      basis: doc,
      writeChunks: nextChunks !== undefined,
      payload: snapshot,
      onPersisted: () => {
        Object.assign(doc, nextDoc);
        if (nextChunks) this.chunks.set(documentId, nextChunks);
      },
    });
    return doc;
  }

  private generateChunks(doc: DocumentRecord): ChunkRecord[] {
    const content = doc.content;
    const chunkSize = 500;
    const chunks: ChunkRecord[] = [];
    const now = new Date();

    for (let i = 0; i < content.length; i += chunkSize) {
      const chunkContent = content.slice(i, i + chunkSize);
      if (chunkContent.trim().length === 0) continue;

      chunks.push({
        id: `${doc.id}-chunk-${i / chunkSize}`,
        documentId: doc.id,
        content: chunkContent,
        metadata: {
          index: i / chunkSize,
          total: Math.ceil(content.length / chunkSize),
          docTitle: doc.title,
        },
        createdAt: now,
      });
    }

    if (chunks.length === 0) {
      chunks.push({
        id: `${doc.id}-chunk-0`,
        documentId: doc.id,
        content: doc.content,
        metadata: { index: 0, total: 1, docTitle: doc.title },
        createdAt: now,
      });
    }

    return chunks;
  }

  /** 关键写：落库完成后再返回；PG 模式下经串行队列，防止旧快照覆盖 */
  private resolvePersonaIdForDocument(
    projectId: string,
    docType: string,
    personaId: string | null | undefined
  ): string | null {
    if (personaId === undefined) {
      return null;
    }
    const normalized = personaId?.trim() || null;
    if (!normalized) {
      return null;
    }
    if (docType !== 'persona_card') {
      throw new BadRequestException('仅 persona_card 文档可设置 personaId');
    }
    const personas = this.projectsService.getPersonas(projectId);
    if (!personas.some((p) => p.id === normalized)) {
      throw new BadRequestException(`personaId 不属于本项目: ${normalized}`);
    }
    return normalized;
  }

  /** JSON 恢复提交档案，PostgreSQL 只处理显式文档范围。 */
  private async persistDocument(
    next: DocumentRecord,
    history: DocumentVersion[] | undefined,
    basis: DocumentWriteBasis | undefined,
    onPersisted: () => void
  ): Promise<void> {
    const payload = this.buildPersistedPayload(next);
    if (history) {
      payload.versions[next.id] = history.map((version) => ({
        ...version,
        createdAt: version.createdAt.toISOString(),
      }));
    }
    await this.persistStateAndAwaitPgSync({
      documentIds: [next.id],
      basis,
      writeVersions: history !== undefined,
      payload,
      onPersisted,
    });
  }

  private async persistStateAndAwaitPgSync(options?: {
    documentIds?: string[];
    deletedDocumentIds?: string[];
    basis?: DocumentWriteBasis;
    writeVersions?: boolean;
    writeChunks?: boolean;
    payload?: PersistedDocumentsPayload;
    onPersisted?: () => void;
  }): Promise<void> {
    const payload = options?.payload ?? this.buildPersistedPayload();
    if (!usePostgresPersistence()) {
      const targetDir = dirname(this.storagePath);
      if (!existsSync(targetDir)) {
        mkdirSync(targetDir, { recursive: true });
      }
      const tempPath = `${this.storagePath}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tempPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', flag: 'wx' });
        for (let attempt = 0; ; attempt++) {
          try {
            renameSync(tempPath, this.storagePath);
            break;
          } catch (error) {
            if (
              process.platform !== 'win32' ||
              (error as NodeJS.ErrnoException).code !== 'EPERM' ||
              attempt >= 4
            )
              throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
          }
        }
      } finally {
        try {
          if (existsSync(tempPath)) unlinkSync(tempPath);
        } catch {
          // Preserve the original persistence error if cleanup fails.
        }
      }
      options?.onPersisted?.();
      return;
    }

    try {
      await this.pgSyncQueue.enqueue(async () => {
        const deletedIds = options?.deletedDocumentIds ?? [];
        for (const documentId of deletedIds) {
          await deleteDocumentFromPostgres(this.prisma, documentId);
        }
        const documentIds = options?.documentIds;
        if (documentIds && documentIds.length > 0) {
          for (const documentId of documentIds) {
            const document = payload.documents.find(({ id }) => id === documentId);
            if (document && !options?.basis) this.projectsService.findOne(document.projectId);
            const written = await syncSingleDocumentToPostgres(this.prisma, payload, documentId, {
              basis: options?.basis,
              requireProject: !options?.basis,
              versions: options?.writeVersions ?? false,
              chunks: options?.writeChunks ?? false,
            });
            if (!written) {
              if (!options?.basis) throw new NotFoundException('未找到项目');
              throw new ConflictException({
                code: 1206,
                msg: '文档已经更新，请刷新后重试',
              });
            }
          }
          return;
        }
        if (deletedIds.length === 0) {
          throw new Error('[persistence] PostgreSQL 文档写入需要明确记录范围');
        }
      });
      options?.onPersisted?.();
    } catch (err) {
      if (!(err instanceof NotFoundException) && !(err instanceof ConflictException)) {
        console.error('[persistence] documents PG 同步失败', err);
      }
      throw err;
    }
  }

  private buildPersistedPayload(replacement?: DocumentRecord): PersistedDocumentsPayload {
    const postgresScoped = replacement && usePostgresPersistence();
    const documents = postgresScoped
      ? [replacement]
      : replacement && !this.documents.some(({ id }) => id === replacement.id)
        ? [...this.documents, replacement]
        : this.documents;
    const payload: PersistedDocumentsPayload = {
      documents: documents.map((current) => {
        const doc = replacement?.id === current.id ? replacement : current;
        return {
          ...doc,
          createdAt: doc.createdAt.toISOString(),
          updatedAt: doc.updatedAt.toISOString(),
        };
      }),
      versions: {},
      chunks: {},
    };

    for (const [docId, docVersions] of this.versions.entries()) {
      if (postgresScoped && docId !== replacement.id) continue;
      payload.versions[docId] = docVersions.map((v) => ({
        ...v,
        createdAt: v.createdAt.toISOString(),
      }));
    }

    for (const [docId, docChunks] of this.chunks.entries()) {
      if (postgresScoped && docId !== replacement.id) continue;
      payload.chunks[docId] = docChunks.map((c) => ({
        ...c,
        createdAt: c.createdAt.toISOString(),
      }));
    }

    return payload;
  }

  private restoreStateFromDisk(): RestoredDocumentsState | null | undefined {
    try {
      const raw = readFileSync(this.storagePath, 'utf8');
      const parsed = JSON.parse(raw) as PersistedDocumentState;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
      return {
        documents: (parsed.documents || []).map((doc) => ({
          ...doc,
          docType: normalizeDocType((doc as { docType?: string }).docType),
          createdAt: new Date(doc.createdAt),
          updatedAt: new Date(doc.updatedAt),
        })),
        versions: Object.fromEntries(
          Object.entries(parsed.versions || {}).map(([docId, versions]) => [
            docId,
            (versions || []).map((v) => ({
              ...v,
              createdAt: new Date(v.createdAt),
            })),
          ])
        ),
        chunks: Object.fromEntries(
          Object.entries(parsed.chunks || {}).map(([docId, chunks]) => [
            docId,
            (chunks || []).map((c) => ({
              ...c,
              createdAt: new Date(c.createdAt),
            })),
          ])
        ),
      };
    } catch (error) {
      return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? null : undefined;
    }
  }

  private hydrateMap<T>(target: Map<string, T>, source: Record<string, T>) {
    for (const [key, value] of Object.entries(source)) {
      target.set(key, value);
    }
  }
}
