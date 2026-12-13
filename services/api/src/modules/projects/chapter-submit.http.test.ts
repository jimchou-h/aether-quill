import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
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
import { HttpExceptionFilter } from '../../filters/http-exception.filter';
import { ResponseInterceptor } from '../../interceptors/response.interceptor';
import { usePostgresPersistence } from '../../persistence/use-postgres';
import type { PrismaService } from '../../prisma/prisma.service';
import { JwtStrategy } from '../auth/jwt.strategy';
import { DocumentsService } from '../documents/documents.service';
import { ChapterAutoLoopService } from './chapter-auto-loop.service';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';

const owner = 'owner';
const projectId = '1780000000001';
const date = '2026-06-01T00:00:00.000Z';
const knowledgePath = `/api/projects/${projectId}/knowledge`;
const chaptersPath = `${knowledgePath}/chapters`;
const applyPath = `${chaptersPath}/1/optimize/apply`;
const versionsPath = `${chaptersPath}/1/versions`;
const secondVersionsPath = `${chaptersPath}/2/versions`;
const summary = '旧摘要由作者保留。';
const original = { title: '旧标题', content: '存档中的原章正文。' };
const manual = { title: '修改标题', content: '人工落稿后的正文。' };
const safetyMarker = '排队标记';
const safeDraft = '编排器改写后的合成正文。';
const settingsExtensions = {
  updatePersonaOnSave: false,
  generateRelationEventsOnSave: false,
  parseStructuredInfoOnSave: false,
  contentSafetyScanEnabled: true,
  contentSafetyCustomRules: [
    { id: 'fixture', pattern: safetyMarker, severity: 'medium', enabled: true },
  ],
};

interface ChapterResponse {
  chapterNo: number;
  title: string;
  content: string;
  summary: string;
  summarySource: string;
  updatedAt: string;
}

interface VersionResponse {
  id: string;
  title: string;
  source: string;
  createdAt: string;
}

function editBasis(chapter: { title: string; content: string }) {
  return {
    title: chapter.title,
    contentHash: createHash('sha256').update(chapter.content).digest('hex'),
  };
}

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function startFakeOrchestrator() {
  const safetyEntered = signal();
  const completeSafety = signal();
  const expected = new Set([
    `/api/projects/${projectId}/context`,
    `/api/projects/${projectId}/chapters/1/index-summary`,
    `/api/projects/${projectId}/chapters/2/index-summary`,
  ]);
  const server = createServer(async (request, response) => {
    request.resume();
    if (request.method === 'POST' && request.url === '/api/generate') {
      safetyEntered.resolve();
      await completeSafety.promise;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(
        `data: ${JSON.stringify({ event: 'content', data: safeDraft })}\n\n` +
          'data: {"event":"end","completed":true,"finishReason":"stop"}\n\n'
      );
      return;
    }
    response.writeHead(expected.has(request.url ?? '') ? 200 : 404, {
      'Content-Type': 'application/json',
    });
    response.end('{}');
  });
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    url: `http://127.0.0.1:${address.port}`,
    safetyEntered: safetyEntered.promise,
    releaseSafety: completeSafety.resolve,
    async close() {
      completeSafety.resolve();
      await new Promise<void>((done, fail) =>
        server.close((error) => (error ? fail(error) : done()))
      );
    },
  };
}

