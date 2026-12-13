import axios, { type AxiosInstance } from 'axios';
import { WORKER_TOKEN_HEADER } from '../config/worker-auth';
import type { ChunkResult } from './ingestion.processor';
import type { IngestionJobData } from './types';

interface IngestionSource {
  id: string;
  projectId: string;
  title: string;
  content: string;
  docType: string;
  version: number;
  indexAttemptId: string;
  indexAttemptVersion: number;
}

type IndexResult =
  | { status: 'completed'; chunks: ChunkResult['chunks'] }
  | { status: 'failed'; errorMessage: string };

interface RetainedIndexAttempts {
  id: string;
  publishedIndexAttemptId: string | null;
  activeIndexAttemptId: string | null;
}

function isAttemptId(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && value.length > 0);
}

export class ObsoleteIngestionAssignmentError extends Error {
  constructor() {
    super('Document indexing assignment is obsolete');
  }
}

export class DocumentIndexApi {
  private readonly client: AxiosInstance;

  constructor(apiBaseUrl: string, workerToken: string) {
    this.client = axios.create({
      baseURL: apiBaseUrl,
      headers: { [WORKER_TOKEN_HEADER]: workerToken },
      maxRedirects: 0,
      timeout: 5000,
    });
    this.client.interceptors.response.use(undefined, (error: unknown) => {
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      if (status === 404) return Promise.reject(new ObsoleteIngestionAssignmentError());
      // Axios errors include the request's credential-bearing config.
      return Promise.reject(
        new Error(status ? `文档索引接口不可用（HTTP ${status}）` : '文档索引接口不可用')
      );
    });
  }

  async readSource(job: IngestionJobData): Promise<IngestionSource> {
    const response = await this.client.get<{ data: IngestionSource }>(
      `/api/internal/documents/${encodeURIComponent(job.targetId)}/ingestion-source`,
      { params: { projectId: job.projectId, version: job.version, attemptId: job.attemptId } }
    );
    const source = response.data?.data;
    if (!source || typeof source.title !== 'string' || typeof source.content !== 'string') {
      throw new Error('文档索引接口未返回有效正文');
    }
    if (
      source.id !== job.targetId ||
      source.projectId !== job.projectId ||
      source.indexAttemptId !== job.attemptId ||
      source.indexAttemptVersion !== job.version
    ) {
      throw new ObsoleteIngestionAssignmentError();
    }
    return source;
  }

  async commitResult(job: IngestionJobData, result: IndexResult): Promise<void> {
    await this.client.put(`/api/documents/${encodeURIComponent(job.targetId)}/index-result`, {
      ...result,
      projectId: job.projectId,
      version: job.version,
      attemptId: job.attemptId,
    });
  }

  async readRetainedAttempts(
    projectId: string,
    documentIds: string[]
  ): Promise<Map<string, RetainedIndexAttempts>> {
    const response = await this.client.post<{ data: unknown }>(
      `/api/internal/projects/${encodeURIComponent(projectId)}/documents/retained-index-attempts`,
      { documentIds }
    );
    const rows = response.data?.data;
    if (!Array.isArray(rows)) throw new Error('无效的索引保留范围');
    const scope = new Set(documentIds);
    const retained = new Map<string, RetainedIndexAttempts>();
    for (const row of rows) {
      if (
        !row ||
        !scope.has(row.id) ||
        retained.has(row.id) ||
        !isAttemptId(row.publishedIndexAttemptId) ||
        !isAttemptId(row.activeIndexAttemptId)
      ) {
        throw new Error('无效的索引保留范围');
      }
      retained.set(row.id, row);
    }
    return retained;
  }
}
