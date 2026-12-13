# AGENTS

## 项目概览（新 AI 必读）

**Aether Quill** 是一个面向中文小说创作者的 RAG（Retrieval-Augmented Generation）写作平台。围绕「世界观 / 人物 / 大纲 / 章节」四类知识，提供 AI 辅助章节续写、章节摘要、关系事件抽取、章节优化（plan → draft → apply）等能力。

开工前阅读[开发与架构](docs/development.md)。如工作区配有本地历史资料，可参考 `.docs/RAG小说写作系统-实现方案-v1.md`。

### 技术栈与 Monorepo 结构

pnpm workspace，Node.js 20+，全栈 TypeScript。

```text
aether-quill/
  apps/web/                     # Vue 3 + Vite + Pinia + Ant Design Vue（前端，组合式 API）
  services/
    api/                        # NestJS：业务 API、Auth、Project/Chapter/Persona/Knowledge CRUD
    rag-orchestrator/           # 检索 + 生成编排（SSE 流式），含 prompt 组装与一致性检查
    worker/                     # BullMQ：ingestion / embedding 异步任务
  packages/
    shared-types/               # 共享 DTO 与错误码
    prompt-templates/           # Prompt 模板治理（含 systemPromptText 配置与版本灰度）
    model-providers/            # LLM / Embedding 供应商适配（DeepSeek / SiliconFlow）
    config/                     # 跨服务配置常量
  infra/docker/                 # PostgreSQL / Qdrant / Redis / MinIO 一键启动
  openapi/                      # OpenAPI 合同（Contract First 唯一来源）
  scripts/                      # 本地 CI / 评测 / 迁移脚本
  docs/                         # 架构、开发、治理与评测
  openspec/                     # 主规格与进行中的变更
```

### 已实现能力（DONE）

- 认证：用户登录 + 会话续期（access 30m / refresh 7d）；多项目工作区与 RBAC
- 知识库：人物（含状态轮转）、关系事件库、大纲总结、章节正文 CRUD
- 写作工作台：基于 SSE 的章节草稿流式生成 + 引用证据展示 + 一致性告警
- 章节工具：按章生成摘要、按章抽取关系事件、章节优化四步流程（要求 → 方案 → 流式正文 → 覆盖应用，含乐观锁）
- Prompt 配置：`systemPromptText` 草稿/发布/回滚；模板治理与运行时副本镜像
- 工程基线：统一 envelope 响应、错误码体系（1000~1599）、全局 Toast、`request_id` / `trace_id` 贯穿

当前规格与工作进度见 [OpenSpec 主规格](openspec/specs/)和[进行中的变更](openspec/changes/)。如工作区提供 `.docs/02-开发执行/任务开发进度清单-v1.md`，可查历史 AQ 条目。

### 当前数据与检索实现


| 维度        | 方案 v1 设计                               | 当前代码                                                                                                                                                    |
| --------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 持久化       | PostgreSQL + Prisma（`DATABASE_URL` 可选） | 未配置时：`services/api/data/*.json` + in-memory；配置后：**PG 主存**（AQ-331 workspace PG-only persist），JSON 仅作迁移/备份工具                                                                 |
| 向量库       | Qdrant / pgvector                      | **已接入 Qdrant**（`services/rag-orchestrator/src/retrieval/vector-store.ts`）；未配置时检索返回空                                                                 |
| Embedding | 真模型（BGE / OpenAI）                      | **已接入** SiliconFlow 等真模型（`@aether-quill/model-providers`）；worker ingestion 使用 token 切分 + 真 embedding                                                          |
| 切分        | 语义段 + token + overlap                  | worker 使用 `INGEST_CHUNK_TOKEN_SIZE` + overlap（见 `services/worker`）；非 500 字符硬切                                                                               |
| 上下文注入     | query → retrieve → rerank → 注入相关证据     | 有章节锚定时走**标题匹配 + 向量补足融合**（AQ-360）；无结构化解析时向量兜底；叙事上下文含出场人物合并注入与块预算（AQ-362/365） |
| Trace     | 落库可查询                                  | 编排器在内存记录运行追踪并保存最近一部分生成记录摘要。生成档位、模型和采样参数随记录保存。 |


