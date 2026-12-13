# harden-writing-platform 验收记录

## 原候选的两轮验收

验收日期 2026-12-13。候选为 `9de2345421a76a84908d687dc9ef4c4392e38f9a`，规格树为 `54530ee9cfb982df09b5dda32d4c34407a1418ea`，任务文件为 `5cec70a82f595f676ba06bcf9c409a258b6486e4`。已核对 27 项任务、54 条显式验收条件和九份规格。候选相对已跑全量门禁的 `a319cd0` 仅更新任务与流程记录，应用源码、构建输入和测试源码相同。

**结论为已完成两轮验收，候选未满足最终通过条件。** 两项行为问题已经复现。两项原 PostgreSQL 回归夹具仍失败，临时接入真实文档服务后对应业务断言均通过。共享构建证据仍待。按作者要求分别登记后续变更。

## 验收轮次和复验

- 第一轮由独立验收者按规格、任务、固定候选及历史运行逐项核对。发现干净克隆的启动文档路径无法让 API 读取根环境文件中的 PostgreSQL 配置。主会话用只含合成配置的隔离容器复验。根环境文件场景返回 `/ready 200`、`postgresql: disabled`。同一值从进程环境传入时，Prisma 尝试连接并报告 P1001。[启动对照](../../../../.worktrees/aq-accept-final-env-fixture/result.jsonl)
- 第二轮由另一位验收者独立检查同章和目录竞争、会话取消与恢复、部署和就绪。发现目录与会话的组合风险。主会话使用稳定 ID 可追踪的合成章节、已有待确认会话和两个正常 HTTP 调用方复验。插章后原章移至第 3 章，正文读取一致，第 3 章恢复返回空。新第 2 章返回原作者的待确认会话。本次观察覆盖恢复读取，正式应用有独立版本检查。[插章与会话复验](../../../../.worktrees/aq-accept-final-directory-session.log)
- PostgreSQL 定向回归的原夹具运行 59 通过、2 失败。两项使正常入口提前退出的原因均为测试替身缺少 `readProjectDocuments`。临时副本接入真实文档服务后，章内竞争和 Prompt 发布、回滚、重启的两项原断言通过。合成数据库名和账号与夹具自检一致。旧事件卡迁移使用只更换目标容器名的隔离副本，1 项通过。[原 PG 日志](../../../../.worktrees/aq-accept-final-pg-isolated.log) · [临时夹具复验](../../../../.worktrees/aq-accept-final-pg-adapted.log) · [旧迁移日志](../../../../.worktrees/aq-accept-final-event-cards.log)
- Chromium 在同源构建下复验 28 项通过，含独立的 4 项目录冲突。PR 用的浏览器配置当前未包含这四项，已补本机实测。Redis 定向回归 8 项通过，涵盖重连和真实 SSE 完成后的缓存提交。[写作浏览器日志](../../../../.worktrees/aq-accept-final-browser.log) · [目录浏览器日志](../../../../.worktrees/aq-accept-final-browser-directory.log) · [Redis 日志](../../../../.worktrees/aq-accept-final-redis.log)
- 本机按生产方式从头构建时，Corepack 下载 pnpm 9.0.0 失败。使用同一候选的产物与缓存的 Linux 依赖重新组装后，真实 Nginx、PostgreSQL、Redis、Qdrant、API、编排器和 Worker 的完整冒烟成功。包括依赖故障、写作会话重启继续、备份恢复及真实召回五项。线上 CI 执行结果仍待核对。[从头构建日志](../../../../.worktrees/aq-accept-final-compose/compose.log) · [本机缓存镜像运行日志](../../../../.worktrees/aq-accept-final-offline-compose/lifecycle.log) · [召回结果](../../../../.worktrees/aq-accept-final-offline-compose/live-retrieval.json)
- 复用全仓 lint、typecheck、test、build 通过的结论。全仓测试 1,858 通过、43 按条件跳过。最终候选复跑 OpenSpec strict 50 项、链接及逐段生成检查。离线 GS-R Recall@10/30 为 100%，MRR@10 为 1.0。两份真实模型报告的哈希一致，这次验收沿用先前获批的 14 次测量。[全仓测试](../../../../.worktrees/aq-433-final-tests.log) · [离线 GS-R](../../../../.worktrees/aq-433-final-gs-r.log)

