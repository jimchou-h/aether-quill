import express, { type Express } from 'express';
import { hasWorkerToken, WORKER_TOKEN_HEADER } from './config/worker-auth';
import { parseIngestionJob } from './jobs/types';
import type { QueueService } from './queue/queue.service';

type JobQueue = Pick<QueueService, 'createIngestionJob' | 'listJobs' | 'getJob'>;

type CheckStatus = 'ok' | 'unavailable';
type WorkerReadinessChecks = { redis: CheckStatus; qdrant: CheckStatus };

function ready(checks: WorkerReadinessChecks): boolean {
  return checks.redis === 'ok' && checks.qdrant === 'ok';
}

export function createWorkerApp(
  queueService: JobQueue,
  workerToken: string,
  readiness: () => Promise<WorkerReadinessChecks>
): Express {
  const app = express();
  app.use(express.json());

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'worker', timestamp: new Date().toISOString() });
  });

  app.get('/ready', async (_req, res) => {
    const checks = await readiness();
    const available = ready(checks);
    res.setHeader('Cache-Control', 'no-store');
    res.status(available ? 200 : 503).json({
      status: available ? 'ready' : 'not_ready',
      service: 'worker',
      checks,
    });
  });

  app.get('/', (_req, res) => {
    res.json({ message: 'Worker Service', version: '1.0.0' });
  });

  app.get('/api/jobs', async (req, res) => {
    const status = req.query.status as string | undefined;
    const jobs = await queueService.listJobs(status);
    res.json({ jobs, total: jobs.length });
  });

  app.post('/api/jobs', async (req, res) => {
    if (!hasWorkerToken(workerToken, req.get(WORKER_TOKEN_HEADER))) {
      return res.status(401).json({ error: 'Worker service credential required' });
    }
    const jobData = parseIngestionJob(req.body);
    if (!jobData) {
      return res.status(400).json({ error: 'A complete document indexing assignment is required' });
    }

    try {
      if (ready(await readiness())) {
        const job = await queueService.createIngestionJob(jobData);
        return res.status(201).json({ job });
      }
    } catch {
      // Redis may disconnect after the readiness checks and before the enqueue is acknowledged.
    }
    return res.status(503).json({ error: 'Document indexing is temporarily unavailable' });
  });

  app.get('/api/jobs/:id', async (req, res) => {
    const job = await queueService.getJob(req.params.id);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }
    res.json({ job });
  });

  return app;
}
