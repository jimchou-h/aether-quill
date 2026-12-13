# 写作持久化回归的 PostgreSQL 夹具

## ADDED Requirements

### Requirement: 写作持久化回归执行真实的项目文档读取

章节提交和项目 Prompt 设置的 PostgreSQL 验收 SHALL 使用独立的合成工作区，经正常 HTTP 入口和真实项目文档读取服务执行原业务断言。

#### Scenario: 并发保存同一章

- **GIVEN** 合成项目中已有可改写的章节，手工保存和改稿应用使用同一原版本
- **WHEN** 两个请求竞争提交
- **THEN** 验收 SHALL 检查成功提交和版本冲突，核对最终读回的章节正文和历史

#### Scenario: 项目 Prompt 的草稿、发布和回滚

- **GIVEN** 隔离 PostgreSQL 中已有合成项目与版本化 Prompt
- **WHEN** 经 HTTP 保存草稿、发布并回滚，随后重启 API
- **THEN** 验收 SHALL 检查草稿、发布与回滚各自读回的内容，并核对重启后的持久状态
