import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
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
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';

const owner = 'owner';
const reader = 'reader';
const legacyId = '1780000000001';
const date = '2026-06-01T00:00:00.000Z';
const originalChapter = '这是一段存档中的正文。';
const projectPath = '/api/projects';
const legacyPath = `${projectPath}/${legacyId}`;
const memberPath = `${legacyPath}/members`;
const accounts = new Set([owner, reader]);

interface ProjectResponse {
  id: string;
  name: string;
}

interface ProjectSettingsResponse {
  systemPromptText: string;
  generationTemperature: number;
  updatedAt: string;
}

interface MemberResponse {
  projectId: string;
  userId: string;
  role: string;
}

async function startApi(prisma = {} as PrismaService) {
  const service = new ProjectsService(
    prisma,
    {} as never,
    {} as never,
    {} as never,
    { hasUser: (id: string) => accounts.has(id) } as never
  );
  // tsx omits the emitted constructor metadata that the production compiler supplies.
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
  class ProjectCorePersistenceTestModule {}

  const app = await NestFactory.create(ProjectCorePersistenceTestModule, {
    logger: false,
    abortOnError: false,
  });
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseInterceptor());
  try {
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();
    const tokens = new JwtService({ secret: process.env.JWT_SECRET });
    return {
      close: () => app.close(),
      async request<T>(method: string, path: string, body?: unknown, user = owner) {
        const response = await fetch(`${url}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${tokens.sign({ sub: user })}`,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(7000),
        });
        const payload = (await response.json()) as { code: number; msg: string; data: T | null };
        return { status: response.status, ...payload };
      },
    };
  } catch (error) {
    await app.close();
    throw error;
  }
}

type TestApi = Awaited<ReturnType<typeof startApi>>;

