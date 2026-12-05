## Why

浏览器从 `http://localhost:5900` 请求 `http://localhost:3001/api/projects/1779122988480/context` 时被 CORS 拦截：`Response to preflight request doesn't pass access control check: No 'Access-Control-Allow-Origin' header is present on the requested resource.` 3001 端口是 rag-orchestrator（Express），入口只挂了 `express.json()` 与可观测中间件，没有 CORS 处理；3000 端口的 API 服务（NestJS）已有 `app.enableCors()`。Vite 5173 通过 proxy 访问不触发浏览器 CORS，但任何直连 3001 的页面或预览端口都会失败。

## What Changes

- 在 rag-orchestrator 的 Express 入口增加 CORS 中间件，处理 `OPTIONS` 预检并为跨域响应补写 `Access-Control-Allow-Origin` 及相关头。
- 允许来源默认放行（与 API 服务 `enableCors()` 的现有默认行为一致），使本地任意开发端口可直连；不新增环境变量。

## Impact

- 仅改 `services/rag-orchestrator` 的 HTTP 入口与其自动化测试；不改 OpenAPI 合同、错误码与业务 DTO。
- 不新增环境变量，`.env.example` 与 `环境变量与配置规范-v1.md` 无需同步。

## Non-goals

- 不改 API 服务（3000）的 CORS 行为，也不改 Vite proxy 配置。
- 不引入来源白名单、凭据（credentials）或生产收紧策略；如需限制来源另行立项。

## AQ 绑定

绑定 `AQ-401`（接现有 `AQ-400` 之后的 infra 修复条目），仅用于提交信息合规；需求 SSOT 为本 change，不另立 `.docs/` 需求树。
