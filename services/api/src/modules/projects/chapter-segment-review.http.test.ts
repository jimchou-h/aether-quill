import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { ConflictException, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { HttpExceptionFilter } from '../../filters/http-exception.filter';
import { ResponseInterceptor } from '../../interceptors/response.interceptor';
import { JwtStrategy } from '../auth/jwt.strategy';
import { ChapterAutoLoopService } from './chapter-auto-loop.service';
import type { SegmentReviewCallbacks } from './chapter-segment-review.repository';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';

const entry = '/api/projects/fixture/knowledge/chapters/7/optimize/segment-review';
const restored = {
  id: 'synthetic-session',
  revision: 4,
  status: 'waiting',
  baseUpdatedAt: '2026-01-01T00:00:00.000Z',
  operationId: 'synthetic-attempt',
  confirmed: [],
  pending: '合成改稿',
  pendingOriginal: '合成原文',
  changes: [],
  stateKnown: false,
  inheritedState: '',
  timelineOptions: [],
  segmentTotal: 2,
  canRetry: false,
};

test('public and generated contracts reference the same segment review operations', async () => {
  const openapi = resolve(__dirname, '../../../../../openapi');
  const root = await readFile(resolve(openapi, 'openapi.yaml'), 'utf8');
  const slice = await readFile(resolve(openapi, 'slices/segment-review.yaml'), 'utf8');

  for (const stream of [false, true]) {
    const path = '/api/projects/{id}/knowledge/chapters/{chapterNo}/optimize/segment-review';
    const url = stream ? path + '/stream' : path;
    const name = 'chapter-optimize-segment-review' + (stream ? '-stream' : '') + '.yaml';
    assert.ok(
      root.replaceAll('\r\n', '\n').includes(`  ${url}:\n    $ref: './paths/projects/${name}'`)
    );
    assert.ok(
      slice.replaceAll('\r\n', '\n').includes(`  ${url}:\n    $ref: '../paths/projects/${name}'`)
    );
  }
});

test('segment review HTTP returns null, fallback, recoverable state and the documented SSE outcomes', async (t) => {
  const secret = 'isolated-segment-review-contract-fixture';
  const priorJwt = process.env.JWT_SECRET;
  const priorDatabase = process.env.DATABASE_URL;
  process.env.JWT_SECRET = secret;
  process.env.DATABASE_URL = '';
  t.after(() => {
    if (priorJwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = priorJwt;
    if (priorDatabase === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = priorDatabase;
  });

  let active: typeof restored | null = null;
  const service = {
    async getSegmentReview() {
      return active;
    },
    async startSegmentReview(
      _projectId: string,
      _chapterNo: number,
      instruction: string,
      _authorId: string,
      _characters?: string[],
      _events?: string[],
      _requestId?: string,
      callbacks?: SegmentReviewCallbacks
    ) {
      if (instruction === 'single') return { single: true };
      callbacks?.onSegmentStart({
        pendingOriginal: restored.pendingOriginal,
        segmentIndex: 1,
        segmentTotal: 2,
        operationId: restored.operationId,
      });
      callbacks?.onStage?.('draft');
      callbacks?.onContent(restored.pending);
      active = restored;
      return active;
    },
    async confirmSegmentReview() {
      throw new ConflictException('会话版本已变更');
    },
    async cancelSegmentReviewStart() {
      return { ...restored, status: 'cancelled' };
    },
  };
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
  class SegmentReviewHttpFixture {}
  const api = await NestFactory.create(SegmentReviewHttpFixture, {
    logger: false,
    abortOnError: false,
  });
  t.after(() => api.close());
  api.useGlobalFilters(new HttpExceptionFilter());
  api.useGlobalInterceptors(new ResponseInterceptor());
  await api.listen(0, '127.0.0.1');
  const origin = await api.getUrl();
  const jwt = new JwtService({ secret });
  const token = jwt.sign({ sub: 'synthetic-owner' });

  async function request(body?: object, stream = false, authorized = true) {
    return fetch(origin + entry + (stream ? '/stream' : ''), {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(authorized ? { Authorization: 'Bearer ' + token } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(9000),
    });
  }
  async function json(response: Response, status: number) {
    assert.equal(response.status, status);
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
    return (await response.json()) as { code: number; msg: string; data: unknown };
  }
  async function events(response: Response) {
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
    return (await response.text())
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)));
  }

  assert.equal((await json(await request(undefined, false, false), 401)).data, null);
  assert.deepEqual(await json(await request(), 200), { code: 0, msg: 'success', data: null });
  const start = { action: 'start', clientRequestId: 'original-request' };
  assert.equal((await json(await request({ action: 'start' }), 400)).data, null);
  assert.deepEqual((await json(await request({ ...start, instruction: 'single' }), 201)).data, {
    single: true,
  });
  assert.deepEqual(await events(await request({ ...start, instruction: 'single' }, true)), [
    { event: 'end', data: { single: true } },
  ]);
  assert.deepEqual(await events(await request(start, true)), [
    {
      event: 'segment_start',
      segmentIndex: 1,
      segmentTotal: 2,
      pendingOriginal: restored.pendingOriginal,
      operationId: restored.operationId,
    },
    { event: 'stage', stage: 'draft' },
    { event: 'content', data: restored.pending },
    { event: 'end', data: restored },
  ]);
  assert.deepEqual((await json(await request(), 200)).data, restored);

  const stale = {
    action: 'continue',
    clientRequestId: 'new-request',
    sessionId: restored.id,
    revision: 3,
    expectedIndex: 0,
    text: '保留作者工作稿',
  };
  assert.equal((await json(await request(stale), 409)).data, null);
  assert.deepEqual(await events(await request(stale, true)), [
    { event: 'error', data: '会话版本已变更', status: 409 },
  ]);
  const cancel = { action: 'cancel-start', startRequestId: start.clientRequestId };
  assert.deepEqual(await events(await request(cancel, true)), [
    { event: 'error', data: '无效的流式逐段改写请求', status: 400 },
  ]);
  assert.deepEqual((await json(await request(cancel), 201)).data, {
    ...restored,
    status: 'cancelled',
  });
  assert.deepEqual((await json(await request(), 200)).data, restored);
});
