# Tasks

项目任务编号 `AQ-404`，执行票对应 GitHub #75–#81。

## 1. 取材与索引可靠性

- [ ] 1.1 让工作台确认的选材约束本次大纲和正文（Web、OpenAPI、业务 API、编排器）。Playwright 核对确认与取消，模拟模型捕获并核对只选一项、两路排除与去重、缺省与空选、预算与不可用；固定样例验证统一备用查询、向量独有补足及超时保留标题，运行 GS-R。依据 [选材规格](specs/workbench-evidence-selection/spec.md)。
- [ ] 1.2 让文档详情与检索共同读取新版本索引（OpenAPI、API、队列、Worker、Qdrant、编排器）。模拟 V2 先于 V1 发布和迟到的成功、失败及清理，覆盖同版本双重建、旧数据、删除和有效重试。先用真实 Qdrant 最小夹具证明版本过滤与发布边界，再走端到端红绿验证。依据 [索引规格](specs/knowledge-index-version-consistency/spec.md)。

## 2. 章节连续编辑与前文查找

- [ ] 2.1 服务端确认保存后就地更新章节并继续写（Web、after-save API/SSE、派生写回）。基于已验收的 AQ-402 保存路径，用浏览器夹具验证慢或失败的后处理、明确拒绝、同步切章、成功无整库请求和真实冲突保稿；服务端测试放行同版、拦住旧版写回。依据 [保存规格](specs/chapter-save-continuation/spec.md)。
- [ ] 2.2 UI 可对比、复制和恢复已保存的章节历史（Web、OpenAPI、API、PG 和 JSON）。以旧章分别通过保存、接受稿件与应用改写产生历史，复制昨日结尾、恢复整版、并发冲突保稿；用存储夹具证明重启、重编号及删除重建身份隔离、失败无半成品。依据 [历史规格](specs/chapter-saved-version-history/spec.md)。
- [ ] 2.3 从「未收线」摘要找到来源章并选入讨论（Web 选章、摘要解析、章节定位和讨论请求）。用第 12、18、41 章样例跑浏览器回归，核对搜索不改勾选、不执行生成，只选第 18 章后实际参考范围正确；覆盖过期与无命中。依据 [讨论增量规格](specs/next-chapter-discussion/spec.md)。

## 3. 模型用量与批量摘要

- [ ] 3.1 在分段改写和批量摘要的现有诊断路径查看单次操作的文本模型用量（OpenAPI、业务 API、供应商适配、编排器及诊断呈现）。验证分段重试、重复帧、零值与缺报、批量无调用及刷新后按原操作补查，并检查用量覆盖率、项目隔离和查询无额外模型调用。依据 [用量规格](specs/author-operation-token-usage/spec.md)。
- [ ] 3.2 运行批量摘要时仅生成缺失或失效的自动摘要（API 任务、PG/JSON、OpenAPI 与结果展示）。记录真实调用次数，覆盖有效结果二次零调用、只改一章、人工保护、旧记录、竞态写回和派生失败独立重试。依据 [复用规格](specs/batch-chapter-summary-reuse/spec.md)。

## Sequencing

优先开发取材和索引票。1.1 与 1.2 可以分别验收，合入前联跑固定检索样例。2.1 接在 AQ-402 的保存冲突保护之后，2.2 与 2.1 合入时共同检查正文写入及恢复后的派生状态。2.3 基于已有讨论选章。3.1、3.2 可独立验收，合入后核对复用批次的零调用回执。匿名预检及所需补测见 [设计](design.md)。

## Issue mapping

| 任务 | GitHub issue | 开工依赖 |
| --- | --- | --- |
| 1.1 | [#75](https://github.com/jimchou-h/aether-quill/issues/75) | 无 |
| 1.2 | [#76](https://github.com/jimchou-h/aether-quill/issues/76) | Qdrant 匿名过滤预检已通过，应用发布与并发回归随票实施 |
| 2.1 | [#77](https://github.com/jimchou-h/aether-quill/issues/77) | 基于含 [#72](https://github.com/jimchou-h/aether-quill/issues/72) 的 AQ-402 已验收提交，合并时复验两张票 |
| 2.2 | [#78](https://github.com/jimchou-h/aether-quill/issues/78) | PG 与文件提交机制预检通过，应用存储边界随票验证 |
| 2.3 | [#79](https://github.com/jimchou-h/aether-quill/issues/79) | 基于现有讨论选章入口 |
| 3.1 | [#80](https://github.com/jimchou-h/aether-quill/issues/80) | 无 |
| 3.2 | [#81](https://github.com/jimchou-h/aether-quill/issues/81) | 无 |
