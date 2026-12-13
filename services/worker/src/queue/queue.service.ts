import { createHash } from 'node:crypto';
import { Queue, Worker, Job as BullJob, type JobType } from 'bullmq';
import IORedis from 'ioredis';
import { DocumentIndexApi } from '../jobs/document-index-api';
import { runDocumentIngestionJob } from '../jobs/run-document-ingestion';
import { IngestionJobData, JobRecord } from '../jobs/types';
import { replaceDocumentVectorsInQdrant } from '../retrieval/qdrant-sync';

interface QueueServiceOptions {
  redisUrl: string;
  apiBaseUrl: string;
  workerToken: string;
}

export function isFinalIngestionAttempt(job: Pick<BullJob, 'attemptsMade' | 'opts'>): boolean {
  return job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
}

const REDIS_REQUEST_TIMEOUT_MS = 1200;

async function waitForQueue<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Redis queue is unavailable')),
          REDIS_REQUEST_TIMEOUT_MS
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class QueueService {
  private readonly producer: IORedis;
  private readonly consumer: IORedis;
  private ingestionQueue?: Queue;
  private readonly ingestionWorker: Worker;
  private readonly documents: DocumentIndexApi;
  private redisProblemReported = false;
  private readonly reportRedisProblem = () => {
    if (this.redisProblemReported) return;
    this.redisProblemReported = true;
    console.warn('Worker Redis connection is unavailable');
  };

  constructor(options: QueueServiceOptions) {
    this.documents = new DocumentIndexApi(options.apiBaseUrl, options.workerToken);
    this.producer = new IORedis(options.redisUrl, {
      connectTimeout: REDIS_REQUEST_TIMEOUT_MS,
      commandTimeout: REDIS_REQUEST_TIMEOUT_MS,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      autoResendUnfulfilledCommands: false,
    });
    this.producer.on('error', this.reportRedisProblem);
    this.producer.on('ready', () => {
      this.redisProblemReported = false;
    });
    this.consumer = new IORedis(options.redisUrl, {
      connectTimeout: REDIS_REQUEST_TIMEOUT_MS,
      maxRetriesPerRequest: null,
    });
    this.consumer.on('error', this.reportRedisProblem);

    this.ingestionWorker = new Worker(
      'ingestion',
      async (job: BullJob) => this.processIngestionJob(job),
      {
        connection: this.consumer,
        concurrency: 2,
      }
    );
    this.ingestionWorker.on('error', this.reportRedisProblem);
  }

  private getIngestionQueue(): Queue {
    if (this.ingestionQueue) return this.ingestionQueue;
    const queue = new Queue('ingestion', {
      connection: this.producer,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: { age: 86400 },
        removeOnFail: { age: 86400 },
      },
    });
    this.ingestionQueue = queue;
    queue.on('error', this.reportRedisProblem);
    void queue.waitUntilReady().catch(() => {
      if (this.ingestionQueue === queue) this.ingestionQueue = undefined;
      void queue.close().catch(this.reportRedisProblem);
    });
    return queue;
  }

  async isRedisReady(): Promise<boolean> {
    if (this.producer.status !== 'ready' || this.consumer.status !== 'ready') return false;
    try {
      const [pong] = await waitForQueue(
        Promise.all([
          this.producer.ping(),
          this.getIngestionQueue().waitUntilReady(),
          this.ingestionWorker.waitUntilReady(),
        ])
      );
      return pong === 'PONG';
    } catch {
      return false;
    }
  }

  async createIngestionJob(data: IngestionJobData): Promise<JobRecord> {
    if (this.producer.status !== 'ready') throw new Error('Redis queue is unavailable');
    const queue = this.getIngestionQueue();
    await waitForQueue(queue.waitUntilReady());
    const identity = JSON.stringify([data.projectId, data.targetId, data.version, data.attemptId]);
    const jobId = `document-${createHash('sha256').update(identity).digest('hex')}`;
    await waitForQueue(queue.add('ingestion', data, { jobId }));
    // add() can return a local object for an ID which already exists in Redis.
    const job = await this.getJob(jobId);
    if (!job) throw new Error('Ingestion job is unavailable');
    return job;
  }

  async getJob(jobId: string): Promise<JobRecord | undefined> {
    const job = await waitForQueue(this.getIngestionQueue().getJob(jobId));
    return job && this.toJobRecord(job);
  }

  async listJobs(status?: string): Promise<JobRecord[]> {
    const states: JobType[] = ['wait', 'delayed', 'active', 'completed', 'failed'];
    const jobs = await waitForQueue(this.getIngestionQueue().getJobs(states));
    const records = await Promise.all(jobs.map((job) => this.toJobRecord(job)));
    return records
      .filter((record) => !status || record.status === status)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  private async toJobRecord(job: BullJob): Promise<JobRecord> {
    const state = await waitForQueue(job.getState());
    const status =
      state === 'active'
        ? 'processing'
        : state === 'completed' || state === 'failed'
          ? state
          : 'pending';
    return {
      id: job.id!,
      type: 'ingestion',
      status,
      progress: status === 'completed' ? 100 : typeof job.progress === 'number' ? job.progress : 0,
      data: job.data,
      createdAt: new Date(job.timestamp),
      updatedAt: new Date(job.finishedOn ?? job.processedOn ?? job.timestamp),
      ...(status === 'completed' && job.finishedOn && { completedAt: new Date(job.finishedOn) }),
      ...(status === 'failed' && job.failedReason && { error: job.failedReason }),
    };
  }

  async close(): Promise<void> {
    try {
      await this.ingestionWorker.close();
      await this.ingestionQueue?.close();
    } finally {
      this.producer.disconnect();
      this.consumer.disconnect();
    }
  }

  private async processIngestionJob(bullJob: BullJob): Promise<Record<string, unknown>> {
    return runDocumentIngestionJob(bullJob.data, {
      documents: this.documents,
      writeVectors: replaceDocumentVectorsInQdrant,
      finalAttempt: isFinalIngestionAttempt(bullJob),
      onProgress: (progress) => {
        void bullJob.updateProgress(progress).catch(this.reportRedisProblem);
      },
    });
  }
}
