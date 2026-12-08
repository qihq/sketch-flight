# 彩绘飞翔 · 部署指南（群晖 DS918+ / Docker）

目标形态：**单容器**跑完整服务（FastAPI 同时托管前端静态资源、`/api`、`/media`、`/ws/sky`），数据落在 NAS 挂载卷里，对外只经群晖反向代理暴露。

## 0. 前置条件

| 项 | 要求 |
|---|---|
| 机型 | 群晖 DS918+（或任意 x86_64 + Docker） |
| 系统 | DSM 7.x + Container Manager（旧名 Docker 套件） |
| 内存 | 容器上限 **256 MB**（`mem_limit: 256m`，禁止 swap 兜底） |
| 端口 | 容器内 `8000`；宿主侧**只绑 `127.0.0.1`** |
| 目录 | 持久化数据目录，建议 `/volume1/docker/sketchflight/data` |
| 构建 | 需要 `web/dist`（宿主或另一台机器上构建）与 `server/` 源码 |

## 1. 群晖 Container Manager 部署步骤

1. **建数据目录**（SSH 或 File Station）
   ```bash
   sudo mkdir -p /volume1/docker/sketchflight/data
   sudo chown -R 10001:10001 /volume1/docker/sketchflight/data
   ```
2. **把仓库放到 NAS**（建议 `/volume1/docker/sketchflight/repo`），或在本机构建好镜像后用 `docker save` / `docker load` 配送。
3. **构建镜像**（二选一，见 §3）：
   ```bash
   docker build -f deploy/Dockerfile.prebuilt -t sketch-flight:local .
   ```
4. **启动容器**（在仓库根执行；`docker-compose.yml` 已含安全与资源限制）
   ```bash
   SKETCH_DATA_HOST=/volume1/docker/sketchflight/data \
     docker compose -f deploy/docker-compose.yml up -d
   ```
5. **确认健康**（在 NAS 本机执行，因为端口只绑回环）
   ```bash
   curl -fsS http://127.0.0.1:8000/api/health
   # {"ok":true,"db":"ok","version":"2.0.1","time":"2026-…Z"}
   docker compose -f deploy/docker-compose.yml ps   # 状态应为 healthy
   ```
6. **在 DSM 图形界面里**也可以在 Container Manager → 项目 → 新增，选择该 compose 文件；但 `SKETCH_DATA_HOST` 等变量建议用「环境」页签填，避免默认值 `../data` 落到仓库目录里。

`docker-compose.yml` 关键字段（不复制全文，改配置前请读原文件）：

| 字段 | 值 | 意义 |
|---|---|---|
| `image` | `sketch-flight:${SKETCH_TAG:-local}` | 镜像名，可用 `SKETCH_TAG` 打版本 |
| `mem_limit` / `memswap_limit` | `256m` / `256m` | 硬上限，超了 OOM 早失败 |
| `cpus` | `2.0` | CPU 上限 |
| `ports` | `127.0.0.1:8000:8000` | **只绑回环**，必须经反代 |
| `volumes` | `${SKETCH_DATA_HOST:-../data}:/app/data` | 数据卷 |
| `user` | `10001:10001` | 非 root |
| `read_only` + `tmpfs /tmp:16m` | — | 根文件系统只读，临时目录走内存 |
| `cap_drop: ALL` + `no-new-privileges` | — | 丢全部 capability |
| `healthcheck` | 30 s 间隔（`urllib` 探 `/api/health`） | slim 镜像无 curl |
| `restart` | `unless-stopped` | 崩溃自愈 |

## 2. 反向代理：HTTPS 与 WSS

> 因为容器只绑 `127.0.0.1:8000`，**iPad 要访问就必须配反向代理**；这也是防止误暴露的第一道门。

### 2.1 DSM 反向代理（推荐）

控制面板 → **登录门户** → **高级** → **反向代理** → 新增：

| 项 | 值 |
|---|---|
| 来源协议 / 端口 | `HTTPS` / `443`（域名填 `sketch.example.com`） |
| 目的地协议 / 端口 | `HTTP` / `localhost` / `8000` |
| HSTS / HTTP/2 | 按需开启（应用本身已发安全头） |

- **WebSocket**：DSM 7 的反向代理会透传 `Upgrade` / `Connection` 头，`/ws/sky` 可直接工作；若大屏频繁掉线，优先排查超时与网络，而不是头缺失。
- **超时**：DSM 界面不暴露 `proxy_read_timeout`。客户端每 **25 s** 发一次 `ping`，小于常见反代默认 60 s 空闲超时，因此默认配置通常够用；如需显式放宽到 **3600 s**，用自建 nginx（下节）或修改 DSM 的 nginx 模板（升级会被覆盖，需自行记录）。
- 证书：DSM → 安全性 → 证书，用 Let's Encrypt 或导入证书，并把该反向代理绑定到证书。

