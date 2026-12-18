# 变更记录

遵循语义化版本。日期为 UTC+8。

## v2.2.0 — 2026-12-18

两件事：**机库会跨设备同步了（新增下行拉取）**，以及**画布可以最大化**。

### 新增：下行同步（服务端 → 本地）

- 之前只有 outbox 上行：每台设备的机库只读自己的 IndexedDB，所以 iPad 上「同步了以后」与电脑的机库内容不一样（服务器 / `/screen` 反而是全集）。现在 `web/src/lib/pull.ts` 负责拉取合并：
  - 进档案即拉一次；每 60 秒（页面可见时）、`online`、`visibilitychange` 也会拉；「立即同步」= 先 flush 上行，再拉取。
  - `GET /api/planes?include_deleted=true&with_assets=true`：**服务端 list 新增可选 `with_assets`**（默认 false，保持旧契约「列表 assets 留空」）；一次请求带回素材，避免逐架详情撞 `/api/*` 60 次/分钟限流。
  - 新飞机落本地 IndexedDB（`syncState=synced`），并把 sprite/audio 下载为本地 blob（离线也能显示 / 出声）；已有飞机按既有 LWW（`pickLwwWinner` / `mergePlane`）合并，保留 rotation / flipH / muted / isSample；本地仍有 pending / inflight outbox 的飞机本轮跳过。
  - 修 `listPlanes` 分页：响应字段是 `next_cursor`，原代码读 `nextCursor` 恒为 null（>100 架时只拿首页）。
- `/screen` 仍读服务器全量，不变；示例机（isSample）仍只存本地。

### 新增：画布最大化（画室顶栏 `studio-canvas-max`）

- 顶栏新增「画布最大化 / 还原画布」按钮（`aria-pressed`）。开启时收起：左导航轨、右侧临摹/笔粗面板、顶栏次要按钮（标题 / 临摹线 / 仅笔防误触 / 拍照去白底），只留 返回 / 还原画布 / 准备起飞；工具轨、色盘保留。
- 实测画纸面积（Chromium 视口）：桌面 1366×1024 874×656 → 1120×840（+64%）；**iPad 1024×768：409×307 → 793×595（+276%）** —— 原来 ≤1180 时右侧面板会掉到下方占 260px 高；手机竖屏不变（宽度已吃满）。

### 验证

- `tsc --noEmit` 0 error；`vite build` 成功；`pytest` 100 passed（新增 `with_assets` 用例）；`v2_smoke.py` 27/27。
- Playwright 新设备（空 IndexedDB）实测：加载后机库 3（示例）→ 5 架，含服务器拉下来的 2 架（blob 缩略图 naturalWidth 229/187），0 console/pageerror。
- 画布最大化三视口实测见上；还原后尺寸回原值。
- NAS 实机升级 v2.2.0 + GitHub 推送。

## v2.1.2 — 2026-12-17

示例飞机插画重做：改用图像生成的高质量绘本插画（透明 PNG），并修正红蜻蜓号机翼前掠的错误。

### 修复与改进

- **红蜻蜓号机翼方向修正**：v2.1.1 的手绘 SVG 里上/下翼与尾翼都朝机头方向前掠（画反了）。新插画机头朝右、双翼后掠向左、尾翼朝左，方向正确。
- **三张新插画**（`web/public/samples/`，600px 透明 PNG，已去白底并裁切）：
  - `sample-prop.png` 红蜻蜓号：红双翼 + 蜻蜓大眼 + 金色螺旋桨；
  - `sample-rocket.png` 彩虹火箭号：彩虹条纹 + 笑脸舷窗 + 红色鼻锥 + 尾焰；
  - `sample-balloon.png` 薄荷鲸鱼艇：薄荷鲸鱼 + 喷水 + 小吊篮。
- `web/src/art/samplePlanes.ts` 改为按 `flightStyle` 返回上述 URL（`/samples/*.png`）；机库与天空共用；PWA 预缓存按 `globPatterns` 自动收录（precache 17 项）。
- 通用兜底 SVG（无素材的非示例飞机）同步改为后掠翼 + 左倾尾翼。
- 版本号 2.1.2；CHANGELOG / README 更新。