async function isolatedDirectory(t: TestContext) {
  const cwd = process.cwd();
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const originalSecret = process.env.JWT_SECRET;
  const temp = await realpath(tmpdir());
  const root = await realpath(await mkdtemp(join(temp, 'aq412-project-core-')));
  assert.equal(dirname(root), temp);
  assert.match(basename(root), /^aq412-project-core-/);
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
  // An absent value could be populated by Prisma's normal dotenv discovery.
  process.env.DATABASE_URL = '';
  process.env.JWT_SECRET = 'aq412-isolated-http-fixture';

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

async function legacyArchive(t: TestContext) {
  const fixture = await isolatedDirectory(t);
  const dataDir = join(fixture.root, 'data');
  const archiveFile = join(dataDir, 'project-workspaces.json');
  await mkdir(dataDir);
  await writeFile(
    archiveFile,
    JSON.stringify({
      projects: [
        { id: legacyId, name: 'legacy book', description: '', createdAt: date, updatedAt: date },
      ],
      members: [{ projectId: legacyId, userId: owner, role: 'owner', createdAt: date }],
      knowledge: {
        [legacyId]: {
          outlineSummary: 'author outline',
          chapters: [
            { chapterNo: 1, title: 'old chapter', content: originalChapter, updatedAt: date },
          ],
        },
      },
    })
  );
  return { ...fixture, archiveFile };
}

async function expectLegacyChapter(api: TestApi) {
  const workspace = await api.request<{
    knowledge: { chapters: Array<{ content: string }> };
  }>('GET', `${legacyPath}/workspace`);
  assert.equal(workspace.status, 200, workspace.msg);
  assert.equal(workspace.data?.knowledge.chapters[0]?.content, originalChapter);
}

async function readSettings(api: TestApi, id: string) {
  const settings = await api.request<ProjectSettingsResponse>(
    'GET',
    `${projectPath}/${id}/settings`
  );
  assert.equal(settings.status, 200, settings.msg);
  assert.ok(settings.data);
  assert.match(settings.data.systemPromptText, /小说写作助手/);
  assert.equal(settings.data.generationTemperature, 0.7);
  return settings.data;
}

async function expectMembers(
  api: TestApi,
  id: string,
  roles: Record<string, string>,
  user = owner
) {
  const response = await api.request<MemberResponse[]>(
    'GET',
    `${projectPath}/${id}/members`,
    undefined,
    user
  );
  assert.equal(response.status, 200, response.msg);
  assert.ok(response.data);
  assert.ok(response.data.every((member) => member.projectId === id));
  assert.deepEqual(
    Object.fromEntries(response.data.map((member) => [member.userId, member.role])),
    roles
  );
}

async function createProjectsTogether(t: TestContext, api: TestApi) {
  const fixedClock = t.mock.method(Date, 'now', () => Date.parse(date));
  try {
    const creations = await Promise.all(
      ['north book', 'south book'].map((name) =>
        api.request<ProjectResponse>('POST', projectPath, { name, description: 'synthetic' })
      )
    );
    return creations.map((creation, index) => {
      assert.equal(creation.status, 201, creation.msg);
      assert.ok(creation.data?.id);
      assert.equal(creation.data.name, ['north book', 'south book'][index]);
      return creation.data;
    });
  } finally {
    fixedClock.mock.restore();
  }
}

async function expectCreatedProject(api: TestApi, project: ProjectResponse) {
  const detail = await api.request<ProjectResponse>('GET', `${projectPath}/${project.id}`);
  assert.equal(detail.status, 200, detail.msg);
  assert.equal(detail.data?.name, project.name);
  await expectMembers(api, project.id, { [owner]: 'owner' });
  return readSettings(api, project.id);
}

test('simultaneous creates in JSON have distinct IDs and survive an archive restart', async (t) => {
  const fixture = await legacyArchive(t);
  let api = await fixture.start();
  const projects = await createProjectsTogether(t, api);
  assert.equal(new Set(projects.map(({ id }) => id)).size, 2);
  const settingsBefore = await Promise.all(
    projects.map((project) => expectCreatedProject(api, project))
  );
  await expectLegacyChapter(api);
  await fixture.close(api);
  api = await fixture.start();
  await expectLegacyChapter(api);
  assert.deepEqual(
    await Promise.all(projects.map((project) => expectCreatedProject(api, project))),
    settingsBefore
  );
});

test('a rejected JSON update keeps the archive readable and retry commits only its request', async (t) => {
  const fixture = await legacyArchive(t);
  let api = await fixture.start();
  const backup = `${fixture.archiveFile}.saved`;
  await rename(fixture.archiveFile, backup);
  await mkdir(fixture.archiveFile);
  try {
    const failedCreation = await api.request('POST', projectPath, { name: 'failed book' });
    assert.equal(failedCreation.status, 500, failedCreation.msg);
    const failedGrant = await api.request('POST', memberPath, { userId: reader, role: 'viewer' });
    assert.equal(failedGrant.status, 500, failedGrant.msg);
    const list = await api.request<ProjectResponse[]>('GET', projectPath);
    assert.equal(list.status, 200, list.msg);
    assert.deepEqual(
      list.data?.map(({ id }) => id),
      [legacyId]
    );
    await expectMembers(api, legacyId, { [owner]: 'owner' });
    await expectLegacyChapter(api);
  } finally {
    await rmdir(fixture.archiveFile);
    await rename(backup, fixture.archiveFile);
  }

  await fixture.close(api);
  api = await fixture.start();
  await expectMembers(api, legacyId, { [owner]: 'owner' });
  await expectLegacyChapter(api);
  const rolePath = `${memberPath}/${reader}`;
  for (const role of ['viewer', 'editor']) {
    const grant = await api.request('POST', memberPath, { userId: reader, role });
    assert.equal(grant.status, 201, grant.msg);
    await expectMembers(api, legacyId, { [owner]: 'owner', [reader]: role }, reader);
  }
  const removal = await api.request('DELETE', rolePath);
  assert.equal(removal.status, 200, removal.msg);
  await expectMembers(api, legacyId, { [owner]: 'owner' });
  assert.equal((await api.request('GET', legacyPath, undefined, reader)).status, 404);

  const retry = await api.request<ProjectResponse>('POST', projectPath, { name: 'failed book' });
  assert.equal(retry.status, 201, retry.msg);
  assert.ok(retry.data);
  await fixture.close(api);
  api = await fixture.start();
  await expectCreatedProject(api, retry.data);
  await expectLegacyChapter(api);
  await expectMembers(api, legacyId, { [owner]: 'owner' });
  const list = await api.request<ProjectResponse[]>('GET', projectPath);
  assert.equal(list.status, 200, list.msg);
  assert.equal(list.data?.filter(({ name }) => name === 'failed book').length, 1);
});

const pgUrl = process.env.AQ_412_PG_TEST_URL;

async function postgresFixture(t: TestContext) {
  assert.ok(pgUrl);
  const disposable = new URL(pgUrl);
  assert.equal(disposable.protocol, 'postgresql:');
  assert.equal(disposable.hostname, '127.0.0.1');
  assert.ok(disposable.port);
  assert.equal(disposable.username, 'aq412_fixture');
  assert.equal(disposable.pathname, '/aq412_fixture');
  assert.equal(disposable.search, '');
  assert.equal(disposable.hash, '');

  const fixture = await isolatedDirectory(t);
  const schema = `aq412_${randomUUID().replaceAll('-', '')}`;
  const namespace = new URL(disposable);
  namespace.searchParams.set('schema', schema);
  const connectionString = namespace.toString();
  const admin = new PrismaClient({ datasources: { db: { url: disposable.toString() } } });
  const db = new PrismaClient({ datasources: { db: { url: connectionString } } });
  t.after(async () => {
    try {
      await db.$disconnect();
      // This scope is generated by the fixture and never contains persistent user data.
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
    data: [owner, reader].map((id) => ({
      id,
      email: `${id}@aq412.test`,
      name: id,
      password: '',
      createdAt: date,
      updatedAt: date,
    })),
  });
  await db.project.create({
    data: {
      id: legacyId,
      name: 'legacy book',
      createdAt: date,
      updatedAt: date,
      members: { create: { userId: owner, role: 'owner', createdAt: date } },
      chapters: {
        create: { chapterNo: 1, title: 'old chapter', content: originalChapter, updatedAt: date },
      },
    },
  });
  process.env.DATABASE_URL = connectionString;
  return { ...fixture, db, start: () => fixture.start(db as PrismaService) };
}

test(
  'simultaneous PostgreSQL creates have distinct IDs and durable default settings and owners',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    let api = await fixture.start();
    const projects = await createProjectsTogether(t, api);
    assert.equal(new Set(projects.map(({ id }) => id)).size, 2);
    const settingsBefore = await Promise.all(
      projects.map((project) => expectCreatedProject(api, project))
    );
    await fixture.close(api);
    api = await fixture.start();
    assert.deepEqual(
      await Promise.all(projects.map((project) => expectCreatedProject(api, project))),
      settingsBefore
    );
    await expectLegacyChapter(api);
  }
);

test(
  'a failed PostgreSQL settings write commits none of the project',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    const { db } = fixture;
    // Fail after the project row is available to its required settings insert.
    await db.$executeRawUnsafe(`
    CREATE FUNCTION reject_settings_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM projects WHERE id = NEW.project_id AND name = 'retry book') THEN
        RAISE EXCEPTION 'synthetic settings failure';
      END IF;
      RETURN NEW;
    END;
    $$
  `);
    await db.$executeRawUnsafe(`
    CREATE TRIGGER reject_settings_fixture BEFORE INSERT ON project_settings
    FOR EACH ROW EXECUTE FUNCTION reject_settings_fixture()
  `);
    let api = await fixture.start();
    const failed = await api.request('POST', projectPath, { name: 'retry book' });
    assert.equal(failed.status, 500, failed.msg);
    const beforeRestart = await api.request<ProjectResponse[]>('GET', projectPath);
    assert.equal(beforeRestart.status, 200, beforeRestart.msg);
    assert.deepEqual(
      beforeRestart.data?.map(({ id }) => id),
      [legacyId]
    );
    await expectLegacyChapter(api);

    await fixture.close(api);
    api = await fixture.start();
    const restarted = await api.request<ProjectResponse[]>('GET', projectPath);
    assert.deepEqual(restarted.data, beforeRestart.data);
    await expectLegacyChapter(api);
    await db.$executeRawUnsafe('DROP TRIGGER reject_settings_fixture ON project_settings');
    const retry = await api.request<ProjectResponse>('POST', projectPath, { name: 'retry book' });
    assert.equal(retry.status, 201, retry.msg);
    assert.ok(retry.data);
    await expectCreatedProject(api, retry.data);
    const afterRetry = await api.request<ProjectResponse[]>('GET', projectPath);
    assert.deepEqual(afterRetry.data?.map(({ id }) => id).sort(), [legacyId, retry.data.id].sort());
  }
);

