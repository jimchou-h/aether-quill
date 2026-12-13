import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const postgresUrl = process.env.AQ_434_PG_TEST_URL;
const unreachableUrl = 'postgresql://fixture:fixture@127.0.0.1:1/aq434_fixture?connect_timeout=1';
const syntheticSecret = 'aq434-startup-synthetic-test-jwt-secret';
const jsonProject = '1780000000434';
const postgresProject = '1780000001434';

// Keep the real compiled startup entry while binding its HTTP listener to a fresh local port.
const launch = `
  const { Server } = require('node:net');
  const listen = Server.prototype.listen;
  Server.prototype.listen = function (port, ...args) {
    if (port !== 3000) return listen.call(this, port, ...args);
    this.once('listening', () => console.log('AQ434_PORT=' + this.address().port));
    return listen.call(this, 0, '127.0.0.1', ...args);
  };
  require(process.argv[1]);
`;

async function start(t, { rootEnv = '', apiEnv = '', env = {}, archive } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aq434-workspace-startup-'));
  let child;
  let closed;
  t.after(async () => {
    if (child) {
      child.kill();
      await closed;
    }
    await rm(root, { recursive: true, force: true });
  });
  const cwd = join(root, 'services', 'api');
  await mkdir(join(cwd, 'data'), { recursive: true });
  await writeFile(join(root, 'pnpm-workspace.yaml'), '');
  await writeFile(join(root, '.env'), `JWT_SECRET=${syntheticSecret}\n${rootEnv}`);
  await writeFile(join(cwd, '.env'), apiEnv);
  if (archive) {
    await writeFile(join(cwd, 'data', 'project-workspaces.json'), JSON.stringify(archive));
  }
  const systemKeys = /^(?:path|systemroot|windir|temp|tmp|userprofile)$/i;
  const systemEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => systemKeys.test(key))
  );
  child = spawn(process.execPath, ['-e', launch, entry], {
    cwd,
    env: { ...systemEnv, NODE_ENV: 'development', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  closed = once(child, 'close');
  let log = '';
  child.stdout.on('data', (chunk) => {
    log += chunk;
  });
  child.stderr.on('data', (chunk) => {
    log += chunk;
  });
  for (let attempt = 0; attempt < 240; attempt++) {
    const port = /AQ434_PORT=(\d+)/.exec(log)?.[1];
    if (port) return { baseUrl: `http://127.0.0.1:${port}`, log };
    if (child.exitCode !== null) {
      const [code] = await closed;
      return { code, log };
    }
    await delay(50);
  }
  assert.fail(`API startup timed out:\n${log}`);
}

async function request(baseUrl, path, init) {
  const response = await fetch(new URL(path, baseUrl), {
    ...init,
    signal: AbortSignal.timeout(5000),
  });
  return { status: response.status, payload: await response.json() };
}

async function assertProjects(baseUrl, expectedProject) {
  const login = await request(baseUrl, '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password123' }),
  });
  assert.equal(login.status, 201);
  const projects = await request(baseUrl, '/api/projects', {
    headers: { Authorization: `Bearer ${login.payload.data.accessToken}` },
  });
  assert.equal(projects.status, 200);
  assert.ok(projects.payload.data.some(({ id }) => id === expectedProject));
}

test('API directory JSON mode overrides root PostgreSQL and retains an existing workspace', async (t) => {
  const date = '2026-06-01T00:00:00.000Z';
  const api = await start(t, {
    rootEnv: `DATABASE_URL=${unreachableUrl}`,
    apiEnv: 'DATABASE_URL=""',
    archive: {
      projects: [
        {
          id: jsonProject,
          name: 'Existing synthetic JSON project',
          createdAt: date,
          updatedAt: date,
        },
      ],
      members: [{ projectId: jsonProject, userId: '1', role: 'owner', createdAt: date }],
    },
  });
  assert.ok(api.baseUrl, api.log);
  const ready = await request(api.baseUrl, '/ready');
  assert.equal(ready.status, 200);
  assert.equal(ready.payload.data.checks.postgresql, 'disabled');
  const unauthenticated = await request(api.baseUrl, '/api/projects');
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.payload.code, 1001);
  assert.equal(unauthenticated.payload.data, null);
  await assertProjects(api.baseUrl, jsonProject);
});

test('unreachable PostgreSQL from the workspace file fails API startup', async (t) => {
  const api = await start(t, { rootEnv: `DATABASE_URL=${unreachableUrl}` });
  assert.equal(api.code, 1);
  assert.match(api.log, /P1001|Can't reach database server/);
});

test('an explicit process setting takes precedence over both local files', async (t) => {
  const api = await start(t, {
    rootEnv: 'DATABASE_URL=""',
    apiEnv: 'DATABASE_URL=""',
    env: { DATABASE_URL: unreachableUrl },
  });
  assert.equal(api.code, 1);
  assert.match(api.log, /P1001|Can't reach database server/);
});

test(
  'workspace PostgreSQL exposes the existing project to a logged-in member',
  { skip: !postgresUrl },
  async (t) => {
    const database = new URL(postgresUrl);
    assert.equal(database.protocol, 'postgresql:');
    assert.equal(database.hostname, '127.0.0.1');
    assert.equal(database.username, 'aq434_fixture');
    assert.equal(database.pathname, '/aq434_fixture');
    assert.equal(database.search + database.hash, '');
    const api = await start(t, { rootEnv: `DATABASE_URL=${database.href}` });
    assert.ok(api.baseUrl, api.log);
    const ready = await request(api.baseUrl, '/ready');
    assert.equal(ready.status, 200);
    assert.deepEqual(ready.payload.data.checks, { workspace: 'ok', postgresql: 'ok' });
    await assertProjects(api.baseUrl, postgresProject);
  }
);
