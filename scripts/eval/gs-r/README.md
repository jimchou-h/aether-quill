# GS-R 评测（AQ-357）

离线默认路径：对 `gs-r-v1.json` 调用 `buildStructuredKnowledgeEvidence`，输出 Recall@K / MRR@10 / 命中来源分布。

```bash
# 仓库根目录
pnpm eval:gs-r
pnpm eval:gs-r -- --fail-on-threshold
pnpm eval:rag

# 或
bash scripts/rag-eval.sh
# Windows: scripts\rag-eval.bat
```

可选 live 通过运行中的业务 API 使用已保存资料。先在隔离环境准备与 Golden 文件一致的项目、章节结构化资料和索引，再通过 `GS_R_ACCESS_TOKEN` 提供该项目成员的访问令牌。

```bash
GS_R_LIVE=1 API_BASE_URL=http://localhost:3000 pnpm eval:gs-r
```

报告写入 `scripts/eval/gs-r/reports/`（默认不入库，见 `.gitignore`）。
