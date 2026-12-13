import 'reflect-metadata';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Module } from '@nestjs/common';
import { ModulesContainer, NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { HttpExceptionFilter } from '../../filters/http-exception.filter';
import { ResponseInterceptor } from '../../interceptors/response.interceptor';
import { JwtStrategy } from '../auth/jwt.strategy';
import { ProjectCoreService } from '../project-core/project-core.service';
import { TaskPromptsModule } from './task-prompts.module';
import { TaskPromptsService } from './task-prompts.service';

const projectId = '1780000000001';
const date = '2026-06-01T00:00:00.000Z';
const key = 'chapter.optimize.plan';
const secret = 'isolated-task-prompt-core-http-fixture';
const roles = new Map([
  ['owner', 'owner'],
  ['editor', 'editor'],
  ['viewer', 'viewer'],
]);

test('the independent project core authorizes task prompt reads and changes', async (t) => {
  const originalCwd = process.cwd();
  const previousDatabase = process.env.DATABASE_URL;
  const previousJwtSecret = process.env.JWT_SECRET;
  const folder = await mkdtemp(join(tmpdir(), 'aq-task-prompt-core-fixture-'));
  t.after(async () => {
    process.chdir(originalCwd);
    if (previousDatabase === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabase;
    if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousJwtSecret;
    await rm(folder, { recursive: true, force: true });
  });
  process.chdir(folder);
  process.env.DATABASE_URL = '';
  assert.equal(process.env.DATABASE_URL, '');
  process.env.JWT_SECRET = secret;

  await mkdir('data');
  await writeFile(
    'data/project-workspaces.json',
    JSON.stringify({
      projects: [
        {
          id: projectId,
          name: 'fixture project',
          description: '',
          createdAt: date,
          updatedAt: date,
        },
      ],
      members: [...roles].map(([userId, role]) => ({ projectId, userId, role, createdAt: date })),
    })
  );
  @Module({
    imports: [TaskPromptsModule],
    providers: [JwtStrategy],
  })
  class TaskPromptsHttpFixture {}
  const app = await NestFactory.create(TaskPromptsHttpFixture, {
    logger: false,
    abortOnError: false,
  });
  t.after(() => app.close());
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseInterceptor());
  await app.listen(0, '127.0.0.1');
  const moduleNames = [...app.get(ModulesContainer).values()].map((module) => module.metatype.name);
  assert.ok(moduleNames.includes('ProjectCoreModule'));
  assert.ok(!moduleNames.includes('ProjectsModule'));
  const base = await app.getUrl();
  const jwt = new JwtService({ secret });
  const url = `${base}/api/projects/${projectId}/task-prompts`;
  async function request<T = unknown>(
    path: string,
    actor?: string,
    method = 'GET',
    data?: unknown
  ) {
    const headers = new Headers();
    if (actor) headers.set('Authorization', `Bearer ${jwt.sign({ sub: actor })}`);
    if (data !== undefined) headers.set('Content-Type', 'application/json');
    const response = await fetch(path, {
      headers,
      method,
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const body = (await response.json()) as { data: T | null };
    return { status: response.status, body };
  }

  assert.equal((await request(url)).status, 401);
  assert.equal((await request(url, 'outsider')).status, 404);
  assert.equal((await request(`${url}/${key}`, 'outsider')).status, 404);
  const before = await request<{ draftText: string }>(`${url}/${key}`, 'viewer');
  assert.equal(before.status, 200);
  assert.ok(before.body.data?.draftText);
  assert.equal(
    (await request(`${url}/${key}`, 'viewer', 'PUT', { draftText: 'unapproved' })).status,
    404
  );
  assert.equal((await request(`${url}/${key}/publish`, 'outsider', 'POST')).status, 404);
  assert.equal(
    (await request(`${url}/${key}/rollback`, 'viewer', 'POST', { targetVersion: 1 })).status,
    404
  );
  assert.deepEqual((await request(`${url}/${key}`, 'viewer')).body, before.body);
  assert.equal(
    (await request(`${url}/${key}`, 'editor', 'PUT', { draftText: 'selected draft' })).status,
    200
  );
  assert.equal((await request(`${url}/${key}/publish`, 'owner', 'POST')).status, 201);
  const published = await request<{ publishedText: string }>(`${url}/${key}`, 'viewer');
  assert.equal(published.body.data?.publishedText, 'selected draft');
  assert.equal(
    app.get(TaskPromptsService).getEffectivePublishedTaskPromptsMap(projectId)[key],
    'selected draft'
  );

  const core = app.get(ProjectCoreService);
  core.replaceCommitted(
    core.projects,
    core.members.filter(({ userId }) => userId !== 'viewer')
  );
  assert.equal((await request(`${url}/${key}`, 'viewer')).status, 404);
});
