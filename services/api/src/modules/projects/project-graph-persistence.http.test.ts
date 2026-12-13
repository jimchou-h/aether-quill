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
import type { PrismaService } from '../../prisma/prisma.service';
import { JwtStrategy } from '../auth/jwt.strategy';
import { ChapterAutoLoopService } from './chapter-auto-loop.service';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';

const alpha = '1780000000001';
const beta = '1780000000002';
const date = '2026-06-01T00:00:00.000Z';
const owner = 'owner';
const alphaPath = `/api/projects/${alpha}`;
const betaPath = `/api/projects/${beta}`;
const personasPath = `${alphaPath}/personas`;
const eventsPath = `${alphaPath}/relation-events`;
const drawerPath = `${eventsPath}/alpha-main`;
const afterSavePath = `${alphaPath}/knowledge/chapters/1/after-save`;
const relationGeneratePath = `${alphaPath}/knowledge/chapters/1/relation-events/generate`;
const oldContent = '林舟拉起顾棠，两人在雨檐下作了约定。';
const newContent = '林舟和顾棠在公园道别，各自离开。';
const firstTitle = '第1章';
const initialEvent = { protagonist: '林舟', counterparty: '顾棠', summary: '作者记录了约定。' };
const editedEvent = {
  protagonist: '林舟',
  counterparty: '孙栖',
  summary: '作者改为记录林舟和孙栖。',
};
const currentRelations = '新版正文中的道别';

const books = [
  { id: alpha, name: 'Alpha' },
  { id: beta, name: 'Beta' },
];
function fixtureChapter(bookId: string) {
  return {
    chapterNo: 1,
    title: firstTitle,
    content: bookId === alpha ? oldContent : '另一项目的原章正文。',
    updatedAt: date,
  };
}

function fixturePersonas(bookId: string) {
  const prefix = bookId === alpha ? 'alpha' : 'beta';
  return ['林舟', '顾棠', '孙栖'].map((name, index) => ({
    id: `${prefix}-${index + 1}`,
    name,
    profile: `用于验证的${name}角色档案。`,
    state: '原始人物状态',
    status: index === 0 ? 'published' : 'draft',
    createdAt: date,
    updatedAt: date,
    appearedChapterNos: [],
    relationEventIds: [
      ...(index < 2 ? [`${prefix}-main`] : []),
      ...(index > 0 ? [`${prefix}-retained`] : []),
    ],
  }));
}

function fixtureEvents(bookId: string) {
  const prefix = bookId === alpha ? 'alpha' : 'beta';
  return [
    {
      id: `${prefix}-main`,
      projectId: bookId,
      ...initialEvent,
      actors: [initialEvent.protagonist, initialEvent.counterparty],
      chapterNo: null,
      protagonistPersonaId: `${prefix}-1`,
      counterpartyPersonaId: `${prefix}-2`,
      createdAt: date,
      updatedAt: date,
      deletedAt: null,
    },
    {
      id: `${prefix}-retained`,
      projectId: bookId,
      protagonist: '顾棠',
      counterparty: '孙栖',
      actors: ['顾棠', '孙栖'],
      summary: '另一条手写关系。',
      chapterNo: null,
      protagonistPersonaId: `${prefix}-2`,
      counterpartyPersonaId: `${prefix}-3`,
      createdAt: date,
      updatedAt: date,
      deletedAt: null,
    },
  ];
}

