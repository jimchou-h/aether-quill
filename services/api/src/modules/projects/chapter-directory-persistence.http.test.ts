import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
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
import { segmentReviewStartKey } from './chapter-segment-review.repository';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';

const alpha = '1780000000001';
const beta = '1780000000002';
const owner = 'owner';
const peerAuthor = 'peer-author';
const date = '2026-06-01T00:00:00.000Z';
const base = `/api/projects/${alpha}`;
const knowledgePath = `${base}/knowledge`;
const chaptersPath = `${knowledgePath}/chapters`;
const sameTitle = '合成重名章节';
const sameContent = '林舟在街角核对候车时间。';
const nextContent = '林舟把新时刻表贴到了候车室。';

interface Chapter {
  chapterId?: string;
  chapterNo: number;
  title: string;
  content: string;
  updatedAt: string;
}

interface Knowledge {
  chapterDirectoryVersion?: string;
  chapters: Chapter[];
}

interface Version {
  id: string;
  title: string;
  source: string;
  createdAt: string;
}

function fixtureChapter(
  letter: string,
  chapterNo: number,
  identity: 'history' | 'legacy' = 'history'
) {
  const title = sameTitle;
  const content = sameContent;
  return {
    chapterNo,
    title,
    content,
    summary: '',
    updatedAt: date,
    ...(identity === 'history'
      ? {
          chapterHistoryId: `fixture-${letter}`,
          savedVersions: [
            { id: `version-${letter}`, title, content, source: 'save', createdAt: date },
          ],
        }
      : {}),
  };
}

function editBasis(chapter: Chapter, stable = true) {
  return {
    title: chapter.title,
    contentHash: createHash('sha256').update(chapter.content).digest('hex'),
    ...(stable && chapter.chapterId ? { chapterId: chapter.chapterId } : {}),
  };
}

