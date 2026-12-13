import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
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
import { usePostgresPersistence } from '../../persistence/use-postgres';
import type { PrismaService } from '../../prisma/prisma.service';
import { JwtStrategy } from '../auth/jwt.strategy';
import { DocumentsService } from '../documents/documents.service';
import { ProjectCoreService } from '../project-core/project-core.service';
import { PromptTemplatesController } from '../prompt-templates/prompt-templates.controller';
import { PromptTemplatesService } from '../prompt-templates/prompt-templates.service';
import { RagProxyController } from '../rag-proxy/rag-proxy.controller';
import { ChapterAutoLoopService } from './chapter-auto-loop.service';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';

const alpha = '1780000000001';
const beta = '1780000000002';
const date = '2026-06-01T00:00:00.000Z';
const owner = 'owner';
const editor = 'editor';
const viewer = 'viewer';
const outsider = 'outsider';
const actors = [owner, editor, viewer, outsider];
const publishedPrompt = '使用已经发布的合成提示。';
const betaPrompt = '另一本书的合成提示。';
const alphaPath = `/api/projects/${alpha}`;
const betaPath = `/api/projects/${beta}`;
const settingsPath = `${alphaPath}/settings`;
const samplesPath = `${alphaPath}/writing-style-samples`;
const guidePath = `${alphaPath}/writing-style-guide`;
const promptPath = `${alphaPath}/prompt-config`;
const templateId = 'alpha-system-template';
const emptyGuide = { version: 0, entries: [], updatedAt: null };
const sampleInput = {
  text: '雨声落在石阶上。'.repeat(8),
  sceneType: 'atmosphere',
  sourceChapterNo: 1,
  label: '雨夜',
};
const firstEntry = {
  id: 'guide-1',
  text: '叙述保持近距离视角。',
  scope: 'book',
  source: 'manual',
  createdAt: date,
  updatedAt: date,
};
const nextEntry = { ...firstEntry, id: 'guide-2', text: '转场沿用短句。' };

interface SettingsResponse {
  systemPromptText: string;
  generationTemperature: number;
  chapterSummaryPromptCount: number;
  updatedAt: string;
}

interface SampleResponse {
  id: string;
  text: string;
  label: string;
  sceneType: string;
  sourceChapterNo: number;
}

interface GuideResponse {
  version: number;
  entries: Array<{ id: string; text: string; createdAt: string }>;
  updatedAt: string | null;
}

interface PromptResponse {
  systemPromptText: string;
  templates: Array<{ id: string; content: string; isPublished: boolean; version: number }>;
}

