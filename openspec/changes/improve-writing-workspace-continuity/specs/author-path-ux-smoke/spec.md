# Author Path UX Smoke Spec Delta

## ADDED Requirements

### Requirement: PR 运行无真实凭据的写作浏览器回归

现有 CI 覆盖的 PR 在创建或更新后 SHALL 运行独立的写作工作台 Playwright 检查。该检查 SHALL 自行启动前端并使用可控的模拟接口，覆盖下一章讨论采纳和人物状态承接链路。检查 SHALL 无需真实登录凭据、模型密钥或后台技术栈，并在浏览器用例失败时提供截图和操作记录。

#### Scenario: 干净的 PR 环境执行写作流程

- **WHEN** CI 在无账号和模型凭据的干净检出中执行写作浏览器检查
- **THEN** 浏览器 SHALL 实际运行指定用例，验证下一章讨论整理并成功采纳到工作台，以及生成前文状态处理后能继续生成
- **AND** 查询、流式响应和写入断言 SHALL 使用模拟项目数据

#### Scenario: 作者操作断言失败

- **WHEN** 用例模拟采纳成功，但工作台未接收到预期章号或大纲正文
- **THEN** 该 PR 检查 SHALL 失败，并提供能定位到失败步骤的截图和操作记录
