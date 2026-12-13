# Aether Quill 生产部署指南（腾讯云轻量服务器）

适用：腾讯云轻量应用服务器 2 核 2G / 2 核 4G，单机全栈自用。
交付物：本目录 `Dockerfile`、`docker-compose.prod.yml`、`nginx.conf`、`.env.production.example`。
开发期仍使用 `infra/docker/docker-compose.yml` 与 `pnpm dev`，Vite 将浏览器的 `/api` 请求统一转发给 API。

## 架构

```text
浏览器 ──80/443──> Nginx（前端静态产物 + 反代）
                     └─ /api ──> api:3000（用户身份和项目授权）
api ──> postgres:5432 / worker:3002 / rag-orchestrator:3001（内部写作调用与 SSE）
worker ──> redis:6379（BullMQ）/ qdrant:6333 / api:3000
rag-orchestrator ──> qdrant:6333 / api:3000（授权资料）
```

- PG / Redis / Qdrant **不映射宿主端口**，只在 Docker 内网互通，公网无法直连。
- MinIO 当前代码未消费，生产不启动（省约 200MB 内存）。
- `migrate` 一次性容器自动执行 `prisma migrate deploy`，成功后 api 才启动。
- 前端生产构建注入 `VITE_API_BASE_URL=/`。上下文、检索预览和生成沿用原 URL，由 API 完成项目授权后调用编排器。

## 第 1 步：控制台与系统准备

1. 腾讯云轻量控制台 → 防火墙：只放行 **22（SSH）、80、443**。不要放行 3000/3001/3002/5432/6379/6333。
2. 系统建议 Debian 12 / Ubuntu 22.04+（或直接用「Docker」应用镜像，可跳到第 3 步）。
3. SSH 登录后安装 Docker：

```bash
curl -fsSL https://get.docker.com | bash -s docker --mirror Aliyun
systemctl enable --now docker
docker compose version   # 确认 compose v2 可用
```

4. 配置 Docker Hub 镜像加速（国内拉镜像必需）：

```bash
mkdir -p /etc/docker
cat > /etc/docker/daemon.json <<'EOF'
{ "registry-mirrors": ["https://mirror.ccs.tencentyun.com"] }
EOF
systemctl restart docker
```

> 该加速地址仅腾讯云内网可用，正好匹配轻量服务器。

## 第 2 步：2G 内存必做 —— 加 swap

构建期（pnpm install + tsc + vue-tsc + vite）峰值内存超过 2G，不加 swap 会被 OOM kill：

```bash
fallocate -l 4G /swapfile
chmod 600 /swapfile
mkswap /swapfile
swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
sysctl vm.swappiness=10
echo 'vm.swappiness=10' >> /etc/sysctl.conf
free -h   # 确认 Swap: 4.0G
```

4G 内存机型也建议加 2G swap 兜底。运行期三个 Node 服务已限制 `--max-old-space-size=512`，Redis 限制 256MB。

## 第 3 步：上传代码

任选其一：

- **git clone**（服务器能连 GitHub 时）：`git clone <你的仓库地址> aether-quill && cd aether-quill`
- **本地打包上传**（Windows 本机，排除依赖与产物）：

```bash
# Git Bash，在仓库根目录
tar --exclude=node_modules --exclude='**/node_modules' --exclude='**/dist' \
    --exclude=.git --exclude=.worktrees --exclude=services/api/data \
    -czf /tmp/aether-quill.tar.gz .
scp /tmp/aether-quill.tar.gz root@<服务器IP>:/opt/
# 服务器上
mkdir -p /opt/aether-quill && tar -xzf /opt/aether-quill.tar.gz -C /opt/aether-quill
cd /opt/aether-quill
```

## 第 4 步：配置环境变量（必改项）

```bash
cp infra/deploy/.env.production.example .env
vi .env
```

配置所需的环境变量。

| 变量 | 要求 |
|------|------|
| `POSTGRES_PASSWORD` | 强密码（初始化 PG 用，之后改它不会改库内密码） |
| `JWT_SECRET` | `openssl rand -hex 32` 生成；代码默认值不安全 |
| `DEEPSEEK_API_KEY` / `SILICONFLOW_API_KEY` | 真实密钥；embedding 硬校验，缺了 orchestrator/worker 起不来 |
| `DOCS_WORKER_TOKEN` | API 和 Worker 共用的索引凭据 |
| `DOCS_RAG_TOKEN` | API 和编排器共用的知识资料回源凭据 |
| `DOCS_SCOPE_SIGNING_SECRET` | API 签发短期项目资料读取授权的独立密钥 |
| `RAG_GATEWAY_TOKEN` | API 请求编排器的上下文、预览和生成端点时使用的独立凭据 |

为 JWT 和四项服务凭据分别生成至少 32 字符的随机值，可使用 `openssl rand -hex 32`。JWT 签名密钥和资料授权签名密钥仅由 API 使用。

