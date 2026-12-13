import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createWorkspaceBackup, restoreWorkspaceBackup } from './workspace-backup.mjs';

const execute = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const service = join(root, 'services/api');
const loadApi = createRequire(join(service, 'package.json'));
const required = [
  'projects',
  'accounts',
  'projectRoles',
  'chapterText',
  'chapterHistory',
  'segmentReviews',
  'chapterRefinements',
];

test('missing required manifests and damaged dumps fail before starting a restore target', async (t) => {
  const backup = await mkdtemp(join(tmpdir(), 'aq-backup-required-'));
  t.after(() => rm(backup, { recursive: true, force: true }));
  const manifestPath = join(backup, 'manifest.json');
  await assert.rejects(restoreWorkspaceBackup(backup), /manifest.json/);
  const dump = 'fake backup for testing the file checksum';
  const digest = createHash('sha256').update(dump).digest('hex');
  const manifest = {
    version: 1,
    required: Object.fromEntries(required.map((name) => [name, { count: '0', hash: digest }])),
    postgres: { hash: digest },
  };
  for (const name of required) {
    const changed = structuredClone(manifest);
    delete changed.required[name];
    await writeFile(manifestPath, JSON.stringify(changed));
    await assert.rejects(restoreWorkspaceBackup(backup), new RegExp(name));
  }
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(restoreWorkspaceBackup(backup), /postgres.dump is missing/);
  await writeFile(join(backup, 'postgres.dump'), dump + 'corruption');
  await assert.rejects(restoreWorkspaceBackup(backup), /postgres.dump checksum differs/);
});

async function command(...args) {
  return (await execute('docker', args, { windowsHide: true })).stdout.trim();
}

async function createSource(t) {
  const name = `aq-backup-test-${randomUUID().replaceAll('-', '')}`;
  const user = 'aq_backup_fixture';
  const database = user;
  const password = randomUUID().replaceAll('-', '');
  await command(
    'run',
    '--rm',
    '-d',
    '--name',
    name,
    '--label',
    'aether-quill.backup-test',
    '-e',
    `POSTGRES_USER=${user}`,
    '-e',
    `POSTGRES_DB=${database}`,
    '-e',
    `POSTGRES_PASSWORD=${password}`,
    '-p',
    '127.0.0.1::5432',
    'postgres:16-alpine'
  );
  t.after(() => command('stop', name));
  const address = await command('port', name, '5432/tcp');
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  for (let attempt = 0; attempt < 60; attempt++) {
    const ready = await command(
      'exec',
      name,
      'pg_isready',
      '-q',
      '-h',
      '127.0.0.1',
      '-U',
      user,
      '-d',
      database
    ).then(
      () => true,
      () => false
    );
    if (ready)
      return {
        container: name,
        database,
        user,
        url: `postgresql://${user}:${password}@${address}/${database}`,
      };
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
  }
  throw new Error('The isolated PostgreSQL source did not become ready');
}

async function mockOrchestrator(t) {
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    if (request.url?.includes('/context') || request.url?.endsWith('/index-summary')) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{}');
      return;
    }
    if (request.url !== '/api/generate') {
      response.writeHead(404).end();
      return;
    }
    const input = JSON.parse(Buffer.concat(chunks).toString());
    const count = [...(input.prompt ?? '').matchAll(/<segment index="\d+" paragraphs=/g)].length;
    const text =
      input.templateKey === 'chapter.optimize.plot-context'
        ? JSON.stringify({
            chapterSynopsis: '林舟核对时间，顾棠在门口等待。',
            segments: Array.from({ length: count }, (_, index) => ({
              segmentIndex: index + 1,
              plotChecklist: ['保留候车时刻'],
            })),
          })
        : '林舟从时刻表抄下最后一班车的时间。\n<continuity-state>{"changes":[]}</continuity-state>';
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(
      `data: ${JSON.stringify({ event: 'content', data: text })}\n\ndata: ${JSON.stringify({ event: 'end', completed: true, finishReason: 'stop' })}\n\n`
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise((resolveClose) => {
        server.close(resolveClose);
        server.closeAllConnections();
      })
  );
  return `http://127.0.0.1:${server.address().port}`;
}

