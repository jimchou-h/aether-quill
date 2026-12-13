# Design

## Context

最终候选的章节正式提交和项目设置 HTTP 测试，用旧替身模拟文档读取。真实 PostgreSQL 执行到文档装载时需要 `readProjectDocuments`，故两个用例在业务断言前退出。

## Goals / Non-Goals

- 让现有两项回归执行到原断言。
- 继续使用独立 PostgreSQL 和合成工作区进行验收。
- 不修改生产路由、数据模型与既有写作行为。

## Decisions

测试夹具通过现有文档服务读隔离库，复用原测试数据和 Nest 路径。保留同章手工保存竞争、Prompt 草稿、发布、回滚和重启断言。JSON 路径沿用其现有测试替身。

## Risks / Trade-offs

两套固定环境变量的测试库名称和账号均有自检。复验在独立容器上创建对应名称，记录原失败和修订夹具后的结果。