async function startApi(prisma = {} as PrismaService, author = owner) {
  const projects = new ProjectsService(
    prisma,
    { findAll: () => [] } as never,
    { resolveProjectSystemPromptText: () => 'Synthetic fixture' } as never,
    { getEffectivePublishedTaskPromptsMap: () => ({}) } as never,
    { hasUser: (id: string) => id === owner || id === author } as never
  );
  // tsx omits constructor metadata supplied by the production TypeScript compiler.
  Reflect.defineMetadata(
    'design:paramtypes',
    [ProjectsService, ChapterAutoLoopService],
    ProjectsController
  );
  @Module({
    controllers: [ProjectsController],
    providers: [
      JwtStrategy,
      { provide: ProjectsService, useValue: projects },
      { provide: ChapterAutoLoopService, useValue: {} },
    ],
  })
  class ChapterDirectoryPersistenceFixtureModule {}
  const app = await NestFactory.create(ChapterDirectoryPersistenceFixtureModule, {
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
          Authorization: `Bearer ${jwt.sign({ sub: author })}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
    return {
      close: () => app.close(),
      send,
      async request<T>(method: string, path: string, body?: unknown) {
        const response = await send(method, path, body);
        const data = (await response.json()) as {
          code: number;
          msg: string;
          error?: string;
          data: T | null;
        };
        return { status: response.status, ...data };
      },
    };
  } catch (error) {
    await app.close();
    throw error;
  }
}

type TestApi = Awaited<ReturnType<typeof startApi>>;

async function isolate(t: TestContext) {
  const source = process.cwd();
  const temp = await realpath(tmpdir());
  const fixtureRoot = await realpath(await mkdtemp(join(temp, 'aq418-directory-')));
  assert.equal(dirname(fixtureRoot), temp);
  assert.match(basename(fixtureRoot), /^aq418-directory-/);
  const overrides = {
    DATABASE_URL: '',
    JWT_SECRET: 'aq418-isolated-http-fixture',
    RAG_ORCHESTRATOR_URL: 'http://127.0.0.1:1',
    RAG_GATEWAY_TOKEN: '',
    DOCS_SCOPE_SIGNING_SECRET: '',
    NO_PROXY: '127.0.0.1',
    no_proxy: '127.0.0.1',
  };
  const originals = Object.entries(overrides).map(([name]) => [name, process.env[name]] as const);
  const apps = new Set<TestApi>();
  t.after(async () => {
    try {
      await Promise.all([...apps].map((app) => app.close()));
    } finally {
      process.chdir(source);
      for (const [name, previous] of originals) {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      }
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });
  process.chdir(fixtureRoot);
  Object.assign(process.env, overrides);
  return {
    fixtureRoot,
    async start(prisma?: PrismaService, author?: string) {
      const app = await startApi(prisma, author);
      apps.add(app);
      return app;
    },
    async close(app: TestApi) {
      if (apps.delete(app)) await app.close();
    },
  };
}

async function indexStub(t: TestContext) {
  const unknownEndpoints: string[] = [];
  const server = createServer((request, response) => {
    const isIndex =
      request.method === 'POST' &&
      /^\/api\/projects\/\d+\/chapters\/\d+\/index-summary$/.test(request.url ?? '');
    if (!isIndex) unknownEndpoints.push(request.url ?? '');
    request.resume();
    response.writeHead(isIndex ? 200 : 404, { 'Content-Type': 'application/json' });
    response.end('{}');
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
    assert.deepEqual(unknownEndpoints, []);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  process.env.RAG_ORCHESTRATOR_URL = `http://127.0.0.1:${address.port}`;
}

const pgUrl = process.env.AQ_418_PG_TEST_URL;

async function postgresFixture(t: TestContext, chapterNos: number[]) {
  assert.ok(pgUrl);
  const disposable = new URL(pgUrl);
  assert.equal(disposable.protocol, 'postgresql:');
  assert.equal(disposable.hostname, '127.0.0.1');
  assert.ok(disposable.port);
  assert.equal(disposable.username, 'aq418_fixture');
  assert.equal(disposable.pathname, '/aq418_fixture');
  assert.equal(disposable.search, '');
  assert.equal(disposable.hash, '');
  const fixture = await isolate(t);
  const schema = `aq418_${randomUUID().replaceAll('-', '')}`;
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
      name: owner,
      email: 'owner@aq418.test',
      password: '',
      createdAt: date,
      updatedAt: date,
    },
  });
  for (const [id, numbers] of [
    [alpha, chapterNos],
    [beta, [1]],
  ] as const) {
    await db.project.create({
      data: {
        id,
        name: id === alpha ? 'Alpha' : 'Beta',
        createdAt: date,
        updatedAt: date,
        members: { create: { userId: owner, role: 'owner', createdAt: date } },
        settings: { create: { systemPromptText: 'Synthetic fixture', updatedAt: date } },
        chapters: { create: numbers.map((no, index) => fixtureChapter(`${id}-${index}`, no)) },
      },
    });
  }
  process.env.DATABASE_URL = connectionString;
  return { ...fixture, db, start: (author?: string) => fixture.start(db as PrismaService, author) };
}

async function readKnowledge(api: TestApi, path = knowledgePath) {
  const result = await api.request<Knowledge>('GET', path);
  assert.equal(result.status, 200, result.msg);
  assert.ok(result.data);
  return result.data;
}

async function readWorkspace(api: TestApi) {
  const result = await api.request<{ knowledge: Knowledge }>('GET', `${base}/workspace`);
  assert.equal(result.status, 200, result.msg);
  assert.ok(result.data);
  return result.data.knowledge;
}

async function history(api: TestApi, chapterNo: number) {
  const result = await api.request<Version[]>('GET', `${chaptersPath}/${chapterNo}/versions`);
  assert.equal(result.status, 200, result.msg);
  assert.ok(result.data);
  return result.data;
}

