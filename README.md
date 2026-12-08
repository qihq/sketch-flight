# 彩绘飞翔 / Sketch Flight

> 家庭私人版 teamLab「彩绘飞翔」：孩子在 iPad 上随手画一架飞机，校准机头、起个名字、录一段引擎声，点「发射起飞」——
> 飞机带着彩色拉烟飞进 2D 绘本风蓝天，并**实时同步到客厅电视/PC 大屏**；所有手绘作品永久归档到 NAS「数字机库」。
>
> A family-private teamLab-style "Sketch Flight": kids draw a plane on an iPad, align its nose, name it,
> record an engine sound, and hit **Launch** — the plane takes off with a colorful contrail into a
> storybook-style 2D sky, **streamed live to the living-room TV**, with every drawing archived in a NAS "digital hangar".

**当前版本：v2.0.1（2026-12-08）** —— 画室四层画布 + 四种笔刷 / 油漆桶 / 贴纸 / 6 套临摹模板、纸画去底擦除与还原精修、4 种飞行风格与天气彩蛋、`/screen` 兄弟同屏互动。v2.0.1 修复「手机/PWA 升级后仍显示旧版本」：SW 主动检查更新 + 天空 HUD 版本号 + 「发现新版本，点这里更新」。v1 部署可直接升级：数据库启动时自动幂等补列，无需手工迁移。变更见 [docs/CHANGELOG.md](docs/CHANGELOG.md)。

**Current version: v2.0.1 (2026-12-08)** — a 4-layer studio with 4 brushes, paint-bucket fill, stamps and 6 tracing templates; cutout erase/restore repair; 4 flight styles with weather surprises; sibling play on `/screen`. v2.0.1 fixes "phone/PWA still shows the old build after upgrade": proactive service-worker update checks, a build version badge in the sky HUD, and a "new version — tap to update" banner. Upgrading an existing v1 deployment is safe: the database is migrated automatically at startup. See [docs/CHANGELOG.md](docs/CHANGELOG.md).