async function startApi(prisma = {} as PrismaService) {
  const documents = usePostgresPersistence()
    ? new DocumentsService({} as ProjectsService, prisma)
    : ({ findAll: () => [] } as never);
  const service = new ProjectsService(
    prisma,
    documents,
    { resolveProjectSystemPromptText: () => 'Synthetic fixture' } as never,
    { getEffectivePublishedTaskPromptsMap: () => ({}) } as never,
    { hasUser: (id: string) => id === owner } as never
  );
  // tsx omits the constructor metadata emitted by the production TypeScript compiler.
  Reflect.defineMetadata(
    'design:paramtypes',
    [ProjectsService, ChapterAutoLoopService],
    ProjectsController
  );

  @Module({
    controllers: [ProjectsController],
    providers: [
      JwtStrategy,
      { provide: ProjectsService, useValue: service },
      { provide: ChapterAutoLoopService, useValue: {} },
    ],
  })
  class ChapterSubmitTestModule {}

  const app = await NestFactory.create(ChapterSubmitTestModule, {
    logger: false,
    abortOnError: false,
  });
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseInterceptor());
  try {
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();
    const jwt = new JwtService({ secret: process.env.JWT_SECRET });
    return {
      close: () => app.close(),
      async request<T>(method: string, path: string, body?: unknown) {
        const response = await fetch(`${url}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${jwt.sign({ sub: owner })}`,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(9000),
        });
        const payload = (await response.json()) as {
          code: number;
          msg: string;
          error?: string;
          data: T | null;
        };
        return { status: response.status, ...payload };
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
  ] as const;
  const originals = Object.fromEntries(overrides.map((name) => [name, process.env[name]]));
  const temp = await realpath(tmpdir());
  const root = await realpath(await mkdtemp(join(temp, 'aq413-chapter-submit-')));
  assert.equal(dirname(root), temp);
  assert.match(basename(root), /^aq413-chapter-submit-/);
  const apps = new Set<TestApi>();
  const fake = await startFakeOrchestrator().catch(async (error) => {
    await rm(root, { recursive: true, force: true });
    throw error;
  });
  t.after(async () => {
    try {
      fake.releaseSafety();
      await Promise.all([...apps].map((app) => app.close()));
    } finally {
      try {
        await fake.close();
      } finally {
        process.chdir(cwd);
        for (const name of overrides) {
          const previous = originals[name];
          if (previous === undefined) delete process.env[name];
          else process.env[name] = previous;
        }
        await rm(root, { recursive: true, force: true });
      }
    }
  });
  process.chdir(root);
  process.env.DATABASE_URL = '';
  process.env.JWT_SECRET = 'aq413-isolated-http-fixture';
  process.env.RAG_GATEWAY_TOKEN = '';
  process.env.DOCS_SCOPE_SIGNING_SECRET = '';
  process.env.NO_PROXY = '127.0.0.1';
  process.env.no_proxy = '127.0.0.1';
  process.env.RAG_ORCHESTRATOR_URL = fake.url;
  return {
    root,
    fake,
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

const chapter = {
  chapterNo: 1,
  ...original,
  summary,
  summarySource: 'llm',
  summaryUpdatedAt: date,
  updatedAt: date,
};

async function jsonFixture(t: TestContext) {
  const fixture = await isolatedFixture(t);
  const dataDir = join(fixture.root, 'data');
  const archiveFile = join(dataDir, 'project-workspaces.json');
  await mkdir(dataDir);
  await writeFile(
    archiveFile,
    JSON.stringify({
      projects: [{ id: projectId, name: 'Legacy fixture', createdAt: date, updatedAt: date }],
      members: [{ projectId, userId: owner, role: 'owner', createdAt: date }],
      settings: {
        [projectId]: {
          systemPromptText: 'Synthetic fixture',
          ...settingsExtensions,
          updatedAt: date,
        },
      },
      knowledge: { [projectId]: { outlineSummary: '', chapters: [chapter] } },
    })
  );
  return { ...fixture, archiveFile };
}

async function readChapters(api: TestApi) {
  const response = await api.request<{ chapters: ChapterResponse[] }>('GET', knowledgePath);
  assert.equal(response.status, 200, response.msg);
  assert.ok(response.data);
  return response.data.chapters;
}

async function readVersions(api: TestApi, path = versionsPath) {
  const response = await api.request<VersionResponse[]>('GET', path);
  assert.equal(response.status, 200, response.msg);
  assert.ok(response.data);
  return response.data;
}

async function expectChapter(
  api: TestApi,
  text: { title: string; content: string },
  sources: string[]
) {
  const saved = (await readChapters(api)).find(({ chapterNo }) => chapterNo === 1);
  assert.ok(saved);
  assert.equal(saved.title, text.title);
  assert.equal(saved.content, text.content);
  assert.equal(saved.summary, summary);
  assert.equal(saved.summarySource, 'llm');
  assert.deepEqual(
    (await readVersions(api)).map(({ source }) => source),
    sources
  );
  return saved;
}

type ChapterFixture = Pick<Awaited<ReturnType<typeof isolatedFixture>>, 'fake' | 'start' | 'close'>;

async function competeAgainstSafety(fixture: ChapterFixture) {
  let api = await fixture.start();
  const optimize = api.request('POST', applyPath, {
    draftText: `这里有${safetyMarker}，等待合成改写。`,
    expectedChapterUpdatedAt: date,
    preserveSummary: true,
  });
  const timeout = new AbortController();
  try {
    await Promise.race([
      fixture.fake.safetyEntered,
      optimize.then((result) =>
        assert.fail(`Apply stopped before the safety gate: ${result.status} ${result.msg}`)
      ),
      sleep(6500, undefined, { signal: timeout.signal }).then(() =>
        assert.fail('Safety request did not reach fake orchestrator')
      ),
    ]);
    await expectChapter(api, original, []);
    const saved = await api.request('POST', chaptersPath, {
      chapterNo: 1,
      ...manual,
      expectedEditBasis: editBasis(original),
    });
    assert.equal(saved.status, 201, saved.msg);
    await expectChapter(api, manual, ['existing', 'save']);
  } finally {
    timeout.abort();
    fixture.fake.releaseSafety();
    await optimize;
  }
  const lost = await optimize;
  assert.equal(lost.status, 409, lost.msg);
  assert.equal(lost.code, 1307);
  assert.equal(lost.error, 'CHAPTER_VERSION_CONFLICT');
  await expectChapter(api, manual, ['existing', 'save']);
  await fixture.close(api);
  api = await fixture.start();
  await expectChapter(api, manual, ['existing', 'save']);
}

test('JSON chapter applies cannot overwrite a manual save made during safety preparation', async (t) => {
  await competeAgainstSafety(await jsonFixture(t));
});

async function expectManualRestoreAndOptimization(fixture: ChapterFixture) {
  let api = await fixture.start();
  const saved = await api.request('POST', chaptersPath, {
    chapterNo: 1,
    ...manual,
    expectedEditBasis: editBasis(original),
  });
  assert.equal(saved.status, 201, saved.msg);
  await expectChapter(api, manual, ['existing', 'save']);
  const [existing] = await readVersions(api);
  const restorePath = `${versionsPath}/${existing.id}/restore`;
  const staleRestore = await api.request('POST', restorePath, {
    expectedEditBasis: editBasis(original),
  });
  assert.equal(staleRestore.status, 409, staleRestore.msg);
  assert.equal(staleRestore.code, 1307);
  await expectChapter(api, manual, ['existing', 'save']);

  const restored = await api.request('POST', restorePath, { expectedEditBasis: editBasis(manual) });
  assert.equal(restored.status, 201, restored.msg);
  const restoreState = await expectChapter(api, original, ['existing', 'save', 'restore']);
  const optimized = { title: original.title, content: '优化后的合成正文。' };
  const staleOptimization = await api.request('POST', applyPath, {
    draftText: optimized.content,
    expectedChapterUpdatedAt: date,
  });
  assert.equal(staleOptimization.status, 400, staleOptimization.msg);
  assert.equal(staleOptimization.code, 1307);
  await expectChapter(api, original, ['existing', 'save', 'restore']);
  const applied = await api.request('POST', applyPath, {
    draftText: optimized.content,
    expectedChapterUpdatedAt: restoreState.updatedAt,
    preserveSummary: true,
  });
  assert.equal(applied.status, 201, applied.msg);
  const historySources = ['existing', 'save', 'restore', 'optimization'];
  const expectedTexts = [original.content, manual.content, original.content, optimized.content];
  async function expectAppliedHistory(candidate: TestApi) {
    await expectChapter(candidate, optimized, historySources);
    const history = await readVersions(candidate);
    const details = await Promise.all(
      history.map(({ id }) =>
        candidate.request<{ content: string }>('GET', `${versionsPath}/${id}`)
      )
    );
    assert.ok(details.every(({ status }) => status === 200));
    assert.deepEqual(
      details.map(({ data }) => data?.content),
      expectedTexts
    );
  }
  await expectAppliedHistory(api);
  await fixture.close(api);
  api = await fixture.start();
  await expectAppliedHistory(api);
}

test('JSON manual save, restore, and optimization preserve ordered history through restart', async (t) => {
  await expectManualRestoreAndOptimization(await jsonFixture(t));
});

const newChapter = { chapterNo: 2, title: '已接受稿件', content: '第二章的合成正文。' };
const newChapterRequest = { ...newChapter, createOnly: true, writeSource: 'accepted-draft' };

async function expectNoSecondChapter(api: TestApi) {
  assert.deepEqual(
    (await readChapters(api)).map(({ chapterNo }) => chapterNo),
    [1]
  );
  assert.equal((await api.request('GET', secondVersionsPath)).status, 404);
  await expectChapter(api, original, []);
}

async function expectAcceptedChapter(api: TestApi) {
  const second = (await readChapters(api)).find(({ chapterNo }) => chapterNo === 2);
  assert.equal(second?.content, newChapter.content);
  const history = await readVersions(api, secondVersionsPath);
  assert.deepEqual(
    history.map(({ source }) => source),
    ['accepted-draft']
  );
  const version = await api.request<{ content: string }>(
    'GET',
    `${secondVersionsPath}/${history[0].id}`
  );
  assert.equal(version.status, 200, version.msg);
  assert.equal(version.data?.content, newChapter.content);
  await expectChapter(api, original, []);
}

test('a JSON chapter commit failure leaves no new text or history and supports retry', async (t) => {
  const fixture = await jsonFixture(t);
  let api = await fixture.start();
  const savedArchive = `${fixture.archiveFile}.saved`;
  await rename(fixture.archiveFile, savedArchive);
  await mkdir(fixture.archiveFile);
  try {
    const failed = await api.request('POST', chaptersPath, newChapterRequest);
    assert.equal(failed.status, 500, failed.msg);
    await expectNoSecondChapter(api);
  } finally {
    await rmdir(fixture.archiveFile);
    await rename(savedArchive, fixture.archiveFile);
  }
  await fixture.close(api);
  api = await fixture.start();
  await expectNoSecondChapter(api);
  const retry = await api.request('POST', chaptersPath, newChapterRequest);
  assert.equal(retry.status, 201, retry.msg);
  await expectAcceptedChapter(api);
  await fixture.close(api);
  api = await fixture.start();
  await expectAcceptedChapter(api);
});

const pgUrl = process.env.AQ_413_PG_TEST_URL;

async function postgresFixture(t: TestContext) {
  assert.ok(pgUrl);
  const disposable = new URL(pgUrl);
  assert.equal(disposable.protocol, 'postgresql:');
  assert.equal(disposable.hostname, '127.0.0.1');
  assert.ok(disposable.port);
  assert.equal(disposable.username, 'aq413_fixture');
  assert.equal(disposable.pathname, '/aq413_fixture');
  assert.equal(disposable.search, '');
  assert.equal(disposable.hash, '');

  const fixture = await isolatedFixture(t);
  const schema = `aq413_${randomUUID().replaceAll('-', '')}`;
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
      email: 'owner@aq413.test',
      name: owner,
      password: '',
      createdAt: date,
      updatedAt: date,
    },
  });
  await db.project.create({
    data: {
      id: projectId,
      name: 'Legacy fixture',
      createdAt: date,
      updatedAt: date,
      members: { create: { userId: owner, role: 'owner', createdAt: date } },
      settings: {
        create: { systemPromptText: 'Synthetic fixture', settingsExtensions, updatedAt: date },
      },
      chapters: { create: chapter },
    },
  });
  process.env.DATABASE_URL = connectionString;
  return { ...fixture, db, start: () => fixture.start(db as PrismaService) };
}

