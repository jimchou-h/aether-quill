import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Module, type ModuleMetadata } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { HttpExceptionFilter } from '../../filters/http-exception.filter';
import { ResponseInterceptor } from '../../interceptors/response.interceptor';
import { PrismaModule } from '../../prisma/prisma.module';
import { PrismaService } from '../../prisma/prisma.service';
import { ProjectCoreService } from '../project-core/project-core.service';
import { ChapterAutoLoopService } from '../projects/chapter-auto-loop.service';
import { ProjectsController } from '../projects/projects.controller';
import { ProjectsService } from '../projects/projects.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { assertDocumentAuthConfig } from './document-scope';
import { assertRagGatewayAuthConfig } from './rag-gateway-auth';

const jwtSecret = '  isolated-production-jwt-signing-fixture-secret  ';
const gatewayToken = 'isolated-production-rag-gateway-fixture-token';
const ownerId = 'synthetic-owner';
const outsiderId = 'synthetic-outsider';
const projectId = '1780000000001';
const password = 'synthetic-login-fixture-password';

function fixtureProjectService() {
  const now = new Date();
  const project = {
    id: projectId,
    name: 'fixture',
    description: '',
    createdAt: now,
    updatedAt: now,
  };
  const member = { projectId, userId: ownerId, role: 'owner', createdAt: now };
  const projectCore = new ProjectCoreService({
    projectMember: {
      findUnique: async ({
        where,
      }: {
        where: { userId_projectId: { userId: string; projectId: string } };
      }) =>
        where.userId_projectId.projectId === projectId && where.userId_projectId.userId === ownerId
          ? { ...member, project }
          : null,
    },
  } as unknown as PrismaService);
  return Object.assign(Object.create(ProjectsService.prototype) as ProjectsService, {
    projects: [project],
    members: [member],
    projectCore,
    reservedProjectRouteNames: new Set(),
    lastActingUserIdByProject: new Map(),
    onModuleInit: () => undefined,
  });
}