## 逐项对账

通过表示在列出的本地试验或可复用记录范围内有证据。发布验证、原夹具修复和未覆盖的质量范围分别保留状态。[验收条件](tasks.md) · [开发期证据](workflow.md)

| 任务 | 结果 | 证据摘要 |
| --- | --- | --- |
| 1.1 · AQ-407 | 通过 | 真实 PostgreSQL 与 JSON 删除用例验证角色、失败后可读、重启与重试。 |
| 1.2 · AQ-408 | 通过 | 文档真实入口核对角色、归属、服务身份和尝试回执。部署召回用例再次核对发布版本。 |
| 1.3 · AQ-409 | 通过 | Nginx 同源登录与工作台，viewer 预览、作者生成、SSE 终态和取消均有实际入口证据。 |
| 1.4 · AQ-410 | 通过 | 成员 HTTP 用例核对授权目标、角色、最后所有者限制和幂等。 |
| 1.5 · AQ-411 | 通过 | 生产认证测试核对显式凭据与缺失拒绝。隔离 Compose 的合法登录和服务调用通过。 |
| 2.1 · AQ-412 | 通过 | 真实 PostgreSQL 核对并发创建、设置与所有者、成员提交和故障重试。已有旧档案导入记录。 |
| 2.2 · AQ-413 | 行为补验通过，原用例失败 | 正式正文、历史、重启和草稿冲突通过。原 PG 竞争夹具缺 `readProjectDocuments`，未抵达安全扫描。 |
| 2.3 · AQ-414 | 行为补验通过，原用例失败 | 设置、文风、提交失败与重启通过。原 PG Prompt 生命周期夹具缺 `readProjectDocuments`。 |
| 2.4 · AQ-415 | 通过 | 真实 PostgreSQL 和 JSON 验证人物、关系及过期后处理保护。 |
| 2.5 · AQ-416 | 通过 | 真实 PostgreSQL 核对摘要、结构化任务的重启与租约、人工摘要、正文和历史保护。 |
| 2.6 · AQ-417 | 通过 | 真实 PostgreSQL 与 JSON 的讨论大纲提交、目标冲突、旧草稿只读及回滚用例通过。 |
| 2.7 · AQ-418 | 通过 | 真实 PostgreSQL 四项目录与章节并发用例通过，目录冲突浏览器用例另行复验。 |
| 2.8 · AQ-420 | 通过 | 真实 PostgreSQL 双 API、实时权限、独立提交、同章冲突与恢复通过，复用显式 JSON 迁移和运行中摘要的进程级证据。 |
| 3.1 · AQ-419 | 本地运行通过，发布待证 | 最终候选缓存镜像实测 Nginx、迁移、已鉴权保存和 SSE，以及依赖故障就绪。生产镜像从头构建在 registry 下载阶段受阻。 |
| 3.2 · AQ-421 | 通过 | 最终候选 Compose 从备份在新库恢复。原演练补充权限、正文、历史、检查点、损坏识别和用量例外。 |
| 4.1 · AQ-422 | 通过 | 复用真实依赖日志核对首次派发失败、重启、重投去重和原发布持续可读，最终 Compose 复测正常投递。 |
| 4.2 · AQ-423 | 通过 | 复用真实 Qdrant 回收日志，核对跨页、有效尝试保留、晚到回执和回收重试。 |
| 4.3 · AQ-424 | 通过 | 最终候选同源浏览器核对检索提示，复用真实编排入口的空匹配、依赖降级、标题保留与 trace 证据。 |
| 4.4 · AQ-425 | 本地运行通过，发布待证 | 最终候选真实索引与召回五项通过，离线 GS-R 单独核对。共享 CI 待运行。 |
| 4.5 · AQ-426 | 批准范围内通过 | 14 次合成样章测量完成，共 29,937 Token。评测有情节、人物、引文、差异及用量，保留真实作者长章、盲评和跨窗口缺口。 |
| 5.1 · AQ-427 | 通过 | 最终 Chromium 覆盖缺终帧、保留片段和重试。状态测试核对取消、迟到回执和空终态。 |
| 5.2 · AQ-428 | 通过 | 真实 Nest 入口核对权限先行、JSON 400/404、无锚点指导和 SSE 完成。 |
| 5.3 · AQ-429 | 通过 | 最终候选生成检查通过。真实入口验证空会话、201 回退、动作、HTTP/SSE 冲突和逐段终帧。 |
| 6.1 · AQ-430 | 失败 | 单独的关闭重开、取消、防重和应用均通过。插章后，实际 PostgreSQL 恢复入口把会话返回给占用旧序号的新章。 |
| 6.2 · AQ-431 | 通过 | 编排实际入口核对标题证据、取消、终态和请求追踪与用量，最终部署路径复验。 |
| 6.3 · AQ-432 | 通过 | 默认方案 v1.1.0 与原运行文本哈希相同，项目发布、回退、冻结优先有证据。Linux 组装镜像实际加载模板包。 |
| 6.4 · AQ-433 | 失败 | 链接、干净安装、构建和 strict 50 项通过。根 `.env` 配置的 PostgreSQL 在默认候选启动中被忽略，API 回报 JSON 模式。 |