async function readVersion(api: TestApi, chapterNo: number, versionId: string) {
  const result = await api.request<Version & Pick<Chapter, 'content'>>(
    'GET',
    `${chaptersPath}/${chapterNo}/versions/${versionId}`
  );
  assert.equal(result.status, 200, result.msg);
  assert.ok(result.data);
  return result.data;
}

async function save(api: TestApi, chapter: Chapter, content: string, stable = true) {
  const result = await api.request<Chapter>('POST', chaptersPath, {
    chapterNo: chapter.chapterNo,
    title: chapter.title,
    content,
    expectedEditBasis: editBasis(chapter, stable),
  });
  assert.equal(result.status, 201, result.msg);
  assert.ok(result.data);
  return result.data;
}

function requireDirectory(knowledge: Knowledge) {
  assert.match(knowledge.chapterDirectoryVersion ?? '', /^[a-f0-9]{64}$/);
  const ids = knowledge.chapters.map(({ chapterId }) => chapterId);
  assert.ok(ids.every(Boolean));
  assert.equal(new Set(ids).size, ids.length);
}

test('Legacy JSON uses stable distinct identities for duplicate chapters and accepts numeric clients after restart', async (t) => {
  const fixture = await isolate(t);
  await indexStub(t);
  const data = join(fixture.fixtureRoot, 'data');
  const file = join(data, 'project-workspaces.json');
  await mkdir(data);
  await writeFile(
    file,
    JSON.stringify({
      projects: [{ id: alpha, name: 'Legacy', description: '', createdAt: date, updatedAt: date }],
      members: [{ projectId: alpha, userId: owner, role: 'owner', createdAt: date }],
      knowledge: {
        [alpha]: {
          chapters: [
            fixtureChapter('legacy-a', 1, 'legacy'),
            fixtureChapter('legacy-b', 3, 'legacy'),
          ],
        },
      },
    })
  );
  const raw = await readFile(file, 'utf8');
  let api = await fixture.start();
  const before = await readKnowledge(api);
  requireDirectory(before);
  assert.equal((await readFile(file, 'utf8')) === raw, true, 'GET should not rewrite legacy JSON');
  const original = before.chapters[1]!;
  await fixture.close(api);
  api = await fixture.start();
  const afterStart = await readWorkspace(api);
  assert.equal(afterStart.chapterDirectoryVersion, before.chapterDirectoryVersion);
  assert.deepEqual(
    afterStart.chapters.map(({ chapterId }) => chapterId),
    before.chapters.map(({ chapterId }) => chapterId)
  );
  const numericRenumber = await api.request<{ renumberedCount: number }>(
    'POST',
    `${chaptersPath}/renumber`
  );
  assert.equal(numericRenumber.status, 201, numericRenumber.msg);
  assert.equal(numericRenumber.data?.renumberedCount, 1);
  const afterRename = await readKnowledge(api);
  const numericTarget = afterRename.chapters[1]!;
  assert.equal(numericTarget.chapterNo, 2);
  assert.equal(numericTarget.chapterId, original.chapterId);
  const saved = await save(api, numericTarget, nextContent, false);
  assert.equal(saved.chapterNo, 2);
  assert.equal(saved.chapterId, original.chapterId);
  await fixture.close(api);
  api = await fixture.start();
  const persisted = await readKnowledge(api);
  assert.deepEqual(
    persisted.chapters.map(({ chapterId, chapterNo, content }) => [chapterId, chapterNo, content]),
    [
      [before.chapters[0]!.chapterId, 1, sameContent],
      [original.chapterId, 2, nextContent],
    ]
  );
  const versions = await history(api, 2);
  assert.equal(versions.length, 2);
  assert.equal((await readVersion(api, 2, versions[0]!.id)).content, sameContent);
  assert.equal((await readVersion(api, 2, versions[1]!.id)).content, nextContent);
});