test(
  'a failed PostgreSQL member change leaves readable state and supports retry',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    const { db } = fixture;
    await db.$executeRawUnsafe(`
    CREATE FUNCTION reject_reader_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        IF OLD.user_id = 'reader' THEN RAISE EXCEPTION 'synthetic member failure'; END IF;
        RETURN OLD;
      END IF;
      IF NEW.user_id = 'reader' THEN RAISE EXCEPTION 'synthetic member failure'; END IF;
      RETURN NEW;
    END;
    $$
  `);
    const rejectChanges = () =>
      db.$executeRawUnsafe(`
    CREATE TRIGGER reject_reader_fixture BEFORE INSERT OR UPDATE OR DELETE ON project_members
    FOR EACH ROW EXECUTE FUNCTION reject_reader_fixture()
  `);
    const allowChanges = () =>
      db.$executeRawUnsafe('DROP TRIGGER reject_reader_fixture ON project_members');
    const grantRole = (api: TestApi, role: 'viewer' | 'editor') =>
      api.request('POST', memberPath, { userId: reader, role });
    const remove = (api: TestApi) => api.request('DELETE', `${memberPath}/${reader}`);
    let api = await fixture.start();
    await rejectChanges();
    const rejectedGrant = await grantRole(api, 'viewer');
    assert.equal(rejectedGrant.status, 500, rejectedGrant.msg);
    await expectMembers(api, legacyId, { [owner]: 'owner' });
    await expectLegacyChapter(api);
    await fixture.close(api);
    api = await fixture.start();
    await expectMembers(api, legacyId, { [owner]: 'owner' });
    assert.equal((await api.request('GET', legacyPath, undefined, reader)).status, 404);
    await allowChanges();
    assert.equal((await grantRole(api, 'viewer')).status, 201);
    await expectMembers(api, legacyId, { [owner]: 'owner', [reader]: 'viewer' }, reader);

    await rejectChanges();
    assert.equal((await grantRole(api, 'editor')).status, 500);
    assert.equal((await remove(api)).status, 500);
    await expectMembers(api, legacyId, { [owner]: 'owner', [reader]: 'viewer' }, reader);
    await allowChanges();
    assert.equal((await grantRole(api, 'editor')).status, 201);
    await expectMembers(api, legacyId, { [owner]: 'owner', [reader]: 'editor' }, reader);
    await fixture.close(api);
    api = await fixture.start();
    await expectMembers(api, legacyId, { [owner]: 'owner', [reader]: 'editor' }, reader);
    assert.equal((await remove(api)).status, 200);
    await expectMembers(api, legacyId, { [owner]: 'owner' });
    await fixture.close(api);
    api = await fixture.start();
    await expectMembers(api, legacyId, { [owner]: 'owner' });
    assert.equal((await api.request('GET', legacyPath, undefined, reader)).status, 404);
    await expectLegacyChapter(api);
  }
);

