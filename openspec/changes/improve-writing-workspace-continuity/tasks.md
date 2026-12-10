# Tasks

## 1. 浏览器回归与短路径修复

- [ ] 1.1 接入 PR 浏览器回归（GitHub Actions、Playwright、模拟接口）。用托管 Vite 在无凭据环境跑下一章讨论采纳和人物衔接；补齐采纳成功后的章号、大纲断言，验证断言失败时作业失败并保留截图与 trace。
- [ ] 1.2 限制「检索预览」「前文上下文提示」的高度并实现内容区滚动（Web、Playwright）。用短视口和模拟长内容验证末项可达、背景滚动位置稳定、标题及关闭和确认操作可用。
- [ ] 1.3 按真实章号跳章（Web、组件或浏览器回归）。用目录 `[1, 3, 119]` 验证 Enter 跳到 119，点击跳转到 2、空输入和小数时停在当前章并反馈，目录搜索不改变实际章号范围。

## 2. 工作台连续写作与章节草稿

- [ ] 2.1 保留生成参数并恢复已确认大纲的生成任务（Web 状态、模拟接口、Playwright）。验证工作台 → 知识库 → 工作台完整恢复表单，后续正文请求使用已提交参数，并覆盖项目、账号隔离和取消推荐项。
- [ ] 2.2 成功生成后在工作台直接编辑并保存正文（Web、写入请求断言、流式回归；依赖 2.1）。用有差异的流式输出和最终正文验证编辑初值为成功终态，再核对保存请求逐字采用改稿、离开再返回仍保留、失败后可重试，以及迟到流事件不会覆盖改稿。
- [ ] 2.3 章节页暂存、恢复和安全提交手改草稿（Web、IndexedDB、OpenAPI、API 与浏览器回归）。验证切章、刷新、保存失败后可恢复或丢弃；双标签页并发保存时校验基准并保留两份文本，正文保存成功后清理对应草稿，后台摘要更新不误报版本冲突。

## Issue mapping

- 1.1 — [#67](https://github.com/jimchou-h/aether-quill/issues/67)
- 1.2 — [#68](https://github.com/jimchou-h/aether-quill/issues/68)
- 1.3 — [#69](https://github.com/jimchou-h/aether-quill/issues/69)
- 2.1 — [#70](https://github.com/jimchou-h/aether-quill/issues/70)
- 2.2 — [#71](https://github.com/jimchou-h/aether-quill/issues/71)，依赖 [#70](https://github.com/jimchou-h/aether-quill/issues/70)
- 2.3 — [#72](https://github.com/jimchou-h/aether-quill/issues/72)

## Workflow follow-up

- 开发使用 6.1 Terra 子代理，共用文件的任务分批落地。
- 实现后由独立的 6.1 Terra 子代理进行最多三轮对抗性验收。第一轮覆盖真实浏览器交互、章节并发写入和 PR 检查结果；后续轮次复验修复及受影响路径。
