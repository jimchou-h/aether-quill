# 开发与架构

从本页开始了解模块归属和运行约定。随后阅读 [领域词汇](../CONTEXT.md)、[架构决策](adr/README.md)、[OpenSpec 配置](../openspec/config.yaml)、[OpenAPI 合同](../openapi/openapi.yaml)和[协作入口](agents/issue-tracker.md)。现有功能规格位于 [OpenSpec 主规格](../openspec/specs/)，进行中的工作位于 [OpenSpec 变更](../openspec/changes/)。

## 模块归属

| 模块                                    | 职责                                                                                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| [Web](../apps/web/)                     | Vue、Vite、Pinia。负责写作工作台、章节草稿状态、SSE 消费与设置。开发代理与默认生产部署均经业务 API 处理浏览器请求。 |
| [业务 API](../services/api/)            | NestJS。负责用户与项目权限、工作区持久化、章节提交和历史、逐段会话恢复、写作入口的服务端上下文和流转发。            |
| [编排器](../services/rag-orchestrator/) | Express。根据 API 同步的项目资料组装叙事上下文，进行检索、重排、生成、一致性检查及追踪。                            |
| [Worker](../services/worker/)           | BullMQ。按已授权的索引尝试读取文档、切分、生成向量、回报索引状态，清理过期文档向量。                                |
| [共享包](../packages/)                  | DTO、配置、模型提供方和 Prompt 模板。公共路径及 SSE 载荷先在 OpenAPI 声明。                                         |

浏览器将登录后的请求发给 API。API 根据项目成员角色和请求身份读取已提交资料，使用内部凭据调用编排器。编排器通过标题匹配、Qdrant 或两者互补选取上下文，再启动模型。文档索引由 Worker 异步处理，检索只消费授权项目的已发布版本。

`DATABASE_URL` 启用 PostgreSQL 主存。开发期可使用 `services/api/data/` 的 JSON 数据。迁移或恢复前按[生产部署与数据恢复指南](../infra/deploy/README.md)备份。Qdrant 保存可重建的向量索引，Redis 用于队列和可选缓存。对权限、正式正文、历史和检查点的恢复验收独立于模型 Token 用量。

## 从干净克隆开始

Node.js 20+ 和 pnpm 9 可构建应用。OpenSpec CLI 2.2.0 需要 Node.js 22.20 或更新版本。可直接使用 Node.js 22.20+ 完成全部步骤。

```bash
pnpm install --frozen-lockfile
pnpm --filter @aether-quill/api exec prisma generate
pnpm --filter "./packages/**" run build
```

[本地环境示例](../.env.example)记录凭据分工、开发 URL 和数据库连接。需要启动本地完整应用时，复制它、填入开发配置，运行 [基础设施 Compose](../infra/docker/docker-compose.yml) 和 `pnpm dev`。使用 PostgreSQL 的开发实例先对其执行 `pnpm --filter @aether-quill/api db:migrate`。仅检查编译和大部分自动化用例时可以省略真实凭据和数据库。需要真实 PG、浏览器或部署的用例使用单独的合成数据。

生产入口、健康检查、内部密钥、升级和恢复步骤见[生产部署指南](../infra/deploy/README.md)。生产必需凭据缺失会影响就绪或启动。日志中用 `request_id` 或 `trace_id` 核对请求和生成结果。

## 合同与质量检查

```bash
pnpm check:development-links
pnpm check:segment-review
pnpm dlx @fission-ai/openspec@2.2.0 validate --all --strict
pnpm -r lint
pnpm -r typecheck
pnpm -r test
pnpm -r build
```

逐段改稿用 `pnpm generate:segment-review` 从 [OpenAPI 切片](../openapi/slices/segment-review.yaml)生成 Web 类型。切片引用主合同两条路径所用的操作和 schema，CI 校验生成文件。改动检索、模板、模型、一致性或评测时，执行相关离线回归和[写作评测](rag-evaluation/harden-writing-platform-live.md)中的对应验收。方案 Prompt 的源和版本见[模板治理](prompt-governance.md)。

开发者先确认 AQ 编号、对应规格、依赖和验收，再调整合同与实现。在变更目录保留实现和验收记录。版本库之外的 `.docs/` 若随工作区提供，可查阅历史架构笔记和工作看板。