test('production login signs the original JWT and project usage has a separate service signature', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'aq-production-auth-fixture-'));
  const originalCwd = process.cwd();
  const originalEnvironment = Object.fromEntries(
    ['NODE_ENV', 'DATABASE_URL', 'JWT_SECRET', 'RAG_GATEWAY_TOKEN', 'RAG_ORCHESTRATOR_URL'].map(
      (name) => [name, process.env[name]]
    )
  );
  t.after(async () => {
    process.chdir(originalCwd);
    for (const [name, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(folder, { recursive: true, force: true });
  });
  process.chdir(folder);
  process.env.DATABASE_URL = '';
  assert.equal(process.env.DATABASE_URL, '');
  process.env.NODE_ENV = 'production';
  process.env.JWT_SECRET = jwtSecret;
  process.env.RAG_GATEWAY_TOKEN = gatewayToken;

  const { AuthModule } = await import('./auth.module');
  const imports = Reflect.getMetadata(MODULE_METADATA.IMPORTS, AuthModule) as NonNullable<
    ModuleMetadata['imports']
  >;
  const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AuthModule) as NonNullable<
    ModuleMetadata['providers']
  >;
  assert.ok(imports.includes(PrismaModule));

  const requests: Array<{ path?: string; signature?: string | string[] }> = [];
  const expectedSignature = createHmac('sha256', gatewayToken)
    .update(`token-usage:${projectId}`)
    .digest('hex');
  const upstream = createServer((request, response) => {
    const signature = request.headers['x-aq-usage-signature'];
    requests.push({ path: request.url, signature });
    response.writeHead(signature === expectedSignature ? 200 : 401, {
      'Content-Type': 'application/json',
    });
    response.end(JSON.stringify({ rows: [{ projectId, tokens: 27 }] }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  process.env.RAG_ORCHESTRATOR_URL = `http://127.0.0.1:${address.port}`;
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });

  const passwordHash = await bcrypt.hash(password, 4);
  const users = [ownerId, outsiderId].map((id) => ({
    id,
    email: `${id}@example.invalid`,
    name: id,
    password: passwordHash,
    createdAt: new Date(),
    updatedAt: new Date(),
  }));
  let seeded = 0;
  const fakePrisma = {
    user: {
      findMany: async () => users,
      create: async () => {
        seeded += 1;
        throw new Error('Fixture must load synthetic existing accounts');
      },
    },
    session: {
      findMany: async () => [],
      create: async () => undefined,
    },
  };
  // Use production JWT module registration, but exclude the real Prisma module.
  process.env.DATABASE_URL = 'postgresql://isolated-fixture.invalid/no-real-connection';
  Reflect.defineMetadata('design:paramtypes', [AuthService], AuthController);
  Reflect.defineMetadata('design:paramtypes', [JwtService, PrismaService], AuthService);
  Reflect.defineMetadata(
    'design:paramtypes',
    [ProjectsService, ChapterAutoLoopService],
    ProjectsController
  );
  @Module({
    imports: imports.filter((module) => module !== PrismaModule),
    controllers: [AuthController, ProjectsController],
    providers: [
      ...providers,
      { provide: PrismaService, useValue: fakePrisma },
      { provide: ProjectsService, useValue: fixtureProjectService() },
      { provide: ChapterAutoLoopService, useValue: {} },
    ],
  })
  class ProductionAuthFixtureModule {}
  const app = await NestFactory.create(ProductionAuthFixtureModule, {
    abortOnError: false,
    logger: false,
  });
  t.after(() => app.close());
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseInterceptor());
  await app.listen(0, '127.0.0.1');
  assert.equal(seeded, 0);
  const base = await app.getUrl();

  async function login(id: string): Promise<string> {
    const response = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `${id}@example.invalid`, password }),
    });
    assert.equal(response.status, 201);
    const body = (await response.json()) as { data: { accessToken: string } };
    return body.data.accessToken;
  }

  const ownerToken = await login(ownerId);
  const outsiderToken = await login(outsiderId);
  const jwt = new JwtService({ secret: jwtSecret });
  assert.equal(jwt.verify<{ sub: string }>(ownerToken).sub, ownerId);
  assert.throws(() => jwt.verify(ownerToken, { secret: gatewayToken }));
  const ownerHeaders = { Authorization: `Bearer ${ownerToken}` };
  const me = await fetch(`${base}/api/auth/me`, { headers: ownerHeaders });
  assert.equal(me.status, 200);
  assert.equal(((await me.json()) as { data: { id: string } }).data.id, ownerId);

  const usagePath = `${base}/api/projects/${projectId}/token-usage?page=2&cutoff=123`;
  assert.equal((await fetch(usagePath)).status, 401);
  assert.equal(
    (await fetch(usagePath, { headers: { Authorization: `Bearer ${outsiderToken}` } })).status,
    404
  );
  assert.deepEqual(requests, []);
  const usage = await fetch(usagePath, { headers: ownerHeaders });
  assert.equal(usage.status, 200);
  assert.deepEqual(((await usage.json()) as { data: unknown }).data, {
    rows: [{ projectId, tokens: 27 }],
  });
  assert.deepEqual(requests, [
    {
      path: `/api/projects/${projectId}/token-usage?page=2&cutoff=123`,
      signature: expectedSignature,
    },
  ]);
});

test('API production service credential checks reject placeholders and JWT secret reuse', () => {
  const valid = {
    NODE_ENV: 'production',
    JWT_SECRET: jwtSecret,
    RAG_GATEWAY_TOKEN: gatewayToken,
    DOCS_WORKER_TOKEN: 'isolated-production-worker-fixture-token',
    DOCS_RAG_TOKEN: 'isolated-production-rag-reader-fixture-token',
    DOCS_SCOPE_SIGNING_SECRET: 'isolated-production-docs-scope-fixture-key',
  };
  assert.doesNotThrow(() => assertDocumentAuthConfig(valid));
  assert.doesNotThrow(() => assertRagGatewayAuthConfig(valid));
  const placeholder = 'replace-with-a-unique-long-random-string';
  assert.throws(
    () => assertDocumentAuthConfig({ ...valid, DOCS_RAG_TOKEN: placeholder }),
    /DOCS_RAG_TOKEN/
  );
  assert.throws(
    () => assertDocumentAuthConfig({ ...valid, DOCS_WORKER_TOKEN: jwtSecret.trim() }),
    /distinct/
  );
  assert.throws(
    () => assertRagGatewayAuthConfig({ ...valid, RAG_GATEWAY_TOKEN: placeholder }),
    /RAG_GATEWAY_TOKEN/
  );
  assert.throws(
    () => assertRagGatewayAuthConfig({ ...valid, RAG_GATEWAY_TOKEN: jwtSecret.trim() }),
    /distinct/
  );
});