### 2.2 自建 nginx 等价配置

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name sketch.example.com;
    ssl_certificate     /etc/nginx/certs/fullchain.pem;
    ssl_certificate_key /etc/nginx/certs/privkey.pem;

    client_max_body_size 8m;          # 与后端 multipart 上限一致

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;     # 长连接 / 大文件
        proxy_send_timeout 3600s;
    }

    location /ws/ {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade    $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host       $host;
        proxy_read_timeout 3600s;     # WebSocket 长连接
    }
}
```

## 3. 两种镜像构建方式

| 方式 | 文件 | 适用 | 命令 |
|---|---|---|---|
| **canonical（联网多阶段）** | `deploy/Dockerfile` | 构建机可访问 Docker Hub / npm / PyPI | `docker build -f deploy/Dockerfile -t sketch-flight:local .` |
| **prebuilt（离线）** | `deploy/Dockerfile.prebuilt` | 容器内无法 `npm ci`、Docker Hub 拉取超时、群晖离线 | `docker build -f deploy/Dockerfile.prebuilt -t sketch-flight:local .` |

prebuilt 方式的前置（缺一不可）：

1. 宿主已构建前端：`npm --prefix web run build` → 生成 `web/dist`。
2. `deploy/wheels/` 内已有 Linux `manylinux` wheel（当前 24 个文件）；否则会**回退联网 pip**（离线环境会失败）。
3. 构建上下文含 `server/` 源码。

**本机已验证的方式**：`Dockerfile.prebuilt`。交付期实测镜像 `sketch-flight:local` 约 **258 MB**，容器 `healthy`，`docker stats` 内存约 **41 MB**（上限 256 MB），安全响应头齐全。canonical 多阶段构建本机因网络未能实跑（**未实跑**）。

> 两种 Dockerfile 的后端运行参数一致：`python -m uvicorn app.main:app --host 0.0.0.0 --port 8000 --ws-max-size 65536 --limit-concurrency 64`，`USER 10001:10001`。**必须单 worker**：`app/main.py` 启动自检会检测 `--workers` / `WEB_CONCURRENCY≠1` 并报错（多进程会丢 WS 广播）。

## 4. 数据目录与权限

- 镜像内固定用户 **`uid=10001` / `gid=10001`**（**不是** PUID/PGID 变量），compose 里再显式声明一次 `user: "10001:10001"`。
- 宿主数据目录必须可被 10001 写入，否则启动自检（写-删探针）失败：
  ```bash
  sudo chown -R 10001:10001 /volume1/docker/sketchflight/data
  sudo chmod -R u+rwX /volume1/docker/sketchflight/data
  ```
- 目录布局（容器内 `/app/data`）：
  ```
  /app/data/sketch_flight.db          # SQLite（WAL，运行时伴随 -wal / -shm）
  /app/data/media/<UTC 年月>/<飞机ID>/<kind>-<sha8>.<ext>
  /app/data/tmp/                      # 上传临时文件（可清空）
  ```
- 根文件系统只读，所以**除 `/app/data` 与 `/tmp`（tmpfs 16 MB）之外不可写**；如需改 `SKETCH_DATA_DIR`，同时改 compose 的 `volumes`。
- 开发期（非容器）默认数据目录是 `server/data/`（相对 `server/` 解析）；容器里由 `SKETCH_DATA_DIR=/app/data` 覆盖。这是两套默认值，排查「数据找不到」时先确认在哪套。

## 5. 备份、升级与回滚

**备份**（停止容器最稳；不停机用 SQLite 在线备份）：

```bash
# 数据库：一行完成一致性备份
python3 -c "import sqlite3; s=sqlite3.connect('/volume1/docker/sketchflight/data/sketch_flight.db'); d=sqlite3.connect('/volume1/docker/sketchflight/backup.db'); s.backup(d); d.close(); s.close()"
# 媒体文件不在库里，单独整目录复制
sudo cp -a /volume1/docker/sketchflight/data/media /volume1/docker/sketchflight/backup-media
```

**升级**：拉取/替换源码 → 重新 `npm --prefix web run build` → `docker build ... -t sketch-flight:<新tag>` → `SKETCH_TAG=<新tag> docker compose -f deploy/docker-compose.yml up -d`。数据卷不动，数据库迁移在启动时自动执行。

**回滚**：`SKETCH_TAG=<旧tag> docker compose -f deploy/docker-compose.yml up -d`。若新版本已迁移数据库结构，回滚前请先用备份恢复数据库（迁移只增不改，但旧代码可能不认新列）。

## 6. 内存 256 MB 说明

- 上限 256 MB 是为 DS918+ 上与其他套件共存留余量；实测常驻约 **41 MB**。
- 必须 `workers=1`：多进程会让 WS 广播分裂、内存翻倍。
- 已设 `MALLOC_ARENA_MAX=2` 压制 glibc arena 膨胀；`--limit-concurrency 64` 防并发上传把内存拉爆。
- 上传大文件时内存会短暂上升（整包上限 8 MB），若与其他服务争内存，可把 `mem_limit` 提到 `384m`。

## 7. 安全红线（务必逐条遵守）

1. **端口只绑 `127.0.0.1`**。不要把 `ports` 改成 `0.0.0.0:8000:8000`，也不要在路由器上把 8000 直接转发到公网。
2. **未启用反向代理认证前，禁止对外映射**。本应用是「局域网可信」模型：`X-Device-Role` 头可被伪造，它只是 UI 开关，**不是安全边界**。若需公网访问，请先在 DSM 反代上加 Basic Auth / 访问码 / 或只允许内网 IP。
3. `/media` 只能通过固定路径形态访问（含软删可见性校验），不要额外加静态目录映射绕过它。
4. **CSP 只在生产环境注入**（`SKETCH_ENV=production`，compose 已设）：
   `default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' ws: wss:; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'`
   同时带 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Permissions-Policy: geolocation=(), camera=(), microphone=(self)`；`/api/*` 带 `Cache-Control: no-store`。生产环境还会关闭 `/docs`、`/redoc`、`/openapi.json`。
