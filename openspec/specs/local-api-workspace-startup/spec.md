# 本地 API 启动与工作区选择

## Purpose

让本地 API 在启动时按已声明的环境读取工作区，支持现有 PostgreSQL 项目与 JSON 工作区，并在数据库连接或初始化失败时提供可识别的诊断。

## Requirements

### Requirement: 本地 API 按已声明的环境选择工作区

API 的正常本地启动入口 SHALL 在创建认证及持久化模块前，按共享环境加载约定读取进程环境、API 目录和工作区根配置。指定有效 PostgreSQL 时，项目列表 SHALL 读取该工作区已有项目。连接或初始化失败 SHALL 报告故障。未设置 PostgreSQL 的本地配置继续支持原 JSON 模式。

#### Scenario: 干净检出配置已有 PostgreSQL

- **WHEN** 开发者通过跟踪文档所述命令启动 API，并只在本地环境文件配置合成测试库
- **THEN** API SHALL 连接指定 PostgreSQL，合法成员 SHALL 能读取库中已有的合成项目

#### Scenario: 数据库配置错误

- **WHEN** 已配置 PostgreSQL 但目标无法连接
- **THEN** 本地启动 SHALL 报告连接或就绪失败，从输出可识别原因

#### Scenario: 尚未登录时读取项目列表

- **WHEN** 从正常项目列表入口发送无有效会话的请求
- **THEN** API SHALL 返回既有 JSON 401，前端可按原流程处理登录
