# 逐段改写可生成合同

## ADDED Requirements

### Requirement: 逐段改写可通过机器可读合同消费

逐段改写 OpenAPI SHALL 描述各入口支持的动作、参数、有效响应与 SSE 事件载荷，覆盖空会话、单段回退、会话修订、错误与进度。生成类型、公开入口测试和 CI SHALL 使用同一份已声明合同。

#### Scenario: 旧客户端读取并恢复逐段会话

- **WHEN** 客户端读取逐段改写进度
- **THEN** GET SHALL 返回既有空值或会话结构，已有会话标识、修订和恢复信息仍可用

#### Scenario: 使用有效动作进入流式路径

- **WHEN** 客户端在 JSON 或 SSE 入口提交各自支持的动作
- **THEN** JSON 响应 SHALL 匹配既有会话、单段回退或错误结构，SSE 响应 SHALL 描述其 `start`、`continue`、`rewrite` 支持及现有事件，收到 `end` 才表示该流成功完成

#### Scenario: 操作使用过期会话修订

- **WHEN** 客户端尝试从过期修订继续逐段会话
- **THEN** 正文和会话修改 SHALL 按既有冲突语义拒绝，JSON 或 SSE 错误 SHALL 符合当前入口的协议

#### Scenario: 生成产物与合同发生漂移

- **WHEN** 合同或生成物单侧变更
- **THEN** 约定的生成校验 SHALL 失败并定位差异