async function startApi(prisma = {} as PrismaService) {
  const service = new ProjectsService(
    prisma,
    { findAll: () => [] } as never,
    { resolveProjectSystemPromptText: () => 'Synthetic fixture' } as never,
    { getEffectivePublishedTaskPromptsMap: () => ({}) } as never,
    { hasUser: (id: string) => id === owner } as never
  );
  // tsx omits the constructor metadata emitted by the normal TypeScript compiler.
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
  class ProjectGraphPersistenceFixtureModule {}

  const app = await NestFactory.create(ProjectGraphPersistenceFixtureModule, {
    abortOnError: false,
    logger: false,
  });
  app.useGlobalInterceptors(new ResponseInterceptor());
  app.useGlobalFilters(new HttpExceptionFilter());
  try {
    await app.listen(0, '127.0.0.1');
    const baseUrl = await app.getUrl();
    const jwt = new JwtService({ secret: process.env.JWT_SECRET });
    const send = (method: string, path: string, body?: unknown) =>
      fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${jwt.sign({ sub: owner })}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(9500),
      });
    return {
      close: () => app.close(),
      send,
      async request<T>(method: string, path: string, body?: unknown) {
        const response = await send(method, path, body);
        const data = (await response.json()) as { code: number; msg: string; data: T | null };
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
  ] as const;
  const originals = Object.fromEntries(overrides.map((name) => [name, process.env[name]]));
  const temp = await realpath(tmpdir());
  const root = await realpath(await mkdtemp(join(temp, 'aq415-project-graph-')));
  assert.equal(dirname(root), temp);
  assert.match(basename(root), /^aq415-project-graph-/);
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
  process.env.JWT_SECRET = 'aq415-isolated-http-fixture';
  process.env.RAG_GATEWAY_TOKEN = '';
  process.env.DOCS_SCOPE_SIGNING_SECRET = '';
  process.env.NO_PROXY = '127.0.0.1';
  process.env.no_proxy = '127.0.0.1';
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

async function jsonFixture(t: TestContext) {
  const fixture = await isolatedFixture(t);
  const dataDir = join(fixture.root, 'data');
  const archiveFile = join(dataDir, 'project-workspaces.json');
  await mkdir(dataDir);
  await writeFile(
    archiveFile,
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
      settings: Object.fromEntries(
        books.map(({ id }) => [
          id,
          {
            systemPromptText: 'Synthetic fixture',
            activePersonaId: id === alpha ? 'alpha-1' : 'beta-1',
            updatedAt: date,
          },
        ])
      ),
      personas: Object.fromEntries(books.map(({ id }) => [id, fixturePersonas(id)])),
      knowledge: Object.fromEntries(
        books.map(({ id }) => [id, { chapters: [fixtureChapter(id)] }])
      ),
      relationEvents: Object.fromEntries(books.map(({ id }) => [id, fixtureEvents(id)])),
    })
  );
  return { ...fixture, archiveFile };
}

interface ReadPersona {
  id: string;
  name: string;
  status: string;
  state: string;
  relationEventIds: string[];
  chapterStates: Array<{ chapterNo: number; summaryLine: string; sourceContentHash: string }>;
}

interface ReadEvent {
  id: string;
  protagonist: string;
  counterparty: string;
  summary: string;
  protagonistPersonaId: string | null;
  counterpartyPersonaId: string | null;
  chapterNo: number | null;
}

async function readPersonas(api: TestApi, project = alphaPath) {
  const response = await api.request<ReadPersona[]>('GET', `${project}/personas`);
  assert.equal(response.status, 200, response.msg);
  assert.ok(response.data);
  return response.data;
}

async function readEvents(api: TestApi, project = alphaPath) {
  const response = await api.request<ReadEvent[]>('GET', `${project}/relation-events`);
  assert.equal(response.status, 200, response.msg);
  assert.ok(response.data);
  return response.data;
}

async function activePersona(api: TestApi, project = alphaPath) {
  const response = await api.request<{ activePersonaId: string }>('GET', `${project}/settings`);
  assert.equal(response.status, 200, response.msg);
  return response.data?.activePersonaId;
}

async function chapterText(api: TestApi, project = alphaPath) {
  const response = await api.request<{ chapters: Array<{ chapterNo: number; content: string }> }>(
    'GET',
    `${project}/knowledge`
  );
  assert.equal(response.status, 200, response.msg);
  return response.data?.chapters.find(({ chapterNo }) => chapterNo === 1)?.content;
}

