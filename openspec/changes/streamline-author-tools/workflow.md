# 流程记录

变更 `streamline-author-tools`，项目编号 `AQ-406`。

## 2026-12-12 · 范围与粒度确认

用户在本会话确认：「确认 AQ-406 的六项范围和验收条件。按原粒度拆票，继续走 unified-dev-workflow（需要加载最新），从 1.1 开始按顺序开发。」

每项对应一张票，顺序为 `1.1 → 1.2 → 2.1 → 2.2 → 3.1 → 3.2`。直接依赖沿用任务清单，2.2 与 2.1 串行修改知识库，3.2 在 3.1 之后。确认所据代码基线为 `6ca3990a96c09ea14b00090f81cbe36666140eb6`，阶段 1 制品按下列 SHA-256 对账。

| 文件 | SHA-256 |
| --- | --- |
| `proposal.md` | `05997a6089ec077db6346a0d125994cfca67324316800f399307c74d5d5a4738` |
| `design.md` | `4813a06d41597b032bb17a187f361dffc6e5a65aae403e74251c931e78afed91` |
| `tasks.md` | `d26ce4d73844d1b0d800556e36d810aa1b651e9641ed5e11b0951f6c9062ab78` |
| `specs/chapter-ai-activity-visibility/spec.md` | `517f735a82b76cab09c1ac65845fb1e86679a81226ec52aac3bd5241a837b064` |
| `specs/chapter-ai-surface/spec.md` | `d9a9904be4c264780671bd8868173e7316fe11f5f13f0ac2bab4e0d231257e38` |
| `specs/knowledge-index-diagnostics/spec.md` | `361e7c49c9e9ae7907bbc3048cc834a87c509ab9f35c9b56d7d8f93484aaa39a` |
| `specs/persona-card-link-display/spec.md` | `79f1da2a720920914e8f2804c858c7cab13a41f1b7da95f2a5f869ec3324a5c4` |
| `specs/project-settings-navigation/spec.md` | `5d5472c25c18f431eb2cba8bd0d1c07cf092a3d6f4734d5366575cf19818355b` |

`openspec validate streamline-author-tools --strict` 通过。首发前只读对账 GitHub 的开票和已关票及异名记录，未找到本批相同任务。仓库已配置 `needs-triage`、`ready-for-agent` 和 `ready-for-human`。

## 2026-12-12 · 已发布待放行

发布后回读确认六张票均为开放并标为 `needs-triage`。逐张核对 task 编号、目标和 AC 原文，两条直接依赖均已通过 GitHub 依赖关系回读。

