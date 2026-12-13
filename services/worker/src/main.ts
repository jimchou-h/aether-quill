import { assertRagInfrastructureEnv, getResolvedRagInfrastructureEnv } from '@aether-quill/config';
import { createWorkerApp } from './app';
import { loadEnv } from './config/load-env';
import { readWorkerToken } from './config/worker-auth';
import { DocumentIndexApi } from './jobs/document-index-api';
import { QueueService } from './queue/queue.service';
import { reclaimRetiredDocumentVectors } from './retrieval/qdrant-reclamation';
import { createQdrantClient, createQdrantReadinessCheck } from './retrieval/qdrant-sync';

loadEnv();
const workerToken = readWorkerToken();
assertRagInfrastructureEnv('worker');

// 不要读通用 PORT：Cursor / pnpm 会注入随机端口，API 默认仍连 localhost:3002。
const PORT = process.env.WORKER_PORT || 3002;
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const API_BASE_URL = process.env.API_BASE_URL || 'http://localhost:3000';

async function start(): Promise<void> {
  const queueService = new QueueService({
    redisUrl: REDIS_URL,
    apiBaseUrl: API_BASE_URL,
    workerToken,
  });
  const checkQdrant = createQdrantReadinessCheck();
  const app = createWorkerApp(queueService, workerToken, async () => {
    const [redis, qdrant] = await Promise.all([queueService.isRedisReady(), checkQdrant()]);
    return { redis: redis ? 'ok' : 'unavailable', qdrant: qdrant ? 'ok' : 'unavailable' };
  });

  const qdrant = createQdrantClient(getResolvedRagInfrastructureEnv().qdrantUrl, 5000);
  const documents = new DocumentIndexApi(API_BASE_URL, workerToken);
  let reclaiming = false;
  async function reclaim() {
    if (reclaiming) return;
    reclaiming = true;
    try {
      await reclaimRetiredDocumentVectors(qdrant, documents);
    } catch {
      console.warn('[worker] 过期向量回收待重试');
    } finally {
      reclaiming = false;
    }
  }
  const reclamation = setInterval(() => void reclaim(), 60_000);
  reclamation.unref();
  const server = app.listen(PORT, () => {
    console.log(`Worker service running on http://localhost:${PORT}`);
    void reclaim();
  });
  server.once('close', () => clearInterval(reclamation));
}

start().catch((error) => {
  console.error('Failed to start worker service:', error);
  process.exit(1);
});
