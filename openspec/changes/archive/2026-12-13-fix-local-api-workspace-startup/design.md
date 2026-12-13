# Design

## Context

固定候选的隔离启动对照显示，根环境文件声明了 PostgreSQL 时，API 仍报告 PostgreSQL disabled。把同一配置显式传入进程后，Prisma 按预期尝试连接。在实际主目录，AQ-434 临时修复后由作者验证了项目和章节读取。

## Goals / Non-Goals

- 默认 API 启动按现有 workspace 环境加载规则选择存储。
- 缺少授权的项目读取返回合同约定的 401。
- 迁移、重新初始化数据和生产部署仍沿用现有流程。

## Decisions

复用共享环境加载器，在依赖环境变量的 Nest 模块装载前调用。保留显式进程变量优先规则。以临时 PostgreSQL、合成数据和干净检出验证入口，分别核对根文件、API 目录文件和显式环境。

## Risks / Trade-offs

若工作区曾误用 JSON，重新选定 PostgreSQL 时仍应保留原 JSON 文件供核对。启动回归使用新建隔离库。
