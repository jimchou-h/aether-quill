> 2026-11-15 归档前验证：1.1/1.2 勾选不实——仓库仅落了 1.3 的 assembler 标签改名（commit d381b66），prompt 瘦身本体与测试均未实现，已取消勾选退回队列。

## 1. Prompt text + user builders

- [ ] 1.1 Slim `CHAPTER_OPTIMIZE_DRAFT` / `DIRECT_DRAFT` system prompts (api + prompt-templates + orchestrator defaults)
- [ ] 1.2 Rewrite `buildDraftUserPrompt` / `buildDirectDraftUserPrompt` with trailing `【输出要求】`
- [x] 1.3 Rename assembler labels（d381b66 已落，含 frozen 测试）
- [ ] 1.4 Sync 残留旧标签：api `chapter-optimize.util.ts`、orchestrator `task-prompt-defaults.ts`、`prompt-templates/templates.ts` 中仍引用【叙事上下文】/【用户需求】的默认文本与注释

## 2. Verification

- [ ] 2.1 Update unit tests for prompts/assembler（1.1/1.2 新行为：尾部【输出要求】、优先级链、去重；assembler 标签测试已随 1.3 落地）
- [x] 2.2 Run api + rag-orchestrator related tests / typecheck