test(
  'an older PostgreSQL workspace write preserves already committed projects and members',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    const earlierView = await fixture.start();
    const coreWriter = await fixture.start();
    const creation = await coreWriter.request<ProjectResponse>('POST', projectPath, {
      name: 'committed book',
    });
    assert.equal(creation.status, 201, creation.msg);
    assert.ok(creation.data);
    const grant = await coreWriter.request('POST', memberPath, { userId: reader, role: 'viewer' });
    assert.equal(grant.status, 201, grant.msg);
    await expectMembers(coreWriter, legacyId, { [owner]: 'owner', [reader]: 'viewer' }, reader);
    await fixture.close(coreWriter);
    const committed = await fixture.start();
    await expectCreatedProject(committed, creation.data);
    await expectMembers(committed, legacyId, { [owner]: 'owner', [reader]: 'viewer' }, reader);
    await fixture.close(committed);

    // An API initialized before the grant writes a separate domain.
    const persona = await earlierView.request('POST', `${legacyPath}/personas`, {
      name: 'Fixture character',
      profile: 'A synthetic character for persistence verification.',
    });
    assert.equal(persona.status, 201, persona.msg);
    await fixture.close(earlierView);
    const restarted = await fixture.start();
    await expectCreatedProject(restarted, creation.data);
    await expectMembers(restarted, legacyId, { [owner]: 'owner', [reader]: 'viewer' }, reader);
    await expectLegacyChapter(restarted);
    const personas = await restarted.request<Array<{ name: string }>>(
      'GET',
      `${legacyPath}/personas`
    );
    assert.equal(personas.status, 200, personas.msg);
    assert.deepEqual(
      personas.data?.map(({ name }) => name),
      ['Fixture character']
    );
  }
);

