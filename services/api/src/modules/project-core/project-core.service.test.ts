import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { PrismaService } from '../../prisma/prisma.service';
import { ProjectCoreService } from './project-core.service';

function useFixturePersistence(t: TestContext, url: string) {
  const oldUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  t.after(() => {
    if (oldUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldUrl;
  });
}

test('an initializing project directory does not replace a newer committed workspace snapshot', async (t) => {
  useFixturePersistence(t, 'postgresql://synthetic-core-fixture.invalid/no-real-db');
  let provideSnapshot!: (rows: unknown[]) => void;
  const staleLoad = new Promise<unknown[]>((resolve) => {
    provideSnapshot = resolve;
  });
  const prisma = { project: { findMany: () => staleLoad } } as unknown as PrismaService;
  const core = new ProjectCoreService(prisma);
  const liveProjects = core.projects;
  const liveMembers = core.members;
  const initializing = core.onModuleInit();

  const now = new Date('2026-06-01T00:00:00.000Z');
  core.replaceCommitted(
    [{ id: '1780000000001', name: 'committed', description: '', createdAt: now, updatedAt: now }],
    [{ projectId: '1780000000001', userId: 'owner', role: 'owner', createdAt: now }]
  );
  provideSnapshot([
    {
      id: '1780000000002',
      name: 'stale',
      description: '',
      createdAt: now,
      updatedAt: now,
      members: [],
    },
  ]);
  await initializing;
  assert.equal(core.projects, liveProjects);
  assert.equal(core.members, liveMembers);
  assert.equal(core.findOne('1780000000001', 'owner').name, 'committed');
  assert.throws(() => core.findOne('1780000000002'));
});

test('the standalone directory rejects an unreadable legacy snapshot without replacing it', async (t) => {
  useFixturePersistence(t, '');
  const originalCwd = process.cwd();
  const folder = await mkdtemp(join(tmpdir(), 'aq-project-core-corrupt-fixture-'));
  t.after(async () => {
    process.chdir(originalCwd);
    await rm(folder, { recursive: true, force: true });
  });
  process.chdir(folder);
  await mkdir('data');
  const snapshot = 'data/project-workspaces.json';
  const original = '{ original file is not valid JSON';
  await writeFile(snapshot, original);

  const core = new ProjectCoreService({} as PrismaService);
  await assert.rejects(() => core.onModuleInit(), SyntaxError);
  assert.equal(await readFile(snapshot, 'utf8'), original);
});
