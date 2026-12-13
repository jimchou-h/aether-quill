import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import { chapterSummaryFingerprint } from '@aether-quill/config';
import { HttpExceptionFilter } from '../../filters/http-exception.filter';
import { ResponseInterceptor } from '../../interceptors/response.interceptor';
import type { PrismaService } from '../../prisma/prisma.service';
import { JwtStrategy } from '../auth/jwt.strategy';
import { ChapterAutoLoopService } from './chapter-auto-loop.service';
import { NextChapterDiscussionController } from './next-chapter-discussion.controller';
import { NextChapterDiscussionService } from './next-chapter-discussion.service';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';

const alpha = '1780000000001';
const beta = '1780000000002';
const owner = 'owner';
const date = '2026-06-01T00:00:00.000Z';
const alphaPath = `/api/projects/${alpha}`;
const betaPath = `/api/projects/${beta}`;
const knowledgePath = `${alphaPath}/knowledge`;
const chaptersPath = `${knowledgePath}/chapters`;
const jobsPath = `${knowledgePath}/summarize`;
const summaryPath = `${chaptersPath}/1/summary`;
const singlePath = `${chaptersPath}/1/summarize`;
const batchPath = `${chaptersPath}/summarize`;
const firstTitle = '合成第一章';
const oldContent = '林舟合上笔记本，从西边出口离开。';
const newContent = '林舟把笔记本交给顾棠，两人从东侧出门。';
const oldSummary = '情节：林舟合上笔记本。\n人物：林舟。\n未收线：无';
const manualSummary = '情节：作者记录交接笔记。\n人物：林舟和顾棠。\n未收线：无';
const priorStructure = {
  matchingText: '旧有结构化资料',
  keywords: ['原始条目'],
  narrativeSummary: '原有段落提要',
  parseSource: 'chapter',
  parsedAt: date,
};
const existingReceipt = {
  chapterNo: 1,
  summary: manualSummary,
  summarySource: 'manual',
  skipped: true,
  reason: '已保留作者原有的人工摘要',
};
const previousUsage = {
  attempts: 1,
  input: { tokens: 8, covered: 1 },
  output: { tokens: 4, covered: 1 },
  cache: { tokens: 0, covered: 1 },
};
const orphan = {
  id: 'abandoned-batch',
  projectId: alpha,
  scope: 'batch',
  chapterNo: null,
  status: 'processing',
  totalChapters: 2,
  processedChapters: 1,
  chapterNos: [1, 2],
  summaries: [existingReceipt],
  operationUsage: previousUsage,
  createdAt: date,
  completedAt: null,
  errorMessage: null,
};

interface SummaryJobResponse {
  id: string;
  status: string;
  processedChapters: number;
  chapterNos: number[];
  summaries: Array<{
    chapterNo: number;
    summary: string;
    summarySource: string;
    skipped?: boolean;
    reason?: string;
  }>;
  operationUsage?: typeof previousUsage;
  errorMessage: string | null;
  completedAt: string | null;
}

interface TestResponse<T> {
  status: number;
  code: number;
  msg: string;
  error?: string;
  data: T | null;
}