test(
  'two PostgreSQL APIs read current roles, chapters, and settings without restarting',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    const first = await fixture.start();
    const second = await fixture.start();
    const chapterPath = `${legacyPath}/knowledge/chapters`;
    const draft = { chapterNo: 2, title: 'Cross-api chapter', content: 'Synthetic peer content.' };
    const initial = await second.request('GET', `${legacyPath}/workspace`, undefined, reader);
    assert.equal(initial.status, 404);

    const granted = await first.request('POST', memberPath, { userId: reader, role: 'viewer' });
    assert.equal(granted.status, 201, granted.msg);
    await expectMembers(second, legacyId, { [owner]: 'owner', [reader]: 'viewer' }, reader);
    assert.equal((await second.request('POST', chapterPath, draft, reader)).status, 404);

    const promoted = await second.request('POST', memberPath, { userId: reader, role: 'editor' });
    assert.equal(promoted.status, 201, promoted.msg);
    const [chapter, settings] = await Promise.all([
      first.request('POST', chapterPath, draft, reader),
      second.request('PUT', `${legacyPath}/settings`, { generationTemperature: 0.53 }),
    ]);
    assert.equal(chapter.status, 201, chapter.msg);
    assert.equal(settings.status, 200, settings.msg);
    const workspace = await second.request<{
      settings: ProjectSettingsResponse;
      knowledge: { chapters: Array<{ chapterNo: number; content: string }> };
    }>('GET', `${legacyPath}/workspace`, undefined, reader);
    assert.equal(workspace.status, 200, workspace.msg);
    assert.equal(workspace.data?.settings.generationTemperature, 0.53);
    assert.equal(
      workspace.data?.knowledge.chapters.find(({ chapterNo }) => chapterNo === 2)?.content,
      draft.content
    );
    const crossRead = await first.request<ProjectSettingsResponse>('GET', `${legacyPath}/settings`);
    assert.equal(crossRead.data?.generationTemperature, 0.53);

    const peerBook = await second.request<ProjectResponse>('POST', projectPath, {
      name: 'Synthetic peer book',
    });
    assert.equal(peerBook.status, 201, peerBook.msg);
    assert.ok(peerBook.data);
    const peerPath = `${projectPath}/${peerBook.data.id}`;
    const books = await first.request<ProjectResponse[]>('GET', projectPath);
    assert.ok(books.data?.some(({ id }) => id === peerBook.data?.id));
    assert.equal((await first.request('GET', peerPath, undefined, reader)).status, 404);
    const peerDraft = {
      chapterNo: 2,
      title: 'Independent peer chapter',
      content: 'Peer chapter body.',
    };
    const peerSave = await first.request('POST', `${peerPath}/knowledge/chapters`, peerDraft);
    assert.equal(peerSave.status, 201, peerSave.msg);
    assert.deepEqual(
      (
        await fixture.db.chapter.findMany({
          where: { chapterNo: 2 },
          orderBy: { content: 'asc' },
          select: { content: true },
        })
      ).map(({ content }) => content),
      [peerDraft.content, draft.content]
    );

    await first.request('POST', memberPath, { userId: reader, role: 'viewer' });
    assert.equal(
      (await second.request('GET', `${legacyPath}/workspace`, undefined, reader)).status,
      200
    );
    assert.equal(
      (await second.request('POST', chapterPath, { ...draft, chapterNo: 3 }, reader)).status,
      404
    );
    const removed = await second.request('DELETE', `${memberPath}/${reader}`);
    assert.equal(removed.status, 200, removed.msg);
    assert.equal(
      (await first.request('GET', `${legacyPath}/workspace`, undefined, reader)).status,
      404
    );
    assert.deepEqual((await first.request('GET', projectPath, undefined, reader)).data, []);
  }
);