| Task | Issue | 直接依赖 | 拟负责方 |
| --- | --- | --- | --- |
| 1.1 | [#92](https://github.com/jimchou-h/aether-quill/issues/92) | 无 | 开发 Agent |
| 1.2 | [#93](https://github.com/jimchou-h/aether-quill/issues/93) | 无 | 开发 Agent |
| 2.1 | [#94](https://github.com/jimchou-h/aether-quill/issues/94) | 无 | 开发 Agent |
| 2.2 | [#95](https://github.com/jimchou-h/aether-quill/issues/95) | #94 | 开发 Agent |
| 3.1 | [#96](https://github.com/jimchou-h/aether-quill/issues/96) | 无 | 开发 Agent |
| 3.2 | [#97](https://github.com/jimchou-h/aether-quill/issues/97) | #96 | 开发 Agent |

待放行的分诊计划为主会话按原顺序调度。批次获准后先将 #92 标为 `ready-for-agent`，按顺序放行后续票，实际依赖通过后再开工。开发票均拟由 Agent 负责，整个 change 在两轮验收与最终复验之后由作者确认。

#92 的拟验证边界为真实工作台页面和现有 Playwright 模拟接口。复用 `workbench-writing-session.spec.ts`，用未结束的长正文 SSE 验证全工作台唯一控制、窄屏滚动后的键盘可达、一次取消与零章节写入。另用正常完成流验证接受、显式保存和重新生成。当前记录为测试边界草案。

## 2026-12-12 · 分诊放行与首票测试边界

用户在本会话查看票单和 #92 的浏览器验证边界后同意：「同意放行 AQ-406 票单，从 #92（1.1 工作台正文中断）开始，按确认的顺序继续开发。」

放行对象为 #92 至 #97、上表依赖与约定调度顺序。首票沿用上文 Playwright 模拟接口、工作台公开 UI、网络请求和可达性作为观察边界。

GitHub 回读确认 #92 已为 `ready-for-agent`，开发在隔离分支 `codex/aq-406-streamline-author-tools` 从已确认基线 `6ca3990` 开始。

## 2026-12-12 · #92 本地验证

- 浏览器红灯在基线窄屏实测到两个可操作的「中断」，规格期望一个。Playwright 使用端口 4292，未接入真实章稿和模型。
- 绿灯用端口 4294 执行两条工作台浏览器用例。长正文流滚动后可键盘触发唯一入口。浏览器收到一次取消，章节和后处理写入均为零。完成流可确认重新生成，采用同一章号；正文编辑后显式保存，写入以作者确认的内容为准。
- Web lint、358 项 Web 单测、生产构建内的类型检查及构建、OpenSpec 严格校验通过。隔离检出的 CRLF 在本地恢复 LF 后重跑整包 lint。依赖与原工作区锁定内容一致，隔离工作树测试复用本机依赖。

#92 在隔离工作树验证并提交，待共享交付基线对账。已核实远端 `main` 在 `dd4c9df`，与确认的 `6ca3990` 相差 42 个先前提交。当前保持 GitHub 票开放和 task 待办，后续按授权顺序推进独立任务。

提交前移除 design.md 末尾多余空白行，设计正文和任务范围与批准版本相同。

## 2026-12-12 · #93 本地验证

GitHub 回读 #93 已为 `ready-for-agent`。先后确认作者操作和按场菜单两条浏览器 RED 均因缺少选择前用途说明。修复后在隔离端口 4296 通过 15 项 Chromium 回归，包括三种模式选择前说明、原有请求、按场确认前零写入和选区外原文保护。Web lint、类型检查、四个改动文件的 Prettier 与 Git 差异检查通过。待共享交付，任务和 GitHub 票保持开放。

## 2026-12-12 · #94 本地验证

GitHub 回读 #94 已为 `ready-for-agent`。在真实人物页模拟文档查询 500，红灯因人物行消失而失败（端口 4298）。修复之后 6 项 Chromium 回归通过（4302），覆盖同名按 ID、失败重试打开已有卡、有效空关联预填、取消和成功返回、失败保留输入、普通知识库的旧响应与迟到结果。角色卡帮助函数 4 项单测、Web 类型检查、受影响文件 lint 与差异检查通过。2.1 的已验证代码进入隔离候选，满足 2.2 开发依赖。共享基线仍待对齐，保留 GitHub 的 #95 依赖关系和未关票状态。

## 2026-12-12 · #95 本地验证

GitHub 回读 #95 已为 `ready-for-agent`，开发依赖 #94 在 `4dff7be` 已验证。浏览器 RED 在 4303 复现待处理行额外出现索引按钮。GREEN 4304 通过，4361 合跑知识库及人物入口共 7 项通过。核对五种状态、每次显式操作一个重建请求、V2 正在索引时展示 V1 分块及原 ID、历史预览 200 字和详情零写入。Web lint、类型检查、差异检查通过，待共享交付。

## 2026-12-12 · #96 本地验证

GitHub 回读 #96 已为 `ready-for-agent`。折叠入口与跨项目迟到回执分别先 RED。修复后在 4363 合跑设置导航及项目用量共 8 项浏览器用例，覆盖同项目折叠保留输入且零写入、A 迟到读取和写回隔离、B 保存、A 返回重读、两类 Prompt 发布回滚与文风指南定位。Web lint、类型检查、受影响文件格式和差异检查通过，待共享交付。

## 2026-12-12 · #97 本地验证

GitHub 回读 #97 已为 `ready-for-agent`，开发依赖 #96 在 `1e03b72` 已验证。删除前在 4365 使用现行项目设置验证扫描开关、已有禁用词、批量导入及拒绝无效词、编辑删除、完整配置保存与刷新回读。确认全仓无组件直接引用，核查 Vue 注册、Vite 插件和动态组件用途后，删除旧组件。删除后在 4366 同一用例通过。合跑发现原 v1 回滚测试定位同时匹配两行，按其已断言的 v1 版本限定定位，4367 整个项目设置套件 5 项通过。Web lint、358 项 Web 单测、含类型检查的生产构建、受影响文件格式及差异检查通过，待共享交付。
