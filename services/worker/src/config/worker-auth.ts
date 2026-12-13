import { createHash, timingSafeEqual } from 'node:crypto';
import { assertProductionAuthCredential } from '@aether-quill/config';

export const WORKER_TOKEN_HEADER = 'x-aq-worker-token';

export function readWorkerToken(): string {
  assertProductionAuthCredential('DOCS_WORKER_TOKEN');
  return process.env.DOCS_WORKER_TOKEN?.trim() ?? '';
}

export function hasWorkerToken(expected: string, presented: string | undefined): boolean {
  if (!expected || !presented) return false;
  return timingSafeEqual(
    createHash('sha256').update(expected).digest(),
    createHash('sha256').update(presented).digest()
  );
}