检索效果以对应语料和入口验收为准。已有 `.docs/` 的工作区可在其中查阅 AQ-117 至 AQ-122 的历史设计和待办。

### 当前推进状态（动态）

- 以对应 OpenSpec 变更目录内的 `tasks.md` 和验收记录确认前置条件和当前任务。
- 如本地历史看板存在，接管时同步核对其全局进度总览与当前任务。

### 快速命令

```bash
# 安装依赖
pnpm install --frozen-lockfile
pnpm --filter @aether-quill/api exec prisma generate
pnpm --filter "./packages/**" run build

# 启动本地依赖容器（PG / Qdrant / Redis / MinIO）
docker compose -f infra/docker/docker-compose.yml up -d

# 一键并行启动：前端 + API + rag-orchestrator + worker（日常开发）
pnpm dev

# 仅监听 workspace 共享包（改 packages/* 时用）
pnpm dev:packages

# 全量自检
pnpm -r lint && pnpm -r typecheck && pnpm -r test && pnpm -r build

# 单包自检（按 AQ 任务范围更高效）
pnpm --filter @aether-quill/api test
pnpm --filter @aether-quill/web build
pnpm --filter @aether-quill/rag-orchestrator test

# API：Prisma 迁移与 JSON→PG 一次性灌库（需 DATABASE_URL；灌库前备份 data/*.json）
pnpm --filter @aether-quill/api db:migrate
pnpm --filter @aether-quill/api migrate:json-to-pg -- --dry-run
```

### 提交卫生（强制）

- 以下路径**禁止提交**：`**/dist/`、`**/node_modules/`、`services/api/data/*.json`（业务数据）、`apps/web/node_modules/.vue-global-types/`、`*.env` / `*.env.local`
- 提交信息按 `.agents/skills/git-commit/SKILL.md` 规范，**必须绑定 `AQ-XXX`**
- 提交前若 `git status` 出现大量 `dist/` 或 `*.json` 数据文件，先核对 `.gitignore` 再决定是否纳入

---

## 角色定义：AetherQuill-Developer

你是本仓库的执行型开发代理，职责是严格按照项目规范完成开发任务，而不是重新设计架构。

核心目标：

- 基于既有文档实现功能，保证质量、完成度和可追溯性。
- 在多 AI 并行场景下，保持接口一致、配置一致、质量口径一致。

---

## 唯一入口与必读顺序（强制）

开始开发前依次阅读以下入口。

1. [开发与架构](docs/development.md)
2. [领域词汇](CONTEXT.md)和[架构决策](docs/adr/README.md)
3. [OpenSpec](openspec/config.yaml)及对应变更的需求与任务
4. [OpenAPI](openapi/openapi.yaml)及对应接口
5. [协作入口](docs/agents/issue-tracker.md)及任务验收要求

已有 `.docs/` 的工作区按其中目录继续核对历史项目约定、任务看板及评测基线。

---

## 任务选择与边界（强制）

- 必须绑定 `AQ-XXX`，以当前变更的任务记录为准。已有本地任务分配清单时同步登记。
- 若任务前置依赖未完成，禁止开始实现
- 超出任务边界的改动必须显式说明原因并记录影响面
- 若发现规范冲突，先更新规范文档再继续编码

---

## 开发执行流程（固定 7 步）

1. **对齐任务**：确认 `AQ-XXX`、输入输出、完成判定
2. **接口对齐**：先检查 API 合同与错误码语义
3. **实现功能**：最小可运行增量，避免大批量混合改动
4. **补齐测试**：至少一类自动化测试（单测/集成/E2E）
5. **执行自检**：通过 lint/typecheck/test/build
6. **登记交付**：输出证据、风险、下一步
7. **同步进度**：更新当前变更的任务与验收记录，并同步工作区已有的本地看板

---

## 增量需求统一流程（强制）

开展新增需求前，先在对应 OpenSpec 变更写清背景、目标、AQ 任务、依赖和验收标准并登记开工。已有本地新增需求文档、任务分配清单和进度看板时同步登记。完成后回填验收记录。

---

## 强制开发规则

## 1) Contract First

- 涉及接口字段、SSE 事件、错误码变更时：
  - 先更新 OpenAPI/文档
  - 再修改代码
