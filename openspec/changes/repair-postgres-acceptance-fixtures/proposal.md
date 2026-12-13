# Proposal

## Why

固定候选的两项隔离 PostgreSQL 回归使用早期文档服务替身，真实入口读取项目文档时提前抛错。临时改用真实文档服务后才能检查章节竞争和 Prompt 生命周期的原断言。

## What Changes

- 更新两项隔离 PostgreSQL 夹具，使其通过正常的项目文档读取入口。
- 保留同章竞争、项目 Prompt 草稿、发布、回滚和重启的原断言，并在候选上复验。

## Capabilities

### New Capabilities

### Modified Capabilities

- `workspace-write-reliability` 增补真实 PostgreSQL 持久化回归的验收要求。

## Impact

涉及章节提交及项目设置的 HTTP 测试夹具、隔离 PostgreSQL 测试和验收记录。

## Non-goals

生产行为、公开 HTTP 路径、OpenAPI 模型与数据库结构沿用原约定。