## 后续变更

- AQ-434 归并已获作者确认的本机恢复做法，并对候选的默认开发启动补验。[本地工作区启动](../2026-12-13-fix-local-api-workspace-startup/proposal.md)
- AQ-435 更新两个 PostgreSQL 回归夹具，保留原行为断言。[PG 夹具修复](../2026-12-13-repair-postgres-acceptance-fixtures/proposal.md)
- AQ-436 修复插章和重排后的逐段会话归属，保护旧草稿。[逐段会话跟随原章](../2026-12-13-keep-segment-review-on-chapter-moves/proposal.md)

原候选的 27 项共享交付方框仍待登记。最终签收应对应合入后重新核验的候选、已通过的发布门禁和作者明确接受的剩余范围。

## 2026-12-13 · 三项修复复验

按作者确认的顺序，在 `codex/harden-writing-platform-followups` 修复 AQ-434、AQ-435、AQ-436。验收候选 `01192584a76a4b1560d46a8d0b51185254040124` 包含三项修复与冒烟夹具、浏览器回归。运行只使用隔离克隆、独立容器、合成工作区和模型模拟服务。

| 修复 | 复验结论 |
| --- | --- |
| AQ-434 · `1a506c4` | 修订真实编译入口的配置加载时序。成功登录并读回已经存在的合成 PostgreSQL 项目，还核对数据库不可达、环境变量优先级、JSON 工作区和未登录 401。4 项通过。 |
| AQ-435 · `1d8c339` | 章节正式应用竞争与 Prompt 的草稿、发布、回滚、重启均执行原断言。隔离 PostgreSQL 与相邻 JSON/HTTP 回归 15 项通过。 |
| AQ-436 · `b8977c9` | 原章目录移动后可恢复改稿，继承旧章号的新章使用自己的会话范围。真实 PostgreSQL 和 JSON 定向回归 39 项通过，涵盖旧草稿、重复正文、项目与作者隔离、旧请求重送、迟到回执及正式应用的原章版本校验。 |

新增的浏览器用例核对稳定章节标识、归属不明的提示与旧稿不被渲染到新章。连同原有目录、改稿与工作台用例，Chromium 29 项通过。[原回归日志](../../../../.worktrees/aq-followup-final/browser.log) · [旧草稿提示日志](../../../../.worktrees/aq-followup-final/browser-legacy-review.log)

全仓 lint、typecheck、test、build、开发链接与逐段 OpenAPI 生成检查通过。独立真实 PostgreSQL 和 Redis 启用后，全仓测试 1,903 通过、0 失败、1 跳过。唯一跳过项是旧事件卡迁移的默认测试，它固定使用现有容器名。沿用原候选的隔离迁移对照。首轮 Windows 全仓测试遇到临时 JSON 文件的清理锁，降低测试并发后全仓重跑通过。严格 OpenSpec 校验 53 项通过。[全仓重跑](../../../../.worktrees/aq-followup-verified/test.log) · [OpenSpec](../../../../.worktrees/aq-followup-final/openspec.log)

