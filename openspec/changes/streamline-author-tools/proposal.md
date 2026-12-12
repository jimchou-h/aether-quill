# Proposal

项目任务 `AQ-406`。

## Why

作者在草稿预览里看到两个作用相同的中断按钮，维护人物时要去知识库重新选人物，查本书设置时还会遇到模型调试参数。本次从这些已有操作入手，让作者更容易找到下一步，同时保留已有项目、稿件和创作方式。

## What Changes

- 工作台正文生成保留一个随时可达的中断入口；在现有章节改稿入口旁说明直接改写、方案改写、自动循环和按场成稿各自适用的情况。
- 从已保存的人物打开关联角色卡或预填新卡，沿用知识库编辑器与保存流程。
- 按文档索引状态放置重试或重建入口，集中展示分块诊断。版本历史继续直接可达，沿用前 200 字预览。
- 将本书高级参数与提示词管理收进可展开区域；清理已由现行禁用词编辑界面代替的未引用组件。

## Non-goals

- 参数跨页保留、正文就地编辑、草稿恢复、预览滚动与跳章由 [AQ-402](../improve-writing-workspace-continuity/tasks.md) 交付。按场创编和智能精修按各自 change 推进。
- 选材沿用 AQ-404 已交付行为，本次保留原入口和交互。[AQ-404 归档验收](../archive/2026-12-11-improve-author-workflow-reliability/evaluation.md#aq-404-收尾复验)
- 数据迁移、模型与 Prompt 内容调整、关系事件和其他产品能力退役均在范围外。

## Capabilities

### New Capabilities

- `knowledge-index-diagnostics` — 作者按索引状态重试、手动重建和查看分块。
- `project-settings-navigation` — 作者访问日常及高级设置并继续编辑。

### Modified Capabilities

- `chapter-ai-activity-visibility` — 明确工作台正文流的中断入口与中断结果。
- `chapter-ai-surface` — 在原入口解释整章改稿与局部改稿的用途。
- `persona-card-link-display` — 从人物直接打开已关联或待创建的静态角色卡。

## Impact

涉及 Web 工作台、章节、人物、知识库、设置和对应测试。复用已有 OpenAPI、权限校验、错误码、索引作业与保存请求。实施时逐项比较现有请求和作者可见结果。本次没有数据库、存储格式、SSE 或生成算法变更。
