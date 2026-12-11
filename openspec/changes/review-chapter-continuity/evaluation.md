# AQ-405 开发验收

## 交付范围

默认连续的分段直接改写兼容原请求。选择逐段确认时，作者核对原句与人物状态后再继续。草稿可跨日恢复，完整确认后才应用。章末人物状态位于摘要旁。项目设置的 Token 总量可打开用量明细，涵盖分段、批量摘要、新章及按场成稿。本章同一有效输入的梳理结果在 Redis 写入后可复用一小时，命中和供应商输入缓存分别统计。

## 两轮对抗性验收

| 轮次 | 冻结代码 | 发现与复验 |
| --- | --- | --- |
| 第一轮 Terra | `b03d09b` | 下一段生成失败可能丢失已确认的手改内容；转场段补充状态缺少时间线；旧项目或旧页的返回可能覆盖当前明细。三个场景均补上修复和测试。 |
| 第二轮 Terra | `b15c9a9` | 独立复查第一轮修复并运行实际 PostgreSQL、Redis 与模拟供应商回归。故障注入复现正文已写入后人物同步失败、界面仍认为未应用。修复后按持久结果确认应用，后处理失败提供单独提示。 |

转场选择使用服务端给出的实际时间线和锚点。作者确认的正文与纠偏随会话版本持久化，失败、取消和重启保留检查点。项目统计与明细只呈现当前项目、当前选定范围的响应。

## 执行票与验收用例

| 任务 | 对应回归 |
| --- | --- |
| #83 执行方式 | `chapter-segment-review.test.ts` 和 `chapter-segment-review.spec.ts` 覆盖原分段路径、首段停住及确认后发出下一次调用。 |
| #84 衔接状态 | `chapter-segment-review.test.ts` 和 `chapter-segment-review-timeline.spec.ts` 覆盖纠正持有人、原句证据、继续时注入、重写和转场时间线。 |
| #85 持久化与应用 | `chapter-segment-review.pg.test.ts`、`chapter-segment-review-real-api.spec.ts` 和 `chapter-segment-review-resume.spec.ts` 覆盖恢复、幂等、取消、并发保护及显式应用。 |
| #86 章末人物状态 | `chapter-persona-states.spec.ts` 覆盖历史来源、目标章部分失败、切章和保留摘要草稿。 |
| #87 项目用量 | `author-operation-usage.test.ts`、`project-token-usage.spec.ts` 和 `project-token-usage-race.spec.ts` 覆盖持久回执、历史量、分页、迟到和失败重试。 |
| #88 新章用量 | `next-chapter-discussion.real-entry.test.ts` 和 `workbench-writing-session.spec.ts` 覆盖从大纲、正文到实际触发的后处理操作归属。 |
| #89 按场成稿用量 | `chapter-scene-usage.test.ts` 和 `chapter-scene-usage.spec.ts` 覆盖生成、检查和局部修复，验证下次成稿使用新的操作 ID。 |
| #90 Redis 复用 | `plot-context-cache.test.ts` 和 `plot-context-http.test.ts` 覆盖过期、原文锚点、终态、断连及零次梳理供应商调用。 |

## 兼容性与验收证据

- 第二轮候选的 lint、类型检查、构建、OpenSpec 严格校验、1,751 项自动化测试、32 项 Chromium PR 回归均通过。真实 PostgreSQL 与 Redis 回归已启用。
- 真实双 API 浏览器测试通过，覆盖刷新与跨实例恢复、继续期间取消、丢弃迟到响应及原章版本冲突。
- 应用结果补丁由第二轮 Terra 独立增量复验，13 项通过。修复后 API 全包 lint、类型检查、构建和 1,001 项测试通过。Web lint、类型检查、构建、相关 Chromium 8 项及真实双 API 流程再次通过。
- 离线 GS-R 达标。Recall@30 为 100%，MRR@10 为 1.0。
- OpenAPI 引用分辨对照 `dd4c9df` 无新增错误。直接生成 SDK 仍会遇到基线原有的公共引用问题。

## 运行边界

- 文件存储模式按单 API 进程使用。需要多个 API 实例时使用 PostgreSQL。
- 服务异常退出且有无法确认结束的模型请求时，会话保留已确认稿。界面允许取消；只有已确知结束的失败才可恢复检查点，避免再次发出尚未结束的请求。
- 用量日志适用于单编排器的可写持久卷。写盘持续失败且进程在恢复写入前立即异常退出时，期间的用量可能缺失。
- Redis 不可用时走原梳理路径。会话恢复使用已持久化草稿和梳理结果。

详见[任务与执行票](tasks.md)。
