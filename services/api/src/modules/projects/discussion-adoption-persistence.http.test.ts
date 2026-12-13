import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PrismaClient } from '@prisma/client';
import { chapterOutlineFingerprint, chapterSummaryFingerprint } from '@aether-quill/config';
import { HttpExceptionFilter } from '../../filters/http-exception.filter';
import { ResponseInterceptor } from '../../interceptors/response.interceptor';
import type { PrismaService } from '../../prisma/prisma.service';
import { JwtStrategy } from '../auth/jwt.strategy';
import { ChapterAutoLoopService } from './chapter-auto-loop.service';
import { NextChapterDiscussionController } from './next-chapter-discussion.controller';
import { NextChapterDiscussionService } from './next-chapter-discussion.service';
import { ProjectsController } from './projects.controller';
import { ProjectsModule } from './projects.module';
import { ProjectsService } from './projects.service';

const alpha = '1780000000001';
const beta = '1780000000002';
const owner = 'owner';
const editor = 'editor';
const viewer = 'viewer';
const date = '2026-06-01T00:00:00.000Z';
const title = '合成第一章';
const content = '林舟与顾棠在候车室交接笔记。';
const outlineSummary = '全书大纲：林舟追查遗失的笔记。';
const summary = '情节：候车室交接笔记。\n人物：林舟、顾棠。\n未收线：第二本笔记仍未找到。';
const legacy = {
  matchingText: '旧工作台的匹配文本',
  keywords: ['旧材料'],
  narrativeSummary: '旧工作台的大纲',
  parseSource: 'workbench',
  parsedAt: date,
};
const otherDraft = { ...legacy, matchingText: '另一个章号的工作台材料' };
const projects = [
  { id: alpha, name: 'Alpha' },
  { id: beta, name: 'Beta' },
];
const alphaPath = `/api/projects/${alpha}`;
const knowledgePath = `${alphaPath}/knowledge`;
const workspacePath = `${alphaPath}/workspace`;
const adoptPath = `${alphaPath}/next-chapter-discussion/adopt`;
const outlinePath = `${knowledgePath}/outline`;
const steps = '林舟根据第二本笔记的编号追到站台。';
const goal = '找到第二本笔记的去向';
const evidence = {
  chapterNo: 1,
  field: 'openThreads',
  kind: 'open_thread',
  fingerprint: chapterSummaryFingerprint(summary),
  hits: ['第二本笔记'],
};
const adoptRequest = {
  targetChapterNo: 2,
  outlineText: steps,
  goal,
  evidenceRefs: [evidence, { ...evidence, fingerprint: 'outdated-fixture-ref' }],
  overwrite: true,
};

interface Adopted {
  targetChapterNo: number;
  outlineId: string;
  evidenceRefs: Array<Record<string, unknown>>;
}

interface Draft {
  matchingText: string;
  keywords: string[];
  narrativeSummary: string;
  parseSource: string;
  parsedAt: string;
  discussionOutlineDigest?: string;
  discussionEvidenceRefs?: Array<Record<string, unknown>>;
}

interface Knowledge {
  outlineSummary: string;
  chapters: Array<{ chapterNo: number; content: string; structuredInfo?: Draft }>;
  workbenchStructuredByChapter?: Record<string, Draft>;
}

function formalChapter(projectId: string) {
  return {
    chapterNo: 1,
    title,
    content,
    summary,
    updatedAt: date,
    chapterHistoryId: `history-${projectId}`,
    savedVersions: [
      { id: `version-${projectId}`, title, content, source: 'save', createdAt: date },
    ],
  };
}

function placeholder(chapterNo: number) {
  return {
    chapterNo,
    title: `第${chapterNo}章`,
    content: '',
    summary: '',
    updatedAt: date,
    structuredInfo: legacy,
  };
}