test(
  'PostgreSQL body save before a stale peer renumber keeps the moved chapter and its versions',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t, [1, 3]);
    await indexStub(t);
    const directoryApi = await fixture.start();
    const bodyApi = await fixture.start();
    const previous = await readKnowledge(directoryApi);
    const otherProjectPath = `/api/projects/${beta}/knowledge`;
    const otherProject = await readKnowledge(directoryApi, otherProjectPath);
    const original = previous.chapters.find(({ chapterNo }) => chapterNo === 3);
    assert.ok(original);
    const historyBefore = await history(bodyApi, 3);
    const body = await save(bodyApi, original, nextContent);
    assert.equal(body.chapterNo, 3);
    const historyAfter = await history(bodyApi, 3);
    assert.equal(historyAfter.length, historyBefore.length + 1);
    const renumber = await directoryApi.request<{ renumberedCount: number }>(
      'POST',
      `${chaptersPath}/renumber`,
      {
        expectedDirectoryVersion: previous.chapterDirectoryVersion,
      }
    );
    assert.equal(renumber.status, 201, renumber.msg);
    assert.equal(renumber.data?.renumberedCount, 1);
    await fixture.close(directoryApi);
    await fixture.close(bodyApi);
    const reopened = await fixture.start();
    const current = await readKnowledge(reopened);
    assert.deepEqual(
      current.chapters.map(({ chapterNo, content }) => [chapterNo, content]),
      [
        [1, sameContent],
        [2, nextContent],
      ]
    );
    assert.deepEqual(await history(reopened, 2), historyAfter);
    assert.equal((await readVersion(reopened, 2, historyAfter.at(-1)!.id)).content, nextContent);
    requireDirectory(previous);
    requireDirectory(current);
    assert.equal(current.chapters[0]?.chapterId, previous.chapters[0]?.chapterId);
    assert.equal(current.chapters[1]?.chapterId, original.chapterId);
    assert.notEqual(current.chapterDirectoryVersion, previous.chapterDirectoryVersion);
    assert.equal(
      (await readWorkspace(reopened)).chapterDirectoryVersion,
      current.chapterDirectoryVersion
    );
    assert.deepEqual(await readKnowledge(reopened, otherProjectPath), otherProject);
  }
);

