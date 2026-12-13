# Proposal

## Why

新检出按入门文档只在根目录或 API 目录的环境文件配置 PostgreSQL 时，API 默认启动可能选择空的 JSON 工作区。作者会在登录后看不到原有项目。

## What Changes

- 让 API 在创建 Nest 模块及读取数据库和认证配置之前装载已有的本地环境文件。
- 用隔离启动用例核验指定 PostgreSQL 时的工作区选择、连接故障及未登录项目请求。

## Capabilities

### New Capabilities

- `local-api-workspace-startup` 支持根据开发配置选择已存在的工作区。

### Modified Capabilities

## Impact

涉及 API 启动、配置装载、鉴权回归及入门文档。项目列表继续使用现有接口和 JSON 错误合同。

## Non-goals

项目迁移、章节写入、数据库重置和生产拓扑调整留在各自的变更范围。