真实 PostgreSQL 对照覆盖新库迁移及原启用方式。新增迁移给逐段会话表补充允许为空的章节 ID 和索引。旧会话只有在项目内存在唯一的正文哈希和精确更新时间匹配时绑定。没有唯一匹配时保留草稿并提示核对。旧记录无法提供超出这些字段的历史身份依据。[启动复验](../../../../.worktrees/aq-followup-verified/workspace-startup.log) · [逐段定向复验](../../../../.worktrees/aq-436-regression.log)

发布冒烟使用当前应用产物和缓存的 Linux 依赖，通过 PostgreSQL 会话恢复 9 项、真实 Nginx 登录和就绪检查、API 重启继续写作、PostgreSQL／Redis／Qdrant 中断与恢复、损坏工作区启动检测、独立 PostgreSQL 备份恢复以及真实索引召回五项。备份恢复核对项目、权限、正文、章节历史和逐段会话的内容校验值。标准容器从头构建仍在 Corepack 访问 npm registry 下载 pnpm 9.0.0 时终止，共享 CI 的从头构建待验证。[冒烟结果](../../../../.worktrees/aq-followup-smoke-verified/lifecycle.log) · [真实检索结果](../../../../.worktrees/aq-followup-smoke-verified/live-retrieval.json) · [标准构建日志](../../../../.worktrees/aq-followup-smoke-standard/compose.log)

## 2026-12-13 · 共享 CI 最终复验

作者授权将固定候选提交至公开仓库的草稿 PR 并运行 CI。远端候选 `cd107297c465812d38f456a685d35157759ea98a` 与本地 `e3771f8` 的 Git 文件树均为 `90a65a809501d52cee435038362a49532a6022a9`。GitHub 的四个提交分别对应整包候选及 AQ-434、AQ-435、AQ-436，原始提交历史保留在本地隔离分支。[草稿 PR #102](https://github.com/jimchou-h/aether-quill/pull/102)

- 主 CI 的文档与 OpenSpec、Lint、类型检查、测试、构建和标准发布冒烟均通过。GitHub 通过从零构建补齐本机 npm 下载造成的发布验证缺口。冒烟作业上传了真实检索报告。`Publish` 只对 `main` 执行，草稿 PR 按条件跳过。[CI Pipeline](https://github.com/jimchou-h/aether-quill/actions/runs/49078607158) · [标准冒烟作业](https://github.com/jimchou-h/aether-quill/actions/runs/49078607158/job/150969077393)
- 共享环境的写作 Chromium 回归 51 项通过，包含 AQ-436 的旧草稿归属提示。[Writing browser regression](https://github.com/jimchou-h/aether-quill/actions/runs/49078607145)
- 全仓条件跳过的旧事件卡迁移用例换成无网络的临时 PostgreSQL 单独补跑，1 项通过。测试 SQL 来自固定候选，运行仅调整 PostgreSQL 容器目标。[隔离补验日志](../../../../.worktrees/aq-followup-final/legacy-event-cards-final.log)

按已确认范围，整包技术验收通过。

## 2026-12-13 · 作者签收

作者在看到整包复验结果后确认「验收通过归档，合并后删掉开发分支」。签收对应 PR #102 的应用候选 `cd107297c465812d38f456a685d35157759ea98a`，以及以下已核验的规格快照。原变更的 27 项任务已对账。归档同步已获批的增量需求，关联工单 [#101](https://github.com/jimchou-h/aether-quill/issues/101) 随 PR 合并关闭。

| 变更 | 已验收增量规格的 Git 树 |
| --- | --- |
| `harden-writing-platform` | `54530ee9cfb982df09b5dda32d4c34407a1418ea` |
| `fix-local-api-workspace-startup` | `3a084572e4ea19a2a572796d537b752a1ee7edb5` |
| `repair-postgres-acceptance-fixtures` | `5254bb3062cccce7182553ffc80aa1a8a81c6ec5` |
| `keep-segment-review-on-chapter-moves` | `9e40d6e3a981a6cfb4448881ada41c3704f6fd84` |