test(
  'PostgreSQL insert before a stale ordinal save follows the chapter ID even when the old number has duplicate text',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t, [1, 2]);
    await indexStub(t);
    const directoryApi = await fixture.start();
    const bodyApi = await fixture.start();
    const captured = await readKnowledge(bodyApi);
    requireDirectory(captured);
    const original = captured.chapters[1]!;
    const oldVersions = await history(bodyApi, 2);
    assert.equal(original.title, captured.chapters[0]!.title);
    assert.equal(original.content, captured.chapters[0]!.content);

    const inserted = await directoryApi.request<Chapter>('POST', `${chaptersPath}/insert`, {
      chapterNo: 2,
      title: original.title,
      content: original.content,
      expectedDirectoryVersion: captured.chapterDirectoryVersion,
    });
    assert.equal(inserted.status, 201, inserted.msg);
    assert.equal(inserted.data?.chapterNo, 2);
    assert.ok(inserted.data.chapterId);
    assert.notEqual(inserted.data.chapterId, original.chapterId);

    const afterSave = await bodyApi.send('PUT', `${chaptersPath}/2/after-save`, {
      actions: ['structuredInfo'],
      expectedChapterId: original.chapterId,
      expectedContentHash: editBasis(original).contentHash,
    });
    const stream = await afterSave.text();
    assert.equal(afterSave.status, 200, stream);
    assert.match(afterSave.headers.get('Content-Type') ?? '', /^text\/event-stream/);
    const events = stream
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => JSON.parse(line.slice(5).trim()) as { event: string; message?: string });
    assert.deepEqual(
      events.map(({ event }) => event),
      ['error']
    );
    assert.ok(events[0]?.message?.trim());

    const saved = await save(bodyApi, original, nextContent);
    assert.equal(saved.chapterNo, 3);
    assert.equal(saved.chapterId, original.chapterId);
    const replay = await directoryApi.request('POST', `${chaptersPath}/renumber`, {
      expectedDirectoryVersion: captured.chapterDirectoryVersion,
    });
    assert.equal(replay.status, 409, replay.msg);
    assert.equal(replay.code, 1307);

    await fixture.close(directoryApi);
    await fixture.close(bodyApi);
    let reopened = await fixture.start();
    const reopenedKnowledge = await readWorkspace(reopened);
    assert.deepEqual(
      reopenedKnowledge.chapters.map(({ chapterNo, chapterId, content }) => [
        chapterNo,
        chapterId,
        content,
      ]),
      [
        [1, captured.chapters[0]!.chapterId, sameContent],
        [2, inserted.data.chapterId, sameContent],
        [3, original.chapterId, nextContent],
      ]
    );
    const movedHistory = await history(reopened, 3);
    assert.deepEqual(movedHistory.slice(0, -1), oldVersions);
    assert.equal((await readVersion(reopened, 3, movedHistory.at(-1)!.id)).content, nextContent);
    assert.equal(
      (await history(reopened, 2)).some(({ id }) => id === oldVersions[0]!.id),
      false
    );

    const restored = await reopened.request<Chapter>(
      'POST',
      `${chaptersPath}/2/versions/${oldVersions[0]!.id}/restore`,
      { expectedEditBasis: editBasis(saved) }
    );
    assert.equal(restored.status, 201, restored.msg);
    assert.equal(restored.data?.chapterNo, 3);
    assert.equal(restored.data?.chapterId, original.chapterId);
    await fixture.close(reopened);
    reopened = await fixture.start();
    const final = await readKnowledge(reopened);
    assert.equal(final.chapterDirectoryVersion, reopenedKnowledge.chapterDirectoryVersion);
    assert.equal(final.chapters[1]?.chapterId, inserted.data.chapterId);
    assert.equal(final.chapters[1]?.content, sameContent);
    assert.equal(final.chapters[2]?.content, sameContent);
    const restoredVersions = await history(reopened, 3);
    assert.deepEqual(restoredVersions.slice(0, -1), movedHistory);
    assert.equal(restoredVersions.at(-1)?.source, 'restore');
  }
);

interface TargetVersion {
  chapterNo: number;
  chapterId: string;
  updatedAt: string;
}

interface ImportPreview {
  chapterDirectoryVersion: string;
  existingChapterVersions: TargetVersion[];
  chapters: Array<{ chapterNo: number }>;
}

const importBody = '林舟将新票价写进了换乘记录，又分别标出了晚班车和早班车的发车时间。';
const importContent = [
  '第1章 空白标题',
  '第2章 导入候车资料',
  importBody,
  '第3章 另一个空白标题',
  '第4章 未选中的章',
  '顾棠将另一份候车记录装进纸袋，标注了新旧站台之间的步行距离。',
].join('\n\n');

async function previewImport(api: TestApi) {
  const preview = await api.request<ImportPreview>('POST', `${chaptersPath}/import/preview`, {
    content: importContent,
  });
  assert.equal(preview.status, 201, preview.msg);
  assert.ok(preview.data);
  return preview.data;
}

function deletePath(knowledge: Knowledge, chapter: Chapter) {
  const query = new URLSearchParams({
    expectedDirectoryVersion: knowledge.chapterDirectoryVersion!,
    chapterId: chapter.chapterId!,
    expectedChapterUpdatedAt: chapter.updatedAt,
  });
  return `${chaptersPath}/${chapter.chapterNo}?${query}`;
}

async function confirmImport(api: TestApi, preview: ImportPreview) {
  return api.request<{ importedCount: number; chapters: Chapter[] }>(
    'POST',
    `${chaptersPath}/import/confirm`,
    {
      content: importContent,
      chapterNos: [2],
      autoExtractRelationEvents: false,
      expectedDirectoryVersion: preview.chapterDirectoryVersion,
      expectedChapterVersions: preview.existingChapterVersions.filter(
        ({ chapterNo }) => chapterNo === 2
      ),
    }
  );
}

