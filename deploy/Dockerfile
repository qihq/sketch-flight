# 彩绘飞翔 / Sketch Flight —— canonical 多阶段镜像（前端 node 构建 → Python 运行时）
#
# 构建设计目标：**需要联网**（npm registry 拉依赖 + PyPI 装包），适用于有网络环境的
#   CI / 开发机 / 群晖 NAS 上的 Container Manager「构建」。
# 本机（Windows + Docker Desktop 29.6.2）因 Docker Hub 不可达 + npm 解包极慢，
#   canonical 未做全量构建，改用同目录 Dockerfile.prebuilt 离线验证；
#   两者的**运行时阶段（阶段 2）逐行等价**，因此 prebuilt 的验证结论对 canonical 的运行时有效。
#
# 用法（在仓库根执行）：
#   docker build -f deploy/Dockerfile -t sketch-flight:1.0.0 .
#
# 前置：构建机上已有 node:24-bookworm-slim 与 python:3.12-slim 基镜像（或可联网 pull）。
# 说明：刻意不写 `# syntax=docker/dockerfile:1` 指令 —— 该前端镜像需从 Docker Hub 拉取，
#       在本机 TLS 超时；省略后使用 Docker 内置 frontend，行为等价（无 heredoc/高级特性）。
ARG NODE_IMAGE=node:24-bookworm-slim
ARG PYTHON_IMAGE=python:3.12-slim

# ============================================================================
# 阶段 1：前端构建（产出 /app/web/dist）
# ============================================================================
FROM ${NODE_IMAGE} AS web-build

WORKDIR /app/web

# 先单独拷贝清单，命中 Docker 层缓存：源码变更不触发 npm ci 重跑
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund

# 源码（.dockerignore 已排除 node_modules / dist 的干扰项）
COPY web/ ./
RUN npm run build

# ============================================================================
# 阶段 2：Python 运行时（单容器同时托管 dist / api / media / ws）
# ============================================================================
FROM ${PYTHON_IMAGE} AS runtime

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    MALLOC_ARENA_MAX=2 \
    SKETCH_ENV=production \
    SKETCH_DATA_DIR=/app/data \
    SKETCH_MEDIA_DIR=/app/data/media \
    TZ=Asia/Shanghai

WORKDIR /app

# Python 依赖（canonical 走 PyPI；离线场景用 Dockerfile.prebuilt + deploy/wheels/）
COPY server/requirements.txt /tmp/requirements.txt
RUN python -m pip install --no-cache-dir -r /tmp/requirements.txt \
 && rm -f /tmp/requirements.txt

# 前端产物：只从构建阶段取 dist，node_modules 不进最终镜像
COPY --from=web-build /app/web/dist ./web/dist

# 后端源码
COPY server/ ./server

# 非 root 运行（uid/gid 10001，与 docker-compose.yml 的 user 一致）
RUN groupadd --system --gid 10001 sketch \
 && useradd --system --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin sketch \
 && mkdir -p /app/data/media \
 && chown -R 10001:10001 /app/data

USER 10001:10001

# uvicorn 的工作目录必须是 /app/server：app.config 的默认 SKETCH_WEB_DIST 由
# PROJECT_ROOT(/app) 派生为 /app/web/dist，与上面的 COPY 目标一致。
WORKDIR /app/server

EXPOSE 8000

# 健康检查不用 curl（slim 镜像没有 curl），用 Python 标准库
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=3)" || exit 1

# --ws-max-size 65536：IMPL-ADDENDUM A5 / A7-R-04（WS 单帧 64KB）
# --limit-concurrency 64：SEC R-04 并发上限
# workers 必须为 1（SQLite 单写者 + 内存 WS 广播），故不使用 --workers 参数
CMD ["python","-m","uvicorn","app.main:app","--host","0.0.0.0","--port","8000","--ws-max-size","65536","--limit-concurrency","64"]
