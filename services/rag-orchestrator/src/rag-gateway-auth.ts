import { createHash, timingSafeEqual } from 'node:crypto';
import { assertProductionAuthCredential } from '@aether-quill/config';
import type { RequestHandler } from 'express';

const tokenDigest = (token: string) => createHash('sha256').update(token).digest();

export function createRagGatewayAuth(env: NodeJS.ProcessEnv = process.env): RequestHandler {
  assertProductionAuthCredential('RAG_GATEWAY_TOKEN', env);
  const expectedToken = env.RAG_GATEWAY_TOKEN?.trim();

  const expectedDigest = expectedToken ? tokenDigest(expectedToken) : undefined;
  return (req, res, next) => {
    const token = req.get('x-aq-rag-gateway-token');
    if (!token || !expectedDigest || !timingSafeEqual(expectedDigest, tokenDigest(token))) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    next();
  };
}