test(
  'PostgreSQL rejects stale delete and import on a newer chapter, then imports the freshly confirmed target with history',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t, [1, 2, 3]);
    await indexStub(t);
    const directoryApi = await fixture.start();
    const writerApi = await fixture.start();
    const captured = await readKnowledge(directoryApi);
    requireDirectory(captured);
    const target = captured.chapters[1]!;
    const oldPreview = await previewImport(directoryApi);
    assert.deepEqual(
      oldPreview.chapters.map(({ chapterNo }) => chapterNo),
      [2, 4]
    );
    assert.equal(oldPreview.chapterDirectoryVersion, captured.chapterDirectoryVersion);
    assert.deepEqual(oldPreview.existingChapterVersions, [
      { chapterNo: 2, chapterId: target.chapterId, updatedAt: target.updatedAt },
    ]);
    const changed = await save(writerApi, target, nextContent);
    const savedHistory = await history(writerApi, 2);
    assert.equal(changed.chapterId, target.chapterId);
    assert.equal(
      (await readKnowledge(writerApi)).chapterDirectoryVersion,
      captured.chapterDirectoryVersion
    );

    const staleDelete = await directoryApi.request('DELETE', deletePath(captured, target));
    assert.equal(staleDelete.status, 409, staleDelete.msg);
    assert.equal(staleDelete.code, 1307);
    const staleImport = await confirmImport(directoryApi, oldPreview);
    assert.equal(staleImport.status, 409, staleImport.msg);
    assert.equal(staleImport.code, 1307);

    let fresh = await fixture.start();
    const stillSaved = await readWorkspace(fresh);
    assert.equal(stillSaved.chapters[1]?.content, nextContent);
    assert.deepEqual(await history(fresh, 2), savedHistory);
    const currentPreview = await previewImport(fresh);
    assert.equal(currentPreview.chapterDirectoryVersion, captured.chapterDirectoryVersion);
    assert.deepEqual(currentPreview.existingChapterVersions, [
      { chapterNo: 2, chapterId: target.chapterId, updatedAt: changed.updatedAt },
    ]);
    const imported = await confirmImport(fresh, currentPreview);
    assert.equal(imported.status, 201, imported.msg);
    assert.equal(imported.data?.importedCount, 1);
    assert.equal(imported.data.chapters[0]?.chapterId, target.chapterId);
    assert.equal(imported.data.chapters[0]?.content, importBody);
    await fixture.close(fresh);
    fresh = await fixture.start();
    const result = await readKnowledge(fresh);
    assert.deepEqual(
      result.chapters.map(({ chapterNo, chapterId, content }) => [chapterNo, chapterId, content]),
      [
        [1, captured.chapters[0]!.chapterId, sameContent],
        [2, target.chapterId, importBody],
        [3, captured.chapters[2]!.chapterId, sameContent],
      ]
    );
    const versions = await history(fresh, 2);
    assert.deepEqual(versions.slice(0, -1), savedHistory);
    assert.equal((await readVersion(fresh, 2, savedHistory.at(-1)!.id)).content, nextContent);
    assert.equal((await readVersion(fresh, 2, versions.at(-1)!.id)).content, importBody);
  }
);

