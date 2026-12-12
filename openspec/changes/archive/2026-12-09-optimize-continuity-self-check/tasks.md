## 1. Contract & prompts

- [x] 1.1 Add OpenAPI path/schema for `POST /api/projects/{id}/knowledge/chapters/{chapterNo}/optimize/continuity-review` (request: planText, draftText; response: hasMaterialGaps, reviewText, items)
- [x] 1.2 Register warehouse task default `chapter.optimize.continuity-review` in prompt-templates + api util + orchestrator task-prompt-defaults
- [x] 1.3 Add unit tests for review result parsing (CLOSED / GAPS + items)

## 2. API continuity review

- [x] 2.1 Implement `ProjectsService` continuity-review call (utility profile, inject plan + draft, no chapter rewrite)
- [x] 2.2 Wire controller endpoint; sync shared-types as needed
- [x] 2.3 Add service/util tests for gap detection payload shaping used by refine

## 3. Web from-plan self-check flow

- [x] 3.1 After from-plan draft success in `ChapterOptimizeDialog`, auto-run continuity-review; show stage copy（自检中）
- [x] 3.2 If gaps: preserve the first draft and show the gaps. Run at most one refinement with `reviewGaps` after the author clicks, as required by AQ-388.
- [x] 3.3 Show the review result and retain the candidate for author confirmation; never auto-apply.
- [x] 3.4 Add author「标记问题并修复」：notes → repair refine against current draft; allow revert to previous candidate in-session
- [x] 3.5 Add frontend unit/wiring tests for stage transitions and refine-once guard

## 4. Verification

- [x] 4.1 Run targeted api/web tests for continuity review + dialog wiring
- [x] 4.2 Browser smoke: from-plan draft → self-check → optional mark-fix → apply still explicit.

2026-12-09：在 Chrome 渲染实际方案改写弹窗，使用接口替身验证方案确认、自动自检、查看缺口、手动第二刀、回退、按标记修复和确认应用。另覆盖自检失败、第二刀失败还原首稿、无缺口不补修。相关测试结果见 [AQ-388 验收记录](../2026-12-09-improve-plan-based-chapter-rewrite/evaluation.md)。