### 已验证

- `tsc --noEmit` 0 error；`vite build` 成功；`pytest` 99 passed；`v2_smoke.py` 27/27。
- Playwright：机库 3 卡显示新插画；天空示例机按运动方向朝前飞；0 console/page error。
- NAS 实机升级 v2.1.2 + GitHub 推送。

## v2.1.1 — 2026-12-17

示例飞机不再「反着飞」：3 架本地示例机（红蜻蜓号 / 彩虹火箭号 / 薄荷鲸鱼艇）换成专属精致插画。

### 修复与改进

- **示例机插画**（[web/src/art/samplePlanes.ts](../web/src/art/samplePlanes.ts)）：三张 `180×120`、**机头一律朝右**（与校准「机头 →」及引擎 `rotate(atan2(vy,vx))` 约定一致）的绘本风内联 SVG → data URL：
  - **红蜻蜓号**（prop）：红色双翼螺旋桨机 + 蜻蜓大复眼 + 金色螺旋桨；
  - **彩虹火箭号**（rocket）：白色雪茄身 + 六色彩虹环带 + 红色鼻锥 + 星形舷窗 + 尾焰；
  - **薄荷鲸鱼艇**（balloon）：薄荷绿鲸鱼飞艇 + 喷水小水花 + 小吊篮。
- **天空**：`useSkySprites` 对 `isSample` 且无 `spriteUrl` 的飞机按 `flightStyle` 取对应插画（此前所有示例机共用一张形状含糊的橙色涂鸦兜底，易被看成反着飞）。
- **机库**：`SamplePlaneSprite` 改为按 `flightStyle` 显示对应插画（`HangarCard` 传入 `plane.flightStyle`），不再三架同貌。
- **通用兜底**：无素材的非示例飞机兜底也换成朝右的橙色小喷气机（`FALLBACK_PLANE_SVG`）。
- 数据层 / 校准 / 引擎物理 / 尾迹 / 同步均未改动。

### 已验证

- `tsc --noEmit` 0 error；`vite build` 成功；`pytest` 99 passed；`v2_smoke.py` 27/27。
- Playwright：机库 3 张示例卡显示各自插画；天空示例机渲染新插画且机头沿运动方向；0 console/page error。
- NAS 实机升级 v2.1.1 + GitHub 推送。

## v2.1.0 — 2026-12-17

「纸飞机工坊 / Paper Flight Deck」新 UI 落地（来自 Open Design 的 handoff，11 个文件）。

### 新 UI

- **天空 → V3 任务卡**：纸白底 + 顶部品牌条 / 档案胶囊；居中任务卡上半天是实时天空（原引擎、四套天气、星星、点飞机翻跟头），下半是「今天想飞哪儿？」+ 两个大行动（**画一架新飞机** / **看看我的机库**）+ 听发动机 / 同步状态 / 「大人的设置」折叠区（档案切换、立即同步、静音、版本号）。驾驶模式展开为整屏舞台（含「退出驾驶」）。
- **画室 → V1 甲板**：左导航轨（天空 / 画室 / 机库）+ 顶栏（返回 / 标题与自动保存 / 临摹线 / 仅笔防误触 / 拍照去白底 / 准备起飞）+ 左工具轨（蜡笔 / 马克笔 / 彩虹笔 / 星尘笔 / 橡皮 / 油漆桶 / 贴纸 / 撤销 / 重做 / 清空）+ 右栏（六模板临摹线 / 透明度 / 显示开关 / 笔粗 / 图层说明）+ 底部色盘。
- **机库 → V1 甲板全屏工作台**：`Modal` 新增 `deck` 变体（焦点陷阱 / ESC / 滚动锁 / 焦点还原保留）；左导航轨 + 顶栏（标题 / 同步状态 / SyncBadge / 画一架）；统计（飞机 / 在飞 / 回收站）、机库↔回收站分段器、状态筛选（全部 / 飞行中 / 停机坪）、密集网格（手机 2 列 / 平板 3 列 / ≥1360 四列）、纸卡 + 墨线操作条（44px 热区）。
- **设计令牌**：`src/styles/tokens.css`（墨蓝 / 纸白 / 信号橙 / 四天空主题 / 纸切阴影 / 新字体）、新增 `src/styles/deck.css`（`sf-` 前缀）、Tailwind 色板 / 圆角 / 阴影 / 字体。