`.env` 已被 `.gitignore` / `.dockerignore` 排除，不会进 git 也不会打进镜像。

## 第 5 步：构建并启动

```bash
docker compose --env-file .env -f infra/deploy/docker-compose.prod.yml up -d --build
```

- 首次构建约 10~30 分钟（2G + swap 更慢，属正常）；镜像内 npm / Prisma 引擎 / bcrypt 预编译已走 npmmirror。
- 启动顺序由 compose 保证：postgres/redis/qdrant 健康 → migrate 成功 → api → orchestrator/worker → nginx。

验证：

```bash
docker compose --env-file .env -f infra/deploy/docker-compose.prod.yml ps   # 全部 running/healthy，migrate 为 exited(0)
curl -i http://localhost/health     # API 进程活性
curl -i http://localhost/ready      # API 工作区和 PostgreSQL 就绪，未就绪时返回 503
curl -i -X POST http://localhost/api/generate/draft -H 'Content-Type: application/json' -d '{}'
# 未登录时，API 返回 401 与统一 JSON 错误响应。
```

浏览器打开 `http://<服务器公网IP>`：注册账号 → 建项目 → 导入/创建章节 → 触发一次章节生成，确认 SSE 逐字流出、引用证据正常。

### 在本地复现 CI 部署冒烟

在仓库根目录用 Node.js 20 和本机 Linux 容器模式的 Docker Compose 运行。Windows 可直接在 PowerShell 执行同一条命令。

```sh
node scripts/deploy-smoke.mjs --artifacts ./deploy-smoke-logs
```

脚本构建生产应用和 Nginx 镜像，启动独立的 PostgreSQL、Redis 和 Qdrant，等待 Prisma 迁移完成。模型请求只发往同一隔离网络内的模拟服务。测试账号、密码、凭据和数据卷由本次执行单独创建，Nginx 使用系统分配的本机回环端口。

冒烟通过 Nginx 检查空库就绪、已鉴权的章节写入和读回、SSE 终态及 API 重启后的逐段会话恢复。它还会在隔离库中模拟 PostgreSQL 中断和工作区初始化失败，核对服务仍报告活性、就绪返回 503、受影响的写入失败，并验证普通就绪检查返回非零。

冒烟使用固定合成文档和确定性 embedding，核对实际索引发布、工作台向量命中、混合去重、无结构化文本时的回落以及项目和版本隔离。运行结果写入 `live-retrieval.json`。CI 单独运行离线 GS-R 标题基线并上传 `offline-gs-r` 报告。

失败时检查日志目录里的 `lifecycle.log` 和 `compose.log`。CI 会在失败时上传这些日志，发布依赖冒烟通过。脚本收集诊断后清理本次 Compose 项目的容器、网络和卷。加入 `--validate-config` 可单独验证配置，无需连接 Docker daemon。

## 第 6 步（可选）：域名 + HTTPS

1. 域名解析 A 记录到服务器 IP；控制台防火墙放行 443。
2. 证书二选一：
   - 腾讯云免费 SSL 证书（控制台申请，下载 Nginx 版）；
   - 或 certbot：`apt install certbot python3-certbot-nginx` 后按提示签发（需 80 可达）。
3. 在 `nginx.conf` 追加 443 server 块（复用同一套 location，可把 80 块改为跳转 HTTPS），把证书挂载进 nginx 容器：

```yaml
  nginx:
    ports:
      - "${HTTP_PORT:-80}:80"
      - "443:443"
    volumes:
      - /etc/letsencrypt:/etc/letsencrypt:ro   # 或腾讯云证书目录
```

修改后 `docker compose --env-file .env -f infra/deploy/docker-compose.prod.yml up -d --build nginx`。

> 用了 HTTPS 后前端仍走相对路径，无需重新构建前端。

## 日常更新

```bash
cd /opt/aether-quill
git pull   # 或重新上传解压
docker compose --env-file .env -f infra/deploy/docker-compose.prod.yml up -d --build
```

migrate 容器每次都会跑 `prisma migrate deploy`，有新迁移自动应用；无新迁移则秒退。

## 备份与恢复

备份脚本读取 PostgreSQL 的同一事务快照，写出 `postgres.dump` 和 `manifest.json`。清单记录项目、账号与角色、章节、历史、逐段改写会话和章节精修检查点的条数与指纹。请保存整个备份目录，恢复时会核对清单和文件。

在仓库根目录运行以下命令。将示例用户名与数据库名替换为部署时的 `POSTGRES_USER` 与 `POSTGRES_DB`。

```bash
postgres_container=$(docker compose --env-file .env -f infra/deploy/docker-compose.prod.yml ps -q postgres)
rag_container=$(docker compose --env-file .env -f infra/deploy/docker-compose.prod.yml ps -q rag-orchestrator)
node scripts/workspace-backup.mjs create "./backup-$(date +%F)" \
  --postgres "$postgres_container" --user aether --database aether_quill --rag "$rag_container"
```

