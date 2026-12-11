import assert from 'node:assert/strict';
import test from 'node:test';
import { BadGatewayException, BadRequestException, ConflictException } from '@nestjs/common';
import { HttpExceptionFilter } from './http-exception.filter';

function run(exception: unknown) {
  const captured: { status?: number; body?: unknown } = {};
  const response = {
    status(code: number) {
      captured.status = code;
      return this;
    },
    json(body: unknown) {
      captured.body = body;
      return this;
    },
  };
  const host = {
    switchToHttp: () => ({ getResponse: () => response }),
  } as never;
  new HttpExceptionFilter().catch(exception, host);
  return captured;
}

test('passes through explicit error codes instead of collapsing by status', () => {
  assert.deepEqual(run(new BadRequestException({ code: 1343, msg: '选区失效' })), {
    status: 400,
    body: { code: 1343, msg: '选区失效', data: null },
  });
  assert.deepEqual(run(new BadGatewayException({ code: 1344, msg: '修复未完成' })), {
    status: 502,
    body: { code: 1344, msg: '修复未完成', data: null },
  });
  assert.deepEqual(run(new ConflictException({ code: 1345, msg: '进行中' })), {
    status: 409,
    body: { code: 1345, msg: '进行中', data: null },
  });
});

test('preserves explicit error identifier for client-side conflict handling', () => {
  assert.deepEqual(
    run(
      new BadRequestException({
        code: 1307,
        msg: '工作台已有草稿',
        error: 'WORKBENCH_DRAFT_CONFLICT',
      })
    ),
    {
      status: 400,
      body: {
        code: 1307,
        msg: '工作台已有草稿',
        error: 'WORKBENCH_DRAFT_CONFLICT',
        data: null,
      },
    }
  );
});

test('falls back to status mapping when no explicit code is present', () => {
  assert.deepEqual(run(new BadRequestException('参数无效')), {
    status: 400,
    body: { code: 1503, msg: '参数无效', data: null },
  });
});