async function startApi(prisma = {} as PrismaService) {
  const service = new ProjectsService(
    prisma,
    { findAll: () => [] } as never,
    { resolveProjectSystemPromptText: () => 'Synthetic fixture' } as never,
    { getEffectivePublishedTaskPromptsMap: () => ({}) } as never,
    { hasUser: (id: string) => id === owner } as never
  );
  // tsx omits constructor metadata supplied by the production TypeScript compiler.
  Reflect.defineMetadata(
    'design:paramtypes',
    [ProjectsService, ChapterAutoLoopService],
    ProjectsController
  );
  Reflect.defineMetadata(
    'design:paramtypes',
    [NextChapterDiscussionService, ProjectsService, Object],
    NextChapterDiscussionController
  );
  @Module({
    controllers: [ProjectsController, NextChapterDiscussionController],
    providers: [
      JwtStrategy,
      { provide: ProjectsService, useValue: service },
      { provide: ChapterAutoLoopService, useValue: {} },
      { provide: NextChapterDiscussionService, useValue: {} },
      {
        provide: 'NEXT_CHAPTER_DISCUSSION_SUMMARY_PORT',
        useValue: { updateManualSummary: service.updateChapterSummaryManual.bind(service) },
      },
    ],
  })
  class ChapterDerivedPersistenceFixtureModule {}
  const app = await NestFactory.create(ChapterDerivedPersistenceFixtureModule, {
    abortOnError: false,
    logger: false,
  });
  app.useGlobalInterceptors(new ResponseInterceptor());
  app.useGlobalFilters(new HttpExceptionFilter());
  try {
    await app.listen(0, '127.0.0.1');
    const baseUrl = await app.getUrl();
    const jwt = new JwtService({ secret: process.env.JWT_SECRET });
    return {
      close: () => app.close(),
      async request<T>(method: string, path: string, body?: unknown) {
        const response = await fetch(`${baseUrl}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${jwt.sign({ sub: owner })}`,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
        const data = (await response.json()) as Omit<TestResponse<T>, 'status'>;
        return { status: response.status, ...data };
      },
    };
  } catch (error) {
    await app.close();
    throw error;
  }
}

type TestApi = Awaited<ReturnType<typeof startApi>>;

async function isolatedFixture(t: TestContext) {
  const cwd = process.cwd();
  const overrides = [
    'DATABASE_URL',
    'JWT_SECRET',
    'RAG_ORCHESTRATOR_URL',
    'RAG_GATEWAY_TOKEN',
    'DOCS_SCOPE_SIGNING_SECRET',
    'NO_PROXY',
    'no_proxy',
    'CHAPTER_SUMMARY_INDEX_DELAY_MS',
    'CHAPTER_SUMMARY_INDEX_MAX_RETRIES',
  ] as const;
  const originals = Object.fromEntries(overrides.map((name) => [name, process.env[name]]));
  const temp = await realpath(tmpdir());
  const root = await realpath(await mkdtemp(join(temp, 'aq416-chapter-derived-')));
  assert.equal(dirname(root), temp);
  assert.match(basename(root), /^aq416-chapter-derived-/);
  const apps = new Set<TestApi>();
  t.after(async () => {
    try {
      await Promise.all([...apps].map((app) => app.close()));
    } finally {
      process.chdir(cwd);
      for (const name of overrides) {
        const previous = originals[name];
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      }
      await rm(root, { recursive: true, force: true });
    }
  });
  process.chdir(root);
  process.env.DATABASE_URL = '';
  process.env.JWT_SECRET = 'aq416-isolated-http-fixture';
  process.env.RAG_GATEWAY_TOKEN = '';
  process.env.DOCS_SCOPE_SIGNING_SECRET = '';
  process.env.NO_PROXY = '127.0.0.1';
  process.env.no_proxy = '127.0.0.1';
  process.env.CHAPTER_SUMMARY_INDEX_DELAY_MS = '0';
  process.env.CHAPTER_SUMMARY_INDEX_MAX_RETRIES = '0';
  process.env.RAG_ORCHESTRATOR_URL = 'http://127.0.0.1:1';
  return {
    root,
    async start(prisma?: PrismaService) {
      const app = await startApi(prisma);
      apps.add(app);
      return app;
    },
    async close(app: TestApi) {
      if (apps.delete(app)) await app.close();
    },
  };
}

const books = [
  { id: alpha, name: 'Alpha' },
  { id: beta, name: 'Beta' },
];
function fixtureChapter(bookId: string, chapterNo: number) {
  const title = chapterNo === 1 ? firstTitle : '合成第二章';
  const content =
    bookId === alpha && chapterNo === 1 ? oldContent : `夹具正文 ${bookId} / ${chapterNo}。`;
  return {
    chapterNo,
    title,
    content,
    summary: oldSummary,
    summarySource: 'fallback',
    summaryUpdatedAt: date,
    updatedAt: date,
    chapterHistoryId: `history-${bookId}-${chapterNo}`,
    savedVersions: [
      { id: `original-${bookId}-${chapterNo}`, title, content, source: 'save', createdAt: date },
    ],
    ...(bookId === alpha && chapterNo === 1 ? { structuredInfo: priorStructure } : {}),
  };
}

async function jsonFixture(t: TestContext, includeOrphan = false) {
  const fixture = await isolatedFixture(t);
  const dataDir = join(fixture.root, 'data');
  await mkdir(dataDir);
  await writeFile(
    join(dataDir, 'project-workspaces.json'),
    JSON.stringify({
      projects: books.map((book) => ({
        ...book,
        description: '',
        createdAt: date,
        updatedAt: date,
      })),
      members: books.map(({ id }) => ({
        projectId: id,
        userId: owner,
        role: 'owner',
        createdAt: date,
      })),
      knowledge: Object.fromEntries(
        books.map(({ id }) => [id, { chapters: [fixtureChapter(id, 1), fixtureChapter(id, 2)] }])
      ),
      ...(includeOrphan ? { summarizeJobs: { [alpha]: [orphan] } } : {}),
    })
  );
  return fixture;
}

async function readJob(api: TestApi, id: string) {
  const response = await api.request<SummaryJobResponse>('GET', `${jobsPath}/${id}`);
  assert.equal(response.status, 200, response.msg);
  assert.ok(response.data);
  return response.data;
}

interface ChapterResponse {
  chapterNo: number;
  content: string;
  summary: string;
  summarySource?: string;
  updatedAt: string;
  structuredInfo?: typeof priorStructure;
}

type StructureTask = {
  chapterNo: number;
  target: 'chapter' | 'workbench';
  mode: 'chapter' | 'workbench';
  status: 'processing' | 'completed' | 'failed';
  errorMessage?: string;
};

interface KnowledgeResponse {
  chapters: ChapterResponse[];
  workbenchStructuredByChapter?: Record<string, typeof priorStructure>;
  structuredParseTasks: StructureTask[];
}

async function readKnowledge(api: TestApi, project = alphaPath) {
  const response = await api.request<KnowledgeResponse>('GET', `${project}/knowledge`);
  assert.equal(response.status, 200, response.msg);
  assert.ok(response.data);
  return response.data;
}

async function readChapter(api: TestApi, chapterNo = 1, project = alphaPath) {
  const chapter = (await readKnowledge(api, project)).chapters.find(
    (item) => item.chapterNo === chapterNo
  );
  assert.ok(chapter);
  return chapter;
}

async function readHistory(api: TestApi, chapterNo = 1, project = alphaPath) {
  const response = await api.request<Array<{ id: string; source: string }>>(
    'GET',
    `${project}/knowledge/chapters/${chapterNo}/versions`
  );
  assert.equal(response.status, 200, response.msg);
  assert.ok(response.data);
  return response.data;
}

async function saveNewChapter(api: TestApi) {
  const response = await api.request('POST', chaptersPath, {
    chapterNo: 1,
    title: firstTitle,
    content: newContent,
    expectedEditBasis: {
      title: firstTitle,
      contentHash: createHash('sha256').update(oldContent).digest('hex'),
    },
  });
  assert.equal(response.status, 201, response.msg);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitForPhase<T>(phase: Promise<T>, request: Promise<unknown>, label: string) {
  const timer = new AbortController();
  try {
    return await Promise.race([
      phase,
      request.then((result) =>
        assert.fail(`Request finished before ${label}: ${JSON.stringify(result)}`)
      ),
      sleep(6000, undefined, { signal: timer.signal }).then(() =>
        assert.fail(`Did not reach ${label}`)
      ),
    ]);
  } finally {
    timer.abort();
  }
}

interface UpstreamInput {
  chapterNo?: number;
  projectId?: string;
  operationId?: string;
  content?: string;
  mode?: string;
  sourceText?: string;
}

const llmSummary = '情节：林舟与顾棠在出口相遇。\n人物：林舟、顾棠。\n未收线：还有一本笔记未交接。';
const newStructure = {
  matchingText: '新收到的结构化资料',
  keywords: ['林舟', '顾棠'],
  narrativeSummary: '由测试编排端生成的结构化结果',
};

async function fakeOrchestrator(
  t: TestContext,
  hooks: {
    summarize?: (input: UpstreamInput) => Promise<void>;
    parse?: (input: UpstreamInput) => Promise<void>;
  } = {}
) {
  const summaryCalls: UpstreamInput[] = [];
  const parseCalls: UpstreamInput[] = [];
  const indexCalls: string[] = [];
  const unexpected: string[] = [];
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const input = JSON.parse(Buffer.concat(chunks).toString() || '{}') as UpstreamInput;
      let result: unknown;
      if (request.url === '/api/summarize') {
        summaryCalls.push(input);
        await hooks.summarize?.(input);
        result = { summary: llmSummary };
      } else if (request.url === '/api/parse/structured-info') {
        parseCalls.push(input);
        await hooks.parse?.(input);
        result = newStructure;
      } else if (request.url?.endsWith('/index-summary')) {
        indexCalls.push(request.url);
        result = {};
      } else if (request.url === '/api/extract/identity-relations') {
        result = { relations: [] };
      } else {
        unexpected.push(request.url ?? '<unknown>');
        response.statusCode = 404;
        result = { message: 'Unregistered synthetic upstream route' };
      }
      response.end(JSON.stringify(result));
    } catch {
      response.statusCode = 502;
      response.end(JSON.stringify({ message: 'Synthetic upstream failure' }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
    assert.deepEqual(unexpected, []);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  process.env.RAG_ORCHESTRATOR_URL = `http://127.0.0.1:${address.port}`;
  return { summaryCalls, parseCalls, indexCalls };
}

const pgUrl = process.env.AQ_416_PG_TEST_URL;

async function postgresFixture(t: TestContext) {
  assert.ok(pgUrl);
  const disposable = new URL(pgUrl);
  assert.equal(disposable.protocol, 'postgresql:');
  assert.equal(disposable.hostname, '127.0.0.1');
  assert.ok(disposable.port);
  assert.equal(disposable.username, 'aq416_fixture');
  assert.equal(disposable.pathname, '/aq416_fixture');
  assert.equal(disposable.search, '');
  assert.equal(disposable.hash, '');
  const fixture = await isolatedFixture(t);
  const schema = `aq416_${randomUUID().replaceAll('-', '')}`;
  const namespace = new URL(disposable);
  namespace.searchParams.set('schema', schema);
  const connectionString = namespace.toString();
  const admin = new PrismaClient({ datasources: { db: { url: disposable.toString() } } });
  const db = new PrismaClient({ datasources: { db: { url: connectionString } } });
  t.after(async () => {
    try {
      await db.$disconnect();
      await admin.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '5s'");
          await tx.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        },
        { timeout: 7000 }
      );
    } finally {
      await admin.$disconnect();
    }
  });
  await promisify(execFile)(
    process.execPath,
    [
      require.resolve('prisma'),
      'migrate',
      'deploy',
      '--schema',
      join(__dirname, '../../../prisma/schema.prisma'),
    ],
    { env: { ...process.env, DATABASE_URL: connectionString } }
  );
  await db.user.create({
    data: {
      id: owner,
      email: 'owner@aq416.test',
      name: owner,
      password: '',
      createdAt: date,
      updatedAt: date,
    },
  });
  for (const { id, name } of books) {
    await db.project.create({
      data: {
        id,
        name,
        createdAt: date,
        updatedAt: date,
        members: { create: { userId: owner, role: 'owner', createdAt: date } },
        settings: { create: { systemPromptText: 'Synthetic fixture', updatedAt: date } },
        chapters: { create: [fixtureChapter(id, 1), fixtureChapter(id, 2)] },
      },
    });
  }
  process.env.DATABASE_URL = connectionString;
  return { ...fixture, db, start: () => fixture.start(db as PrismaService) };
}

async function waitForJobInsertLock(db: PrismaClient, signal: AbortSignal) {
  const deadline = performance.now() + 4500;
  do {
    signal.throwIfAborted();
    const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>`
      SELECT EXISTS (
        SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND classid = (hashtext(current_schema())::bigint & 4294967295)::oid
          AND objid = 416
      ) AS waiting
    `;
    if (row.waiting) return;
    await sleep(20, undefined, { signal });
  } while (performance.now() < deadline);
  assert.fail('Summary job insert did not reach the isolated advisory lock');
}

test('JSON recovery presents a legacy interrupted job with its completed receipt and usage', async (t) => {
  const fixture = await jsonFixture(t, true);
  const api = await fixture.start();
  const interrupted = await readJob(api, orphan.id);
  assert.equal(interrupted.status, 'failed');
  assert.equal(interrupted.processedChapters, 1);
  assert.deepEqual(interrupted.summaries, [existingReceipt]);
  assert.deepEqual(interrupted.operationUsage, previousUsage);
  assert.ok(interrupted.errorMessage?.trim());
  assert.ok(interrupted.completedAt);
});

test(
  'PostgreSQL commits processing and each batch receipt before admitting the next model call',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    const { db } = fixture;
    await db.$executeRawUnsafe(`
      CREATE FUNCTION hold_fixture_summary_job() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.scope = 'single' THEN
          RAISE EXCEPTION 'synthetic summary admission rejection';
        END IF;
        PERFORM pg_advisory_xact_lock(hashtext(TG_TABLE_SCHEMA), 416);
        RETURN NEW;
      END;
      $$
    `);
    await db.$executeRawUnsafe(`
      CREATE TRIGGER hold_fixture_summary_job BEFORE INSERT ON summary_jobs
      FOR EACH ROW EXECUTE FUNCTION hold_fixture_summary_job()
    `);
    const first = deferred<UpstreamInput>();
    const second = deferred<UpstreamInput>();
    const releaseFirst = deferred<void>();
    const releaseSecond = deferred<void>();
    const upstream = await fakeOrchestrator(t, {
      async summarize(input) {
        if (input.chapterNo === 1) {
          first.resolve(input);
          await releaseFirst.promise;
        } else {
          second.resolve(input);
          await releaseSecond.promise;
        }
      },
    });
    const api = await fixture.start();
    assert.ok(await readChapter(api));
    const held = deferred<void>();
    const releaseInsert = deferred<void>();
    const lock = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1::int FROM pg_advisory_xact_lock(hashtext(current_schema()), 416)`;
        held.resolve();
        await releaseInsert.promise;
      },
      { timeout: 12_000 }
    );
    let request: Promise<TestResponse<SummaryJobResponse>> | undefined;
    const polling = new AbortController();
    const reached = waitForJobInsertLock(db, polling.signal);
    void reached.catch(() => undefined);
    try {
      await waitForPhase(held.promise, lock, 'the test insert lock');
      request = api.request<SummaryJobResponse>('POST', batchPath, { chapterNos: [1, 2] });
      void request.catch(() => undefined);
      await waitForPhase(reached, request, 'the summary job insert');
      assert.equal(
        upstream.summaryCalls.length,
        0,
        'Model called before the processing record committed'
      );
      assert.equal(await db.summaryJob.count(), 0);
      releaseInsert.resolve();
      await lock;
      const admitted = await waitForPhase(first.promise, request, 'the first chapter model call');
      const firstJob = admitted.operationId;
      assert.ok(firstJob);
      assert.equal(
        (await db.summaryJob.findUniqueOrThrow({ where: { id: firstJob } })).status,
        'processing'
      );
      assert.equal((await readJob(api, firstJob)).processedChapters, 0);
      releaseFirst.resolve();
      const next = await waitForPhase(second.promise, request, 'the second chapter model call');
      assert.equal(next.operationId, firstJob);
      const durable = await db.summaryJob.findUniqueOrThrow({ where: { id: firstJob } });
      assert.equal(durable.processedChapters, 1);
      const firstReceipt = (await readJob(api, firstJob)).summaries;
      assert.deepEqual(
        firstReceipt.map(({ chapterNo, summarySource }) => [chapterNo, summarySource]),
        [[1, 'llm']]
      );
      assert.deepEqual(durable.summariesJson, firstReceipt);
      const peer = await fixture.start();
      const fromPeer = await readJob(peer, firstJob);
      assert.equal(fromPeer.status, 'processing');
      assert.equal(fromPeer.processedChapters, 1);
      assert.deepEqual(fromPeer.summaries, firstReceipt);
      const peerWorkspace = await peer.request<{ latestSummaryJob: SummaryJobResponse }>(
        'GET',
        `${alphaPath}/workspace`
      );
      assert.equal(peerWorkspace.status, 200, peerWorkspace.msg);
      assert.deepEqual(peerWorkspace.data?.latestSummaryJob, fromPeer);
      releaseSecond.resolve();
      const completed = await request;
      assert.equal(completed.status, 201, completed.msg);
      assert.equal(completed.data?.status, 'completed');
      assert.deepEqual(
        completed.data?.summaries.map(({ chapterNo }) => chapterNo),
        [1, 2]
      );
      assert.deepEqual(await readJob(peer, firstJob), completed.data);
      await fixture.close(peer);
      await fixture.close(api);
      const reopened = await fixture.start();
      assert.deepEqual((await readJob(reopened, firstJob)).summaries, completed.data?.summaries);
      assert.equal((await readChapter(reopened, 1)).summary, llmSummary);
      assert.equal((await readChapter(reopened, 2)).summary, llmSummary);
      assert.deepEqual(
        (await readHistory(reopened)).map(({ id }) => id),
        [`original-${alpha}-1`]
      );
      const denied = await reopened.request('POST', singlePath, {});
      assert.equal(denied.status, 500, denied.msg);
      assert.equal(upstream.summaryCalls.length, 2);
      assert.equal(await db.summaryJob.count(), 1);
      assert.deepEqual(await readJob(reopened, firstJob), completed.data);
    } finally {
      polling.abort();
      releaseInsert.resolve();
      releaseFirst.resolve();
      releaseSecond.resolve();
      await Promise.allSettled([lock, request, reached]);
    }
  }
);

const workbenchChapter = 3;
const workbenchPath = `${chaptersPath}/${workbenchChapter}/structured-info/parse`;
const workbenchInput = { mode: 'workbench', goal: '林舟在火车站找一封信。', pov: '林舟' };
const parseChapterPath = `${chaptersPath}/1/structured-info/parse`;
const parseChapterInput = { mode: 'chapter' };

async function readParseTask(api: TestApi, chapterNo: number, target: StructureTask['target']) {
  const knowledge = await readKnowledge(api);
  const workspace = await api.request<{
    knowledge: Pick<KnowledgeResponse, 'structuredParseTasks'>;
  }>('GET', `${alphaPath}/workspace`);
  assert.equal(workspace.status, 200, workspace.msg);
  assert.ok(
    Array.isArray(knowledge.structuredParseTasks),
    'Knowledge must expose durable parse tasks'
  );
  const task = knowledge.structuredParseTasks.find(
    (row) => row.chapterNo === chapterNo && row.target === target
  );
  assert.ok(task, `Missing structure task for chapter ${chapterNo} / ${target}`);
  const workspaceTask = workspace.data?.knowledge.structuredParseTasks?.find(
    (row) => row.chapterNo === chapterNo && row.target === target
  );
  assert.deepEqual(workspaceTask, task);
  return task;
}

test('JSON workbench parsing keeps the last saved draft after failure and retries without creating a chapter', async (t) => {
  const fixture = await jsonFixture(t);
  const entered = deferred<void>();
  const release = deferred<void>();
  let calls = 0;
  const upstream = await fakeOrchestrator(t, {
    async parse() {
      calls += 1;
      if (calls === 2) {
        entered.resolve();
        await release.promise;
        throw new Error('synthetic workbench failure');
      }
    },
  });
  let api = await fixture.start();
  const first = await api.request('POST', workbenchPath, workbenchInput);
  assert.equal(first.status, 201, first.msg);
  assert.equal((await readParseTask(api, workbenchChapter, 'workbench')).status, 'completed');
  const durableDraft = (await readKnowledge(api)).workbenchStructuredByChapter?.[workbenchChapter];
  assert.ok(durableDraft);
  assert.equal(durableDraft.matchingText, newStructure.matchingText);
  const failing = api.request('POST', workbenchPath, {
    ...workbenchInput,
    goal: '作者准备改写正文。',
  });
  void failing.catch(() => undefined);
  try {
    await waitForPhase(entered.promise, failing, 'the second workbench model call');
    const processing = await readParseTask(api, workbenchChapter, 'workbench');
    assert.equal(processing.status, 'processing');
    assert.equal(processing.mode, 'workbench');
    assert.deepEqual(
      (await readKnowledge(api)).workbenchStructuredByChapter?.[workbenchChapter],
      durableDraft
    );
  } finally {
    release.resolve();
    await failing.catch(() => undefined);
  }
  const failed = await failing;
  assert.equal(failed.status, 502, failed.msg);
  assert.equal((await readParseTask(api, workbenchChapter, 'workbench')).status, 'failed');
  await fixture.close(api);
  api = await fixture.start();
  const failure = await readParseTask(api, workbenchChapter, 'workbench');
  assert.equal(failure.status, 'failed');
  assert.ok(failure.errorMessage?.trim());
  assert.equal(upstream.parseCalls.length, 2);
  const retryBase = await readKnowledge(api);
  assert.deepEqual(retryBase.workbenchStructuredByChapter?.[workbenchChapter], durableDraft);
  assert.deepEqual(
    retryBase.chapters.map(({ chapterNo }) => chapterNo),
    [1, 2]
  );
  const retry = await api.request('POST', workbenchPath, workbenchInput);
  assert.equal(retry.status, 201, retry.msg);
  assert.equal((await readParseTask(api, workbenchChapter, 'workbench')).status, 'completed');
  assert.equal(upstream.parseCalls.length, 3);
  assert.deepEqual(
    (await readKnowledge(api)).chapters.map(({ chapterNo }) => chapterNo),
    [1, 2]
  );
});

test(
  'PostgreSQL chapter parsing keeps its artifact through an interrupted lease and completes an explicit retry',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    const upstream = await fakeOrchestrator(t);
    const otherApi = await fixture.start();
    // This row represents an app terminated after committing admission and before storing a model response.
    await fixture.db.$executeRaw`
      INSERT INTO structured_parse_tasks
        (project_id, chapter_no, target, mode, status, attempt_id, updated_at, expires_at)
      VALUES (${alpha}, 1, 'chapter', 'chapter', 'processing', ${randomUUID()}, NOW(), NOW() + INTERVAL '1 minute')
    `;
    assert.equal((await readParseTask(otherApi, 1, 'chapter')).status, 'processing');
    await fixture.close(otherApi);
    await fixture.db.$executeRaw`
      UPDATE structured_parse_tasks SET expires_at = NOW() - INTERVAL '1 second'
      WHERE project_id = ${alpha} AND chapter_no = 1 AND target = 'chapter'
    `;
    let api = await fixture.start();
    const interrupted = await readParseTask(api, 1, 'chapter');
    assert.equal(interrupted.status, 'failed');
    assert.ok(interrupted.errorMessage?.trim());
    assert.deepEqual((await readChapter(api)).structuredInfo, priorStructure);
    assert.equal(upstream.parseCalls.length, 0);
    const previousVersions = await readHistory(api);
    const retry = await api.request('POST', parseChapterPath, parseChapterInput);
    assert.equal(retry.status, 201, retry.msg);
    assert.equal(upstream.parseCalls.length, 1);
    assert.equal(upstream.parseCalls[0]?.sourceText, oldContent);
    assert.equal((await readParseTask(api, 1, 'chapter')).status, 'completed');
    await fixture.close(api);
    api = await fixture.start();
    assert.equal((await readParseTask(api, 1, 'chapter')).status, 'completed');
    assert.equal((await readChapter(api)).structuredInfo?.matchingText, newStructure.matchingText);
    assert.deepEqual(await readHistory(api), previousVersions);
  }
);

test(
  'Delayed PostgreSQL structure completion rejects a newer chapter basis without replacing its prior artifact',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    const entered = deferred<UpstreamInput>();
    const release = deferred<void>();
    await fakeOrchestrator(t, {
      async parse(input) {
        entered.resolve(input);
        await release.promise;
      },
    });
    const priorApi = await fixture.start();
    const currentApi = await fixture.start();
    const delayed = priorApi.request('POST', parseChapterPath, parseChapterInput);
    void delayed.catch(() => undefined);
    try {
      const input = await waitForPhase(entered.promise, delayed, 'the old chapter structure call');
      assert.equal(input.sourceText, oldContent);
      assert.deepEqual((await readChapter(currentApi)).structuredInfo, priorStructure);
      assert.equal((await readParseTask(currentApi, 1, 'chapter')).status, 'processing');
      await saveNewChapter(currentApi);
      const retainedStructure = (await readChapter(currentApi)).structuredInfo;
      const currentHistory = await readHistory(currentApi);
      release.resolve();
      const stale = await delayed;
      assert.equal(stale.status, 409, stale.msg);
      assert.equal(stale.code, 1307);
      await fixture.close(priorApi);
      await fixture.close(currentApi);
      const reopened = await fixture.start();
      const current = await readChapter(reopened);
      assert.equal(current.content, newContent);
      assert.deepEqual(current.structuredInfo, retainedStructure);
      assert.notEqual(current.structuredInfo?.matchingText, newStructure.matchingText);
      assert.deepEqual(await readHistory(reopened), currentHistory);
      assert.equal((await readParseTask(reopened, 1, 'chapter')).status, 'failed');
    } finally {
      release.resolve();
      await delayed.catch(() => undefined);
    }
  }
);

test(
  'PostgreSQL retains an interrupted summary receipt and usage across restarts and retries explicitly',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    const upstream = await fakeOrchestrator(t);
    await fixture.db.summaryJob.create({
      data: {
        id: orphan.id,
        projectId: alpha,
        scope: orphan.scope,
        status: orphan.status,
        totalChapters: orphan.totalChapters,
        processedChapters: orphan.processedChapters,
        chapterNosJson: orphan.chapterNos,
        summariesJson: orphan.summaries,
        operationUsage: orphan.operationUsage,
        createdAt: orphan.createdAt,
      },
    });
    let api = await fixture.start();
    const interrupted = await readJob(api, orphan.id);
    assert.equal(interrupted.status, 'failed');
    assert.equal(interrupted.processedChapters, 1);
    assert.deepEqual(interrupted.chapterNos, [1, 2]);
    assert.deepEqual(interrupted.summaries, [existingReceipt]);
    assert.deepEqual(interrupted.operationUsage, previousUsage);
    assert.ok(interrupted.errorMessage?.trim());
    assert.ok(interrupted.completedAt);
    assert.equal(upstream.summaryCalls.length, 0);
    const retried = await api.request<SummaryJobResponse>(
      'POST',
      `${chaptersPath}/2/summarize`,
      {}
    );
    assert.equal(retried.status, 201, retried.msg);
    assert.equal(retried.data?.status, 'completed');
    assert.ok(retried.data?.id && retried.data.id !== orphan.id);
    assert.deepEqual(
      upstream.summaryCalls.map(({ chapterNo }) => chapterNo),
      [2]
    );
    await fixture.close(api);
    api = await fixture.start();
    assert.deepEqual(await readJob(api, orphan.id), interrupted);
    assert.deepEqual((await readJob(api, retried.data.id)).summaries, retried.data.summaries);
  }
);

test(
  'Late PostgreSQL summary results preserve a newer formal chapter, manual summary and history',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    const entered = deferred<UpstreamInput>();
    const release = deferred<void>();
    await fakeOrchestrator(t, {
      async summarize(input) {
        entered.resolve(input);
        await release.promise;
      },
    });
    const oldApi = await fixture.start();
    const newApi = await fixture.start();
    const existingHistory = await readHistory(oldApi);
    const pending = oldApi.request<SummaryJobResponse>('POST', singlePath, {});
    void pending.catch(() => undefined);
    let storedHistory: Awaited<ReturnType<typeof readHistory>>;
    try {
      const upstream = await waitForPhase(entered.promise, pending, 'the old summary model call');
      assert.equal(upstream.content, oldContent);
      await saveNewChapter(newApi);
      const current = await readChapter(newApi);
      const manual = await newApi.request('PUT', summaryPath, {
        plot: '作者记录交接笔记。',
        characters: '林舟和顾棠。',
        openThreads: '无',
        expectedVersion: chapterSummaryFingerprint(current.summary),
        expectedChapterUpdatedAt: current.updatedAt,
      });
      assert.equal(manual.status, 200, manual.msg);
      assert.equal((await readChapter(newApi)).summary, manualSummary);
      storedHistory = await readHistory(newApi);
      assert.equal(storedHistory.length, existingHistory.length + 1);
      assert.ok(storedHistory.some(({ id }) => id === existingHistory[0]?.id));
      release.resolve();
      const completed = await pending;
      assert.equal(completed.status, 201, completed.msg);
      assert.equal(completed.data?.status, 'completed');
      assert.ok(completed.data?.id);
      const [receipt] = completed.data.summaries;
      assert.equal(receipt?.chapterNo, 1);
      assert.equal(receipt?.skipped, true);
      assert.ok(receipt.reason?.trim());
      await fixture.close(oldApi);
      await fixture.close(newApi);
      const reopened = await fixture.start();
      assert.deepEqual(
        (await readJob(reopened, completed.data.id)).summaries,
        completed.data.summaries
      );
      const durable = await readChapter(reopened);
      assert.equal(durable.content, newContent);
      assert.equal(durable.summary, manualSummary);
      assert.equal(durable.summarySource, 'manual');
      assert.deepEqual(await readHistory(reopened), storedHistory);
    } finally {
      release.resolve();
      await pending.catch(() => undefined);
    }
  }
);

test(
  'PostgreSQL summary memory rebuild touches only the requested chapter and preserves fresh unrelated history',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    const upstream = await fakeOrchestrator(t);
    let api = await fixture.start();
    const selected = await readChapter(api);
    const selectedHistory = await readHistory(api);
    const unrelated = [
      { projectId: alpha, path: alphaPath, chapterNo: 2, content: '刚保存的同项目第二章正文。' },
      { projectId: beta, path: betaPath, chapterNo: 1, content: '刚保存的无关项目正文。' },
    ];
    for (const { projectId, chapterNo, content } of unrelated) {
      await fixture.db.chapter.update({
        where: { projectId_chapterNo: { projectId, chapterNo } },
        data: {
          content,
          savedVersions: [
            ...fixtureChapter(projectId, chapterNo).savedVersions,
            {
              id: `new-${projectId}-${chapterNo}`,
              title: firstTitle,
              content,
              source: 'save',
              createdAt: date,
            },
          ],
        },
      });
    }
    const result = await api.request('POST', `${chaptersPath}/rebuild-summary-memory`, {
      chapterNos: [1],
      source: 'existing',
    });
    assert.equal(result.status, 201, result.msg);
    assert.deepEqual(upstream.summaryCalls, []);
    assert.deepEqual(upstream.indexCalls, [`/api/projects/${alpha}/chapters/1/index-summary`]);
    await fixture.close(api);
    api = await fixture.start();
    assert.equal((await readChapter(api)).summary, selected.summary);
    assert.equal((await readChapter(api)).content, selected.content);
    assert.deepEqual(await readHistory(api), selectedHistory);
    for (const { projectId, path, chapterNo, content } of unrelated) {
      assert.equal((await readChapter(api, chapterNo, path)).content, content);
      const versions = await readHistory(api, chapterNo, path);
      assert.ok(versions.some(({ id }) => id === `new-${projectId}-${chapterNo}`));
      assert.ok(versions.some(({ id }) => id === `original-${projectId}-${chapterNo}`));
    }
  }
);