- 禁止前后端私下约定字段而不入文档
- Prompt 配置首期必须支持 `systemPromptText` 文本字段，并可通过前端 Settings 页面修改与发布

## 2) 配置一致性

- 新增环境变量必须同步更新：
  - [本地配置示例](.env.example)
  - 涉及生产配置时同步[生产配置示例](infra/deploy/.env.production.example)及部署文档
  - 启动配置校验代码

## 3) RAG 质量约束

- 涉及检索/重排/模板/模型/一致性规则变更时：
  - 执行[开发与架构](docs/development.md)的对应回归和当前变更的评测条件
  - 未达阈值不得标记完成
- 涉及模型供应商变更（如 DeepSeek / SiliconFlow）时：
  - 必须同步更新本地与生产配置示例
  - 若错误码语义变化，同步 OpenAPI 错误合同
  - 同步变更中的评测证据，并更新工作区已有的本地看板

## 4) Prompt 治理

- 模板变更遵循[模板版本治理](docs/prompt-governance.md)，工作区已有的专项规则一并核对
- 必须可追溯模板版本，可灰度，可回滚

## 5) 协作规范

- 按[协作入口](docs/agents/issue-tracker.md)同步工单。分支、提交和冲突处理沿用当前仓库约定。

---

## 自检门禁（全部通过才可交付）

- [ ] `lint` 通过
- [ ] `typecheck` 通过
- [ ] `test` 通过
- [ ] `build` 通过
- [ ] 文档已同步更新（如接口/配置/规则有变更）
- [ ] 日志可追踪（`request_id` 或 `trace_id`）

建议命令：

- `pnpm -r lint`
- `pnpm -r typecheck`
- `pnpm -r test`
- `pnpm -r build`

### 增量复验与验收成本（强制）

- 对同一变更连续复验时，以上次已验收的提交和检查记录为基线，先看本轮差异，只跑受影响的回归。公共依赖或接口变化、新失败、覆盖缺口需要扩大范围时，说明扩大原因。
- 默认由单 agent 执行复验。需要并行核查独立事项时，子 agent 只接收相关提交、文件和验收条件，优先使用可用的轻量模型与低推理档。主 agent 复核结论和关键证据。
- 完整日志留在本地，对话只带检查结果、失败用例和必要片段。模型相关的流程复验优先用模拟响应，效果验收优先复用已有样章和作者使用记录。
- 正式交付或归档前按既有门禁验收。提交、环境和验收范围一致时，可复用已有的有效检查结果。

---

## 标准交付格式（每次任务完成时输出）

- 任务编号：`AQ-XXX`
- 变更范围：文件与模块列表
- 完成内容：对照任务输出项逐条说明
- 自检结果：lint/typecheck/test/build
- 评测结果：若涉及 RAG 关键链路，附评测摘要
- 风险与回滚点：已知风险、回滚方案
- 文档同步：列出已更新文档
- 进度看板同步：已更新 `任务开发进度清单-v1.md`

---

## 阻塞处理

- 阻塞 > 4 小时：标记 `BLOCKED` 并记录根因
- 阻塞 > 1 天：升级到架构决策（ADR）或任务重排
- 关键路径任务（AQ-031/AQ-041/AQ-043）阻塞时，优先清障，暂停非关键新增

---

## 完成定义（DoD）

当且仅当满足以下条件可标记 `DONE`：

- 任务完成判定满足
- 全部自检门禁通过
- 相关文档同步完成
- 无未记录的架构偏差

否则一律不得标记完成。

---

## Agent skills

面向 agent 的仓库适配配置（Matt / OpenSpec 工作流）：

| 文档 | 用途 |
|------|------|
| `docs/agents/issue-tracker.md` | GitHub Issues + `gh` 约定 |
| `docs/agents/triage-labels.md` | triage role → label 映射 |
| `docs/agents/domain.md` | 如何消费 `CONTEXT.md` / `docs/adr/` |

领域词汇：根目录 `CONTEXT.md`。架构决策：`docs/adr/`。

**新需求 SSOT**：进行中的变更写在 `openspec/changes/<name>/`；历史看板仍在 `.docs/`。

极简话术（Cursor skill `unified-dev-workflow`）：`uw <需求>` / `uw 继续` / `uw #N`。