async function startApi(directory, databaseUrl) {
  await mkdir(directory, { recursive: true });
  process.chdir(directory);
  process.env.DATABASE_URL = databaseUrl;
  loadApi('reflect-metadata');
  const { NestFactory } = loadApi('@nestjs/core');
  const { AppModule } = loadApi(join(service, 'dist/app.module.js'));
  const { HttpExceptionFilter } = loadApi(join(service, 'dist/filters/http-exception.filter.js'));
  const { ResponseInterceptor } = loadApi(
    join(service, 'dist/interceptors/response.interceptor.js')
  );
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseInterceptor());
  await app.listen(0, '127.0.0.1');
  const origin = await app.getUrl();
  async function request(path, { method = 'GET', body, token } = {}) {
    return fetch(origin + path, {
      method,
      signal: AbortSignal.timeout(15000),
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }
  return {
    close: () => app.close(),
    async json(path, options) {
      const response = await request(path, options);
      const payload = await response.json();
      assert.equal(response.status, options?.status ?? 200, payload.msg);
      return payload.data;
    },
    async segment(path, body, token) {
      const response = await request(path, { method: 'POST', body, token });
      assert.equal(response.status, 200, path);
      const frames = (await response.text())
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)));
      assert.equal(frames.at(-1)?.event, 'end', JSON.stringify(frames.at(-1)));
      return frames.at(-1).data;
    },
  };
}

