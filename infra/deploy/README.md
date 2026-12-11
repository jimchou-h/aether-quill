# Aether Quill 生产部署指南（腾讯云轻量服务器）

适用：腾讯云轻量应用服务器 2 核 2G / 2 核 4G，单机全栈自用。
交付物：本目录 `Dockerfile`、`docker-compose.prod.yml`、`nginx.conf`、`.env.production.example`。
开发期 `infra/docker/docker-compose.yml` 与 `pnpm dev` 不受影响。

## 架构

```text
浏览器 ──80/443──> Nginx（前端静态产物 + 反代）
                     ├─ /api/projects/*/context、/api/generate*、/api/preview-retrieval ──> rag-orchestrator:3001（SSE）
                     └─ 其余 /api ──> api:3000
api ──> postgres:5432 / worker:3002 / rag-orchestrator:3001
worker ──> redis:6379（BullMQ）/ qdrant:6333 / api:3000
rag-orchestrator ──> qdrant:6333 / api:3001→3000
```

- PG / Redis / Qdrant **不映射宿主端口**，只在 Docker 内网互通，公网无法直连。
- MinIO 当前代码未消费，生产不启动（省约 200MB 内存）。
- `migrate` 一次性容器自动执行 `prisma migrate deploy`，成功后 api 才启动。
- 前端生产构建已注入 `VITE_API_BASE_URL=/`、`VITE_RAG_ORCHESTRATOR_BASE_URL=/`，全部走同源相对路径。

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

必改三项：

| 变量 | 要求 |
|------|------|
| `POSTGRES_PASSWORD` | 强密码（初始化 PG 用，之后改它不会改库内密码） |
| `JWT_SECRET` | `openssl rand -hex 32` 生成；代码默认值不安全 |
| `DEEPSEEK_API_KEY` / `SILICONFLOW_API_KEY` | 真实密钥；embedding 硬校验，缺了 orchestrator/worker 起不来 |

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
curl http://localhost/health        # {"status":"ok",...}
curl http://localhost/api/generate  # 应返回 orchestrator 的 404/405（证明分流生效），而不是 api 的响应
```

浏览器打开 `http://<服务器公网IP>`：注册账号 → 建项目 → 导入/创建章节 → 触发一次章节生成，确认 SSE 逐字流出、引用证据正常。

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

```bash
# 备份（PG 主存 + Qdrant 向量 + api 会话 JSON）
docker compose --env-file .env -f infra/deploy/docker-compose.prod.yml \
  exec -T postgres pg_dump -U aether aether_quill > backup-$(date +%F).sql
docker run --rm -v aether-quill_qdrant_data:/data -v $(pwd):/backup alpine \
  tar -czf /backup/qdrant-$(date +%F).tar.gz -C /data .
```

向量库丢了可用 worker 重新索引恢复；PG 是主存，**必须定期备份**。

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
