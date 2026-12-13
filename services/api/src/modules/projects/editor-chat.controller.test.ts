import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  GUARDS_METADATA,
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { Module, NotFoundException } from '@nestjs/common';
import { RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';

import { EditorChatController } from './editor-chat.controller';
import { EditorChatService, type EditorChatProjectsPort } from './editor-chat.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { JwtStrategy } from '../auth/jwt.strategy';
import { HttpExceptionFilter } from '../../filters/http-exception.filter';
import { ProjectsService } from './projects.service';
import { ProjectAccessInterceptor } from './project-access.interceptor';

function metadataOf(method: string, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(EditorChatController.prototype, method);
  return Reflect.getMetadata(key, descriptor!.value);
}

function fakeReq() {
  return {
    user: { userId: 'u1', email: 'e', name: 'n' },
    on: () => undefined,
    socket: { setNoDelay: () => undefined, setTimeout: () => undefined },
    setTimeout: () => undefined,
  } as never;
}

function fakeRes() {
  return {
    writableEnded: false,
    destroyed: false,
    writeHead: () => undefined,
    write: () => undefined,
    end: () => undefined,
    on: () => undefined,
    socket: { setNoDelay: () => undefined, setTimeout: () => undefined },
    setTimeout: () => undefined,
  } as never;
}

describe('EditorChatController', () => {
  it('exposes POST :id/editor-chat/stream behind JwtAuthGuard with SSE 200', () => {
    assert.equal(metadataOf('stream', METHOD_METADATA), RequestMethod.POST);
    assert.equal(metadataOf('stream', PATH_METADATA), ':id/editor-chat/stream');
    assert.equal(metadataOf('stream', HTTP_CODE_METADATA), 200);
    const guards = metadataOf('stream', GUARDS_METADATA) as unknown[];
    assert.ok(guards.includes(JwtAuthGuard));
  });

  it('surfaces access-denied and missing-chapter errors before the stream is created', async () => {
    const controller = new EditorChatController({
      validate: () => {
        throw new NotFoundException('未找到项目');
      },
      streamChat: async () => {
        throw new Error('stream must not start after access denial');
      },
    } as unknown as EditorChatService);
    await assert.rejects(
      () => controller.stream('p1', { question: '第7章怎么改' }, fakeReq(), fakeRes()),
      NotFoundException
    );

    const controller2 = new EditorChatController({
      validate: () => {
        throw new NotFoundException('第 99 章不存在');
      },
      streamChat: async () => {
        throw new Error('stream must not start after 404');
      },
    } as unknown as EditorChatService);
    await assert.rejects(
      () => controller2.stream('p1', { question: '第99章怎么样' }, fakeReq(), fakeRes()),
      NotFoundException
    );
  });

  it('validates then streams with flattened request fields and userId', async () => {
    const order: string[] = [];
    const streamed: unknown[] = [];
    const service = {
      validate: ({ question }: { question: string }) => {
        order.push('validate');
        return question.trim();
      },
      streamChat: async (input: unknown) => {
        order.push('streamChat');
        streamed.push(input);
      },
    } as unknown as EditorChatService;
    const controller = new EditorChatController(service);
    await controller.stream(
      'p1',
      {
        question: ' 第7章怎么改 ',
        currentChapterNo: 7,
        history: [{ role: 'user', content: 'hi' }],
      },
      fakeReq(),
      fakeRes()
    );
    assert.deepEqual(order, ['validate', 'streamChat']);
    const input = streamed[0] as Record<string, unknown>;
    assert.equal(input.projectId, 'p1');
    assert.equal(input.userId, 'u1');
    assert.equal(input.question, '第7章怎么改');
    assert.equal(input.currentChapterNo, 7);
    assert.deepEqual(input.history, [{ role: 'user', content: 'hi' }]);
    const sse = input.sse as { writeEvent: unknown; end: unknown };
    assert.equal(typeof sse.writeEvent, 'function');
    assert.equal(typeof sse.end, 'function');
  });

  it('checks membership and question bounds before opening an HTTP stream', async (t) => {
    const secret = 'isolated-editor-chat-http-fixture-key';
    const previousSecret = process.env.JWT_SECRET;
    const previousDatabase = process.env.DATABASE_URL;
    process.env.JWT_SECRET = secret;
    process.env.DATABASE_URL = '';
    t.after(() => {
      if (previousSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousSecret;
      if (previousDatabase === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabase;
    });
    let modelCalls = 0;
    const projects: EditorChatProjectsPort = {
      checkAccess(project, user) {
        if (project !== 'fixture-book' || !['owner', 'viewer'].includes(user)) {
          throw new NotFoundException('未找到项目');
        }
      },
      getChapter: (_project, chapterNo) =>
        chapterNo === 7
          ? {
              chapterNo,
              title: '舞台',
              content: '合成章节正文',
              updatedAt: new Date(),
            }
          : null,
      getPersonas: () => [],
      resolveProjectSystemPromptText: () => '',
      getRagOrchestratorUrl: () => 'http://127.0.0.1:1',
    };
    const service = new EditorChatService(projects, {
      async streamGeneration({ callbacks, prompt }) {
        modelCalls++;
        assert.match(prompt, /合成章节正文/);
        callbacks.onStart?.('fixture-trace');
        callbacks.onContent?.('合成章节建议');
        return { ok: true, completed: true, text: '合成章节建议', traceId: 'fixture-trace' };
      },
    });
    Reflect.defineMetadata('design:paramtypes', [EditorChatService], EditorChatController);
    @Module({
      controllers: [EditorChatController],
      providers: [
        JwtStrategy,
        ProjectAccessInterceptor,
        { provide: ProjectsService, useValue: projects },
        { provide: EditorChatService, useValue: service },
      ],
    })
    class EditorChatHttpFixture {}
    const api = await NestFactory.create(EditorChatHttpFixture, {
      logger: false,
      abortOnError: false,
    });
    t.after(() => api.close());
    api.useGlobalFilters(new HttpExceptionFilter());
    await api.listen(0, '127.0.0.1');
    const origin = await api.getUrl();
    const jwt = new JwtService({ secret });
    const post = (body: unknown, user?: string, project = 'fixture-book') =>
      fetch(origin + `/api/projects/${project}/editor-chat/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(user && { Authorization: `Bearer ${jwt.sign({ sub: user })}` }),
        },
        body: JSON.stringify(body),
      });
    async function assertJsonStatus(response: Response, status: number) {
      assert.equal(response.status, status);
      assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
      const body = (await response.json()) as { data: unknown };
      assert.equal(body.data, null);
    }
    const longestQuestion = '问'.repeat(19_999) + '🙂';
    const tooLong = { question: longestQuestion + '问', currentChapterNo: 99 };
    await assertJsonStatus(await post({}), 401);
    for (const body of [{}, { question: ' ' }, { question: '合法问题' }, tooLong]) {
      await assertJsonStatus(await post(body, 'visitor'), 404);
      await assertJsonStatus(await post(body, 'owner', 'missing-book'), 404);
    }
    for (const body of [{}, { question: '  \n\t' }, { question: ['第7章'] }, tooLong]) {
      await assertJsonStatus(await post(body, 'viewer'), 400);
    }
    await assertJsonStatus(await post({ question: '第99章怎么改' }, 'viewer'), 404);
    assert.equal(modelCalls, 0);

    async function readStream(response: Response) {
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
      return (await response.text())
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)));
    }
    const guidance = await readStream(await post({ question: longestQuestion }, 'viewer'));
    assert.match(guidance.find(({ event }) => event === 'content').data, /请指定章节/);
    assert.deepEqual(guidance.at(-1), {
      event: 'end',
      traceId: '',
      completed: true,
      guidance: true,
    });
    assert.equal(modelCalls, 0);
    const reply = await readStream(await post({ question: '第7章怎么改' }, 'viewer'));
    assert.equal(reply.find(({ event }) => event === 'content').data, '合成章节建议');
    assert.equal(reply.at(-1).event, 'end');
    assert.equal(reply.at(-1).completed, true);
    assert.equal(modelCalls, 1);
  });
});