function hash(content: string) {
  return createHash('sha256').update(content).digest('hex');
}

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fakeOrchestrator(t: TestContext) {
  const oldPersonaEntered = signal();
  const oldPersonaRelease = signal();
  const oldRelationEntered = signal();
  const oldRelationRelease = signal();
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const piece of request) chunks.push(Buffer.from(piece));
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
      content?: string;
      prompt?: string;
    };
    let status = 200;
    let result: unknown;
    switch (request.url) {
      case '/api/extract/chapter-personas': {
        if (input.content === oldContent) {
          result = {
            personas: [{ name: '林舟', appeared: true, snapshot: { location: '旧雨檐' } }],
          };
        } else if (input.content === newContent) {
          result = {
            personas: [
              { name: '林舟', appeared: true, snapshot: { location: '新版公园出口' } },
              { name: '顾棠', appeared: true, snapshot: { location: '新版公园东门' } },
            ],
          };
        } else {
          status = 400;
        }
        break;
      }
      case '/api/generate': {
        if (input.prompt?.includes(oldContent) && input.prompt.includes('人物名：顾棠')) {
          oldPersonaEntered.resolve();
          await oldPersonaRelease.promise;
          result = { content: JSON.stringify({ location: '旧雨檐顾棠' }) };
        } else {
          status = 400;
        }
        break;
      }
      case '/api/extract/relation-events': {
        if (input.content === oldContent) {
          oldRelationEntered.resolve();
          await oldRelationRelease.promise;
          result = {
            events: [
              { counterparty: '顾棠', summary: '旧正文中的约定', evidenceSnippet: oldContent },
            ],
          };
        } else if (input.content === newContent) {
          result = {
            events: [
              { counterparty: '顾棠', summary: currentRelations, evidenceSnippet: newContent },
            ],
          };
        } else {
          status = 400;
        }
        break;
      }
      case `/api/projects/${alpha}/chapters/1/index-summary`:
      case `/api/projects/${alpha}/context`:
        result = {};
        break;
      default:
        status = 404;
    }
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(result ?? { message: 'Unexpected fixture request' }));
  });
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  t.after(async () => {
    oldPersonaRelease.resolve();
    oldRelationRelease.resolve();
    await new Promise<void>((done, fail) =>
      server.close((error) => (error ? fail(error) : done()))
    );
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  process.env.RAG_ORCHESTRATOR_URL = `http://127.0.0.1:${address.port}`;
  return { oldPersonaEntered, oldPersonaRelease, oldRelationEntered, oldRelationRelease };
}

async function waitForRequest(started: Promise<void>, result: Promise<unknown>, phase: string) {
  const timer = new AbortController();
  try {
    await Promise.race([
      started,
      result.then(() => assert.fail(`HTTP request finished before entering ${phase}`)),
      sleep(6500, undefined, { signal: timer.signal }).then(() =>
        assert.fail(`No fixture request for ${phase}`)
      ),
    ]);
  } finally {
    timer.abort();
  }
}

interface AfterSaveEvent {
  event: string;
  action?: string;
  status?: string;
  completed?: boolean;
}

async function afterSave(
  api: TestApi,
  content: string,
  actions: Array<'persona' | 'relationEvents'>
) {
  const response = await api.send('PUT', afterSavePath, {
    actions,
    expectedContentHash: hash(content),
  });
  const stream = await response.text();
  assert.equal(response.status, 200, stream);
  assert.match(response.headers.get('Content-Type') ?? '', /^text\/event-stream/);
  return stream
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => JSON.parse(line.slice(5).trim()) as AfterSaveEvent);
}

async function saveNewChapter(api: TestApi) {
  const result = await api.request('POST', `${alphaPath}/knowledge/chapters`, {
    chapterNo: 1,
    title: firstTitle,
    content: newContent,
    expectedEditBasis: { title: firstTitle, contentHash: hash(oldContent) },
  });
  assert.equal(result.status, 201, result.msg);
}