test(
  'a PostgreSQL backup restores roles, chapter history, and a resumable writing checkpoint',
  {
    skip: process.env.AQ_WORKSPACE_BACKUP_TEST !== '1',
    timeout: 120_000,
  },
  async (t) => {
    const cwd = process.cwd();
    const preserved = { ...process.env };
    const temp = await mkdtemp(join(tmpdir(), 'aq-backup-roundtrip-'));
    const source = await createSource(t);
    process.env.JWT_SECRET = 'aq-backup-fixture-local-jwt-secret';
    process.env.RAG_ORCHESTRATOR_URL = await mockOrchestrator(t);
    for (const key of ['DEEPSEEK_API_KEY', 'SILICONFLOW_API_KEY', 'LLM_API_KEY', 'REDIS_URL'])
      process.env[key] = '';
    process.env.WORKER_URL = 'http://127.0.0.1:1';
    let api;
    t.after(async () => {
      await api?.close();
      process.chdir(cwd);
      for (const key of Object.keys(process.env)) if (!(key in preserved)) delete process.env[key];
      Object.assign(process.env, preserved);
      await rm(temp, { recursive: true, force: true });
    });
    await execute(
      process.execPath,
      [
        loadApi.resolve('prisma'),
        'migrate',
        'deploy',
        '--schema',
        join(service, 'prisma/schema.prisma'),
      ],
      {
        cwd: service,
        env: { ...process.env, DATABASE_URL: source.url },
        windowsHide: true,
      }
    );
    const { PrismaClient } = loadApi('@prisma/client');
    const prisma = new PrismaClient({ datasources: { db: { url: source.url } } });
    const password = randomUUID();
    const encrypted = await loadApi('bcrypt').hash(password, 7);
    const date = new Date();
    try {
      await prisma.user.createMany({
        data: ['owner', 'viewer'].map((id) => ({
          id,
          email: `${id}@backup-fixture.invalid`,
          name: id,
          password: encrypted,
          createdAt: date,
          updatedAt: date,
        })),
      });
    } finally {
      await prisma.$disconnect();
    }
    api = await startApi(join(temp, 'source-api'), source.url);
    async function login(actor) {
      const data = await api.json('/api/auth/login', {
        method: 'POST',
        status: 201,
        body: { email: `${actor}@backup-fixture.invalid`, password },
      });
      return data.accessToken;
    }
    const token = await login('owner');
    const { id } = await api.json('/api/projects', {
      method: 'POST',
      status: 201,
      token,
      body: { name: 'Synthetic backup book' },
    });
    const project = '/api/projects/' + id;
    await api.json(project + '/members', {
      method: 'POST',
      status: 201,
      token,
      body: { userId: 'viewer', role: 'viewer' },
    });
    const original = {
      chapterNo: 1,
      title: '合成恢复样章',
      content: Array.from(
        { length: 4 },
        (_, i) => `第${i + 1}段。${'林舟核对候车时刻，顾棠在门口等待。'.repeat(80)}`
      ).join('\n\n'),
    };
    const chapter = project + '/knowledge/chapters';
    const saved = await api.json(chapter, { method: 'POST', status: 201, token, body: original });
    const history = await api.json(chapter + '/1/versions', { token });
    assert.ok(saved.chapterId && history[0]?.id);
    const review = chapter + '/1/optimize/segment-review';
    const first = await api.segment(
      review + '/stream',
      {
        action: 'start',
        instruction: '保留候车情节和人物动作。',
        clientRequestId: randomUUID(),
      },
      token
    );
    assert.ok(first?.pending && first.segmentTotal > 1);
    await api.close();
    api = undefined;

    const bundle = join(temp, 'bundle');
    const manifest = await createWorkspaceBackup(source, bundle);
    assert.equal(manifest.required.segmentReviews.count, '1');
    const restored = await restoreWorkspaceBackup(bundle, { keep: true });
    t.after(() => command('stop', restored.target.container));
    assert.equal(restored.tokenUsage.status, 'missing');
    assert.equal(restored.vectorIndex.status, 'rebuild_required');
    api = await startApi(join(temp, 'restored-api'), restored.target.databaseUrl);
    const resumedToken = await login('owner');
    const viewer = await login('viewer');
    const knowledge = await api.json(project + '/knowledge', { token: viewer });
    assert.equal(knowledge.chapters[0].content, original.content);
    assert.equal(knowledge.chapters[0].chapterId, saved.chapterId);
    const restoredHistory = await api.json(`${chapter}/1/versions/${history[0].id}`, {
      token: resumedToken,
    });
    assert.equal(restoredHistory.content, original.content);
    await api.json(chapter, {
      method: 'POST',
      status: 404,
      token: viewer,
      body: { ...original, chapterNo: 2 },
    });
    const reopened = await api.json(review, { token: resumedToken });
    assert.equal(reopened.id, first.id);
    assert.equal(reopened.pending, first.pending);
    const after = await api.segment(
      review + '/stream',
      {
        action: 'continue',
        sessionId: reopened.id,
        revision: reopened.revision,
        expectedIndex: reopened.confirmed.length,
        text: reopened.pending,
        changes: [],
        stateUnknown: !reopened.stateKnown,
        clientRequestId: randomUUID(),
      },
      resumedToken
    );
    assert.deepEqual(after.confirmed, [...reopened.confirmed, reopened.pending]);
    assert.ok(after.revision > reopened.revision);
    assert.equal(
      (await api.json(project + '/knowledge', { token: resumedToken })).chapters[0].content,
      original.content
    );
    await api.close();
    api = undefined;

    const mismatched = join(temp, 'mismatched');
    await cp(bundle, mismatched, { recursive: true });
    const altered = JSON.parse(await readFile(join(mismatched, 'manifest.json'), 'utf8'));
    altered.required.segmentReviews.count = '2';
    await writeFile(join(mismatched, 'manifest.json'), JSON.stringify(altered));
    await assert.rejects(restoreWorkspaceBackup(mismatched), /Required segmentReviews differs/);

    const usage = join(temp, 'author-operation-usage.jsonl');
    const usageDirectory = '/app/services/rag-orchestrator/data';
    await writeFile(usage, '{"synthetic":true}\n');
    await command('exec', source.container, 'mkdir', '-p', usageDirectory);
    await command(
      'cp',
      usage,
      `${source.container}:${usageDirectory}/author-operation-usage.jsonl`
    );
    const withUsage = join(temp, 'with-usage');
    const usageManifest = await createWorkspaceBackup(
      { ...source, rag: source.container },
      withUsage
    );
    assert.equal(usageManifest.tokenUsage.status, 'available');
    assert.equal((await restoreWorkspaceBackup(withUsage)).tokenUsage.status, 'available');
    await writeFile(join(withUsage, 'author-operation-usage.jsonl'), 'damaged usage fixture');
    assert.equal((await restoreWorkspaceBackup(withUsage)).tokenUsage.status, 'damaged');
  }
);
