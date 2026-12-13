import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { DocumentsController } from '../documents/documents.controller';
import { DocumentsService } from '../documents/documents.service';
import { ChapterAutoLoopService } from './chapter-auto-loop.service';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';

const owner = 'owner';
const projectId = '1780000000001';
const otherId = '1780000000002';
const date = '2026-06-01T00:00:00.000Z';

async function startApi(prisma = {} as PrismaService) {
  const documentsReference = new Proxy({} as DocumentsService, {
    get(_target, key: keyof DocumentsService) {
      const member = documents[key];
      return typeof member === 'function' ? member.bind(documents) : member;
    },
  });
  const projects = new ProjectsService(
    prisma,
    documentsReference,
    {} as never,
    {} as never,
    {} as never
  );
  const documents = new DocumentsService(projects, prisma);
  // tsx transpiles source tests without TypeScript's emitted constructor metadata.
  Reflect.defineMetadata(
    'design:paramtypes',
    [ProjectsService, ChapterAutoLoopService],
    ProjectsController
  );
  Reflect.defineMetadata('design:paramtypes', [DocumentsService], DocumentsController);

  @Module({
    controllers: [ProjectsController, DocumentsController],
    providers: [
      JwtStrategy,
      { provide: ProjectsService, useValue: projects },
      { provide: DocumentsService, useValue: documents },
      { provide: ChapterAutoLoopService, useValue: {} },
    ],
  })
  class ProjectDeleteTestModule {}

  const api = await NestFactory.create(ProjectDeleteTestModule, {
    logger: false,
    abortOnError: false,
  });
  api.useGlobalFilters(new HttpExceptionFilter());
  api.useGlobalInterceptors(new ResponseInterceptor());
  try {
    await api.listen(0, '127.0.0.1');
    const url = await api.getUrl();
    const tokens = new JwtService({ secret: process.env.JWT_SECRET });
    return {
      close: () => api.close(),
      async request<T = unknown>(path: string, method: string, user?: string) {
        const headers = user
          ? { Authorization: `Bearer ${tokens.sign({ sub: user })}` }
          : undefined;
        const response = await fetch(`${url}${path}`, { method, headers });
        const body = (await response.json()) as { code: number; msg: string; data: T | null };
        return { status: response.status, ...body };
      },
    };
  } catch (error) {
    await api.close();
    throw error;
  }
}

async function putJsonFixture(folder: string) {
  await mkdir(folder);
  const projects = [projectId, otherId].map((id) => ({
    id,
    name: `project-${id}`,
    description: '',
    createdAt: date,
    updatedAt: date,
  }));
  const members = [
    { projectId, userId: owner, role: 'owner', createdAt: date },
    { projectId, userId: 'editor', role: 'editor', createdAt: date },
    { projectId, userId: 'viewer', role: 'viewer', createdAt: date },
    { projectId: otherId, userId: owner, role: 'owner', createdAt: date },
  ];
  const knowledge = Object.fromEntries(
    projects.map(({ id }) => [
      id,
      { chapters: [{ chapterNo: 1, title: 'chapter', content: `chapter-${id}`, updatedAt: date }] },
    ])
  );
  const indexJobs = Object.fromEntries(
    projects.map(({ id }) => [
      id,
      [{ id: `job-${id}`, status: 'pending', createdAt: date, completedAt: null }],
    ])
  );
  const documents = projects.map(({ id }) => ({
    id: `doc-${id}`,
    projectId: id,
    title: 'document',
    content: `document-${id}`,
    docType: 'lore',
    indexStatus: 'ready',
    version: 1,
    createdAt: date,
    updatedAt: date,
  }));
  const versions = Object.fromEntries(
    documents.map(({ id, title, content }) => [
      id,
      [{ title, content, version: 1, createdAt: date }],
    ])
  );
  const chunks = Object.fromEntries(
    documents.map(({ id }) => [
      id,
      [
        {
          id: `chunk-${id}`,
          documentId: id,
          content: `chunk-${id}`,
          metadata: {},
          createdAt: date,
        },
      ],
    ])
  );
  await writeFile(
    join(folder, 'project-workspaces.json'),
    JSON.stringify({ projects, members, knowledge, indexJobs })
  );
  await writeFile(join(folder, 'documents.json'), JSON.stringify({ documents, versions, chunks }));
}