async function startApi(prisma = {} as PrismaService) {
  const service = new ProjectsService(
    prisma,
    { findAll: () => [] } as never,
    { resolveProjectSystemPromptText: () => 'Synthetic fixture' } as never,
    { getEffectivePublishedTaskPromptsMap: () => ({}) } as never,
    { hasUser: (id: string) => [owner, editor, viewer].includes(id) } as never
  );
  const projectProviders = Reflect.getMetadata('providers', ProjectsModule) as Array<{
    provide: unknown;
    useFactory: (
      projects: ProjectsService,
      prompts: { resolveProjectSystemPromptText: () => string },
      taskPrompts: { resolveTaskSystemPrompt: () => undefined },
      gateway: object
    ) => NextChapterDiscussionService;
  }>;
  const discussionFactory = projectProviders.find(
    ({ provide }) => provide === NextChapterDiscussionService
  );
  assert.ok(discussionFactory);
  const discussion = discussionFactory.useFactory(
    service,
    { resolveProjectSystemPromptText: () => 'Synthetic fixture' },
    { resolveTaskSystemPrompt: () => undefined },
    {}
  );
  // tsx omits constructor metadata supplied by the production TypeScript compiler.
  Reflect.defineMetadata(
    'design:paramtypes',
    [ProjectsService, ChapterAutoLoopService],
    ProjectsController
  );
  Reflect.defineMetadata(
    'design:paramtypes',
    [NextChapterDiscussionService, ProjectsService, Object],
    NextChapterDiscussionController
  );
  @Module({
    controllers: [ProjectsController, NextChapterDiscussionController],
    providers: [
      JwtStrategy,
      { provide: ProjectsService, useValue: service },
      { provide: ChapterAutoLoopService, useValue: {} },
      { provide: NextChapterDiscussionService, useValue: discussion },
      {
        provide: 'NEXT_CHAPTER_DISCUSSION_SUMMARY_PORT',
        useValue: { updateManualSummary: service.updateChapterSummaryManual.bind(service) },
      },
    ],
  })
  class DiscussionAdoptionPersistenceFixtureModule {}
  const app = await NestFactory.create(DiscussionAdoptionPersistenceFixtureModule, {
    abortOnError: false,
    logger: false,
  });
  app.useGlobalInterceptors(new ResponseInterceptor());
  app.useGlobalFilters(new HttpExceptionFilter());
  try {
    await app.listen(0, '127.0.0.1');
    const baseUrl = await app.getUrl();
    const jwt = new JwtService({ secret: process.env.JWT_SECRET });
    const queue = Reflect.get(service, 'pgSyncQueue') as {
      enqueue: (callback: () => Promise<void>) => Promise<void>;
    };
    return {
      close: () => app.close(),
      flushPostgresWrites: () => queue.enqueue(async () => undefined),
      async request<T>(method: string, path: string, body?: unknown, user = owner) {
        const response = await fetch(`${baseUrl}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${jwt.sign({ sub: user })}`,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
        const data = (await response.json()) as {
          code: number;
          msg: string;
          error?: string;
          data: T | null;
        };
        return { status: response.status, ...data };
      },
    };
  } catch (error) {
    await app.close();
    throw error;
  }
}

type TestApi = Awaited<ReturnType<typeof startApi>>;

async function isolate(t: TestContext) {
  const source = process.cwd();
  const home = await realpath(tmpdir());
  const fixtureRoot = await realpath(await mkdtemp(join(home, 'aq417-discussion-')));
  assert.equal(dirname(fixtureRoot), home);
  assert.match(basename(fixtureRoot), /^aq417-discussion-/);
  const overrides = {
    DATABASE_URL: '',
    JWT_SECRET: 'aq417-isolated-http-fixture',
    RAG_ORCHESTRATOR_URL: 'http://127.0.0.1:1',
    RAG_GATEWAY_TOKEN: '',
    DOCS_SCOPE_SIGNING_SECRET: '',
    NO_PROXY: '127.0.0.1',
    no_proxy: '127.0.0.1',
  };
  const originals = Object.entries(overrides).map(([name]) => [name, process.env[name]] as const);
  const apps = new Set<TestApi>();
  t.after(async () => {
    try {
      await Promise.all([...apps].map((app) => app.close()));
    } finally {
      process.chdir(source);
      for (const [name, previous] of originals) {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      }
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });
  process.chdir(fixtureRoot);
  Object.assign(process.env, overrides);
  return {
    fixtureRoot,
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

async function jsonFixture(t: TestContext) {
  const fixture = await isolate(t);
  const data = join(fixture.fixtureRoot, 'data');
  const file = join(data, 'project-workspaces.json');
  await mkdir(data);
  await writeFile(
    file,
    JSON.stringify({
      projects: projects.map((project) => ({
        ...project,
        description: '',
        createdAt: date,
        updatedAt: date,
      })),
      members: projects.flatMap(({ id }) => [
        { projectId: id, userId: owner, role: 'owner', createdAt: date },
        { projectId: id, userId: editor, role: 'editor', createdAt: date },
        { projectId: id, userId: viewer, role: 'viewer', createdAt: date },
      ]),
      knowledge: {
        [alpha]: {
          chapters: [formalChapter(alpha), placeholder(2)],
          outlineSummary,
          workbenchStructuredByChapter: { 7: otherDraft },
        },
        [beta]: { chapters: [formalChapter(beta)], outlineSummary: '另外一个项目的大纲' },
      },
    })
  );
  return { ...fixture, file };
}

async function readKnowledge(app: TestApi, path = knowledgePath) {
  const result = await app.request<Knowledge>('GET', path);
  assert.equal(result.status, 200, result.msg);
  assert.ok(result.data);
  return result.data;
}

async function readWorkspace(app: TestApi) {
  const result = await app.request<{ knowledge: Knowledge }>('GET', workspacePath);
  assert.equal(result.status, 200, result.msg);
  assert.ok(result.data);
  return result.data.knowledge;
}

function legacyView(knowledge: Knowledge) {
  return {
    outlineSummary: knowledge.outlineSummary,
    chapters: knowledge.chapters.map(({ chapterNo, content }) => ({ chapterNo, content })),
    drafts: knowledge.workbenchStructuredByChapter,
  };
}

function expectedEvidence() {
  return [{ ...evidence, outlineDigest: chapterOutlineFingerprint(steps) }];
}

function assertAdopted(knowledge: Knowledge) {
  const draft = knowledge.workbenchStructuredByChapter?.[2];
  assert.ok(draft);
  assert.equal(draft.narrativeSummary, steps);
  assert.equal(draft.matchingText, `${goal}\n${steps}`);
  assert.equal(draft.discussionOutlineDigest, chapterOutlineFingerprint(steps));
  assert.deepEqual(draft.discussionEvidenceRefs, expectedEvidence());
  assert.equal(knowledge.outlineSummary, outlineSummary);
  assert.equal(
    knowledge.chapters.some(({ chapterNo }) => chapterNo === 2),
    false
  );
  return draft;
}

async function adopt(app: TestApi, patch: Partial<typeof adoptRequest> = {}, actor = owner) {
  return app.request<Adopted>('POST', adoptPath, { ...adoptRequest, ...patch }, actor);
}

async function readHistory(app: TestApi, chapterNo: number, projectPath = alphaPath) {
  const found = await app.request<Array<{ id: string; source: string }>>(
    'GET',
    `${projectPath}/knowledge/chapters/${chapterNo}/versions`
  );
  assert.equal(found.status, 200, found.msg);
  assert.ok(found.data);
  return found.data;
}

const newChapter = {
  chapterNo: 2,
  title: '合成第二章',
  content: '林舟沿着站台找到了第二本笔记。',
  createOnly: true,
  writeSource: 'accepted-draft',
  parseStructuredInfoOnSave: false,
};

async function saveChapterFromDraft(app: TestApi) {
  const saved = await app.request('POST', `${knowledgePath}/chapters`, newChapter);
  assert.equal(saved.status, 201, saved.msg);
  const chapter = (await readKnowledge(app)).chapters.find(({ chapterNo }) => chapterNo === 2);
  assert.equal(chapter?.content, newChapter.content);
  return chapter;
}

async function acceptSyntheticSummaryIndex(t: TestContext) {
  const requests: string[] = [];
  const expected = `/api/projects/${alpha}/chapters/2/index-summary`;
  const server = createServer((request, response) => {
    requests.push(request.url ?? '');
    request.resume();
    response.writeHead(request.url === expected ? 200 : 404, {
      'Content-Type': 'application/json',
    });
    response.end('{}');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
    assert.deepEqual(requests, [expected]);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  process.env.RAG_ORCHESTRATOR_URL = `http://127.0.0.1:${address.port}`;
}

test('JSON knowledge and workspace GET project legacy drafts without writing the archive', async (t) => {
  const fixture = await jsonFixture(t);
  const original = await readFile(fixture.file, 'utf8');
  let app = await fixture.start();
  const knowledge = await readKnowledge(app);
  assert.deepEqual(
    knowledge.chapters.map(({ chapterNo }) => chapterNo),
    [1]
  );
  assert.deepEqual(knowledge.workbenchStructuredByChapter, { 2: legacy, 7: otherDraft });
  assert.equal(
    (await readFile(fixture.file, 'utf8')) === original,
    true,
    'GET rewrote the JSON archive'
  );
  assert.deepEqual(legacyView(await readWorkspace(app)), legacyView(knowledge));
  await fixture.close(app);
  app = await fixture.start();
  assert.deepEqual(legacyView(await readWorkspace(app)), legacyView(knowledge));
  assert.equal(
    (await readFile(fixture.file, 'utf8')) === original,
    true,
    'Restart/read rewrote the JSON archive'
  );
});

test('JSON adoption rolls back a rejected archive replacement, then retries and consumes the draft on formal save', async (t) => {
  const fixture = await jsonFixture(t);
  await acceptSyntheticSummaryIndex(t);
  let app = await fixture.start();
  const initial = await readKnowledge(app);
  const priorHistory = await readHistory(app, 1);
  const oldArchive = `${fixture.file}.fixture-backup`;
  await rename(fixture.file, oldArchive);
  await mkdir(fixture.file);
  try {
    const failed = await adopt(app);
    assert.equal(failed.status, 500, failed.msg);
    assert.deepEqual(legacyView(await readKnowledge(app)), legacyView(initial));
  } finally {
    await rmdir(fixture.file);
    await rename(oldArchive, fixture.file);
  }
  const confirmation = await adopt(app, { overwrite: false });
  assert.equal(confirmation.status, 400, confirmation.msg);
  assert.equal(confirmation.code, 1307);
  assert.equal(confirmation.error, 'WORKBENCH_DRAFT_CONFLICT');
  const accepted = await adopt(app, {}, editor);
  assert.equal(accepted.status, 200, accepted.msg);
  assert.equal(accepted.data?.targetChapterNo, 2);
  assert.deepEqual(accepted.data.evidenceRefs, expectedEvidence());
  const draft = assertAdopted(await readKnowledge(app));
  await fixture.close(app);
  app = await fixture.start();
  assert.deepEqual(assertAdopted(await readWorkspace(app)), draft);
  const chapter = await saveChapterFromDraft(app);
  assert.equal(chapter?.structuredInfo?.matchingText, draft.matchingText);
  assert.equal((await readKnowledge(app)).workbenchStructuredByChapter?.[2], undefined);
  assert.deepEqual((await readKnowledge(app)).workbenchStructuredByChapter?.[7], otherDraft);
  assert.deepEqual(await readHistory(app, 1), priorHistory);
  assert.equal((await readHistory(app, 2)).length, 1);
});

const pgUrl = process.env.AQ_417_PG_TEST_URL;

async function postgresFixture(t: TestContext) {
  assert.ok(pgUrl);
  const disposable = new URL(pgUrl);
  assert.equal(disposable.protocol, 'postgresql:');
  assert.equal(disposable.hostname, '127.0.0.1');
  assert.ok(disposable.port);
  assert.equal(disposable.username, 'aq417_fixture');
  assert.equal(disposable.pathname, '/aq417_fixture');
  assert.equal(disposable.search, '');
  assert.equal(disposable.hash, '');
  const fixture = await isolate(t);
  const schema = `aq417_${randomUUID().replaceAll('-', '')}`;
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
    data: [owner, editor, viewer].map((id) => ({
      id,
      name: id,
      email: `${id}@aq417.test`,
      password: '',
      createdAt: date,
      updatedAt: date,
    })),
  });
  for (const { id, name } of projects) {
    await db.project.create({
      data: {
        id,
        name,
        createdAt: date,
        updatedAt: date,
        outlineSummary: id === alpha ? outlineSummary : '另外一个项目的大纲',
        workbenchStructuredJson: id === alpha ? { 7: otherDraft } : {},
        members: {
          create: [owner, editor, viewer].map((actor) => ({
            userId: actor,
            role: actor,
            createdAt: date,
          })),
        },
        settings: { create: { systemPromptText: 'Synthetic fixture', updatedAt: date } },
        chapters: {
          create: id === alpha ? [formalChapter(id), placeholder(2)] : [formalChapter(id)],
        },
      },
    });
  }
  process.env.DATABASE_URL = connectionString;
  return { ...fixture, db, start: () => fixture.start(db as PrismaService) };
}

function gate() {
  let resolve!: () => void;
  const signal = new Promise<void>((done) => {
    resolve = done;
  });
  return { signal, resolve };
}

async function holdProjectUpdate(db: PrismaClient) {
  const ready = gate();
  const release = gate();
  const ended = db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1::int FROM pg_advisory_xact_lock(hashtext(current_schema()), 417)`;
      ready.resolve();
      await release.signal;
    },
    { timeout: 12_000 }
  );
  try {
    await Promise.race([
      ready.signal,
      ended.then(() => assert.fail('Fixture advisory lock ended before acquisition')),
    ]);
    return { release: release.resolve, ended };
  } catch (error) {
    release.resolve();
    await ended.catch(() => undefined);
    throw error;
  }
}

async function installWriteProbe(db: PrismaClient) {
  await db.$executeRawUnsafe('CREATE SEQUENCE aq417_project_write_probe');
  await db.$executeRawUnsafe(`
    CREATE FUNCTION reject_aq417_project_update() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM nextval('aq417_project_write_probe');
      PERFORM pg_advisory_xact_lock(hashtext(TG_TABLE_SCHEMA), 417);
      RAISE EXCEPTION 'synthetic discussion persistence failure';
    END;
    $$
  `);
  await db.$executeRawUnsafe(`
    CREATE TRIGGER reject_aq417_project_update BEFORE UPDATE ON projects
    FOR EACH ROW WHEN (NEW.id = '${alpha}')
    EXECUTE FUNCTION reject_aq417_project_update()
  `);
}

async function waitForUpdate(db: PrismaClient, signal: AbortSignal) {
  const deadline = performance.now() + 4200;
  do {
    signal.throwIfAborted();
    const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>`
      SELECT EXISTS (
        SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND classid = (hashtext(current_schema())::bigint & 4294967295)::oid
          AND objid = 417
      ) AS waiting
    `;
    if (row.waiting) return;
    await sleep(25, undefined, { signal });
  } while (performance.now() < deadline);
  assert.fail('Adoption update never reached the isolated advisory lock');
}

test(
  'PostgreSQL projects the legacy draft under a rejecting write trigger without attempting persistence',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    const { db } = fixture;
    const original = await db.project.findUniqueOrThrow({
      where: { id: alpha },
      include: { chapters: true },
    });
    await installWriteProbe(db);
    const held = await holdProjectUpdate(db);
    let app = await fixture.start();
    try {
      const knowledge = await readKnowledge(app);
      assert.deepEqual(
        knowledge.chapters.map(({ chapterNo }) => chapterNo),
        [1]
      );
      assert.deepEqual(knowledge.workbenchStructuredByChapter, { 2: legacy, 7: otherDraft });
      assert.deepEqual(legacyView(await readWorkspace(app)), legacyView(knowledge));
    } finally {
      held.release();
      await held.ended;
      await app.flushPostgresWrites();
    }
    await fixture.close(app);
    app = await fixture.start();
    assert.deepEqual((await readWorkspace(app)).workbenchStructuredByChapter, {
      2: legacy,
      7: otherDraft,
    });
    await app.flushPostgresWrites();
    const [probe] = await db.$queryRaw<
      Array<{ is_called: boolean }>
    >`SELECT is_called FROM aq417_project_write_probe`;
    assert.equal(probe.is_called, false, 'Workspace GET attempted a prohibited project write');
    assert.deepEqual(
      await db.project.findUniqueOrThrow({ where: { id: alpha }, include: { chapters: true } }),
      original
    );
    assert.deepEqual(
      (await readHistory(app, 1)).map(({ id }) => id),
      [`version-${alpha}`]
    );
  }
);

test(
  'PostgreSQL adoption commits only the target and rolls back a held rejected write before retry',
  { skip: !pgUrl },
  async (t) => {
    const fixture = await postgresFixture(t);
    await acceptSyntheticSummaryIndex(t);
    const { db } = fixture;
    let app = await fixture.start();
    const staleView = await fixture.start();
    const updatedDraft = { ...otherDraft, matchingText: '其他工作台实例已提交的材料' };
    await db.project.update({
      where: { id: alpha },
      data: { workbenchStructuredJson: { 7: updatedDraft } },
    });
    const unrelated = await db.chapter.update({
      where: { projectId_chapterNo: { projectId: beta, chapterNo: 1 } },
      data: {
        content: '另一个实例已提交的其他项目正文。',
        savedVersions: [
          ...formalChapter(beta).savedVersions,
          {
            id: 'other-project-new-save',
            title,
            content: '另一个实例已提交的其他项目正文。',
            source: 'save',
            createdAt: date,
          },
        ],
      },
    });
    const before = legacyView(await readKnowledge(app));
    const viewerWrite = await adopt(app, {}, viewer);
    assert.equal(viewerWrite.status, 404, viewerWrite.msg);
    const conflict = await adopt(app, { overwrite: false });
    assert.equal(conflict.status, 400, conflict.msg);
    assert.equal(conflict.code, 1307);
    await installWriteProbe(db);
    const held = await holdProjectUpdate(db);
    const polling = new AbortController();
    const pending = adopt(app, {}, editor);
    let finished = false;
    void pending.then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
      }
    );
    try {
      await waitForUpdate(db, polling.signal);
      assert.equal(finished, false, 'Adoption was acknowledged before PostgreSQL committed');
      assert.deepEqual(legacyView(await readKnowledge(app)), before);
    } finally {
      polling.abort();
      held.release();
      await held.ended;
      await pending.catch(() => undefined);
    }
    const failed = await pending;
    assert.equal(failed.status, 500, failed.msg);
    assert.deepEqual(legacyView(await readKnowledge(app)), before);
    const outlineRequest = { outlineSummary: '全书大纲：作者更新了追查笔记的线索。' };
    const outlineDenied = await app.request('PUT', outlinePath, outlineRequest, editor);
    assert.equal(outlineDenied.status, 500, outlineDenied.msg);
    assert.deepEqual(legacyView(await readKnowledge(app)), before);
    assert.deepEqual(
      (await db.project.findUniqueOrThrow({ where: { id: alpha } })).workbenchStructuredJson,
      { 7: updatedDraft }
    );
    await db.$executeRawUnsafe('DROP TRIGGER reject_aq417_project_update ON projects');
    const successful = await adopt(app, {}, editor);
    assert.equal(successful.status, 200, successful.msg);
    assert.equal(successful.data?.targetChapterNo, 2);
    assert.deepEqual(successful.data.evidenceRefs, expectedEvidence());
    const adopted = assertAdopted(await readKnowledge(app));
    const raw = await db.project.findUniqueOrThrow({ where: { id: alpha } });
    assert.deepEqual(raw.workbenchStructuredJson, { 2: adopted, 7: updatedDraft });
    assert.equal(raw.outlineSummary, outlineSummary);
    assert.deepEqual(await db.chapter.findUnique({ where: { id: unrelated.id } }), unrelated);
    await fixture.close(app);
    app = await fixture.start();
    const persisted = await readWorkspace(app);
    assert.deepEqual(assertAdopted(persisted), adopted);
    assert.deepEqual(persisted.workbenchStructuredByChapter?.[7], updatedDraft);
    const outlineSaved = await app.request('PUT', outlinePath, outlineRequest, editor);
    assert.equal(outlineSaved.status, 200, outlineSaved.msg);
    assert.deepEqual(legacyView(await readKnowledge(app)), {
      ...legacyView(persisted),
      outlineSummary: outlineRequest.outlineSummary,
    });
    assert.deepEqual(
      (await db.project.findUniqueOrThrow({ where: { id: alpha } })).workbenchStructuredJson,
      { 2: adopted, 7: updatedDraft }
    );
    await saveChapterFromDraft(app);
    const occupied = await adopt(staleView, {}, owner);
    assert.equal(occupied.status, 400, occupied.msg);
    assert.equal(occupied.code, 1309);
    assert.equal(occupied.error, 'WORKBENCH_TARGET_CONFLICT');
    await fixture.close(app);
    app = await fixture.start();
    assert.equal((await readWorkspace(app)).outlineSummary, outlineRequest.outlineSummary);
    const formal = (await readKnowledge(app)).chapters.find(({ chapterNo }) => chapterNo === 2);
    assert.equal(formal?.content, newChapter.content);
    assert.equal(formal.structuredInfo?.matchingText, adopted.matchingText);
    assert.equal((await readKnowledge(app)).workbenchStructuredByChapter?.[2], undefined);
    assert.deepEqual((await readKnowledge(app)).workbenchStructuredByChapter?.[7], updatedDraft);
    assert.deepEqual(
      (await readHistory(app, 1)).map(({ id }) => id),
      [`version-${alpha}`]
    );
    assert.equal((await readHistory(app, 2)).length, 1);
    const betaPath = `/api/projects/${beta}`;
    assert.equal(
      (await readKnowledge(app, `${betaPath}/knowledge`)).chapters[0]?.content,
      unrelated.content
    );
    assert.deepEqual(
      (await readHistory(app, 1, betaPath)).map(({ id }) => id),
      [`version-${beta}`, 'other-project-new-save']
    );
  }
);