test(
  'PostgreSQL deletion wins against a later edit to that identity and protects the chapter inheriting its old number',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t, [1, 2, 3]);
    await indexStub(t);
    const directoryApi = await fixture.start();
    const writerApi = await fixture.start();
    const captured = await readKnowledge(writerApi);
    requireDirectory(captured);
    const deleted = captured.chapters[1]!;
    const remaining = captured.chapters[2]!;
    const winningHistory = await history(writerApi, 3);
    const removed = await directoryApi.request<{ id: number }>(
      'DELETE',
      deletePath(captured, deleted)
    );
    assert.equal(removed.status, 200, removed.msg);
    assert.equal(removed.data?.id, 2);

    const localDraft = {
      chapterNo: 2,
      title: deleted.title,
      content: nextContent,
      expectedEditBasis: editBasis(deleted),
    };
    const conflict = await writerApi.request('POST', chaptersPath, localDraft);
    assert.equal(conflict.status, 409, conflict.msg);
    assert.equal(conflict.code, 1307);
    const fresh = await fixture.start();
    const persisted = await readKnowledge(fresh);
    assert.deepEqual(
      persisted.chapters.map(({ chapterNo, chapterId, content }) => [
        chapterNo,
        chapterId,
        content,
      ]),
      [
        [1, captured.chapters[0]!.chapterId, sameContent],
        [2, remaining.chapterId, sameContent],
      ]
    );
    assert.deepEqual(await history(fresh, 2), winningHistory);
    assert.equal((await readVersion(fresh, 2, winningHistory[0]!.id)).content, sameContent);
  }
);

function reviewPath(chapterNo: number, project = alpha, expectedChapterId?: string) {
  const path = `/api/projects/${project}/knowledge/chapters/${chapterNo}/optimize/segment-review`;
  return expectedChapterId
    ? `${path}?expectedChapterId=${encodeURIComponent(expectedChapterId)}`
    : path;
}

async function seedReview(
  db: PrismaClient,
  chapter: Chapter,
  chapterId?: string,
  startRequestId?: string
) {
  const id = startRequestId
    ? segmentReviewStartKey(alpha, chapter.chapterNo, owner, startRequestId).id
    : `fixture-review-${randomUUID()}`;
  const requestHash = startRequestId
    ? createHash('sha256')
        .update(
          JSON.stringify({
            projectId: alpha,
            normalizedChapterNo: chapter.chapterNo,
            instruction: '合成指令',
          })
        )
        .digest('hex')
    : undefined;
  return db.chapterReviewSession.create({
    data: {
      id,
      projectId: alpha,
      chapterNo: chapter.chapterNo,
      chapterId,
      userId: owner,
      revision: 1,
      status: 'waiting',
      baseUpdatedAt: new Date(chapter.updatedAt),
      baseContentHash: editBasis(chapter).contentHash,
      operationId: 'synthetic-review',
      snapshotJson: {},
      checkpointJson: {
        requestHash,
        session: {
          id,
          pending: '合成待确认段',
          confirmed: ['合成已确认段'],
          segments: [sameContent, nextContent],
          segmentTotal: 2,
          changes: [],
          stateKnown: false,
          inheritedState: '',
          timelineOptions: [],
        },
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });
}

test(
  'PostgreSQL restores an earlier ordinal-only segment draft to the original chapter after insertion',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t, [1, 2]);
    await indexStub(t);
    await fixture.db.chapter.updateMany({
      where: { projectId: alpha, chapterNo: 1 },
      data: { updatedAt: new Date('2026-06-02') },
    });
    const author = await fixture.start();
    const peer = await fixture.start();
    const before = await readKnowledge(author);
    requireDirectory(before);
    const original = before.chapters[1]!;
    const startRequestId = 'original-ordinal-start';
    const session = await seedReview(fixture.db, original, undefined, startRequestId);
    const inserted = await peer.request<Chapter>('POST', chaptersPath + '/insert', {
      chapterNo: 2,
      title: '合成新插章节',
      content: nextContent,
      expectedDirectoryVersion: before.chapterDirectoryVersion,
    });
    assert.equal(inserted.status, 201, inserted.msg);
    const after = await readKnowledge(author);
    const moved = after.chapters.find((chapter) => chapter.chapterId === original.chapterId);
    assert.equal(moved?.chapterNo, 3);
    assert.equal(moved.content, original.content);
    type Review = { id: string; revision: number; confirmed: string[]; pending: string };
    const insertedRead = await author.request<Review>('GET', reviewPath(2));
    const startAgain = await author.request<Review>(
      'POST',
      reviewPath(3, alpha, original.chapterId),
      {
        action: 'start',
        clientRequestId: startRequestId,
        instruction: '合成指令',
      }
    );
    assert.equal(startAgain.status, 201, startAgain.msg);
    assert.equal(startAgain.data?.id, session.id);
    const movedRead = await author.request<Review>('GET', reviewPath(3));
    assert.equal(movedRead.status, 200);
    assert.equal(insertedRead.status, 200);
    assert.equal(insertedRead.data, null);
    assert.equal(movedRead.data?.id, session.id);
    assert.equal(movedRead.data?.revision, session.revision);
    assert.equal(movedRead.data?.pending, '合成待确认段');
    assert.deepEqual(movedRead.data?.confirmed, ['合成已确认段']);
    assert.equal(
      (await fixture.db.chapterReviewSession.findUnique({ where: { id: session.id } }))?.chapterId,
      original.chapterId
    );
    assert.equal(
      (await author.request('GET', reviewPath(2, alpha, original.chapterId))).status,
      409
    );
    const rejected = await author.request('POST', reviewPath(2), {
      action: 'cancel',
      sessionId: session.id,
      revision: 1,
      clientRequestId: 'wrong-chapter',
    });
    assert.equal(rejected.status, 409);
    assert.equal(
      (await fixture.db.chapterReviewSession.findUnique({ where: { id: session.id } }))?.status,
      'waiting'
    );
  }
);