### 兼容性

- 原有 `data-testid` 与 `aria-label` 全部保留；数据层 / IndexedDB / outbox / WebSocket / 天空引擎 / 画布渲染 / 音频 / 导出流水线未动。
- 旧组件（`StudioTopBar` / `ToolDock` / `GuideTemplateBar` / `SkyHud` / `BottomDock` / `SceneHint`）保留在仓库但不再被引用。
- 响应式：≤1180 右栏改底部横条；≤760 隐藏画室右栏与导航轨（顶栏仍可返回/临摹线/准备起飞）。

### 已验证

- `tsc --noEmit` 0 error；`vite build` 成功（precache 14 项）。
- pytest 全绿。
- Playwright 三页走查（天空任务卡 / 画室甲板 / 机库甲板）：0 console error / 0 pageerror。
- 版本号 2.1.0（web package.json / server config / API version 断言同步）。

## v2.0.1 — 2026-12-08

修复「手机 / 已安装 PWA 升级后仍显示旧版本」，并补上版本可观测性。

### 修复

- **SW 更新链路**：注册逻辑从构建时注入的 `registerSW.js` 收归 [web/src/pwa.ts](../web/src/pwa.ts)（`injectRegister: null`，全站单一注册点）；每 60 秒（页面可见时）与回前台时主动 `registration.update()`；监听 `controllerchange`；同时用 `/api/version` 与构建版本 `__APP_VERSION__` 比对兜底——任一命中都会在天空界面显示「✨ 发现新版本 vX，点这里更新」，点击后启用新 SW 并刷新。
- **升级自动刷新旧页面**：新增 [web/public/sw-extra.js](../web/public/sw-extra.js)（`workbox.importScripts` 注入）。新版本 SW 接管（activate）时先 `clients.claim()`，再对受旧 SW 控制的窗口 `WindowClient.navigate()` 重新加载；首次安装不刷新。这样已安装旧版 PWA 的设备**下次打开即自动回到最新界面**，无需用户清缓存。
- **静态缓存头**：`sw.js` / `sw-extra.js` / `registerSW.js` / `index.html` / `manifest.webmanifest` / `workbox-*.js` 改为 `Cache-Control: no-store, max-age=0`，`sw.js` 增加 `Service-Worker-Allowed: /`，避免入口文件被长缓存钉住（[server/app/static.py](../server/app/static.py)）。
- **版本可见**：天空 HUD 左上胶囊新增当前构建版本号（如 `v2.0.1`），家长可一眼确认设备是否已更新。
- **升级提示**：已安装旧 PWA / 旧缓存的手机，关闭重开一次（必要时两次）即可看到新版本；仍不行时删除主屏图标重新「添加到主屏」，或清除该站点数据。

### 已验证

- `tsc --noEmit` 0 error；`vite build` 成功；`pytest` 99 passed（版本断言同步 2.0.1）。
- 本地 SW 机制（`sw_update_test.py`）**11/11 PASS**：入口文件 no-store / `Service-Worker-Allowed`、首次安装不刷新、模拟发版后约 2.3s 自动整页刷新、HUD 版本砖、服务端版本不一致时更新横幅、0 console error。
- **HTTPS 真机原地址（`https://qhqtc100.synology.me:6611/`）旧客户端升级复现**（`https_stale_update_test.py`）**5/5 PASS**：部署前 v2.0.0 旧 SW → NAS 升级 v2.0.1 → 重新打开 App 自动刷新为 v2.0.1（版本砖可见），0 console error。
- v2 全链路回归（`v2_smoke.py`）**27/27 PASS**。
- NAS 实机：升级 v2.0.1 后 `/api/health` 返回 `2.0.1`，数据零丢失；HTTPS 反代下 `sw.js` / `sw-extra.js` / `index.html` / manifest 均 `no-store`。