async function expectNewGraph(api: TestApi) {
  assert.equal(await chapterText(api), newContent);
  const people = await readPersonas(api);
  for (const [id, text] of [
    ['alpha-1', '新版公园出口'],
    ['alpha-2', '新版公园东门'],
  ]) {
    const endState = people
      .find((person) => person.id === id)
      ?.chapterStates?.find(({ chapterNo }) => chapterNo === 1);
    assert.equal(endState?.sourceContentHash, hash(newContent));
    assert.match(endState?.summaryLine ?? '', new RegExp(text));
  }
  const events = await readEvents(api);
  const derived = events.filter(({ chapterNo }) => chapterNo === 1);
  assert.deepEqual(
    derived.map(({ summary }) => summary),
    [currentRelations]
  );
  assert.ok(events.some(({ id }) => id === 'alpha-retained'));
  assert.ok(events.some(({ id }) => id === 'alpha-main'));
}

test('an old persona fallback cannot leak partial state or overwrite a later chapter after-save', async (t) => {
  const fixture = await jsonFixture(t);
  const stub = await fakeOrchestrator(t);
  let api = await fixture.start();
  const earlier = afterSave(api, oldContent, ['persona']);
  let pendingPeople: ReadPersona[] | undefined;
  try {
    await waitForRequest(stub.oldPersonaEntered.promise, earlier, 'the old persona fallback');
    pendingPeople = await readPersonas(api);
    await saveNewChapter(api);
    const newer = await afterSave(api, newContent, ['persona', 'relationEvents']);
    assert.deepEqual(
      newer
        .filter(({ event, status }) => event === 'progress' && status === 'completed')
        .map(({ action }) => action),
      ['persona', 'relationEvents'],
      JSON.stringify(newer)
    );
    assert.deepEqual(newer.at(-1), { event: 'done', completed: true });
  } finally {
    stub.oldPersonaRelease.resolve();
    await earlier;
  }
  const oldProgress = await earlier;
  assert.ok(
    oldProgress.some(
      ({ event, status, action }) =>
        event === 'progress' && status === 'failed' && action === 'persona'
    )
  );
  assert.deepEqual(oldProgress.at(-1), { event: 'done', completed: false });
  assert.ok(
    pendingPeople?.every(
      (person) => !person.chapterStates?.some(({ chapterNo }) => chapterNo === 1)
    )
  );
  await expectNewGraph(api);
  await fixture.close(api);
  api = await fixture.start();
  await expectNewGraph(api);
});

test('JSON relation write failure leaves unchanged links and supports a clean retry', async (t) => {
  const fixture = await jsonFixture(t);
  let api = await fixture.start();
  const [priorEvents, priorPersonas] = await Promise.all([readEvents(api), readPersonas(api)]);
  const backup = `${fixture.archiveFile}.safe`;
  await rename(fixture.archiveFile, backup);
  await mkdir(fixture.archiveFile);
  try {
    const result = await api.request('PUT', drawerPath, editedEvent);
    assert.equal(result.status, 500, result.msg);
    assert.deepEqual(await readEvents(api), priorEvents);
    assert.deepEqual(await readPersonas(api), priorPersonas);
  } finally {
    await rmdir(fixture.archiveFile);
    await rename(backup, fixture.archiveFile);
  }
  await fixture.close(api);
  api = await fixture.start();
  assert.deepEqual(await readEvents(api), priorEvents);
  assert.deepEqual(await readPersonas(api), priorPersonas);
  const succeeded = await api.request<ReadEvent>('PUT', drawerPath, editedEvent);
  assert.equal(succeeded.status, 200, succeeded.msg);
  assert.equal(succeeded.data?.counterpartyPersonaId, 'alpha-3');
  await fixture.close(api);
  api = await fixture.start();
  assert.equal(
    (await readEvents(api)).find(({ id }) => id === 'alpha-main')?.summary,
    editedEvent.summary
  );
  assert.ok(
    (await readPersonas(api))
      .find(({ id }) => id === 'alpha-3')
      ?.relationEventIds.includes('alpha-main')
  );
});

const pgUrl = process.env.AQ_415_PG_TEST_URL;

