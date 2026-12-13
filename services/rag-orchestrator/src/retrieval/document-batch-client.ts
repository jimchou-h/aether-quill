import type { IncomingHttpHeaders } from 'node:http';
import { assertProductionAuthCredential } from '@aether-quill/config';
import axios from 'axios';

export type DocumentReadCredentials = { authorization: string } | { projectScope: string };

export function assertDocumentRagAuthEnv(env: NodeJS.ProcessEnv = process.env): void {
  assertProductionAuthCredential('DOCS_RAG_TOKEN', env);
}

export function readDocumentCredentials(
  headers: IncomingHttpHeaders
): DocumentReadCredentials | undefined {
  const token = /^Bearer[ \t]+([^\s,]+)$/i.exec(headers.authorization?.trim() ?? '')?.[1];
  if (token) return { authorization: `Bearer ${token}` };

  const scope = headers['x-aq-docs-scope'];
  if (typeof scope === 'string' && scope.trim()) return { projectScope: scope.trim() };
  return undefined;
}

function documentRequestHeaders(
  credentials?: DocumentReadCredentials
): Record<string, string> | undefined {
  const serviceToken = process.env.DOCS_RAG_TOKEN?.trim();
  if (!credentials || !serviceToken) return undefined;
  return {
    'x-aq-rag-token': serviceToken,
    ...('authorization' in credentials
      ? { Authorization: credentials.authorization }
      : { 'x-aq-docs-scope': credentials.projectScope }),
  };
}

export async function fetchPublishedIndexDocuments(
  apiBaseUrl: string,
  projectId: string,
  credentials?: DocumentReadCredentials,
  signal?: AbortSignal
): Promise<unknown[]> {
  const headers = documentRequestHeaders(credentials);
  if (!headers || signal?.aborted) return [];

  const response = await axios.get(
    `${apiBaseUrl}/api/internal/projects/${encodeURIComponent(projectId)}/documents/published-index`,
    { headers, timeout: 5000, maxRedirects: 0, ...(signal ? { signal } : {}) }
  );
  const documents: unknown = Array.isArray(response.data) ? response.data : response.data?.data;
  if (!Array.isArray(documents)) throw new Error('Invalid published index response');
  return documents;
}

export function documentRetrievalErrorDetails(error: unknown) {
  if (!axios.isAxiosError(error)) return { code: 'UNEXPECTED_ERROR' };
  return { status: error.response?.status, code: error.code };
}

export interface BatchDocumentRecord {
  id: string;
  title: string;
  content: string;
  type: string;
}

export async function fetchDocumentsBatch(
  apiBaseUrl: string,
  projectId: string,
  documentIds: string[],
  credentials?: DocumentReadCredentials
): Promise<BatchDocumentRecord[]> {
  const ids = [...new Set(documentIds.map((id) => id.trim()).filter(Boolean))];
  const headers = documentRequestHeaders(credentials);
  if (ids.length === 0 || !headers) {
    return [];
  }

  const res = await axios.post(
    `${apiBaseUrl}/api/internal/projects/${encodeURIComponent(projectId)}/documents/batch-get`,
    { documentIds: ids },
    { headers, timeout: 15_000, maxRedirects: 0 }
  );
  const envelope = res.data;
  const data = envelope?.data ?? envelope;
  const documents = data?.documents;
  if (!Array.isArray(documents)) {
    return [];
  }
  return documents.map((d: Record<string, unknown>) => ({
    id: String(d.id ?? ''),
    title: String(d.title ?? ''),
    content: String(d.content ?? ''),
    type: String(d.type ?? 'document'),
  }));
}
