# Proposal

## Why

架构评估发现，默认部署的项目访问边界、工作区提交语义和发布门禁存在待修缺口。先守住项目隔离和作者已保存的数据，再处理生成、索引和合同的可靠性，最后沿实际流程迁移模块职责。

## What Changes

- 为项目删除、成员变更、知识库和写作请求补齐项目授权，明确编排器与索引 Worker 的内部调用身份，验证生产认证配置。
- 在 PostgreSQL 模式下按业务范围提交工作区数据。统一章节正式提交入口，覆盖版本冲突、重启读回和提交失败。
- 用真实依赖执行部署冒烟和恢复演练。补齐索引中断恢复和失效数据回收、检索降级、向量与混合检索回归及有运行证据的模型评测。
- 修复新章大纲断流和编辑对话建流前校验。补齐逐段改写 JSON/SSE 合同及生成类型门禁。
- 按写作会话、编排路由、默认 Prompt 和干净检出四个切片迁移项目结构。

## Capabilities

### New Capabilities

- `project-access-boundaries` — 项目操作和内部服务访问的授权。
- `workspace-write-reliability` — 工作区提交、版本保护和持久化读取。
- `release-readiness-and-recovery` — 部署就绪、实际冒烟和备份恢复验证。
- `rag-release-evaluation` — 可复现的索引、检索和模型质量证据。
- `chapter-outline-stream-completion` — 大纲生成的完成、中断和重试结果。

### Modified Capabilities

- `knowledge-index-version-consistency` — 已接受的索引任务可恢复，回收过期索引时保护有效尝试。
- `workbench-evidence-selection` — 区分正常无匹配与检索降级，保留合法标题证据。
- `project-editor-chat` — 无效问题在建立 SSE 之前返回已声明的 JSON 错误。
- `segmented-rewrite-review` — 逐段改写请求、会话状态与 SSE 结果具备可生成、可验证的合同。

## Impact

- 涉及 Web、API、编排器、Worker、PostgreSQL、Redis、Qdrant、OpenAPI、CI 和部署文档。
- 合同先更新授权、就绪、空问题和逐段改写。合法客户端沿用既有 URL、SSE 事件及业务错误语义。面向浏览器的项目请求需要现有用户身份；内部入口需要经验证的服务身份。错误码与新增配置按各切片先对齐合同、配置示例和启动校验。

## Non-goals

整体服务拓扑重建、产品交互改版、模型供应商切换和生产数据迁移属于独立变更。当前方案以已有部署和已归档规格为兼容基线。
