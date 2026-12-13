import { assertProductionAuthCredential } from '@aether-quill/config';
import { documentScopeHeaders } from './document-scope';

const RAG_GATEWAY_HEADER = 'x-aq-rag-gateway-token';

export function assertRagGatewayAuthConfig(env: NodeJS.ProcessEnv = process.env): void {
  assertProductionAuthCredential('RAG_GATEWAY_TOKEN', env);
  const token = env.RAG_GATEWAY_TOKEN?.trim();
  if (!token) return;
  if (token.length < 32) throw new Error('RAG_GATEWAY_TOKEN must contain at least 32 characters');
  const otherKeys = [
    'JWT_SECRET',
    'DOCS_WORKER_TOKEN',
    'DOCS_RAG_TOKEN',
    'DOCS_SCOPE_SIGNING_SECRET',
  ];
  const sharedWith = otherKeys.find((key) => env[key]?.trim() === token);
  if (sharedWith) throw new Error(`RAG_GATEWAY_TOKEN and ${sharedWith} must be distinct`);
}

export function ragGatewayHeaders(projectId?: string): Record<string, string> {
  const token = process.env.RAG_GATEWAY_TOKEN?.trim();
  return {
    ...(token ? { [RAG_GATEWAY_HEADER]: token } : {}),
    ...(projectId ? documentScopeHeaders(projectId) : {}),
  };
}

export function ragGatewayRequestOptions(projectId?: string) {
  const headers = ragGatewayHeaders(projectId);
  return Object.keys(headers).length ? { headers, maxRedirects: 0 } : {};
}
