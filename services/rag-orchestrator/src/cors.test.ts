import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { createCorsMiddleware } from './cors';

interface HeaderBag {
  [key: string]: string | undefined;
}

function makeHarness(method: string, headers: HeaderBag) {
  const responseHeaders: HeaderBag = {};
  let statusCode = 200;
  let ended = false;
  let nextCalled = false;

  const req = { method, headers } as unknown as Request;
  const res = {
    setHeader(name: string, value: string) {
      responseHeaders[name.toLowerCase()] = value;
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    end() {
      ended = true;
    },
  } as unknown as Response;
  const next = (() => {
    nextCalled = true;
  }) as NextFunction;

  return {
    req,
    res,
    next,
    responseHeaders,
    get statusCode() {
      return statusCode;
    },
    get ended() {
      return ended;
    },
    get nextCalled() {
      return nextCalled;
    },
  };
}

describe('createCorsMiddleware', () => {
  it('OPTIONS 预检返回 204 并回显请求头', () => {
    const h = makeHarness('OPTIONS', {
      origin: 'http://localhost:5900',
      'access-control-request-headers': 'authorization, content-type',
    });

    createCorsMiddleware()(h.req, h.res, h.next);

    assert.equal(h.statusCode, 204);
    assert.equal(h.ended, true);
    assert.equal(h.nextCalled, false);
    assert.equal(h.responseHeaders['access-control-allow-origin'], '*');
    assert.equal(h.responseHeaders['access-control-allow-methods'], 'GET,POST,OPTIONS');
    assert.equal(h.responseHeaders['access-control-allow-headers'], 'authorization, content-type');
  });

  it('OPTIONS 预检未带请求头时给出默认允许头', () => {
    const h = makeHarness('OPTIONS', { origin: 'http://localhost:5900' });

    createCorsMiddleware()(h.req, h.res, h.next);

    assert.equal(h.statusCode, 204);
    assert.equal(h.responseHeaders['access-control-allow-headers'], 'Content-Type, Authorization');
  });

  it('普通跨域请求补写 Allow-Origin 后继续处理', () => {
    const h = makeHarness('GET', { origin: 'http://localhost:5900' });

    createCorsMiddleware()(h.req, h.res, h.next);

    assert.equal(h.nextCalled, true);
    assert.equal(h.ended, false);
    assert.equal(h.responseHeaders['access-control-allow-origin'], '*');
  });

  it('无 Origin 的请求原样透传，不写 CORS 头', () => {
    const h = makeHarness('GET', {});

    createCorsMiddleware()(h.req, h.res, h.next);

    assert.equal(h.nextCalled, true);
    assert.equal(h.ended, false);
    assert.equal(h.responseHeaders['access-control-allow-origin'], undefined);
    assert.equal(h.responseHeaders['access-control-allow-methods'], undefined);
  });

  it('无 Origin 的 OPTIONS 请求也交给后续处理', () => {
    const h = makeHarness('OPTIONS', {});

    createCorsMiddleware()(h.req, h.res, h.next);

    assert.equal(h.nextCalled, true);
    assert.equal(h.ended, false);
    assert.equal(h.responseHeaders['access-control-allow-origin'], undefined);
  });
});

describe('createCorsMiddleware 集成', () => {
  function send(port: number, options: { method: string; headers: Record<string, string> }) {
    return new Promise<{ status: number; headers: Record<string, string | string[] | undefined> }>(
      (resolve, reject) => {
        const req = request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/projects/test/context',
            method: options.method,
            headers: options.headers,
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
          }
        );
        req.on('error', reject);
        req.end();
      }
    );
  }

  it('真实 Express app 挂载后预检与实际请求均带 CORS 头', async () => {
    const app = express();
    app.use(createCorsMiddleware());
    app.get('/api/projects/:projectId/context', (_req, res) => res.json({ ok: true }));
    const server = app.listen(0);
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;

    try {
      const preflight = await send(port, {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://localhost:5900',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'authorization, content-type',
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers['access-control-allow-origin'], '*');
      assert.equal(preflight.headers['access-control-allow-methods'], 'GET,POST,OPTIONS');
      assert.equal(
        preflight.headers['access-control-allow-headers'],
        'authorization, content-type'
      );

      const actual = await send(port, {
        method: 'GET',
        headers: { Origin: 'http://localhost:5900' },
      });
      assert.equal(actual.status, 200);
      assert.equal(actual.headers['access-control-allow-origin'], '*');
    } finally {
      server.close();
      await once(server, 'close');
    }
  });
});