async function postgresFixture(t: TestContext) {
  assert.ok(pgUrl);
  const disposable = new URL(pgUrl);
  assert.equal(disposable.protocol, 'postgresql:');
  assert.equal(disposable.hostname, '127.0.0.1');
  assert.ok(disposable.port);
  assert.equal(disposable.username, 'aq415_fixture');
  assert.equal(disposable.pathname, '/aq415_fixture');
  assert.equal(disposable.search, '');
  assert.equal(disposable.hash, '');
  const fixture = await isolatedFixture(t);
  const schema = `aq415_${randomUUID().replaceAll('-', '')}`;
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
      email: 'owner@aq415.test',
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
        settings: {
          create: {
            systemPromptText: 'Synthetic fixture',
            activePersonaId: id === alpha ? 'alpha-1' : 'beta-1',
            updatedAt: date,
          },
        },
        chapters: { create: fixtureChapter(id) },
        personas: { create: fixturePersonas(id) },
      },
    });
    await db.relationEvent.createMany({ data: fixtureEvents(id) });
  }
  process.env.DATABASE_URL = connectionString;
  return { ...fixture, db, start: () => fixture.start(db as PrismaService) };
}

async function waitForRelationLock(db: PrismaClient, signal: AbortSignal) {
  const deadline = performance.now() + 4500;
  do {
    signal.throwIfAborted();
    const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>`
      SELECT EXISTS (
        SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND classid = (hashtext(current_schema())::bigint & 4294967295)::oid
          AND objid = 415
      ) AS waiting
    `;
    if (row.waiting) return;
    await sleep(20, undefined, { signal });
  } while (performance.now() < deadline);
  assert.fail('Relation update did not reach the isolated advisory lock');
}