test(
  'PostgreSQL renumbering preserves a stable review independently for each project and author',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t, [1, 3]);
    await fixture.db.user.create({
      data: {
        id: peerAuthor,
        name: peerAuthor,
        email: 'peer@aq436.test',
        password: '',
        createdAt: date,
        updatedAt: date,
      },
    });
    await fixture.db.projectMember.create({
      data: { projectId: alpha, userId: peerAuthor, role: 'editor', createdAt: date },
    });
    const author = await fixture.start();
    const peer = await fixture.start(peerAuthor);
    const before = await readKnowledge(author);
    const original = before.chapters[1]!;
    assert.ok(original.chapterId);
    const review = await seedReview(fixture.db, original, original.chapterId);
    const renumber = await peer.request('POST', `${chaptersPath}/renumber`, {
      expectedDirectoryVersion: before.chapterDirectoryVersion,
    });
    assert.equal(renumber.status, 201, renumber.msg);
    assert.equal(
      (await author.request<{ id: string }>('GET', reviewPath(2, alpha, original.chapterId))).data
        ?.id,
      review.id
    );
    assert.equal((await peer.request('GET', reviewPath(2))).data, null);
    assert.equal((await author.request('GET', reviewPath(1, beta))).data, null);
    assert.equal((await author.request('GET', reviewPath(1))).data, null);
  }
);

test(
  'PostgreSQL leaves ambiguous ordinal-only drafts intact when chapter contents and timestamps match',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t, [1, 2]);
    const author = await fixture.start();
    const snapshot = await readKnowledge(author);
    const draft = await seedReview(fixture.db, snapshot.chapters[1]!);
    for (const chapterNo of [1, 2]) {
      const restore = await author.request('GET', reviewPath(chapterNo));
      assert.equal(restore.status, 409);
      assert.match(restore.msg, /旧逐段草稿已保留/);
      assert.equal(restore.data, null);
    }
    const apply = await author.request('POST', reviewPath(2), {
      action: 'apply',
      sessionId: draft.id,
      revision: 1,
      clientRequestId: 'ambiguous',
    });
    assert.equal(apply.status, 409);
    assert.deepEqual(
      await fixture.db.chapterReviewSession.findUnique({ where: { id: draft.id } }),
      draft
    );
    assert.deepEqual(await readKnowledge(author), snapshot);
  }
);