5. 容器不要加 `privileged`，不要挂载 `/var/run/docker.sock`，不要提权到 root。
6. 数据目录含孩子的手绘与录音，属隐私数据：备份文件不要上传到公有云。

## 8. 部署后验收

```bash
bash deploy/smoke.sh                                              # 冒烟：health / 幂等 / SPA / 媒体可写
SMOKE_MODE=external SMOKE_BASE_URL=http://127.0.0.1:8000 bash deploy/smoke.sh   # 只测已运行的实例
SMOKE_KEEP=1 bash deploy/smoke.sh                                 # 失败时保留容器排查
```

Smoke 覆盖：`GET /api/health` 为 `200` 且 `db:"ok"`、`POST /api/profiles` 建档、同 `client_id` 两次 `POST /api/planes` 得 `201` 然后 `200` 且同一 id、`GET /` 返回 SPA、容器内 uid 10001 可写 `/app/data/media`、`/ws/sky` 升级握手（后端未挂载时记 SKIP 不算失败）。


---

## 附：HTTPS / WSS 反向代理（让 PWA 与离线可用）

iPad Safari 只在**安全上下文（HTTPS）**下允许注册 Service Worker、添加到主屏幕与离线使用。
明文 HTTP 只能用于开发调试。下面给出一套不侵入原有站点的做法（以群晖 DSM 的 nginx 为例）。

1. **复用一张受信证书**（例如 Let's Encrypt 签给某个 DDNS 域名的证书），确认证书路径可读：

   ```
   ssl_certificate     /path/to/cert/fullchain.pem;
   ssl_certificate_key /path/to/cert/privkey.pem;
   ```

2. **新建独立 server 块**（不要改 DSM 默认的 443/5001 站点），监听一个**已做端口转发的端口**：

   ```nginx
   server {
       listen <PORT> ssl;
       server_name <YOUR_DOMAIN>;

       ssl_protocols TLSv1.2 TLSv1.3;
       add_header Strict-Transport-Security "max-age=31536000" always;
       client_max_body_size 16m;          # 拍照原图 3MB + multipart 余量

       location / {
           proxy_http_version 1.1;
           proxy_set_header Host              $http_host;
           proxy_set_header X-Real-IP         $remote_addr;
           proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
           proxy_set_header X-Forwarded-Proto $scheme;
           # WebSocket（/ws/sky 大屏实时联动）
           proxy_set_header Upgrade           $http_upgrade;
           proxy_set_header Connection        "upgrade";
           proxy_read_timeout  3600s;
           proxy_send_timeout  3600s;
           proxy_buffering off;
           proxy_pass http://127.0.0.1:8000;
       }
   }
   ```

3. 校验并重载：

   ```bash
   nginx -t && systemctl reload nginx      # 或 nginx -s reload
   ```

4. 验证：

   ```bash
   curl -sI https://<YOUR_DOMAIN>:<PORT>/api/health     # 200，证书无告警
   # 浏览器打开后确认：navigator.serviceWorker.ready 能 resolve、window.isSecureContext === true
   ```

**注意**：`X-Forwarded-Proto $scheme` 会让后端识别「本次请求是 HTTPS」，从而在 CSP 中追加
`upgrade-insecure-requests`（该指令在明文 HTTP 下会导致静态资源被强制升级为 https 而白屏，
所以后端按协议条件下发，见 `server/app/security.py` 注释）。

> 若你使用的是 DSM：把上面的 server 块存为 `sites-enabled/server.sketch-flight.conf`，
> 并把证书/域名/端口换成自己的；建议同时保留一份一次性恢复脚本，DSM 升级后重跑即可。
