import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ServiceUnavailableException } from '@nestjs/common';
import { ApiReadinessService } from './api-readiness.service';
import type { ProjectsService } from './modules/projects/projects.service';
import type { PrismaService } from './prisma/prisma.service';

test('API readiness identifies workspace initialization and PostgreSQL outages separately', async (t) => {
  const databaseUrl = process.env.DATABASE_URL;
  t.after(() => {
    if (databaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = databaseUrl;
  });
  process.env.DATABASE_URL = 'postgresql://localhost/aq419_readiness_unit';
  let initialized = true;
  let databaseAvailable = true;
  let probes = 0;
  const workspaces = {
    get isWorkspaceInitialized() {
      return initialized;
    },
  } as ProjectsService;
  const database = {
    async $queryRaw() {
      probes += 1;
      if (!databaseAvailable) throw new Error('synthetic connection failure');
      return [{ ready: 1 }];
    },
  } as unknown as PrismaService;
  const readiness = new ApiReadinessService(workspaces, database);

  assert.deepEqual(await readiness.requireReady(), { workspace: 'ok', postgresql: 'ok' });
  initialized = false;
  await assert.rejects(
    readiness.requireReady(),
    (error: unknown) =>
      error instanceof ServiceUnavailableException &&
      error.getStatus() === 503 &&
      error.message === 'API not ready: workspace'
  );
  initialized = true;
  databaseAvailable = false;
  await assert.rejects(
    readiness.requireReady(),
    (error: unknown) =>
      error instanceof ServiceUnavailableException && error.message === 'API not ready: postgresql'
  );

  databaseAvailable = true;
  const priorProbes = probes;
  await Promise.all([readiness.requireReady(), readiness.requireReady()]);
  assert.equal(probes, priorProbes + 1);

  delete process.env.DATABASE_URL;
  assert.deepEqual(await readiness.requireReady(), { workspace: 'ok', postgresql: 'disabled' });
  assert.equal(probes, priorProbes + 1);
});
