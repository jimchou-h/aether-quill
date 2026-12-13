import { createHmac, timingSafeEqual } from 'node:crypto';
import { assertProductionAuthCredential } from '@aether-quill/config';

const DOCUMENT_SCOPE_HEADER = 'x-aq-docs-scope';
const DOCUMENT_SCOPE_PURPOSE = 'aether-quill:documents:read:v1';
const DOCUMENT_SCOPE_LIFETIME_MS = 5 * 60 * 1000;

export function assertDocumentAuthConfig(env: NodeJS.ProcessEnv = process.env): void {
  const keys = ['DOCS_WORKER_TOKEN', 'DOCS_RAG_TOKEN', 'DOCS_SCOPE_SIGNING_SECRET'] as const;
  const configured = new Map<string, string>();
  const jwt = env.JWT_SECRET?.trim();
  if (jwt) configured.set(jwt, 'JWT_SECRET');
  for (const key of keys) {
    assertProductionAuthCredential(key, env);
    const value = env[key]?.trim();
    if (!value) continue;
    if (value.length < 32) throw new Error(`${key} must contain at least 32 characters`);
    const sharedWith = configured.get(value);
    if (sharedWith) throw new Error(`${key} and ${sharedWith} must be distinct`);
    configured.set(value, key);
  }
}

function signScope(payload: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(payload).digest();
}

export function documentScopeHeaders(projectId: string): Record<string, string> {
  const secret = process.env.DOCS_SCOPE_SIGNING_SECRET?.trim();
  if (!secret || !projectId) return {};

  const payload = Buffer.from(
    JSON.stringify({
      purpose: DOCUMENT_SCOPE_PURPOSE,
      projectId,
      expiresAt: Date.now() + DOCUMENT_SCOPE_LIFETIME_MS,
    })
  ).toString('base64url');
  return {
    [DOCUMENT_SCOPE_HEADER]: `${payload}.${signScope(payload, secret).toString('base64url')}`,
  };
}

export function verifyDocumentScope(grant: string, projectId: string): boolean {
  const secret = process.env.DOCS_SCOPE_SIGNING_SECRET?.trim();
  if (!secret || !projectId || grant.length > 2048) return false;

  const parts = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(grant);
  if (!parts) return false;

  const [, payload, encodedSignature] = parts;
  const signature = Buffer.from(encodedSignature, 'base64url');
  const expected = signScope(payload, secret);
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) return false;

  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof claims !== 'object' || !claims) return false;
    const { purpose, projectId: scopeProjectId, expiresAt } = claims as Record<string, unknown>;
    const now = Date.now();
    return (
      purpose === DOCUMENT_SCOPE_PURPOSE &&
      scopeProjectId === projectId &&
      typeof expiresAt === 'number' &&
      Number.isSafeInteger(expiresAt) &&
      expiresAt > now &&
      expiresAt <= now + DOCUMENT_SCOPE_LIFETIME_MS
    );
  } catch {
    return false;
  }
}