async function readProject(api: Awaited<ReturnType<typeof startApi>>, id: string) {
  const workspace = await api.request<{
    knowledge: { chapters: Array<{ content: string }> };
    latestIndexJob: { id: string; status: string };
  }>(`/api/projects/${id}/workspace`, 'GET', owner);
  assert.equal(workspace.status, 200);
  assert.equal(workspace.data?.knowledge.chapters[0]?.content, `chapter-${id}`);
  assert.equal(workspace.data?.latestIndexJob.id, `job-${id}`);
  assert.equal(workspace.data?.latestIndexJob.status, 'pending');

  const path = `/api/documents/doc-${id}`;
  const document = await api.request<{ content: string; indexStatus: string }>(path, 'GET', owner);
  assert.equal(document.status, 200);
  assert.equal(document.data?.content, `document-${id}`);
  assert.equal(document.data?.indexStatus, 'ready');
  const versions = await api.request<Array<{ content: string }>>(`${path}/versions`, 'GET', owner);
  assert.equal(versions.status, 200);
  assert.equal(versions.data?.[0]?.content, `document-${id}`);
  const chunks = await api.request<Array<{ content: string }>>(`${path}/chunks`, 'GET', owner);
  assert.equal(chunks.status, 200);
  assert.equal(chunks.data?.[0]?.content, `chunk-doc-${id}`);
}

async function expectProjectRemoved(api: Awaited<ReturnType<typeof startApi>>, id: string) {
  assert.equal((await api.request(`/api/projects/${id}/workspace`, 'GET', owner)).status, 404);
  for (const suffix of ['', '/versions', '/chunks']) {
    assert.equal(
      (await api.request(`/api/documents/doc-${id}${suffix}`, 'GET', owner)).status,
      404
    );
  }
}

