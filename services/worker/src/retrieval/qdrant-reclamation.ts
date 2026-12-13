import type { QdrantClient } from '@qdrant/js-client-rest';
import type { DocumentIndexApi } from '../jobs/document-index-api';
import { projectChunksCollectionName } from './qdrant-sync';

const PAGE_SIZE = 128;
const DOCUMENT_TYPES = new Set(['document', 'persona_card', 'world_doc', 'outline_doc']);
type ReclamationClient = Pick<QdrantClient, 'getCollections' | 'scroll' | 'delete'>;
type RetentionSource = Pick<DocumentIndexApi, 'readRetainedAttempts'>;

interface IndexedPoint {
  id: string | number;
  documentId: string;
  attemptId: string | null;
}

function isWorkerDocumentChunk(documentId: string, docType: unknown, chunkId: unknown): boolean {
  const prefix = `${documentId}-seg-`;
  return (
    typeof docType === 'string' &&
    DOCUMENT_TYPES.has(docType) &&
    typeof chunkId === 'string' &&
    chunkId.startsWith(prefix) &&
    /^\d+$/.test(chunkId.slice(prefix.length))
  );
}

async function reclaimCollection(
  qdrant: ReclamationClient,
  documents: RetentionSource,
  name: string
): Promise<number> {
  let offset: string | number | undefined;
  let removed = 0;
  do {
    const page = await qdrant.scroll(name, {
      limit: PAGE_SIZE,
      offset,
      with_payload: ['project_id', 'document_id', 'index_attempt_id', 'doc_type', 'chunk_id'],
      with_vector: false,
    });
    const next = page.next_page_offset;
    if (next != null && typeof next !== 'number' && typeof next !== 'string') {
      throw new Error('向量集合返回了无效的分页标识');
    }
    offset = next ?? undefined;
    const projects = new Map<string, IndexedPoint[]>();
    for (const { id, payload } of page.points) {
      const {
        project_id: projectId,
        document_id: documentId,
        index_attempt_id: attempt,
        doc_type: docType,
        chunk_id: chunkId,
      } = payload ?? {};
      if (
        typeof projectId !== 'string' ||
        !projectId ||
        projectChunksCollectionName(projectId) !== name ||
        typeof documentId !== 'string' ||
        !documentId ||
        !isWorkerDocumentChunk(documentId, docType, chunkId) ||
        (attempt != null && (typeof attempt !== 'string' || !attempt))
      )
        continue;
      const point = { id, documentId, attemptId: attempt ?? null };
      const points = projects.get(projectId);
      if (points) points.push(point);
      else projects.set(projectId, [point]);
    }

    const expired: Array<string | number> = [];
    for (const [projectId, points] of projects) {
      // Only consider points observed before the committed state read. An
      // attempt which already wrote points cannot become current again.
      const ids = [...new Set(points.map(({ documentId }) => documentId))];
      const retained = await documents.readRetainedAttempts(projectId, ids);
      for (const point of points) {
        const current = retained.get(point.documentId);
        if (
          current &&
          (current.publishedIndexAttemptId === point.attemptId ||
            (point.attemptId !== null && current.activeIndexAttemptId === point.attemptId))
        )
          continue;
        expired.push(point.id);
      }
    }
    if (expired.length) {
      await qdrant.delete(name, { points: expired, wait: true });
      removed += expired.length;
    }
  } while (offset !== undefined);
  return removed;
}

export async function reclaimRetiredDocumentVectors(
  qdrant: ReclamationClient,
  documents: RetentionSource
): Promise<number> {
  const { collections } = await qdrant.getCollections();
  let removed = 0;
  let failed = 0;
  for (const { name } of collections) {
    if (!/^aq_[a-zA-Z0-9_-]+_chunks$/.test(name)) continue;
    try {
      removed += await reclaimCollection(qdrant, documents, name);
    } catch {
      failed++;
    }
  }
  if (failed) throw new Error(`${failed} 个向量集合的回收待重试`);
  return removed;
}
