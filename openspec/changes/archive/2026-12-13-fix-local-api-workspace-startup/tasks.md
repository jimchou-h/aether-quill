# Tasks

## 1. 本地启动

- [x] 1.1（AQ-434）让现有启动入口先加载本地环境，再创建 Nest、Prisma 和认证配置。核对根配置、API 目录配置和显式变量优先级。
- [x] 1.2（AQ-434）从干净检出用合成 PostgreSQL 测试已登录读取、配置的库不可达、未登录的 JSON 401，以及已在使用 JSON 的本地工作区。

## 复验记录

在隔离克隆按 Node.js 20 构建 API 后执行 `node --test services/api/scripts/workspace-startup.test.mjs`。固定候选在根环境指定不可达数据库时仍完成启动，回归失败。修订后四项全部通过，涵盖已登录的合成 PostgreSQL 项目读取、根环境的连接失败、API 目录优先的既有 JSON 读取和未登录 401、显式进程设置优先。

真实 PostgreSQL 项为可选夹具，使用 `AQ_434_PG_TEST_URL` 指向随机本机端口上的独立 `aq434_fixture` 数据库和同名角色。为库执行当前 Prisma 迁移，预置合成开发账号和项目 `1780000001434` 的 owner 成员关系。HTTP 进程使用临时工作目录和随机本机端口。
