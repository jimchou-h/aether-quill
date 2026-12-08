# AQ-397 生产镜像：build 整仓构建；app 供 api/orchestrator/worker/migrate 共用；web 为 nginx + 前端静态产物
# 构建上下文必须是仓库根目录：docker compose -f infra/deploy/docker-compose.prod.yml build

FROM node:20-bookworm-slim AS build
ENV COREPACK_NPM_REGISTRY=https://registry.npmmirror.com
RUN corepack enable && corepack prepare pnpm@9.0.0 --activate
# bcrypt 预编译包下载失败时回退源码编译需要 python3/make/g++
# Debian 官方源国内不可达，换阿里云镜像
RUN sed -i 's|deb.debian.org|mirrors.aliyun.com|g; s|security.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
ENV npm_config_registry=https://registry.npmmirror.com \
    PRISMA_ENGINES_MIRROR=https://registry.npmmirror.com/-/binary/prisma \
    npm_config_bcrypt_binary_host_mirror=https://registry.npmmirror.com/-/binary/bcrypt
RUN pnpm install --frozen-lockfile
# api 的 build 脚本是 nest build && prisma generate；全新环境必须先产 Prisma client 再编译
RUN pnpm --filter @aether-quill/api exec prisma generate
# 2G 内存 + swap 场景下限制构建堆；VITE_* 让前端生产构建走相对路径（Nginx 同源分流）
ENV NODE_OPTIONS=--max-old-space-size=1536 \
    VITE_API_BASE_URL=/ \
    VITE_RAG_ORCHESTRATOR_BASE_URL=/
RUN pnpm -r build

FROM node:20-bookworm-slim AS app
WORKDIR /app
COPY --from=build /app /app
# Prisma 引擎需要 openssl 探测 SSL 版本；slim 镜像默认不带
RUN sed -i 's|deb.debian.org|mirrors.aliyun.com|g; s|security.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=512
CMD ["node", "dist/main.js"]

FROM nginx:1.27-alpine AS web
COPY infra/deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html