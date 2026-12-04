# 变更记录

遵循语义化版本。日期为 UTC+8。

## v1.0.0 — 2026-12-03

首个交付版本。家庭私人使用，单容器部署在群晖 DS918+。

### 新增

- **创作闭环（M1）**：压感手绘画室（perfect-freehand）、临摹线、仅笔防误触、10 色 / 3 档笔粗、橡皮、撤销、清空；拍照去白底（边缘采样 + BFS 泛洪，强度可调）；自动裁边压缩至长边 ≤512px 透明 PNG；校准弹窗（左转 45° / 水平翻转 / 右转 45°）；随机童趣默认名；录音 3 秒 + 3 选 1 合成音兜底；发射入场动画；巡航模式（点击 → 360° 筋斗 + 彩烟 + 引擎声）；驾驶模式（拖拽 / 方向键 / 陀螺仪，星星 +1、彩虹圈 +3）。
- **归档与联机（M2）**：17 个 REST 端点；素材上传（sprite / original / audio，内容寻址 + sha256 去重）；`/media` 显式路由（路径白名单 + 软删可见性）；`POST /api/events` 事件广播；`/ws/sky`（11 类帧，含「排除发送者」自反排除 B-01）；`/screen` 只读大屏 + 入场动画 + 指数退避重连；档案 CRUD（≤8）与飞机配额（单档案 ≤500）；SQLite WAL 持久化。
- **离线优先（M3）**：Service Worker 预缓存 + PWA 可安装（standalone）+ manifest 快捷方式；IndexedDB 六表；outbox 队列与多触发点 flush；LWW 冲突合并；配额检查与清理；离线徽标。
- **部署（M4）**：`deploy/Dockerfile`（联网多阶段）与 `deploy/Dockerfile.prebuilt`（离线 wheels）；`docker-compose.yml`（256 MB 上限、非 root 10001、根只读、丢全部 capability、healthcheck、日志轮转）；`deploy/smoke.sh` 冒烟脚本。
- **安全**：统一错误信封（不泄露堆栈）、`X-Request-Id` 全响应、设备角色校验、限流（60 req/min、10 events/s）、生产 CSP 与安全响应头、`/docs` 生产关闭。
- **文档**：`README.md`、`docs/USER-GUIDE.md`、`docs/API.md`、`docs/DEPLOY.md`、`docs/CHANGELOG.md`。

### 已验证

- 前端 `tsc --noEmit` 0 error，构建产物 `web/dist` 11 个文件合计 540 739 B（JS 435 541 B / gzip 136 027 B，CSS 46 453 B）。
- 后端 `/api/health`、`/api/version`、`/`、`/screen` 返回 200；未知接口返回 404 JSON 信封；建档 201、screen 写操作 403。
- 幂等 upsert 201/200、CAS 409、软删 410、路径穿越 400、限流与角色守卫按契约工作。
- Docker 镜像 `sketch-flight:local` 258 MB，容器 healthy，内存约 41 MB（上限 256 MB）。
- `/ws/sky` 11 类帧与「排除发送者」自反排除用例通过。

### 已知限制

- **未实跑**：真机 iPad + Apple Pencil 未手测（触控/压感仅桌面与模拟验证）；60 fps 未做性能实测；canonical `Dockerfile` 多阶段构建因本机网络未跑通，已验证的是 `Dockerfile.prebuilt`。
- **未落地**：`server/tests/` 不存在，pytest 用例未编写；Playwright E2E 未固化为 CI，仅交付期人工冒烟。
- **未复测**：真实群晖环境下的 HTTPS/WSS 反向代理与 iPad 麦克风授权链路。
- 单进程架构：`workers` 必须为 1，无法水平扩展；WS 广播不跨进程。
- 无 `LICENSE` 文件，保留所有权利；不含多家庭、多租户、账号体系与访问控制。
- 每档案最多 500 架、最多 8 个档案、单次上传 ≤8 MB，均为硬限制。
