# chapter-ai-surface Specification

## Purpose
章节工作区 AI 产品面仅保留文笔优化与按场成稿；创作精修、终稿合规、一键终稿、批量精修与独立错字检查不再作为产品能力对外提供。

## Requirements
### Requirement: 章节 AI 产品面仅保留文笔优化与按场成稿

系统 MUST 在章节工作区只把文笔优化（方案改写、直接改写、自动循环）与按场成稿作为章节改稿入口。项目级编辑聊天是跨项目内页面可用的只读辅助面板，MUST 可在章节页面和按场成稿期间打开，但 MUST NOT 自动改稿。系统 MUST NOT 再提供创作精修、终稿合规检验、一键终稿质检、批量创作精修或独立错字检查/修正的产品入口。

#### Scenario: 章节列表无砍除入口

- **WHEN** 用户打开章节列表或章节操作菜单
- **THEN** 系统 MUST 展示文笔优化与按场成稿相关入口，并可使用项目级编辑聊天入口
- **AND** 系统 MUST NOT 展示创作精修、终稿合规、一键终稿或批量精修入口

#### Scenario: 设置页无精修偏好

- **WHEN** 用户打开项目设置中与章节 AI 相关的偏好
- **THEN** 系统 MUST NOT 展示仅服务于创作精修流水线的模块开关页

#### Scenario: 项目聊天不改变章节改稿入口

- **WHEN** 用户在章节页或按场成稿弹窗中打开项目级编辑聊天
- **THEN** 系统 MUST 保持文笔优化与按场成稿的既有入口和状态，不得将聊天回答自动作为成稿应用

### Requirement: 砍除能力的 HTTP/SSE 合同移除

系统 MUST 从 OpenAPI 与实现中移除章节创作精修（`/pipeline/*`）、终稿合规（`/compliance-check/*`）以及独立错字（`optimize/typo-check`、`optimize/typo-fix`）的对外合同与可调用路由。调用已删除路径时，客户端 MUST 无法再按原合同成功调用（路径不存在或不再注册）。

#### Scenario: OpenAPI 不再描述砍除路径

- **WHEN** 查阅项目 OpenAPI 合同
- **THEN** 合同 MUST NOT 再包含上述 pipeline / compliance-check / typo 路径的有效 `$ref` 入口

#### Scenario: 保留路径仍可用

- **WHEN** 客户端调用文笔优化 plan/draft/apply/auto-loop 或按场成稿 draft/review/fix-span
- **THEN** 这些路径 MUST 仍按既有合同可用

### Requirement: 自动循环与按场成稿不受砍除影响

删除砍除栈后，系统 MUST 保持自动循环与按场成稿的既有可运行行为；若实现曾依赖 pipeline/compliance 模块中的共享 helper，MUST 在删除前将必要依赖迁到中性模块或等价实现，不得以「保留整棵精修/合规产品」为代价。

#### Scenario: 自动循环仍可启动流式回合

- **WHEN** 用户对某章启动自动循环
- **THEN** 系统 MUST 仍能完成诊断与改写所需的流式生成调用（不得因缺失 pipeline 产品服务而失败）

#### Scenario: 按场成稿范围内成稿仍可用

- **WHEN** 用户使用按场成稿对划定范围生成正文
- **THEN** 系统 MUST 按既有 workbench 合同完成请求，与砍除栈无关

### Requirement: 作者能从现有改稿入口辨认修改范围

系统 SHALL 在作者选择前，将整章与按场改稿的用途说明放在原有选项或入口旁，保留既有名称、入口、默认模式及作者确认应用的步骤。

#### Scenario: 作者准备修改整章

- **WHEN** 作者打开文笔优化且尚未选定本次模式
- **THEN** 系统 SHALL 在直接改写、先审方案和自动循环的对应选项旁显示可见用途，选择后进入各自现有流程

#### Scenario: 作者只想修改一场

- **WHEN** 作者打开章节菜单并准备选择按场成稿
- **THEN** 系统 SHALL 在该入口旁说明按场成稿的用途。选择并划选后，原有独立弹窗显示目标范围，应用前允许核对，应用后选区外正文与冻结原文逐字一致
