import 'reflect-metadata';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { HttpExceptionFilter } from '../../filters/http-exception.filter';
import { ResponseInterceptor } from '../../interceptors/response.interceptor';
import { JwtStrategy } from '../auth/jwt.strategy';
import { ChapterAutoLoopService } from './chapter-auto-loop.service';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';

const projectId = '1780000000001';
const otherProjectId = '1780000000002';
const date = '2026-06-01T00:00:00.000Z';
const path = `/api/projects/${projectId}/members`;
const otherPath = `/api/projects/${otherProjectId}/members`;

async function startFixture(t: TestContext) {
  const cwd = process.cwd();
  const oldDatabaseUrl = process.env.DATABASE_URL;
  const oldSecret = process.env.JWT_SECRET;
  const root = await mkdtemp(join(tmpdir(), 'aq-project-members-'));
  t.after(async () => {
    process.chdir(cwd);
    if (oldDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldDatabaseUrl;
    if (oldSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = oldSecret;
    await rm(root, { recursive: true, force: true });
  });
  process.env.DATABASE_URL = '';
  process.env.JWT_SECRET = 'synthetic-project-members-http-test';
  process.chdir(root);
  const dataDir = join(root, 'data');
  const dataFile = join(dataDir, 'project-workspaces.json');
  await mkdir(dataDir);
  const member = (projectId: string, userId: string, role: string) => ({
    projectId,
    userId,
    role,
    createdAt: date,
  });
  const members = [
    member(projectId, 'owner', 'owner'),
    member(projectId, 'editor', 'editor'),
    member(projectId, 'viewer', 'viewer'),
    member(otherProjectId, 'owner', 'owner'),
    member(otherProjectId, 'co-owner', 'owner'),
  ];
  const projects = [projectId, otherProjectId].map((id) => ({
    id,
    name: `project-${id}`,
    description: '',
    createdAt: date,
    updatedAt: date,
  }));
  await writeFile(dataFile, JSON.stringify({ projects, members }));

  const registered = new Set(['owner', 'editor', 'viewer', 'co-owner', 'other-account']);
  const service = new ProjectsService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { hasUser: (userId: string) => registered.has(userId) } as never
  );
  // tsx does not emit constructor metadata used by Nest.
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
  class ProjectMembersTestModule {}

  const api = await NestFactory.create(ProjectMembersTestModule, {
    logger: false,
    abortOnError: false,
  });
  t.after(() => api.close());
  api.useGlobalFilters(new HttpExceptionFilter());
  api.useGlobalInterceptors(new ResponseInterceptor());
  await api.listen(0, '127.0.0.1');
  const url = await api.getUrl();
  const tokens = new JwtService({ secret: process.env.JWT_SECRET });

  return {
    members,
    readPersisted: () => readFile(dataFile, 'utf8'),
    async request(method: string, path: string, userId?: string | null, body?: unknown) {
      const headers = new Headers();
      if (userId !== undefined) {
        const token = tokens.sign(userId === null ? {} : { sub: userId });
        headers.set('Authorization', `Bearer ${token}`);
      }
      if (body !== undefined) headers.set('Content-Type', 'application/json');
      const response = await fetch(`${url}${path}`, {
        method,
        headers,
        body: JSON.stringify(body),
      });
      const envelope = (await response.json()) as {
        code: number;
        msg: string;
        data: typeof members | null;
      };
      return { status: response.status, ...envelope };
    },
  };
}

test('owner grants and updates a different account while retaining their own role', async (t) => {
  const { request, readPersisted, members } = await startFixture(t);
  assert.equal((await request('GET', path, 'other-account')).status, 404);
  const created = await request('POST', path, 'owner', { userId: 'other-account', role: 'editor' });
  assert.equal(created.status, 201, created.msg);
  assert.equal(created.code, 0);
  assert.deepEqual(
    created.data?.find(({ userId }) => userId === 'owner'),
    members[0]
  );
  const added = created.data?.find(({ userId }) => userId === 'other-account');
  assert.equal(added?.role, 'editor');
  assert.equal(added?.projectId, projectId);
  assert.equal((await request('GET', path, 'other-account')).status, 200);

  const changed = await request('POST', path, 'owner', { userId: 'other-account', role: 'viewer' });
  assert.equal(changed.status, 201, changed.msg);
  assert.deepEqual(
    changed.data?.filter(({ userId }) => userId === 'other-account'),
    [{ ...added, role: 'viewer' }]
  );
  const persisted = await readPersisted();
  const snapshot = JSON.parse(persisted) as { members: typeof members };
  assert.deepEqual(
    snapshot.members.filter((member) => member.projectId === projectId),
    changed.data
  );
  assert.deepEqual(
    (await request('POST', path, 'owner', { userId: 'other-account', role: 'viewer' })).data,
    changed.data
  );
  assert.equal(await readPersisted(), persisted);
  assert.deepEqual(
    (await request('GET', otherPath, 'co-owner')).data,
    members.filter((member) => member.projectId === otherProjectId)
  );
});

test('members can list and only an authenticated project owner can change membership', async (t) => {
  const { request, readPersisted, members } = await startFixture(t);
  const persisted = await readPersisted();
  const payload = { userId: 'other-account', role: 'viewer' };
  for (const actor of [undefined, null, '']) {
    assert.equal((await request('GET', path, actor)).status, 401);
    assert.equal((await request('POST', path, actor, payload)).status, 401);
    assert.equal((await request('DELETE', `${path}/viewer`, actor)).status, 401);
  }
  for (const actor of ['owner', 'editor', 'viewer']) {
    const list = await request('GET', path, actor);
    assert.equal(list.status, 200, list.msg);
    assert.deepEqual(
      list.data,
      members.filter((member) => member.projectId === projectId)
    );
  }
  for (const actor of ['editor', 'viewer', 'co-owner']) {
    assert.equal((await request('POST', path, actor, payload)).status, 404);
    assert.equal((await request('DELETE', `${path}/viewer`, actor)).status, 404);
  }
  assert.equal((await request('GET', path, 'co-owner')).status, 404);
  assert.equal((await request('GET', '/api/projects/1780000000003/members', 'owner')).status, 404);
  assert.equal(await readPersisted(), persisted);
});

test('rejects invalid assignments without changing any membership', async (t) => {
  const { request, readPersisted, members } = await startFixture(t);
  const persisted = await readPersisted();
  for (const [body, status] of [
    [undefined, 400],
    [{ role: 'editor' }, 400],
    [{ userId: 'other-account' }, 400],
    [{ userId: '   ', role: 'viewer' }, 400],
    [{ userId: 17, role: 'viewer' }, 400],
    [{ userId: 'other-account', role: 'owner' }, 400],
    [{ userId: 'owner', role: 'viewer' }, 400],
    [{ userId: 'missing-account', role: 'editor' }, 404],
  ] as const) {
    const result = await request('POST', path, 'owner', body);
    assert.equal(result.status, status, result.msg);
    assert.equal(result.data, null);
    assert.equal(await readPersisted(), persisted);
    assert.deepEqual((await request('GET', path, 'owner')).data, members.slice(0, 3));
  }
});

test('removing an explicit account keeps at least one owner and handles absent membership', async (t) => {
  const { request, readPersisted, members } = await startFixture(t);
  const persisted = await readPersisted();
  assert.equal((await request('DELETE', `${path}/owner`, 'owner')).status, 400);
  assert.equal((await request('DELETE', `${path}/%20`, 'owner')).status, 400);
  const absent = await request('DELETE', `${path}/co-owner`, 'owner');
  assert.equal(absent.status, 200, absent.msg);
  assert.deepEqual(absent.data, members.slice(0, 3));
  assert.equal(await readPersisted(), persisted);

  const removed = await request('DELETE', `${path}/viewer`, 'owner');
  assert.equal(removed.status, 200, removed.msg);
  assert.deepEqual(removed.data, members.slice(0, 2));
  assert.equal((await request('GET', path, 'viewer')).status, 404);

  const removedOwner = await request('DELETE', `${otherPath}/owner`, 'owner');
  assert.equal(removedOwner.status, 200, removedOwner.msg);
  assert.deepEqual(removedOwner.data, [members[4]]);
  assert.deepEqual((await request('GET', otherPath, 'co-owner')).data, [members[4]]);
  assert.equal((await request('GET', otherPath, 'owner')).status, 404);
  assert.equal((await request('GET', path, 'owner')).status, 200);
});