### 升级说明

- 这是 PWA 缓存机制的修复；**已安装旧版的设备第一次打开仍可能看到旧界面**，关掉再打开一次即可（新 SW 需要一次导航才能接手）。之后所有升级都会自动提示。

## v2.0.0 — 2026-12-07

家庭游玩粘性升级：**画室进阶 · 纸画去底精修 · 飞行玩法升级**。技术栈与「单容器、无外部 AI、离线优先」约束不变；数据库/接口向下兼容（老库自动补列，老记录取默认值）。

### 新增

- **画室 4 层 Canvas 架构**：Layer0 纸画底图 / Layer1 绘画主层 / Layer2 实时预览层 / Layer3 临摹参考层（DOM SVG）；导出严格只合成 Layer0 + Layer1，临摹线稿绝不进 PNG。撤销/重做升级为**混合快照栈**（上限 20 步 + Redo，快照按逻辑像素保存并及时 `close()` 释放，iPad 不爆内存）。
- **4 种儿童笔刷**：蜡笔（`perfect-freehand` 压感 + 64×64 离屏噪声颗粒 Pattern）、马克笔（0.45 半透明叠色）、彩虹笔（按笔迹累计里程推进 HSL 色相）、星尘笔（每 18~26px 随机 4/5 角小星星）；保留橡皮与 3 档笔粗。
- **油漆桶填色**：非递归扫描线泛洪（`tolerance=32`，RGBA 比较、透明区域可填），填充后边界外扩 1px 仅覆盖半透明抗锯齿像素以消除白边；同色点击不产生撤销记录；纯函数模块 + 可执行自检脚本。
- **趣味贴纸/印章**：10 枚内置矢量印章（尖机翼 / 双翼 / 尾翼 / 驾驶舱 / 舷窗 / 螺旋桨 / 尾焰 / 五角星 / 闪电 / 爱心），点击落在画布中央 → 单指拖动 + 大小/角度滑杆调整 →「盖章」光栅化并入 Layer1 并进撤销栈；取消不产生像素。
- **多模板临摹线稿**：6 套内置 SVG（空白 / 经典喷气机 / 复古双翼机 / 太空火箭 / 直升机 / 热气球），支持 0% / 25% / 50% 透明度。
- **纸画去底精修**：缓存原始裁剪图，新增擦除笔（`destination-out` 擦阴影杂物）与还原笔（刷回被误抠的浅色机翼），3 档画刷 + 独立撤销；「自动提亮色彩」默认开启（非透明像素饱和度 +15% / 对比度 +10%）；透明边缘 1px alpha 柔化；保留「不去底，直接裁剪起飞」兜底。
- **飞行风格与拉烟联动**：`flight_style ∈ {jet, prop, rocket, balloon}`，巡航速度 1.25× / 0.90× / 1.40× / 0.65×，入场、浮动、倾角与专属尾迹粒子差异化（双股火焰 / 白色虚线气流+泡泡 / 大仰角冲天+金尘 / 漂浮彩点）；校准阶段自动从透明 PNG 提取画作主色作为 `contrail_color`（低饱和灰白黑过滤 + 色相分桶众数，全灰回退 `#38bdf8`），可点按微调。
- **无惩罚动态天气彩蛋**（每 35~60 秒随机）：彩虹雨云（穿过获 6 秒机身彩虹闪光）、友好热气球/飞鸟 NPC（靠近弹爱心/笑脸气泡）、极光/星空主题流星雨（20 秒，驾驶模式星速翻倍）。
- **兄弟同屏互动**：`/screen` 同屏上限 8 架（超编时最早一架平滑飞出，creator 端保持 30 架默认）；任意两机中心距 <120px 且不在 15 秒冷却内 → 中点爆发爱心/彩虹烟花；巡航点击某架飞机 → 最近一架编队伴飞 8 秒。
- **联机闭环补齐**：前端发射成功后经 outbox 补发 `launch` 事件（rank 保证 upsert → asset → event 顺序）；服务端广播前用 DB 权威数据补全 `payload.plane`（`sprite_url` / `audio_url` / 风格字段），`/screen` 因此能在 1 秒内收到带贴图的入场事件。