使用 `restore` 在新建的 PostgreSQL 容器中进行恢复演练。脚本还原后会检查每项必恢复内容。清单缺项、文件损坏、数据库结构错误或内容差异都会返回非零状态并指出对应项。

```bash
node scripts/workspace-backup.mjs restore ./backup-2026-12-12
```

默认演练完成后清理恢复容器及其临时数据。加上 `--keep` 可保留校验成功的恢复库。输出中的容器名用于查询回环端口、生成的临时密码或通过 `docker exec` 连接。在指向恢复库的隔离 API 中，以原账号登录并检查成员角色、书稿正文和历史，再打开原有逐段改写或精修会话。结束演练时，停止保留的临时容器会清理其临时库。

```bash
restore_container='替换为恢复命令输出的容器名'
docker port "$restore_container" 5432
docker exec "$restore_container" psql -U aq_restore -d aq_restore
```

| 数据 | 恢复检查 |
| --- | --- |
| 项目权限、正文、历史、已有写作检查点 | 必须按清单校验通过 |
| Qdrant 向量索引 | 报告需重建，由恢复环境的 Worker 重新索引 |
| Token 用量历史 | 报告是否随备份可用。可把核验后的用量文件放入恢复环境编排器的 `data/author-operation-usage.jsonl` |

部署冒烟使用合成数据库执行这套备份恢复，并检查还原后仍包含已建立的写作检查点。本地可在构建 API 后运行 `AQ_WORKSPACE_BACKUP_TEST=1 node --test scripts/workspace-backup.test.mjs`。PowerShell 可先设置 `$env:AQ_WORKSPACE_BACKUP_TEST='1'` 后再运行 Node 测试。用例还会经真实 API 核验恢复后的正文、历史、viewer 限制和会话继续。

## 排障

| 症状 | 处理 |
|------|------|
| 构建被 OOM kill / 卡死 | 确认 swap 已挂（`free -h`）；仍不行见下方「本地构建镜像」 |
| 拉镜像超时 | 确认第 1 步 daemon.json 镜像加速；`systemctl restart docker` 后重试 |
| orchestrator/worker 起不来，日志 `rag_infrastructure_env_invalid` | `.env` 缺 `SILICONFLOW_API_KEY` / `EMBEDDING_*`；生产禁止设 skip 校验开关 |
| api 报数据库连接失败 | `.env` 的 `POSTGRES_*` 与首启时不一致（PG 密码以首启初始化为准）；必要时 `docker compose down` 后清 postgres_data 卷重来（**会丢数据**） |
| SSE 不逐字出 / 半天没响应 | 本配置已关 buffering；若自行改过 nginx，检查 `proxy_buffering off` 与 `proxy_read_timeout` |
| 端口冲突 | 80 被占时改 `.env` 的 `HTTP_PORT` |
| 想看某服务日志 | `docker compose --env-file .env -f infra/deploy/docker-compose.prod.yml logs -f api` |

### 本地构建镜像（服务器构建实在跑不动时）

在本机（有 Docker Desktop）构建后离线导入：

```bash
docker build -f infra/deploy/Dockerfile --target app -t aether-quill-app:latest .
docker build -f infra/deploy/Dockerfile --target web -t aether-quill-web:latest .
docker save aether-quill-app:latest aether-quill-web:latest | gzip > aq-images.tar.gz
scp aq-images.tar.gz root@<服务器IP>:/opt/
# 服务器：gunzip -c /opt/aq-images.tar.gz | docker load
```

然后把 compose 里 `build:` 换成对应 `image:` 再 `up -d`（此时不再需要 swap 构建）。

## 安全清单

- [ ] 防火墙只开 22/80/443
- [ ] `POSTGRES_PASSWORD`、`JWT_SECRET` 已改强随机值
- [ ] MinIO 控制台 / Qdrant / Redis / PG 端口未对公网映射（本 compose 默认不映射）
- [ ] `.env` 不在 git、不在镜像层
- [ ] 定期备份 PG
## 项目 Token 明细持久化

编排器把计量元数据追加到工作目录下的 data/author-operation-usage.jsonl，生产 compose 使用 rag_data 卷。当前仅支持单个编排器实例访问该日志；不得让多个实例并发写入同一卷。备份时应同时保存该卷。若覆盖默认镜像用户，请确保该目录可由运行用户读写；日志故障时生成仍可继续，但用量查询会显示不可用。历史范围受旧 trace 的保留数量与可信字段限制。

若日志写入失败，当前进程会将项目用量标为不可用；恢复写入时会记录缺口标记，重启后仍显示不可用。若存储故障期间进程在恢复写入前退出，该单文件方案无法持久记录缺口，重启后可能无法识别丢失的调用；需要可靠存储或其他独立健康记录才能消除这一边界。