test(
  'PostgreSQL relation and persona writes wait for commit and preserve separately changed graph records',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    const { db } = fixture;
    await db.$executeRawUnsafe(`
      CREATE FUNCTION hold_and_reject_fixture_relation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(hashtext(TG_TABLE_SCHEMA), 415);
        RAISE EXCEPTION 'synthetic relation failure';
      END;
      $$
    `);
    await db.$executeRawUnsafe(`
      CREATE TRIGGER hold_and_reject_fixture_relation BEFORE UPDATE ON relation_events
      FOR EACH ROW WHEN (NEW.id = 'alpha-main' AND NEW.counterparty = '孙栖')
      EXECUTE FUNCTION hold_and_reject_fixture_relation()
    `);
    let api = await fixture.start();
    const [beforeEvents, beforePeople] = await Promise.all([readEvents(api), readPersonas(api)]);
    const locked = signal();
    const release = signal();
    const polling = new AbortController();
    const lock = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1::int FROM pg_advisory_xact_lock(hashtext(current_schema()), 415)`;
        locked.resolve();
        await release.promise;
      },
      { timeout: 12_000 }
    );
    let pending: ReturnType<TestApi['request']> | undefined;
    try {
      await Promise.race([
        locked.promise,
        lock.then(() => assert.fail('Test transaction ended before holding the relation write')),
      ]);
      pending = api.request('PUT', drawerPath, editedEvent);
      await Promise.race([
        waitForRelationLock(db, polling.signal),
        pending.then(({ status }) =>
          assert.fail(`Relation returned ${status} before storage completed`)
        ),
      ]);
      assert.deepEqual(await readEvents(api), beforeEvents);
      assert.deepEqual(await readPersonas(api), beforePeople);
    } finally {
      polling.abort();
      release.resolve();
      await lock;
      await pending;
    }
    const failed = await pending;
    assert.ok(failed);
    assert.equal(failed.status, 500, failed.msg);
    assert.deepEqual(await readEvents(api), beforeEvents);
    assert.deepEqual(await readPersonas(api), beforePeople);
    await fixture.close(api);
    api = await fixture.start();
    assert.deepEqual(await readEvents(api), beforeEvents);
    assert.deepEqual(await readPersonas(api), beforePeople);
    await db.$executeRawUnsafe('DROP TRIGGER hold_and_reject_fixture_relation ON relation_events');

    const newSibling = '同一书另一个关系的后续写入。';
    const newBeta = '另一本书中没有改动的章节。';
    await db.relationEvent.update({
      where: { id: 'alpha-retained' },
      data: { summary: newSibling },
    });
    await db.chapter.update({
      where: { projectId_chapterNo: { projectId: beta, chapterNo: 1 } },
      data: { content: newBeta },
    });
    await db.persona.update({ where: { id: 'beta-2' }, data: { state: '其他项目的新人物状态。' } });
    const saved = await api.request<ReadEvent>('PUT', drawerPath, editedEvent);
    assert.equal(saved.status, 200, saved.msg);
    assert.equal(saved.data?.counterpartyPersonaId, 'alpha-3');
    const publish = await api.request<ReadPersona>('POST', `${personasPath}/alpha-2/publish`);
    assert.equal(publish.status, 201, publish.msg);
    assert.equal(publish.data?.status, 'published');
    const checkPublished = async (candidate: TestApi) => {
      assert.equal(await activePersona(candidate), 'alpha-2');
      const people = await readPersonas(candidate);
      assert.equal(people.find(({ id }) => id === 'alpha-2')?.status, 'published');
      assert.ok(
        !people.find(({ id }) => id === 'alpha-2')?.relationEventIds.includes('alpha-main')
      );
      assert.ok(people.find(({ id }) => id === 'alpha-3')?.relationEventIds.includes('alpha-main'));
      const event = (await readEvents(candidate)).find(({ id }) => id === 'alpha-main');
      assert.equal(event?.summary, editedEvent.summary);
      assert.equal(event?.counterpartyPersonaId, 'alpha-3');
      assert.equal(await chapterText(candidate), oldContent);
    };
    await checkPublished(api);
    await fixture.close(api);
    api = await fixture.start();
    await checkPublished(api);
    assert.equal(
      (await readEvents(api)).find(({ id }) => id === 'alpha-retained')?.summary,
      newSibling
    );
    assert.equal(
      (await readEvents(api, betaPath)).find(({ id }) => id === 'beta-main')?.counterpartyPersonaId,
      'beta-2'
    );
    assert.equal(await activePersona(api, betaPath), 'beta-1');
    assert.equal(await chapterText(api, betaPath), newBeta);
    assert.equal(
      (await readPersonas(api, betaPath)).find(({ id }) => id === 'beta-2')?.state,
      '其他项目的新人物状态。'
    );
  }
);

test(
  'PostgreSQL rejects a standalone stale relation extraction against the current saved chapter',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    const stub = await fakeOrchestrator(t);
    const older = await fixture.start();
    const newer = await fixture.start();
    const earlier = older.request('POST', relationGeneratePath, {});
    try {
      await waitForRequest(stub.oldRelationEntered.promise, earlier, 'the old relation extraction');
      await saveNewChapter(newer);
      const current = await newer.request('POST', relationGeneratePath, {});
      assert.equal(current.status, 201, current.msg);
      assert.deepEqual(
        (await readEvents(newer))
          .filter(({ chapterNo }) => chapterNo === 1)
          .map(({ summary }) => summary),
        [currentRelations]
      );
    } finally {
      stub.oldRelationRelease.resolve();
      await earlier;
    }
    const abandoned = await earlier;
    assert.equal(abandoned.status, 409, abandoned.msg);
    assert.equal(abandoned.code, 1307);
    await fixture.close(older);
    await fixture.close(newer);
    const reopened = await fixture.start();
    assert.equal(await chapterText(reopened), newContent);
    assert.deepEqual(
      (await readEvents(reopened))
        .filter(({ chapterNo }) => chapterNo === 1)
        .map(({ summary }) => summary),
      [currentRelations]
    );
    assert.ok((await readEvents(reopened)).some(({ id }) => id === 'alpha-retained'));
  }
);