### 数据与接口

- SQLite `planes` 新增 `flight_style TEXT NOT NULL DEFAULT 'jet'`、`contrail_color TEXT NOT NULL DEFAULT ''`；启动时 `PRAGMA table_info` 幂等补列（不重建表、不改 `schema_version`），`_verify_or_die()` 新增缺列硬校验。
- Pydantic `PlaneCreate/PlanePatch/PlaneOut` 新增两字段；`flight_style` Literal 校验、`contrail_color` 允许空串或 `#RRGGBB`（入库小写）；`/ws/sky` 广播透传并由 enrichment 补全。
- 前端类型、IndexedDB `planes` store 懒归一化、outbox 序列化与 LWW 合并全部补齐两字段；老记录/老服务端缺字段回退 `jet` / `''`。
- 3 架本地示例飞机分别使用 `prop` / `rocket` / `balloon` 风格展示 v2 表现。

### 已验证

- 后端：`pytest` **99 passed**（v1 基线 71 + v2 新增 28；含老库迁移、字段校验、LWW、WS enrichment、审计与幂等）。
- 前端：`tsc --noEmit` **0 error**；`vite build` 成功（JS 532.01 kB / gzip 166.78 kB，CSS 49.27 kB / gzip 9.74 kB，PWA 预缓存 13 项 607.70 KiB）。
- 纯函数自检（可直接复跑）：`node web/scripts/floodfill-selfcheck.mjs` **38/38**；`node web/scripts/color-selfcheck.mjs` **20/20**。
- 真浏览器 E2E（Playwright + 生产构建 + 真实 uvicorn + 临时数据库）：**27/27 PASS**，覆盖 档案创建 → v2 画室（6 模板 / 4 笔刷 / 填色 / 贴纸 / 撤销重做）→ 校准 4 风格与拉烟色 → 发射 → `flight_style=rocket`、`contrail_color=#ef4444` 落库 → events 表有 launch 事件 → `/screen` WebSocket 收到服务端补全的 `sprite_url=/media/...` 与风格字段；全程 0 pageerror / 0 console error。
- 老库迁移实测：对 `server/data/sketch_flight.db` 快照执行 `init_db()`，12 列 → 14 列，6 架旧飞机全部读到 `jet` / `''`，行数与旧字段不变，重复执行幂等。
- 家庭 NAS 实机部署（DSM 7.4 / Docker）：v2.0.0 镜像已上线，`/api/health` 返回 `version 2.0.0`；旧库启动时自动补列（`schema_version` 仍为 1），7 架飞机 / 1 个档案 / 10 个素材零丢失，`/media` 精灵 200；升级前已热备数据目录（`data.bak-v1-*`）。

### 已知限制

- **未实跑**：真机 iPad + Apple Pencil 未手测（压感 / 掌拒 / 陀螺仪 / PWA 安装）；60 fps 未在真实 GPU 上采样（无头软光栅下 30 架压力落在 v1 基线波动区间，`autoQuality` 降载逻辑未改）。
- 贴纸与填色为像素操作，**不进草稿**（草稿仍只恢复矢量笔迹）；贴纸像素仅在当前会话快照栈内可撤销。
- 去底精修补丁工作副本按文档取 ≤1024 长边（精灵导出 ≤512，足够），不再在 1400 全图重算以避免冲掉修补。
- 天气彩蛋每 35~60 秒随机触发，短时间体验需连续挂机观察；`/screen` 离场过渡期最多 11 架（3 架淡出中，1.05~1.4 秒收敛）。
- 架构限制不变：单 uvicorn worker + SQLite 单写者、家庭规模（≤8 档案 / 单档案 ≤500 架）。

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