[中文](#中文) · [English](#english)

---

## 中文

### 它解决什么

纸上的飞机只能在纸上飞。这个项目把它变成**家里的一件会动的作品**：孩子画完就发射，飞机在大屏上真实出现；
断网也能继续画、继续发射，网络恢复后自动补同步到 NAS；作品按孩子分档案、永久保存、可随时召回。

### 核心体验 3 步

1. **画** —— 指尖或 Apple Pencil 画飞机（压感笔触、可开临摹线、可拍照去白底）。
2. **校准发射** —— 转机头对准红色箭头 → 起名字 → 录音或选合成音 → 点「发射起飞！」
3. **飞进客厅大屏** —— 飞机从屏幕左下角冲上云层；同一局域网打开 `/screen` 的电视立刻播放高光入场与引擎声。

### 功能

- **四种天空主题**：晴空 / 晚霞 / 极光 / 星空（渐变、云层、双层波浪山丘、日月、星辰、极光带，一键循环）
- **双飞行模式**：巡航（点击飞机翻筋斗 + 粒子烟花）/ 驾驶（拖拽、键盘 WASD/方向键、iPad 陀螺仪，撞星星 +1、彩虹圈 +3）
- **手绘画室**：`perfect-freehand` 压感笔迹、临摹线（导出不含）、仅笔防误触、10 色蜡笔盘、3 档笔粗、橡皮、撤销、清空二次确认
- **v2 画室进阶**：4 层 Canvas 架构（导出只合成底图 + 绘画层，临摹层绝不进导出）；蜡笔 / 马克笔 / 彩虹笔 / 星尘笔 4 种儿童笔刷；油漆桶填色（非递归扫描线泛洪 + 1px 防白边）；10 枚飞机部件与装饰贴纸（拖动 / 缩放 / 旋转 / 盖章进画）；6 套临摹线稿模板（空白 / 喷气机 / 双翼机 / 火箭 / 直升机 / 热气球，0 / 25% / 50% 透明度）；混合快照撤销 + 重做（20 步，填色与贴纸同样可撤）
- **白纸去底**：边缘采样 + 亮度/饱和度阈值 + BFS 泛洪，强度滑杆实时预览；照片导入后仍可补画
- **v2 去底精修**：擦除笔（擦掉台灯阴影）/ 还原笔（刷回被误抠的浅色机翼），3 档笔刷 + 独立撤销；自动提亮（饱和度 +15% / 对比度 +10%，默认开）与 1px 边缘柔化；保留「不去底，直接裁剪起飞」兜底
- **校准与发射**：Alpha 裁边 → 长边 ≤512px 透明 PNG → 左转/右转 45°、水平翻转、随机童趣名、录音 ≤3 秒（mp4/webm 自动降级）或 3 种 Web Audio 合成音兜底
- **v2 飞行玩法**：4 种飞行风格（喷气机 / 螺旋桨 / 太空火箭 / 热气球）在速度、入场、尾迹、粒子上一眼可辨；自动从画作提取主色作为拉烟色；每 35~60 秒一次无惩罚天气彩蛋（彩虹雨云 / 友好 NPC 问好 / 极光星空流星雨）
- **数字机库**：响应式 2/3 列网格、飞行中/停机坪状态角标、召回/起飞、驾驶、下载 PNG、软删除 + 回收站恢复
- **多孩子档案**：无密码、选择即进入、最多 8 个、作品按档案隔离
- **离线优先**：IndexedDB 六 store + 6 类 outbox 队列，断网可画/可校准/可发射/可进机库，联网后六触发点自动补同步（iOS 无 Background Sync，走 online/visibilitychange/focus/启动/定时/手动）
- **多端联机**：`/ws/sky` 原生 WebSocket 广播，iPad 发射 → 大屏 ≤1 秒入场（`launch` 事件由服务端用 DB 权威数据补全 `sprite_url` 与风格字段）；广播排除发送端自身（防重影）
- **v2 兄弟同屏**：`/screen` 同屏上限 8 架（超出时最早一架平滑飞出）；两机相遇 <120px 触发爱心/彩虹烟花；巡航点击飞机 → 最近一架编队伴飞 8 秒
- **大屏模式**：`/screen` 只读、无创作入口、极简角标、断线自动重连、3 秒隐藏鼠标
- **PWA**：可「添加到主屏幕」standalone 运行、应用壳离线缓存

### 技术栈

| 层 | 组件与版本 |
|---|---|
| 前端 | React 19.3.1 · TypeScript 5.9.3 · Vite 7.3.8 · Tailwind CSS 3.4.19 · vite-plugin-pwa 2.0.0 · perfect-freehand 1.2.3 · lucide-react 1.86.0 |
| 后端 | Python 3.12 · FastAPI 0.165.0 · Uvicorn 0.55.0 · Pydantic 2.14.4 · SQLite（WAL） |
| 架构 | 单进程同域托管：FastAPI 同时服务 `web/dist` 静态资源、`/api`、`/media`、`/ws/sky`，无跨域 |
| 部署 | Docker 单容器 · 内存上限 256MB · 非 root（uid/gid 10001）· read-only 根文件系统 · 群晖 Container Manager |
| 数据 | SQLite（`profiles` / `planes` / `plane_assets` / `events`）· 媒体按 `media/<UTC YYYY-MM>/<planeId>/<kind>-<sha8>.<ext>` 落盘 |

### 目录结构

```
sketch-flight/
├─ web/                    React 前端（PWA，可安装到 iPad 主屏幕）
│  ├─ src/
│  │  ├─ engine/           天空渲染引擎（视差分层 / 粒子 / 收集物 / 尾迹）
│  │  ├─ sky/              主界面：HUD、提示条、底部操作坞
│  │  ├─ studio/           手绘画室（压感笔迹 / 撤销栈 / 去底）
│  │  ├─ launch/           校准弹窗、录音、合成音、发射流水线
│  │  ├─ hangar/           数字机库与回收站
│  │  ├─ screen/           /screen 大屏只读视图
│  │  ├─ profile/          多孩子档案选择
│  │  ├─ ui/               19 个纯展示组件（含无障碍与 44px 热区）
│  │  └─ lib/              api / db(IndexedDB) / sync(outbox) / audio / image / settings
│  └─ public/icons/        PWA 图标
├─ server/                 FastAPI 后端
│  ├─ app/                 main / routes_* / repository / storage / security / ws / errors
│  ├─ tests/               pytest 71 用例（API / 边界 B-01~B-16 / 安全 / WS）
│  └─ scripts/             可复跑自检脚本（数据层 / WS / 安全 / 冒烟）
├─ deploy/                 Dockerfile（多阶段）/ Dockerfile.prebuilt（离线）/ compose / smoke.sh
├─ docs/                   README / 用户手册 / API / 部署 / 真机手测清单 / 测试报告 / 推送说明
└─ tools/                  github-tunnel.py（受限网络下的 SOCKS5 over SSH 隧道）
```

### 快速开始

```bash
# 1) 前端
cd web
npm install
npm run build          # 产物在 web/dist

# 2) 后端（Python 3.12）
cd ../server
python -m venv .venv
.venv/Scripts/pip install -r requirements.txt      # Linux/macOS: .venv/bin/pip
.venv/Scripts/python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

打开 <http://127.0.0.1:8000/>，大屏打开 <http://127.0.0.1:8000/screen>。

> PWA 安装与离线能力需要**安全上下文（HTTPS）**；局域网明文 HTTP 仅可用于开发调试。
> 部署形态与反向代理（含 WebSocket 升级头）见 [docs/DEPLOY.md](docs/DEPLOY.md)。

### 部署（Docker / 群晖）

```bash
# 有网络的环境：多阶段构建（容器内 npm ci + 构建前端）
docker build -f deploy/Dockerfile -t sketch-flight:latest .

# 离线/弱网环境：宿主机先构建 dist，再用 prebuilt 变体 + 离线 wheels
npm --prefix web run build
pip download -r server/requirements.txt -d deploy/wheels \
  --platform manylinux2014_x86_64 --python-version 3.12 --only-binary=:all:
docker build -f deploy/Dockerfile.prebuilt -t sketch-flight:latest .
```

`deploy/docker-compose.yml` 已内置 `mem_limit: 256m`、`read_only`、`cap_drop: ALL`、`no-new-privileges`、健康检查与日志轮转。

### 实测状态

| 项 | 结果 |
|---|---|
| 前端类型检查 / 构建 | `tsc --noEmit` 0 error；`vite build` 成功（v2.0：JS 532 kB / gzip 167 kB，CSS 49 kB） |
| 后端测试 | `pytest` **99 passed**（含 v2 字段 / 老库迁移 / WS enrichment） |
| 纯函数自检 | `floodfill-selfcheck` **38/38**、`color-selfcheck` **20/20**（可直接 `node` 复跑） |
| 真浏览器 E2E（v2） | 档案 → v2 画室（模板/笔刷/填色/贴纸/撤销重做）→ 4 风格发射 → 落库 → `/screen` 实时收到补全广播：**27/27 PASS**，0 console 报错 |
| PWA 更新（v2.0.1） | 旧版 PWA 在 NAS 升级后自动刷新到 v2.0.1：HTTPS 真机原地址 **5/5**、本地 SW 机制 **11/11**；HUD 显示版本砖；0 console error |
| 容器 | 镜像 259MB，`healthy`，常驻内存 **41MB / 256MB**，`read_only` 下正常运行 |
| NAS 实机部署（DSM 7.4） | **v2.0.1 已上线**，`/api/health` 返回 `version 2.0.1`；旧库启动自动补列（`schema_version` 仍为 1），7 架飞机 / 1 个档案 / 10 个素材零丢失，`/media` 精灵 200；升级前已热备 `data.bak-v1-*` / `data.bak-v2.0.0-*` |
| 真浏览器 E2E（v1 回归） | 建档案 → 画 → 校准 → 发射 → 飞行 → 机库 → `/screen` 只读：15/15 PASS |
| PWA（HTTPS） | Service Worker 激活、`isSecureContext`、manifest 可访问、**断网 reload 仍渲染** |
| 离线全链路 | 断网画画 → 校准 → 发射 → 机库「离线可用」：7/7 PASS |

**未实测**（如实标注）：iPad 真机（Pencil 压感/掌拒/陀螺仪/PWA 安装）、iOS 录音、真实 GPU 上的 60fps 帧率采样、群晖真机反向代理 WSS —— 手测步骤见 [docs/MANUAL-TEST.md](docs/MANUAL-TEST.md)。

### 安全模型（重要，请读）

这是一个**家庭局域网**应用，默认**没有账号体系**：

- 多孩子「档案」是**轻量档案**，不是安全鉴权（无密码）。
- 请求头 `X-Device-Role: creator|screen` 只用于**防误触**（大屏只读），**可被伪造，不是安全边界**。
- 因此：**不要把服务直接暴露到公网**。若需外网访问，请放在带认证的反向代理之后（如群晖反向代理 + Basic Auth / 访问码）。
- 已内置：路径穿越五步校验、上传魔数与尺寸校验、统一错误信封、限流、安全响应头与 CSP、非 root + read-only 容器。

### 已知限制

- iOS 无 Background Sync API，离线队列在「联网/切回前台/获得焦点/启动/定时/手动」时补同步。
- 未安装到主屏的 Safari 站点，索引库可能在长期不访问后被系统清理（建议安装到主屏）。
- 单 uvicorn worker + SQLite 单写者，适合家庭规模（单档案 ≤500 架），不适合多租户。

### 文档

[docs/USER-GUIDE.md](docs/USER-GUIDE.md)（家长 + 孩子使用）· [docs/API.md](docs/API.md)（REST + WS + 错误码）·
[docs/DEPLOY.md](docs/DEPLOY.md)（部署与反代）· [docs/MANUAL-TEST.md](docs/MANUAL-TEST.md)（真机手测清单）·
[docs/TEST-REPORT.md](docs/TEST-REPORT.md)（测试报告）· [docs/CHANGELOG.md](docs/CHANGELOG.md) · [docs/GITHUB-PUSH.md](docs/GITHUB-PUSH.md)（网络受限时的推送方案）

---

## English

### What it is

Paper planes stay on paper. This project turns a child's drawing into **a living thing in the house**:
they draw, launch, and the plane really appears on the living-room TV. It keeps working offline
(draw / calibrate / launch), then syncs to the NAS when the network is back; every artwork is archived
per child profile and can be recalled at any time.

### The 3-step experience

1. **Draw** — finger or Apple Pencil, with pressure-sensitive strokes, optional tracing outline, and photo import with white-background removal.
2. **Calibrate & launch** — rotate the nose to the red arrow, name the plane, record an engine sound (or pick a synthesized one), hit **Launch**.
3. **Fly into the big screen** — the plane swoops in from the bottom-left corner; any `/screen` tab on the same LAN instantly plays the entrance animation and engine sound.

### Features

- **4 sky themes** — Clear / Sunset / Aurora / Starry night (gradients, clouds, two-layer rolling hills, sun/moon, stars, aurora ribbons)
- **2 flight modes** — Cruise (tap a plane for a loop-the-loop + particle burst) / Pilot (drag, WASD/arrows, iPad gyroscope; ★ +1, rainbow ring +3)
- **v2 studio upgrade** — 4-layer canvas (only base + paint layers are exported; the tracing layer never is); crayon / marker / rainbow / sparkle brushes; paint-bucket fill (non-recursive scanline flood fill + 1px anti-white-gap pass); 10 plane-part & decoration stamps (drag / scale / rotate / stamp into the painting); 6 tracing templates (blank / jet / biplane / rocket / helicopter / balloon) at 0 / 25% / 50% opacity; hybrid snapshot undo **+ redo** (20 steps, fill & stamps included)
- **v2 cutout repair** — erase brush (remove lamp shadows) and restore brush (paint back mis-cut pale wings) with 3 brush sizes and a separate undo; auto brighten (saturation +15% / contrast +10%, default on) and 1px edge softening; the “skip cutout” fallback is still there
- **Calibration & launch** — alpha trim → max edge 512px transparent PNG → rotate ±45° / flip / random cute name / record ≤3s engine sound (mp4→webm fallback) or 3 Web Audio synth presets
- **v2 flight styles** — jet / prop / rocket / balloon differ in cruise speed, entry, trails and particles; the dominant artwork colour is extracted automatically and used as the contrail colour; a non-punitive weather surprise every 35–60s (rainbow cloud / friendly NPC greeting / meteor shower on aurora & night themes)
- **Digital hangar** — responsive 2/3-column grid, flying/parked badges, recall/launch, pilot, download PNG, soft delete + trash restore
- **Multi-child profiles** — passwordless, up to 8, per-profile artwork isolation
- **Offline-first** — 6 IndexedDB stores + a 6-kind outbox queue; draw/calibrate/launch/browse offline, auto-flush on six triggers (no Background Sync on iOS)
- **Multi-device sync** — native WebSocket broadcast on `/ws/sky`; launch on iPad appears on `/screen` within a second (the server enriches the broadcast with the real `sprite_url` and style fields); the sender is excluded to avoid double rendering
- **v2 sibling play** — `/screen` caps at 8 planes (the oldest glides out smoothly); two planes closer than 120px burst a heart/rainbow firework; tapping a cruising plane makes the nearest one fly in formation for 8s
- **Big-screen mode** — `/screen` is read-only, no creation entry points, minimal badge, auto-reconnect, cursor hides after 3s
- **PWA** — installable to the iPad home screen, offline-capable app shell

### Tech stack

| Layer | Components & versions |
|---|---|
| Frontend | React 19.3.1 · TypeScript 5.9.3 · Vite 7.3.8 · Tailwind CSS 3.4.19 · vite-plugin-pwa 2.0.0 · perfect-freehand 1.2.3 · lucide-react 1.86.0 |
| Backend | Python 3.12 · FastAPI 0.165.0 · Uvicorn 0.55.0 · Pydantic 2.14.4 · SQLite (WAL) |
| Architecture | Single process, same origin: FastAPI serves `web/dist`, `/api`, `/media` and `/ws/sky` — no CORS |
| Deployment | One Docker container · 256MB memory cap · non-root (uid/gid 10001) · read-only rootfs · Synology Container Manager |
| Data | SQLite (`profiles` / `planes` / `plane_assets` / `events`) · media at `media/<UTC YYYY-MM>/<planeId>/<kind>-<sha8>.<ext>` |

### Quick start

```bash
cd web && npm install && npm run build

cd ../server
python -m venv .venv
.venv/Scripts/pip install -r requirements.txt     # Linux/macOS: .venv/bin/pip
.venv/Scripts/python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

Open <http://127.0.0.1:8000/>; open `/screen` for the big screen.

> PWA install and offline support require a **secure context (HTTPS)**; plain HTTP on a LAN is for development only.
> See [docs/DEPLOY.md](docs/DEPLOY.md) for the container and the reverse-proxy (WebSocket upgrade headers) setup.

### Deployment

```bash
# With network access: multi-stage build (npm ci + build inside the image)
docker build -f deploy/Dockerfile -t sketch-flight:latest .

# Offline/slow network: build dist on the host, then use the prebuilt variant + offline wheels
npm --prefix web run build
pip download -r server/requirements.txt -d deploy/wheels \
  --platform manylinux2014_x86_64 --python-version 3.12 --only-binary=:all:
docker build -f deploy/Dockerfile.prebuilt -t sketch-flight:latest .
```

`deploy/docker-compose.yml` ships with `mem_limit: 256m`, `read_only`, `cap_drop: ALL`,
`no-new-privileges`, healthcheck and log rotation.

### Verification status

| Item | Result |
|---|---|
| Type-check / build | `tsc --noEmit` 0 errors; `vite build` succeeds (v2.0: JS 532 kB / gzip 167 kB, CSS 49 kB) |
| Backend tests | `pytest` **99 passed** (v2 fields / legacy-DB migration / WS enrichment included) |
| Pure-function self-checks | `floodfill-selfcheck` **38/38**, `color-selfcheck` **20/20** (rerunnable with `node`) |
| Browser E2E (v2) | profile → v2 studio (templates / 4 brushes / fill / stamps / undo-redo) → 4 flight styles → launch → DB round-trip → `/screen` receives the enriched live broadcast: **27/27 PASS**, 0 console errors |
| PWA update (v2.0.1) | An old installed PWA auto-refreshes to v2.0.1 after a NAS upgrade: HTTPS origin **5/5**, local SW mechanism **11/11**; build version badge in the HUD; 0 console errors |
| Container | 259MB image, `healthy`, **41MB / 256MB** resident memory, runs under `read_only` |
| NAS deployment (DSM 7.4) | **v2.0.1 live**, `/api/health` returns `version 2.0.1`; legacy DB migrated in place (still `schema_version=1`), 7 planes / 1 profile / 10 assets preserved, `/media` sprite 200; hot backups `data.bak-v1-*` / `data.bak-v2.0.0-*` taken before upgrades |
| Browser E2E (v1 regression) | profile → draw → calibrate → launch → fly → hangar → read-only `/screen`: 15/15 PASS |
| PWA (HTTPS) | Service worker active, `isSecureContext`, manifest served, **reload renders while offline** |
| Offline full chain | Offline draw → calibrate → launch → hangar ("offline ready"): 7/7 PASS |

**Not yet tested** (stated honestly): real iPad (Pencil pressure, palm rejection, gyroscope, PWA install),
iOS recording, 60fps sampling on a real GPU, and Synology reverse-proxy WSS on real hardware — see [docs/MANUAL-TEST.md](docs/MANUAL-TEST.md).

### Security model (please read)

This is a **home-LAN** application with **no account system** by default:

- Multi-child "profiles" are **lightweight profiles**, not authentication (no password).
- The `X-Device-Role: creator|screen` header is **anti-mis-touch UX**, **not a security boundary** — it can be forged.
- Therefore: **do not expose the service directly to the Internet.** If you need remote access, put it behind an
  authenticating reverse proxy (e.g. Synology reverse proxy + Basic Auth / access code).
- Built in: five-step path traversal checks, upload magic-byte and image-dimension validation, unified error envelope,
  rate limiting, security headers + CSP, non-root + read-only container.

### Known limitations

- iOS has no Background Sync API; the offline queue flushes on online / foreground / focus / startup / timer / manual action.
- Safari may evict IndexedDB for sites not installed to the home screen — installing the PWA is recommended.
- Single uvicorn worker + single SQLite writer: fine for a family (≤500 planes per profile), not for multi-tenant use.

---

## 说明 / Notes

本项目为家庭私人使用而写，**未附开源许可证**（保留所有权利）。若需复用请先联系作者。
Built for private family use; **no open-source license is attached** (all rights reserved). Please contact the author before reuse.