test(
  'a stale or failing chapter write does not overwrite the committed PostgreSQL version',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    const first = await fixture.start();
    const second = await fixture.start();
    const path = `${legacyPath}/knowledge/chapters`;
    type Chapter = {
      chapterId: string;
      chapterNo: number;
      title: string;
      content: string;
      contentHash: string;
    };
    const read = async (api: TestApi) => {
      const response = await api.request<{ chapters: Chapter[] }>('GET', `${legacyPath}/knowledge`);
      assert.equal(response.status, 200, response.msg);
      assert.ok(response.data?.chapters[0]);
      return response.data.chapters[0];
    };
    const save = (api: TestApi, basis: Chapter, content: string) =>
      api.request<Chapter>('POST', path, {
        chapterNo: basis.chapterNo,
        title: basis.title,
        content,
        expectedEditBasis: {
          chapterId: basis.chapterId,
          title: basis.title,
          contentHash: basis.contentHash,
        },
      });
    const before = await read(first);
    const replies = await Promise.all([
      save(first, before, 'First version from the fixture.'),
      save(second, before, 'Second version from the fixture.'),
    ]);
    assert.deepEqual(replies.map(({ status }) => status).sort(), [201, 409]);
    assert.equal(replies.find(({ status }) => status === 409)?.code, 1307);
    const committed = await read(second);
    assert.equal(committed.content, replies.find(({ status }) => status === 201)?.data?.content);

    await fixture.db.$executeRawUnsafe(`
    CREATE FUNCTION reject_fixture_chapter_body() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.content = 'Synthetic rejected update.' THEN
        RAISE EXCEPTION 'Synthetic chapter save rejection';
      END IF;
      RETURN NEW;
    END;
    $$
  `);
    await fixture.db.$executeRawUnsafe(`
    CREATE TRIGGER reject_fixture_chapter_body BEFORE UPDATE ON chapters
    FOR EACH ROW EXECUTE FUNCTION reject_fixture_chapter_body()
  `);
    const rejected = await save(first, committed, 'Synthetic rejected update.');
    assert.equal(rejected.status, 500);
    assert.deepEqual(await read(second), committed);
    const independent = await second.request('PUT', `${legacyPath}/settings`, {
      generationTemperature: 0.47,
    });
    assert.equal(independent.status, 200, independent.msg);
    await fixture.db.$executeRawUnsafe('DROP TRIGGER reject_fixture_chapter_body ON chapters');
    const retry = await save(first, committed, 'Synthetic retry body.');
    assert.equal(retry.status, 201, retry.msg);
    const reopened = await fixture.start();
    assert.deepEqual(await read(reopened), await read(second));
    assert.equal((await read(reopened)).content, 'Synthetic retry body.');
    const versions = await reopened.request<Array<{ content: string }>>(
      'GET',
      `${path}/1/versions`
    );
    assert.equal(versions.status, 200, versions.msg);
    assert.equal(versions.data?.length, 3);
    assert.equal(
      (await reopened.request<ProjectSettingsResponse>('GET', `${legacyPath}/settings`)).data
        ?.generationTemperature,
      0.47
    );
  }
);
