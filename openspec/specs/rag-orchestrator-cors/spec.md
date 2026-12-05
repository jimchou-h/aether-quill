# rag-orchestrator-cors Specification

## Purpose

浏览器从任意本地端口直连 rag-orchestrator（3001）时，跨域预检与实际请求 MUST 被正常放行，使写作工作台能读取项目上下文等非 proxy 接口。

## Requirements

### Requirement: 预检请求被放行

rag-orchestrator MUST 对携带 `Origin` 的 `OPTIONS` 预检请求返回成功状态，并携带 `Access-Control-Allow-Origin`、`Access-Control-Allow-Methods` 和 `Access-Control-Allow-Headers` 头。允许来源 MUST 覆盖本地开发使用的任意端口。

#### Scenario: 5900 端口预检上下文接口

- **WHEN** 浏览器从 `http://localhost:5900` 向 `http://localhost:3001/api/projects/:projectId/context` 发起带 `Origin` 与 `Access-Control-Request-Headers` 的 `OPTIONS` 预检
- **THEN** 服务 MUST 返回 2xx 状态并带上允许来源、允许方法与回显的请求头，浏览器预检通过

#### Scenario: 无 Origin 的服务间调用

- **WHEN** API 服务或脚本向 3001 发起不带 `Origin` 的请求
- **THEN** 中间件 MUST 直接透传，不改变原有请求处理与响应

### Requirement: 跨域实际响应可读

rag-orchestrator MUST 在携带 `Origin` 的非预检响应中返回 `Access-Control-Allow-Origin`，使浏览器能读取跨域响应体。

#### Scenario: 5900 端口读取上下文 JSON

- **WHEN** 浏览器从 `http://localhost:5900` 请求 `http://localhost:3001/api/projects/:projectId/context` 并收到业务 JSON 响应
- **THEN** 响应 MUST 带有 `Access-Control-Allow-Origin`，浏览器不再因 CORS 策略拦截该响应
