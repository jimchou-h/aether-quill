import 'reflect-metadata';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import axios from 'axios';
import { HttpExceptionFilter } from '../../filters/http-exception.filter';
import { ResponseInterceptor } from '../../interceptors/response.interceptor';
import type { PrismaService } from '../../prisma/prisma.service';
import { documentScopeHeaders } from '../auth/document-scope';
import { JwtStrategy } from '../auth/jwt.strategy';
import { ProjectsService } from '../projects/projects.service';
import { DocumentsController } from './documents.controller';
import { DocumentsService } from './documents.service';

const projectId = '1780000000001';
const otherProjectId = '1780000000002';
const documentId = 'document-first';
const otherDocumentId = 'document-second';
const owner = 'owner';
const editor = 'editor';
const viewer = 'viewer';
const otherOwner = 'other-owner';
const date = '2026-06-01T00:00:00.000Z';
const attemptId = 'current-attempt';
const workerToken = 'isolated-documents-worker-fixture-key';
const ragToken = 'isolated-documents-rag-fixture-key';

async function fixture(t: TestContext) {
  const originalCwd = process.cwd();
  const environment = {
    DATABASE_URL: '',
    JWT_SECRET: 'isolated-documents-access-fixture',
    DOCS_WORKER_TOKEN: workerToken,
    DOCS_RAG_TOKEN: ragToken,
    DOCS_SCOPE_SIGNING_SECRET: 'isolated-documents-api-grant-fixture-key',
  };
  const previousEnvironment = Object.keys(environment).map(
    (name) => [name, process.env[name]] as const
  );
  const folder = await mkdtemp(join(tmpdir(), 'aq-documents-access-'));
  t.after(async () => {
    process.chdir(originalCwd);
    for (const [name, value] of previousEnvironment) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(folder, { recursive: true, force: true });
  });
  process.chdir(folder);
  Object.assign(process.env, environment);
  assert.equal(process.env.DATABASE_URL, '');

  const projects = [projectId, otherProjectId].map((id) => ({
    id,
    name: id,
    createdAt: date,
    updatedAt: date,
  }));
  const members = [
    { projectId, userId: owner, role: 'owner', createdAt: date },
    { projectId, userId: editor, role: 'editor', createdAt: date },
    { projectId, userId: viewer, role: 'viewer', createdAt: date },
    { projectId: otherProjectId, userId: otherOwner, role: 'owner', createdAt: date },
  ];
  const documents = [
    { id: documentId, projectId, content: 'first text' },
    { id: otherDocumentId, projectId: otherProjectId, content: 'second text' },
  ].map((doc) => ({
    ...doc,
    title: doc.id,
    docType: 'lore',
    ...(doc.id === documentId
      ? {
          indexStatus: 'indexing',
          version: 2,
          indexAttemptId: attemptId,
          indexAttemptVersion: 1,
          publishedIndexAttemptId: 'published-first',
          versionedIndexing: true,
        }
      : { indexStatus: 'completed', version: 1 }),
    createdAt: date,
    updatedAt: date,
  }));
  const versions = Object.fromEntries(
    documents.map(({ id, content }) => [id, [{ title: id, content, version: 1, createdAt: date }]])
  );
  const chunks = Object.fromEntries(
    documents.map(({ id, content }) => [
      id,
      [{ id: `chunk-${id}`, documentId: id, content, metadata: {}, createdAt: date }],
    ])
  );
  await mkdir('data');
  await writeFile('data/project-workspaces.json', JSON.stringify({ projects, members }));
  await writeFile('data/documents.json', JSON.stringify({ documents, versions, chunks }));

  const prisma = {} as PrismaService;
  const documentsReference = new Proxy({} as DocumentsService, {
    get(_target, key: keyof DocumentsService) {
      const member = service[key];
      return typeof member === 'function' ? member.bind(service) : member;
    },
  });
  const projectsService = new ProjectsService(
    prisma,
    documentsReference,
    {} as never,
    {} as never,
    {} as never
  );
  const service = new DocumentsService(projectsService, prisma);
  Reflect.defineMetadata('design:paramtypes', [DocumentsService], DocumentsController);

  @Module({
    controllers: [DocumentsController],
    providers: [JwtStrategy, { provide: DocumentsService, useValue: service }],
  })
  class DocumentsAccessTestModule {}
  const api = await NestFactory.create(DocumentsAccessTestModule, {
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
    async request<T = unknown>(
      path: string,
      options: {
        method?: string;
        user?: string;
        body?: unknown;
        headers?: Record<string, string>;
      } = {}
    ) {
      const headers = new Headers(options.headers);
      if (options.user) {
        headers.set('authorization', `Bearer ${tokens.sign({ sub: options.user })}`);
      }
      if (options.body !== undefined) headers.set('content-type', 'application/json');
      const response = await fetch(`${url}${path}`, {
        method: options.method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
      const body = (await response.json()) as { code: number; msg: string; data: T | null };
      return { status: response.status, body };
    },
  };
}

test('document reads require the user to have access to their actual project', async (t) => {
  const api = await fixture(t);
  const listPath = `/api/projects/${projectId}/documents`;
  const documentPath = `/api/documents/${documentId}`;

  assert.equal((await api.request(listPath)).status, 401);
  assert.equal((await api.request(listPath, { user: otherOwner })).status, 404);
  assert.equal((await api.request(listPath, { user: viewer })).status, 200);
  const allowed = await api.request<{ content: string }>(documentPath, { user: viewer });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.data?.content, 'first text');
  assert.ok(allowed.body.data && !('indexAttemptId' in allowed.body.data));
  for (const suffix of ['', '/versions', '/chunks']) {
    const denied = await api.request(documentPath + suffix, { user: otherOwner });
    assert.equal(denied.status, 404);
    assert.equal(denied.body.data, null);
    assert.ok(!denied.body.msg.includes(projectId));
    assert.equal((await api.request(documentPath + suffix, { user: viewer })).status, 200);
  }

  const mixed = await api.request<{ documents: Array<{ id: string }> }>(
    '/api/documents/batch-get',
    {
      method: 'POST',
      user: viewer,
      body: { projectId, documentIds: [documentId, otherDocumentId, documentId] },
    }
  );
  assert.equal(mixed.status, 201);
  assert.deepEqual(
    mixed.body.data?.documents.map(({ id }) => id),
    [documentId]
  );
});

test('viewers cannot change or schedule indexing for documents, while editors can', async (t) => {
  const api = await fixture(t);
  const dispatch = t.mock.method(axios, 'post', async () => ({ data: {} }));
  const listPath = `/api/projects/${projectId}/documents`;
  const documentPath = `/api/documents/${documentId}`;
  for (const [method, path, body] of [
    ['POST', listPath, { title: 'new document', content: 'new text' }],
    ['PUT', documentPath, { content: 'unaccepted edit' }],
    ['DELETE', documentPath, undefined],
    ['POST', `${documentPath}/reindex`, undefined],
  ] as const) {
    assert.equal((await api.request(path, { method, user: viewer, body })).status, 404);
  }
  assert.equal(dispatch.mock.callCount(), 0);
  assert.equal((await api.request<unknown[]>(listPath, { user: viewer })).body.data?.length, 1);
  const before = await api.request<{ content: string; version: number }>(documentPath, {
    user: owner,
  });
  assert.equal(before.body.data?.content, 'first text');
  assert.equal(before.body.data?.version, 2);
  assert.equal(
    (await api.request(`${documentPath}/reindex`, { method: 'POST', user: editor })).status,
    201
  );
  assert.equal(dispatch.mock.callCount(), 1);
  assert.equal(dispatch.mock.calls[0].arguments[2]?.headers?.['x-aq-worker-token'], workerToken);
});

test('a Worker can read and publish only the current authenticated project assignment', async (t) => {
  const api = await fixture(t);
  const headers = { 'x-aq-worker-token': workerToken };
  const source = `/api/internal/documents/${documentId}/ingestion-source`;
  const query = new URLSearchParams({ projectId, version: '1', attemptId });
  const callback = `/api/documents/${documentId}/index-result`;
  const result = {
    projectId,
    version: 1,
    attemptId,
    status: 'completed',
    chunks: [{ id: 'replacement-chunk', content: 'replacement text' }],
  };
  const valid = await api.request<{ content: string; indexAttemptVersion: number }>(
    `${source}?${query}`,
    { headers }
  );
  assert.equal(valid.status, 200);
  assert.equal(valid.body.data?.content, 'first text');
  assert.equal(valid.body.data?.indexAttemptVersion, 1);
  assert.equal((await api.request(`${source}?${query}`, { user: owner })).status, 401);
  query.set('projectId', otherProjectId);
  const denied = await api.request(`${source}?${query}`, { headers });
  assert.equal(denied.status, 404);
  assert.equal(denied.body.data, null);
  assert.equal(
    (await api.request(callback, { method: 'PUT', user: owner, body: result })).status,
    401
  );
  assert.equal(
    (await api.request(callback, { method: 'PUT', headers, body: { ...result, version: '1' } }))
      .status,
    400
  );
  assert.equal(
    (
      await api.request(callback, {
        method: 'PUT',
        headers,
        body: { ...result, projectId: otherProjectId },
      })
    ).status,
    404
  );
  assert.equal(
    (
      await api.request(callback, {
        method: 'PUT',
        headers,
        body: { ...result, attemptId: 'old-attempt' },
      })
    ).status,
    404
  );
  const original = await api.request<Array<{ id: string }>>(`/api/documents/${documentId}/chunks`, {
    user: viewer,
  });
  assert.deepEqual(
    original.body.data?.map(({ id }) => id),
    [`chunk-${documentId}`]
  );
  assert.equal((await api.request(callback, { method: 'PUT', headers, body: result })).status, 200);
  assert.equal((await api.request(callback, { method: 'PUT', headers, body: result })).status, 404);
  query.set('projectId', projectId);
  assert.equal((await api.request(`${source}?${query}`, { headers })).status, 404);
  const published = await api.request<Array<{ id: string }>>(
    `/api/documents/${documentId}/chunks`,
    { user: viewer }
  );
  assert.deepEqual(
    published.body.data?.map(({ id }) => id),
    ['replacement-chunk']
  );
});

test('RAG document reads require the service identity and the requested project scope', async (t) => {
  const api = await fixture(t);
  const headers = { 'x-aq-rag-token': ragToken };
  const scopeHeaders = { ...headers, ...documentScopeHeaders(projectId) };
  const metadata = `/api/internal/projects/${projectId}/documents/published-index`;
  const batch = `/api/internal/projects/${projectId}/documents/batch-get`;
  assert.equal((await api.request(metadata, { user: viewer })).status, 401);
  assert.equal((await api.request(metadata, { headers })).status, 401);
  assert.equal((await api.request(metadata, { headers, user: otherOwner })).status, 404);
  const pending = await api.request(`/api/projects/${projectId}/documents`, {
    method: 'POST',
    user: owner,
    body: { title: 'Awaiting indexing', content: 'Unpublished vector fixture' },
  });
  assert.equal(pending.status, 201);
  const byUser = await api.request(metadata, { headers, user: viewer });
  assert.equal(byUser.status, 200);
  assert.deepEqual(byUser.body.data, [
    { id: documentId, publishedIndexAttemptId: 'published-first' },
  ]);
  assert.equal(
    (await api.request(metadata.replace(projectId, otherProjectId), { headers: scopeHeaders }))
      .status,
    404
  );
  const batchResult = await api.request<{ documents: Array<{ content: string }> }>(batch, {
    method: 'POST',
    headers: scopeHeaders,
    body: { documentIds: [documentId, otherDocumentId] },
  });
  assert.equal(batchResult.status, 201);
  assert.deepEqual(
    batchResult.body.data?.documents.map(({ content }) => content),
    ['first text']
  );
});