test(
  'PostgreSQL chapter applies cannot overwrite a manual save made during safety preparation',
  { skip: !pgUrl },
  async (t) => {
    await competeAgainstSafety(await postgresFixture(t));
  }
);

test(
  'PostgreSQL manual save, restore, and optimization preserve ordered history through restart',
  { skip: !pgUrl },
  async (t) => {
    await expectManualRestoreAndOptimization(await postgresFixture(t));
  }
);

async function waitForFixtureLock(db: PrismaClient, signal: AbortSignal) {
  const deadline = performance.now() + 4500;
  do {
    signal.throwIfAborted();
    const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>`
      SELECT EXISTS (
        SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND classid = (hashtext(current_schema())::bigint & 4294967295)::oid
          AND objid = 413
      ) AS waiting
    `;
    if (row.waiting) return;
    await sleep(20, undefined, { signal });
  } while (performance.now() < deadline);
  assert.fail('Chapter insert did not reach the isolated advisory lock');
}

test(
  'a pending PostgreSQL new chapter is invisible and a failed insert can be retried',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    const { db } = fixture;
    await db.$executeRawUnsafe(`
    CREATE FUNCTION hold_and_reject_fixture_chapter() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtext(TG_TABLE_SCHEMA), 413);
      RAISE EXCEPTION 'synthetic chapter failure';
    END;
    $$
  `);
    await db.$executeRawUnsafe(`
    CREATE TRIGGER hold_and_reject_fixture_chapter BEFORE INSERT ON chapters
    FOR EACH ROW WHEN (NEW.chapter_no = 2) EXECUTE FUNCTION hold_and_reject_fixture_chapter()
  `);
    let api = await fixture.start();
    const locked = signal();
    const release = signal();
    const polling = new AbortController();
    const lock = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1::int FROM pg_advisory_xact_lock(hashtext(current_schema()), 413)`;
        locked.resolve();
        await release.promise;
      },
      { timeout: 12_000 }
    );
    let saving: ReturnType<TestApi['request']> | undefined;
    try {
      await Promise.race([
        locked.promise,
        lock.then(() => assert.fail('Test transaction ended before locking chapter insert')),
      ]);
      saving = api.request('POST', chaptersPath, newChapterRequest);
      await Promise.race([
        waitForFixtureLock(db, polling.signal),
        saving.then((result) =>
          assert.fail(`Save finished before the held commit: ${result.status}`)
        ),
      ]);
      await expectNoSecondChapter(api);
    } finally {
      polling.abort();
      release.resolve();
      await lock;
      await saving;
    }
    const failed = await saving;
    assert.ok(failed);
    assert.equal(failed.status, 500, failed.msg);
    await expectNoSecondChapter(api);
    await fixture.close(api);
    api = await fixture.start();
    await expectNoSecondChapter(api);
    await db.$executeRawUnsafe('DROP TRIGGER hold_and_reject_fixture_chapter ON chapters');
    const retry = await api.request('POST', chaptersPath, newChapterRequest);
    assert.equal(retry.status, 201, retry.msg);
    await expectAcceptedChapter(api);
    await fixture.close(api);
    api = await fixture.start();
    await expectAcceptedChapter(api);
  }
);

test(
  'PostgreSQL create-only rejects a chapter already committed outside its cached view',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    let api = await fixture.start();
    await expectNoSecondChapter(api);
    const competitor = {
      ...newChapter,
      title: '另一作者的标题',
      content: '另一作者已提交的正文。',
    };
    const versionId = randomUUID();
    await fixture.db.chapter.create({
      data: {
        projectId,
        ...competitor,
        updatedAt: date,
        chapterHistoryId: randomUUID(),
        savedVersions: [
          {
            id: versionId,
            title: competitor.title,
            content: competitor.content,
            source: 'save',
            createdAt: date,
          },
        ],
      },
    });
    const conflict = await api.request('POST', chaptersPath, newChapterRequest);
    assert.equal(conflict.status, 409, conflict.msg);
    assert.equal(conflict.code, 1307);
    assert.equal(conflict.error, 'CHAPTER_ALREADY_EXISTS');
    await fixture.close(api);
    api = await fixture.start();
    const second = (await readChapters(api)).find(({ chapterNo }) => chapterNo === 2);
    assert.equal(second?.content, competitor.content);
    assert.equal(second?.title, competitor.title);
    assert.deepEqual(await readVersions(api, secondVersionsPath), [
      { id: versionId, title: competitor.title, source: 'save', createdAt: date },
    ]);
    await expectChapter(api, original, []);
  }
);
