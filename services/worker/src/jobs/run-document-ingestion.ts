import axios from 'axios';
import type { replaceDocumentVectorsInQdrant } from '../retrieval/qdrant-sync';
import { ObsoleteIngestionAssignmentError, type DocumentIndexApi } from './document-index-api';
import { IngestionProcessor } from './ingestion.processor';
import { parseIngestionJob } from './types';

interface DocumentIngestionOptions {
  documents: DocumentIndexApi;
  writeVectors: typeof replaceDocumentVectorsInQdrant;
  finalAttempt: boolean;
  onProgress?: (progress: number) => void;
}

export async function runDocumentIngestionJob(
  payload: unknown,
  options: DocumentIngestionOptions
): Promise<Record<string, unknown>> {
  const job = parseIngestionJob(payload);
  if (!job) return { status: 'skipped' };

  try {
    const result = await new IngestionProcessor(options.documents).processDocument(
      job,
      options.onProgress
    );
    const firstChunkType = result.chunks[0]?.metadata?.doc_type;
    await options.writeVectors({
      projectId: result.projectId,
      documentId: result.documentId,
      documentType: typeof firstChunkType === 'string' ? firstChunkType : 'document',
      versionId: result.documentVersion,
      attemptId: job.attemptId,
      docTitle: result.documentTitle,
      language: (process.env.DEFAULT_LANGUAGE || 'zh').trim() || 'zh',
      chunks: result.chunks,
    });
    await options.documents.commitResult(job, { status: 'completed', chunks: result.chunks });
    return {
      documentId: result.documentId,
      chunkCount: result.chunks.length,
      status: 'completed',
    };
  } catch (error) {
    if (error instanceof ObsoleteIngestionAssignmentError) return { status: 'skipped' };
    const failure = axios.isAxiosError(error)
      ? new Error(
          `索引请求失败${error.response?.status ? `（HTTP ${error.response.status}）` : ''}`
        )
      : error;
    if (options.finalAttempt) {
      await options.documents
        .commitResult(job, {
          status: 'failed',
          errorMessage: failure instanceof Error ? failure.message : '索引失败',
        })
        .catch(() => undefined);
    }
    throw failure;
  }
}
