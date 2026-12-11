## 方案

在 `services/rag-orchestrator/src/main.ts` 的 Express app 创建处，在 `express.json()` 之前挂载一个轻量 CORS 中间件：

- 读 `Origin` 请求头；无 `Origin` 的请求直接透传，不改变同源/服务间调用。
- `OPTIONS` 预检：`Access-Control-Allow-Origin: *`、`Access-Control-Allow-Methods: GET,POST,OPTIONS`、回显 `Access-Control-Request-Headers`（缺省 `Content-Type, Authorization`），返回 204。
- 非预检请求：补写 `Access-Control-Allow-Origin: *` 后 `next()`。

## 取舍

- 不新增 `cors` npm 依赖：仓库 lockfile 无该包，手写十余行中间件即可覆盖当前需求，避免依赖治理与 lockfile 改动。
- 与 API 服务 `app.enableCors()` 的默认行为对齐（默认放行来源），避免两个服务 CORS 策略不一致。
- 不启用 `Access-Control-Allow-Credentials`：前端请求用 `Authorization` 头传 JWT，不依赖 cookie 凭据。

## 测试缝

将中间件实现放在可单独导入的模块（如 `src/cors.ts`），用 `node:test` 直接覆盖：预检返回 204 与正确头、普通请求补写头、无 Origin 透传、自定义请求头回显。测试文件置于 `src/` 下，由既有 `run-tests.mjs` 收集。
