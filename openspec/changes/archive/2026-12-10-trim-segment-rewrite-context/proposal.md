## Why

普通章节分段改写可能两次发送同一张角色卡，并在中间段重复发送相邻章节原文。作者希望保留每段所需的叙事依据，同时减少重复输入。

## What Changes

- 按最终进入检索证据的文档 ID 去重同一请求内的静态卡正文，并保留人物状态和引用。
- 普通分段改写按段位发送前后章正文锚点。完整单章、无有效段位及其他任务沿用原有行为。

## Capabilities

### New Capabilities

- `segment-rewrite-context`：普通章节分段改写的证据与相邻章正文选择。

### Modified Capabilities

无。

## Impact

涉及编排器的生成入口和叙事上下文拼装。沿用现有 API 请求字段、SSE 和 trace 语义。