async function startApi(prisma = {} as PrismaService) {
  const core = new ProjectCoreService(prisma);
  const documents = usePostgresPersistence()
    ? new DocumentsService({} as ProjectsService, prisma)
    : ({ findAll: () => [] } as never);
  const projects = new ProjectsService(
    prisma,
    documents,
    {
      resolveProjectSystemPromptText: (id: string) => prompts.resolveProjectSystemPromptText(id),
    } as never,
    { getEffectivePublishedTaskPromptsMap: () => ({}) } as never,
    { hasUser: (id: string) => actors.includes(id) } as never,
    core
  );
  const prompts = new PromptTemplatesService(projects, prisma);
  // tsx omits the constructor metadata emitted by the production compiler.
  Reflect.defineMetadata(
    'design:paramtypes',
    [ProjectsService, ChapterAutoLoopService],
    ProjectsController
  );
  Reflect.defineMetadata('design:paramtypes', [PromptTemplatesService], PromptTemplatesController);
  Reflect.defineMetadata('design:paramtypes', [ProjectsService], RagProxyController);

  @Module({
    controllers: [ProjectsController, PromptTemplatesController, RagProxyController],
    providers: [
      JwtStrategy,
      { provide: ProjectsService, useValue: projects },
      { provide: ProjectCoreService, useValue: core },
      { provide: PromptTemplatesService, useValue: prompts },
      { provide: ChapterAutoLoopService, useValue: {} },
    ],
  })
  class ProjectSettingsPersistenceTestModule {}

  const app = await NestFactory.create(ProjectSettingsPersistenceTestModule, {
    logger: false,
    abortOnError: false,
  });
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseInterceptor());
  try {
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();
    const tokens = new JwtService({ secret: process.env.JWT_SECRET });
    const fetchApi = (method: string, path: string, body?: unknown, user: string | null = owner) =>
      fetch(`${url}${path}`, {
        method,
        headers: {
          ...(user === null ? {} : { Authorization: `Bearer ${tokens.sign({ sub: user })}` }),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(8500),
      });
    return {
      close: () => app.close(),
      async request<T>(method: string, path: string, body?: unknown, user?: string | null) {
        const response = await fetchApi(method, path, body, user);
        const payload = (await response.json()) as { code: number; msg: string; data: T | null };
        return { status: response.status, ...payload };
      },
      async runtimePrompt(projectPath = alphaPath) {
        const response = await fetchApi('GET', `${projectPath}/context`);
        const context = (await response.json()) as { systemPromptText: string; msg?: string };
        assert.equal(response.status, 200, context.msg);
        return context.systemPromptText;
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
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const originalSecret = process.env.JWT_SECRET;
  const temp = await realpath(tmpdir());
  const root = await realpath(await mkdtemp(join(temp, 'aq414-project-settings-')));
  assert.equal(dirname(root), temp);
  assert.match(basename(root), /^aq414-project-settings-/);
  const apps = new Set<TestApi>();
  t.after(async () => {
    try {
      await Promise.all([...apps].map((app) => app.close()));
    } finally {
      process.chdir(cwd);
      if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDatabaseUrl;
      if (originalSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = originalSecret;
      await rm(root, { recursive: true, force: true });
    }
  });
  process.chdir(root);
  // Blank prevents Prisma's normal dotenv search from choosing a workspace database.
  process.env.DATABASE_URL = '';
  process.env.JWT_SECRET = 'aq414-isolated-http-fixture';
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

const legacyMembers = [
  { projectId: alpha, userId: owner, role: 'owner', createdAt: date },
  { projectId: alpha, userId: editor, role: 'editor', createdAt: date },
  { projectId: alpha, userId: viewer, role: 'viewer', createdAt: date },
  { projectId: beta, userId: owner, role: 'owner', createdAt: date },
  { projectId: beta, userId: viewer, role: 'viewer', createdAt: date },
];
const books = [
  { id: alpha, name: 'Alpha', prompt: publishedPrompt },
  { id: beta, name: 'Beta', prompt: betaPrompt },
];
function fixtureChapter(book: (typeof books)[number]) {
  return {
    chapterNo: 1,
    title: 'Synthetic chapter',
    content: `${book.name} 的旧章正文。`,
    updatedAt: date,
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
      projects: books.map(({ id, name }) => ({ id, name, createdAt: date, updatedAt: date })),
      members: legacyMembers,
      settings: Object.fromEntries(
        books.map(({ id, prompt }) => [
          id,
          {
            systemPromptText: prompt,
            activePersonaId: null,
            chapterSummaryPromptCount: 3,
            generationTemperature: 0.7,
            updatedAt: date,
          },
        ])
      ),
      knowledge: Object.fromEntries(
        books.map((book) => [book.id, { chapters: [fixtureChapter(book)] }])
      ),
    })
  );
  await writeFile(
    join(dataDir, 'prompt-templates.json'),
    JSON.stringify({
      templates: [
        {
          id: templateId,
          projectId: alpha,
          name: '系统默认模板',
          category: 'system',
          content: publishedPrompt,
          version: 1,
          isPublished: true,
          createdAt: date,
          updatedAt: date,
        },
      ],
      versions: {
        [templateId]: [
          { content: publishedPrompt, version: 1, isPublished: true, createdAt: date },
        ],
      },
    })
  );
  return { ...fixture, archiveFile };
}

async function readSettings(api: TestApi, path = settingsPath, user = owner) {
  const response = await api.request<SettingsResponse>('GET', path, undefined, user);
  assert.equal(response.status, 200, response.msg);
  assert.ok(response.data);
  return response.data;
}

test('an invalid settings request cannot leak earlier valid fields into JSON reads or later saves', async (t) => {
  const fixture = await jsonFixture(t);
  let api = await fixture.start();
  const before = await readSettings(api);
  const invalid = await api.request('PUT', settingsPath, {
    generationTemperature: 0.81,
    generationWritingModel: { invalid: true },
  });
  assert.equal(invalid.status, 400, invalid.msg);
  const afterFailure = await readSettings(api);
  assert.equal(afterFailure.generationTemperature, before.generationTemperature);
  assert.equal(afterFailure.updatedAt, before.updatedAt);

  const allowed = await api.request<SettingsResponse>('PUT', settingsPath, {
    chapterSummaryPromptCount: 5,
  });
  assert.equal(allowed.status, 200, allowed.msg);
  assert.equal(allowed.data?.generationTemperature, before.generationTemperature);
  await fixture.close(api);
  api = await fixture.start();
  const persisted = await readSettings(api);
  assert.equal(persisted.generationTemperature, before.generationTemperature);
  assert.equal(persisted.chapterSummaryPromptCount, 5);
});

type SettingsFixture = Pick<Awaited<ReturnType<typeof isolatedFixture>>, 'start' | 'close'>;

async function readSamples(api: TestApi) {
  const response = await api.request<SampleResponse[]>('GET', samplesPath);
  assert.equal(response.status, 200, response.msg);
  assert.ok(response.data);
  return response.data;
}

async function readGuide(api: TestApi) {
  const response = await api.request<GuideResponse>('GET', guidePath);
  assert.equal(response.status, 200, response.msg);
  assert.ok(response.data);
  return response.data;
}

async function readPrompt(api: TestApi, user = owner) {
  const response = await api.request<PromptResponse>('GET', promptPath, undefined, user);
  assert.equal(response.status, 200, response.msg);
  assert.ok(response.data);
  return response.data;
}

async function chapterText(api: TestApi, projectPath: string) {
  const response = await api.request<{ chapters: Array<{ content: string }> }>(
    'GET',
    `${projectPath}/knowledge`
  );
  assert.equal(response.status, 200, response.msg);
  return response.data?.chapters[0]?.content;
}

async function members(api: TestApi, projectPath: string) {
  const response = await api.request<Array<{ userId: string; role: string }>>(
    'GET',
    `${projectPath}/members`
  );
  assert.equal(response.status, 200, response.msg);
  assert.ok(response.data);
  return Object.fromEntries(response.data.map(({ userId, role }) => [userId, role]));
}

async function expectFieldsAndStyle(fixture: SettingsFixture) {
  let api = await fixture.start();
  const betaSettings = await readSettings(api, `${betaPath}/settings`);
  const betaChapter = await chapterText(api, betaPath);
  assert.equal(
    (await api.request('PUT', settingsPath, { generationTemperature: 0.82 })).status,
    200
  );
  assert.equal(
    (await api.request('PUT', settingsPath, { chapterSummaryPromptCount: 6 }, editor)).status,
    200
  );
  const created = await api.request<SampleResponse>('POST', samplesPath, sampleInput, editor);
  assert.equal(created.status, 201, created.msg);
  assert.ok(created.data);
  assert.deepEqual(await readSamples(api), [created.data]);
  const samplePath = `${samplesPath}/${created.data.id}`;
  const updated = await api.request<SampleResponse>(
    'PATCH',
    samplePath,
    { label: '新标签' },
    editor
  );
  assert.equal(updated.status, 200, updated.msg);
  assert.ok(updated.data);
  assert.equal(updated.data.id, created.data.id);
  assert.equal(updated.data.label, '新标签');
  assert.equal(updated.data.sceneType, sampleInput.sceneType);
  assert.equal(updated.data.text, sampleInput.text);
  assert.equal(updated.data.sourceChapterNo, 1);

  assert.deepEqual(await readGuide(api), emptyGuide);
  const initial = await api.request<GuideResponse>('PUT', guidePath, {
    baseVersion: 0,
    entries: [firstEntry],
  });
  assert.equal(initial.status, 200, initial.msg);
  assert.equal(initial.data?.version, 1);
  const appended = await api.request<GuideResponse>('PUT', guidePath, {
    baseVersion: 1,
    entries: [firstEntry, nextEntry],
  });
  assert.equal(appended.status, 200, appended.msg);
  assert.equal(appended.data?.version, 2);
  assert.deepEqual(
    appended.data?.entries.map(({ id }) => id),
    [firstEntry.id, nextEntry.id]
  );
  const stale = await api.request('PUT', guidePath, { baseVersion: 1, entries: [nextEntry] });
  assert.equal(stale.status, 409, stale.msg);
  assert.equal(stale.code, 1348);
  assert.deepEqual(await readGuide(api), appended.data);

  await fixture.close(api);
  api = await fixture.start();
  const settings = await readSettings(api);
  assert.equal(settings.generationTemperature, 0.82);
  assert.equal(settings.chapterSummaryPromptCount, 6);
  assert.deepEqual(await readSamples(api), [updated.data]);
  assert.deepEqual(await readGuide(api), appended.data);
  assert.equal((await api.request('DELETE', samplePath, undefined, editor)).status, 200);
  assert.deepEqual(await readSamples(api), []);
  await fixture.close(api);
  api = await fixture.start();
  assert.deepEqual(await readSamples(api), []);
  assert.deepEqual(await readGuide(api), appended.data);
  assert.deepEqual(await readSettings(api, `${betaPath}/settings`), betaSettings);
  assert.equal(await chapterText(api, betaPath), betaChapter);
  assert.deepEqual(await members(api, betaPath), { [owner]: 'owner', [viewer]: 'viewer' });
}

test('JSON independent settings and style changes preserve other books through restart', async (t) => {
  await expectFieldsAndStyle(await jsonFixture(t));
});

test('JSON mirror failure rejects a style update without changing stored settings or guide', async (t) => {
  const fixture = await jsonFixture(t);
  let api = await fixture.start();
  const settings = await readSettings(api);
  const backup = `${fixture.archiveFile}.safe`;
  await rename(fixture.archiveFile, backup);
  await mkdir(fixture.archiveFile);
  try {
    const failure = await api.request('PUT', guidePath, { baseVersion: 0, entries: [firstEntry] });
    assert.equal(failure.status, 500, failure.msg);
    assert.deepEqual(await readGuide(api), emptyGuide);
    assert.deepEqual(await readSettings(api), settings);
  } finally {
    await rmdir(fixture.archiveFile);
    await rename(backup, fixture.archiveFile);
  }
  await fixture.close(api);
  api = await fixture.start();
  assert.deepEqual(await readGuide(api), emptyGuide);
  const retried = await api.request<GuideResponse>('PUT', guidePath, {
    baseVersion: 0,
    entries: [firstEntry],
  });
  assert.equal(retried.status, 200, retried.msg);
  assert.equal(retried.data?.version, 1);
  assert.equal((await readSettings(api)).generationTemperature, settings.generationTemperature);
  await fixture.close(api);
  api = await fixture.start();
  assert.deepEqual(await readGuide(api), retried.data);
});

test('only project readers see settings and templates and only editors or owners can mutate', async (t) => {
  const fixture = await jsonFixture(t);
  const api = await fixture.start();
  const edited = await api.request<SampleResponse>('POST', samplesPath, sampleInput, editor);
  assert.equal(edited.status, 201, edited.msg);
  assert.ok(edited.data);
  const samplePath = `${samplesPath}/${edited.data.id}`;
  const mutations: Array<[string, string, unknown]> = [
    ['PUT', settingsPath, { generationTemperature: 0.84 }],
    ['POST', samplesPath, sampleInput],
    ['PATCH', samplePath, { label: 'Unauthorised label' }],
    ['DELETE', samplePath, undefined],
    ['PUT', guidePath, { baseVersion: 0, entries: [firstEntry] }],
    ['PUT', promptPath, { systemPromptText: 'Unauthorised draft' }],
    ['POST', `${promptPath}/publish`, {}],
    ['POST', `${promptPath}/rollback`, { version: 1 }],
  ];
  for (const path of [settingsPath, samplesPath, guidePath, promptPath]) {
    assert.equal((await api.request('GET', path, undefined, viewer)).status, 200, path);
    assert.equal((await api.request('GET', path, undefined, outsider)).status, 404, path);
    assert.equal((await api.request('GET', path, undefined, null)).status, 401, path);
  }
  for (const [method, path, body] of mutations) {
    assert.equal((await api.request(method, path, body, viewer)).status, 404, path);
    assert.equal((await api.request(method, path, body, outsider)).status, 404, path);
    assert.equal((await api.request(method, path, body, null)).status, 401, path);
  }
  assert.equal(
    (await api.request('GET', `${betaPath}/prompt-config`, undefined, editor)).status,
    404
  );
  const betaSettings = await readSettings(api, `${betaPath}/settings`, viewer);
  const unseeded = await api.request<PromptResponse>(
    'GET',
    `${betaPath}/prompt-config`,
    undefined,
    viewer
  );
  assert.equal(unseeded.status, 200, unseeded.msg);
  assert.equal(unseeded.data?.systemPromptText, betaPrompt);
  const betaTemplates = await api.request('GET', `${betaPath}/prompt-templates`, undefined, viewer);
  assert.equal(betaTemplates.status, 200, betaTemplates.msg);
  assert.deepEqual(betaTemplates.data, []);
  assert.deepEqual(await readSettings(api, `${betaPath}/settings`, viewer), betaSettings);
  assert.equal((await readSettings(api)).generationTemperature, 0.7);
  assert.deepEqual(await readGuide(api), emptyGuide);
  assert.deepEqual(await readSamples(api), [edited.data]);
  assert.equal((await readPrompt(api)).systemPromptText, publishedPrompt);
  assert.equal(await api.runtimePrompt(), publishedPrompt);
});

async function expectPromptLifecycle(fixture: SettingsFixture, postgres?: PrismaClient) {
  let api = await fixture.start();
  const draftPrompt = '这是新建的合成草稿。';
  const published = await readPrompt(api, viewer);
  const oldVersion = published.templates.find(({ id }) => id === templateId)?.version;
  assert.equal(oldVersion, 1);
  assert.equal(await api.runtimePrompt(), publishedPrompt);
  const savedTemperature = await api.request('PUT', settingsPath, { generationTemperature: 0.78 });
  assert.equal(savedTemperature.status, 200, savedTemperature.msg);
  const draft = await api.request('PUT', promptPath, { systemPromptText: draftPrompt }, editor);
  assert.equal(draft.status, 200, draft.msg);
  const guide = await api.request<GuideResponse>('PUT', guidePath, {
    baseVersion: 0,
    entries: [firstEntry],
  });
  assert.equal(guide.status, 200, guide.msg);
  assert.equal((await readPrompt(api)).systemPromptText, draftPrompt);
  assert.equal((await readSettings(api)).systemPromptText, draftPrompt);
  assert.equal(await api.runtimePrompt(), publishedPrompt);
  assert.equal(await api.runtimePrompt(betaPath), betaPrompt);
  await fixture.close(api);
  api = await fixture.start();
  assert.equal((await readPrompt(api)).systemPromptText, draftPrompt);
  assert.equal((await readSettings(api)).systemPromptText, draftPrompt);
  assert.equal(await api.runtimePrompt(), publishedPrompt);
  assert.deepEqual(await readGuide(api), guide.data);

  if (postgres) {
    const before = await readPrompt(api);
    const settings = await readSettings(api);
    const versionsPath = `${alphaPath}/prompt-templates/${templateId}/versions`;
    const versions = await api.request('GET', versionsPath);
    assert.equal(versions.status, 200, versions.msg);
    const rejectedPrompt = 'A synthetic prompt rejected by the fixture database.';
    await postgres.$executeRawUnsafe(`
      CREATE FUNCTION reject_prompt_mirror_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'synthetic prompt mirror failure';
      END;
      $$
    `);
    await postgres.$executeRawUnsafe(`
      CREATE TRIGGER reject_prompt_mirror_fixture BEFORE UPDATE ON project_settings
      FOR EACH ROW WHEN (NEW.project_id = '${alpha}' AND NEW.system_prompt_text = '${rejectedPrompt}')
      EXECUTE FUNCTION reject_prompt_mirror_fixture()
    `);
    const rejected = await api.request(
      'POST',
      `${promptPath}/publish`,
      { systemPromptText: rejectedPrompt },
      editor
    );
    assert.equal(rejected.status, 500, rejected.msg);
    assert.deepEqual(await readPrompt(api), before);
    assert.deepEqual(await readSettings(api), settings);
    assert.deepEqual(await api.request('GET', versionsPath), versions);
    assert.equal(await api.runtimePrompt(), publishedPrompt);
    await fixture.close(api);
    api = await fixture.start();
    assert.deepEqual(await readPrompt(api), before);
    assert.deepEqual(await readSettings(api), settings);
    assert.deepEqual(await api.request('GET', versionsPath), versions);
    assert.equal(await api.runtimePrompt(), publishedPrompt);
    assert.deepEqual(await readGuide(api), guide.data);
    await postgres.$executeRawUnsafe(
      'DROP TRIGGER reject_prompt_mirror_fixture ON project_settings'
    );
  }
  const publish = await api.request('POST', `${promptPath}/publish`, {}, editor);
  assert.equal(publish.status, 201, publish.msg);
  assert.equal(await api.runtimePrompt(), draftPrompt);
  const rollback = await api.request(
    'POST',
    `${promptPath}/rollback`,
    { version: oldVersion },
    editor
  );
  assert.equal(rollback.status, 201, rollback.msg);
  assert.equal((await readPrompt(api)).systemPromptText, publishedPrompt);
  assert.equal((await readSettings(api)).systemPromptText, publishedPrompt);
  assert.equal(await api.runtimePrompt(), draftPrompt);
  const republish = await api.request('POST', `${promptPath}/publish`, {}, owner);
  assert.equal(republish.status, 201, republish.msg);
  assert.equal(await api.runtimePrompt(), publishedPrompt);
  await fixture.close(api);
  api = await fixture.start();
  assert.equal((await readSettings(api)).systemPromptText, publishedPrompt);
  assert.equal((await readSettings(api)).generationTemperature, 0.78);
  assert.equal(await api.runtimePrompt(), publishedPrompt);
  assert.equal(await api.runtimePrompt(betaPath), betaPrompt);
  assert.deepEqual(await readGuide(api), guide.data);
}

test('JSON guide saving and Prompt draft/publish/rollback retain the effective runtime versions', async (t) => {
  await expectPromptLifecycle(await jsonFixture(t));
});

const pgUrl = process.env.AQ_414_PG_TEST_URL;

async function postgresFixture(t: TestContext) {
  assert.ok(pgUrl);
  const disposable = new URL(pgUrl);
  assert.equal(disposable.protocol, 'postgresql:');
  assert.equal(disposable.hostname, '127.0.0.1');
  assert.ok(disposable.port);
  assert.equal(disposable.username, 'aq414_fixture');
  assert.equal(disposable.pathname, '/aq414_fixture');
  assert.equal(disposable.search, '');
  assert.equal(disposable.hash, '');

  const fixture = await isolatedFixture(t);
  const schema = `aq414_${randomUUID().replaceAll('-', '')}`;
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
  await db.user.createMany({
    data: actors.map((id) => ({
      id,
      email: `${id}@aq414.test`,
      name: id,
      password: '',
      createdAt: date,
      updatedAt: date,
    })),
  });
  for (const book of books) {
    await db.project.create({
      data: {
        id: book.id,
        name: book.name,
        createdAt: date,
        updatedAt: date,
        members: {
          create: legacyMembers
            .filter(({ projectId }) => projectId === book.id)
            .map(({ userId, role, createdAt }) => ({ userId, role, createdAt })),
        },
        chapters: { create: fixtureChapter(book) },
        settings: {
          create: {
            systemPromptText: book.prompt,
            chapterSummaryPromptCount: 3,
            generationTemperature: 0.7,
            updatedAt: date,
          },
        },
      },
    });
  }
  await db.promptTemplate.create({
    data: {
      id: templateId,
      projectId: alpha,
      name: '系统默认模板',
      category: 'system',
      content: publishedPrompt,
      version: 1,
      isPublished: true,
      createdAt: date,
      updatedAt: date,
      versions: {
        create: { content: publishedPrompt, version: 1, isPublished: true, createdAt: date },
      },
    },
  });
  process.env.DATABASE_URL = connectionString;
  return { ...fixture, db, start: () => fixture.start(db as PrismaService) };
}

test(
  'PostgreSQL independent settings and style changes preserve other books through restart',
  { skip: !pgUrl },
  async (t) => {
    await expectFieldsAndStyle(await postgresFixture(t));
  }
);

test(
  'PostgreSQL Prompt runtime and settings mirror retain draft/publish/rollback after restart',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    await expectPromptLifecycle(fixture, fixture.db);
  }
);

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitForSettingsLock(db: PrismaClient, waiting: boolean, signal?: AbortSignal) {
  const deadline = performance.now() + 4500;
  do {
    signal?.throwIfAborted();
    const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>`
      SELECT EXISTS (
        SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND classid = (hashtext(current_schema())::bigint & 4294967295)::oid
          AND objid = 414
      ) AS waiting
    `;
    if (row.waiting === waiting) return;
    await sleep(20, undefined, { signal });
  } while (performance.now() < deadline);
  assert.fail(
    waiting
      ? 'Settings update did not reach the isolated advisory lock'
      : 'Settings fixture did not release the advisory lock'
  );
}

test(
  'PostgreSQL acknowledgement and settings visibility wait for the target commit',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    const { db } = fixture;
    await db.$executeRawUnsafe(`
    CREATE FUNCTION hold_and_reject_fixture_settings() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtext(TG_TABLE_SCHEMA), 414);
      RAISE EXCEPTION 'synthetic settings failure';
    END;
    $$
  `);
    await db.$executeRawUnsafe(`
    CREATE TRIGGER hold_and_reject_fixture_settings BEFORE UPDATE ON project_settings
    FOR EACH ROW WHEN (NEW.project_id = '${alpha}' AND NEW.generation_temperature = 0.81)
    EXECUTE FUNCTION hold_and_reject_fixture_settings()
  `);
    let api = await fixture.start();
    const originalSettings = await readSettings(api);
    const oldChapter = await chapterText(api, alphaPath);
    const initialBeta = await readSettings(api, `${betaPath}/settings`);
    const newBetaChapter = '另一本书在旧 API 快照之后提交的新正文。';
    await db.chapter.update({
      where: { projectId_chapterNo: { projectId: beta, chapterNo: 1 } },
      data: { content: newBetaChapter },
    });
    await db.projectMember.create({
      data: { projectId: beta, userId: outsider, role: 'viewer', createdAt: date },
    });
    await db.projectSettings.update({
      where: { projectId: beta },
      data: { generationTemperature: 0.68 },
    });

    const locked = signal();
    const release = signal();
    const polling = new AbortController();
    const lock = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1::int FROM pg_advisory_xact_lock(hashtext(current_schema()), 414)`;
        locked.resolve();
        await release.promise;
      },
      { timeout: 12_000 }
    );
    let saving: ReturnType<TestApi['request']> | undefined;
    let independent: ReturnType<TestApi['request']> | undefined;
    try {
      await Promise.race([
        locked.promise,
        lock.then(() => assert.fail('Test transaction ended before locking settings')),
      ]);
      saving = api.request('PUT', settingsPath, { generationTemperature: 0.81 });
      await Promise.race([
        waitForSettingsLock(db, true, polling.signal),
        saving.then(({ status }) =>
          assert.fail(`Settings returned ${status} before storage completed`)
        ),
      ]);
      assert.deepEqual(await readSettings(api, settingsPath, viewer), originalSettings);
      independent = api.request('PUT', settingsPath, { chapterSummaryPromptCount: 6 }, editor);
    } finally {
      polling.abort();
      release.resolve();
      await lock;
      await saving;
      await independent;
      await waitForSettingsLock(db, false);
    }
    const reject = await saving;
    assert.ok(reject);
    assert.equal(reject.status, 500, reject.msg);
    const allowed = await independent;
    assert.ok(allowed);
    assert.equal(allowed.status, 200, allowed.msg);
    const committed = await readSettings(api);
    assert.equal(committed.generationTemperature, originalSettings.generationTemperature);
    assert.equal(committed.chapterSummaryPromptCount, 6);
    assert.equal(await chapterText(api, alphaPath), oldChapter);

    await fixture.close(api);
    api = await fixture.start();
    assert.deepEqual(await readSettings(api), committed);
    const betaSettings = await readSettings(api, `${betaPath}/settings`);
    assert.deepEqual(betaSettings, { ...initialBeta, generationTemperature: 0.68 });
    assert.equal(await chapterText(api, betaPath), newBetaChapter);
    assert.deepEqual(await members(api, betaPath), {
      [owner]: 'owner',
      [viewer]: 'viewer',
      [outsider]: 'viewer',
    });
    await db.$executeRawUnsafe('DROP TRIGGER hold_and_reject_fixture_settings ON project_settings');
    const retry = await api.request('PUT', settingsPath, { generationTemperature: 0.81 });
    assert.equal(retry.status, 200, retry.msg);
    await fixture.close(api);
    api = await fixture.start();
    assert.equal((await readSettings(api)).generationTemperature, 0.81);
    assert.equal((await readSettings(api)).chapterSummaryPromptCount, 6);
    assert.equal(await chapterText(api, alphaPath), oldChapter);
    assert.equal(await chapterText(api, betaPath), newBetaChapter);
  }
);
