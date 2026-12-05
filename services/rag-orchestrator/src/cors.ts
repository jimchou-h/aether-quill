import type { NextFunction, Request, Response } from 'express';

const ALLOW_METHODS = 'GET,POST,OPTIONS';
const DEFAULT_ALLOW_HEADERS = 'Content-Type, Authorization';

/**
 * 轻量 CORS 中间件：让浏览器可从任意本地端口直连本服务。
 *
 * - 无 Origin 的请求（同源 / 服务间调用）原样透传。
 * - OPTIONS 预检返回 204 并回显请求头。
 * - 其他跨域请求补写 Access-Control-Allow-Origin 后继续处理。
 */
export function createCorsMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const origin = req.headers.origin;
    if (!origin) {
      next();
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', '*');

    if (req.method === 'OPTIONS') {
      const requestedHeaders = req.headers['access-control-request-headers'];
      res.setHeader('Access-Control-Allow-Methods', ALLOW_METHODS);
      res.setHeader(
        'Access-Control-Allow-Headers',
        Array.isArray(requestedHeaders)
          ? requestedHeaders.join(', ')
          : requestedHeaders || DEFAULT_ALLOW_HEADERS
      );
      res.status(204).end();
      return;
    }

    next();
  };
}
