# 章节优化方案 Prompt

`chapter.optimize.plan` 的仓库默认、模板标识与版本收录于 [Prompt 模板包](../packages/prompt-templates/src/templates.ts)。版本 `1.1.0` 收录已经用于生成的文本，包括前章承接和下章过渡说明。API 设置和编排器消费同一份构建产物。编排器在最终采用的文本与该仓库版本一致时，把版本写入生成 trace 的 `task_prompt_repository_version` 字段。

项目可在「设置 → 任务 Prompt」保存草稿、发布并按现有项目版本历史回滚。已发布文本优先于仓库默认。服务端在任务读取旧会话或恢复检查点时沿用该任务保存的 Prompt 或请求快照。临时覆盖、已发布文本和仓库默认的解析顺序由 [编排器任务 Prompt 解析](../services/rag-orchestrator/src/generation/task-prompt-defaults.ts) 定义。项目修订序号与仓库模板版本分别记录。

变更方案模板时，更新模板包的文本、版本和运行时快照断言。用确定性模型回归项目草稿、发布、回滚、冻结快照和前后章衔接，再运行受影响的 RAG 评测。正文提示组装由 [rewrite-prompt-assembly-slim](../openspec/changes/rewrite-prompt-assembly-slim/proposal.md) 跟踪。
