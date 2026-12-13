# Proposal

## Why

验收在隔离 PostgreSQL 复现，作者为原第 2 章保存待确认逐段会话，另一入口在它前面插章后，原章移到第 3 章。旧会话仍由第 2 章入口返回，原章入口读不到该会话。

## What Changes

- 恢复逐段改稿时，按项目、作者和稳定章节标识定位会话。
- 目录变化后，恢复入口继续找到原章的会话。旧记录归属不清时保留草稿并明确提示。
- 用真实 PostgreSQL 与正常 HTTP 入口测试插章、重排和旧档案兼容。

## Capabilities

### New Capabilities

### Modified Capabilities

- `segmented-rewrite-review` 扩展作者从目录变化中恢复原章改稿的要求。

## Impact

涉及逐段会话存储、目录操作、Web 恢复及隔离迁移验证。保留原作者和项目权限及正式应用前的章节版本检查。

## Non-goals

章节排序交互、生成提示词和改稿内容的编辑方式沿用现有约定。