async function startJsonFixture(t: TestContext) {
  const cwd = process.cwd();
  const oldDatabaseUrl = process.env.DATABASE_URL;
  const oldSecret = process.env.JWT_SECRET;
  const root = await mkdtemp(join(tmpdir(), 'aq-project-delete-'));
  let api: Awaited<ReturnType<typeof startApi>> | undefined;
  t.after(async () => {
    await api?.close();
    process.chdir(cwd);
    if (oldSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = oldSecret;
    if (oldDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldDatabaseUrl;
    await rm(root, { recursive: true, force: true });
  });
  process.env.DATABASE_URL = '';
  process.env.JWT_SECRET = 'project-delete-http-test';
  process.chdir(root);
  const data = join(root, 'data');
  await putJsonFixture(data);
  return {
    data,
    async restart() {
      await api?.close();
      api = await startApi();
      return api;
    },
  };
}

test('project deletion is restricted to the owner and preserves every other project', async (t) => {
  const fixture = await startJsonFixture(t);
  const api = await fixture.restart();
  const path = `/api/projects/${projectId}`;
  for (const user of ['editor', 'viewer', 'non-member']) {
    assert.equal((await api.request(path, 'DELETE', user)).status, 404);
    await readProject(api, projectId);
  }
  const anonymous = await api.request(path, 'DELETE');
  assert.equal(anonymous.status, 401, anonymous.msg);
  assert.equal((await api.request('/api/projects', 'GET')).status, 401);
  assert.equal((await api.request('/api/projects', 'GET', owner)).status, 200);
  assert.equal((await api.request('/api/projects/1780000000003', 'DELETE', owner)).status, 404);
  await readProject(api, otherId);

  const removed = await api.request(path, 'DELETE', owner);
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.data, { id: projectId });
  await expectProjectRemoved(api, projectId);
  const restarted = await fixture.restart();
  await expectProjectRemoved(restarted, projectId);
  await readProject(restarted, otherId);
});

test('a failed JSON delete leaves the whole project readable before and after restart', async (t) => {
  const fixture = await startJsonFixture(t);
  let api = await fixture.restart();
  const path = `/api/projects/${projectId}`;
  const target = join(fixture.data, 'project-workspaces.json');
  const backup = join(fixture.data, 'project-workspaces.saved');
  await rename(target, backup);
  await mkdir(target);
  try {
    const failed = await api.request(path, 'DELETE', owner);
    assert.equal(failed.status, 500);
    assert.equal(failed.code, 1500);
    await readProject(api, projectId);
    await readProject(api, otherId);
  } finally {
    await rmdir(target);
    await rename(backup, target);
  }

  api = await fixture.restart();
  await readProject(api, projectId);
  assert.equal((await api.request(path, 'DELETE', owner)).status, 200);
  await readProject(api, otherId);
});

test('a committed JSON delete stays hidden when deferred document cleanup needs to resume', async (t) => {
  const fixture = await startJsonFixture(t);
  let api = await fixture.restart();
  const target = join(fixture.data, 'documents.json');
  const backup = join(fixture.data, 'documents.saved');
  await rename(target, backup);
  await mkdir(target);
  try {
    assert.equal((await api.request(`/api/projects/${projectId}`, 'DELETE', owner)).status, 200);
    await expectProjectRemoved(api, projectId);
    await readProject(api, otherId);
  } finally {
    await rmdir(target);
    await rename(backup, target);
  }

  // Simulate an unavailable snapshot during recovery. The janitor must not
  // replace a previous snapshot with a freshly booted empty cache.
  await rename(target, backup);
  const incompleteSnapshot = '{"documents":[';
  await writeFile(target, incompleteSnapshot);
  try {
    api = await fixture.restart();
    await expectProjectRemoved(api, projectId);
    assert.equal(await readFile(target, 'utf8'), incompleteSnapshot);
  } finally {
    await rm(target);
    await rename(backup, target);
  }

  api = await fixture.restart();
  await expectProjectRemoved(api, projectId);
  await readProject(api, otherId);
});

const pgTestUrl = process.env.AQ_PROJECT_DELETE_PG_TEST_URL;

test(
  'a rejected PostgreSQL commit preserves the whole project and another project',
  { skip: !pgTestUrl },
  async (t) => {
    const schema = `aq_delete_${randomUUID().replaceAll('-', '')}`;
    const url = new URL(pgTestUrl!);
    url.searchParams.set('schema', schema);
    const admin = new PrismaClient({ datasources: { db: { url: pgTestUrl } } });
    const db = new PrismaClient({ datasources: { db: { url: url.toString() } } });
    const oldDatabaseUrl = process.env.DATABASE_URL;
    const oldSecret = process.env.JWT_SECRET;
    const cwd = process.cwd();
    const root = await mkdtemp(join(tmpdir(), 'aq-project-delete-pg-'));
    let api: Awaited<ReturnType<typeof startApi>> | undefined;
    t.after(async () => {
      await api?.close();
      process.chdir(cwd);
      if (oldSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = oldSecret;
      if (oldDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = oldDatabaseUrl;
      try {
        await db.$disconnect();
        await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await admin.$disconnect();
        await rm(root, { recursive: true, force: true });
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
      { env: { ...process.env, DATABASE_URL: url.toString() } }
    );

    await db.user.create({
      data: {
        id: owner,
        name: owner,
        email: 'owner@example.test',
        password: '',
        createdAt: date,
        updatedAt: date,
      },
    });
    for (const id of [projectId, otherId]) {
      await db.project.create({
        data: {
          id,
          name: `project-${id}`,
          createdAt: date,
          updatedAt: date,
          members: { create: { userId: owner, role: 'owner', createdAt: date } },
          chapters: {
            create: { chapterNo: 1, title: 'chapter', content: `chapter-${id}`, updatedAt: date },
          },
          indexJobs: {
            create: {
              id: `job-${id}`,
              mode: 'full',
              status: 'pending',
              totalChapters: 1,
              processedChapters: 0,
              createdAt: date,
            },
          },
        },
      });
      const content = `document-${id}`;
      await db.document.create({
        data: {
          id: `doc-${id}`,
          projectId: id,
          title: 'document',
          content,
          indexStatus: 'ready',
          version: 1,
          createdAt: date,
          updatedAt: date,
          versions: { create: { title: 'document', content, version: 1, createdAt: date } },
          chunks: {
            create: {
              id: `chunk-doc-${id}`,
              content: `chunk-doc-${id}`,
              metadata: {},
              createdAt: date,
            },
          },
        },
      });
    }
    await db.$executeRawUnsafe(
      `CREATE TABLE "${schema}".blocked_project_deletes (id TEXT PRIMARY KEY REFERENCES "${schema}".projects(id))`
    );
    await db.$executeRaw`INSERT INTO blocked_project_deletes (id) VALUES (${projectId})`;

    process.env.DATABASE_URL = url.toString();
    process.env.JWT_SECRET = 'project-delete-http-test';
    process.chdir(root);
    api = await startApi(db as PrismaService);
    const path = `/api/projects/${projectId}`;
    assert.equal((await api.request(path, 'DELETE', owner)).status, 500);
    await readProject(api, projectId);
    await readProject(api, otherId);

    await api.close();
    api = await startApi(db as PrismaService);
    await readProject(api, projectId);
    const uncachedId = '1780000000003';
    await db.project.create({
      data: {
        id: uncachedId,
        name: 'recently created',
        createdAt: date,
        updatedAt: date,
        members: { create: { userId: owner, role: 'owner', createdAt: date } },
      },
    });
    await db.$executeRaw`DELETE FROM blocked_project_deletes WHERE id = ${projectId}`;
    const removed = await api.request(path, 'DELETE', owner);
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.data, { id: projectId });
    await readProject(api, otherId);

    await api.close();
    api = await startApi(db as PrismaService);
    await expectProjectRemoved(api, projectId);
    assert.equal(
      (await api.request(`/api/projects/${uncachedId}/workspace`, 'GET', owner)).status,
      200
    );
    await readProject(api, otherId);
  }
);
