# 彩绘飞翔 · API 参考（v2.2.0 / api_version 1）

后端为单进程 FastAPI，同域托管前端静态资源，因此**前端一律用相对路径**（`/api/...`、`/media/...`）即可，无跨域配置。
端点总数 **17**（2 个系统端点 + 15 个业务端点）+ 1 个 WebSocket。

## 1. 基础约定

| 项 | 约定 |
|---|---|
| Base URL | 与服务地址同源，例如 `http://127.0.0.1:8000`；线上为 `https://<域名>` |
| 请求头 | `Content-Type: application/json; charset=utf-8`（上传为 `multipart/form-data`） |
| 响应 | 全部 UTF-8 JSON（`ensure_ascii=False`）；每个响应都带 `X-Request-Id` |
| 时间 | ISO8601 UTC，毫秒精度，`2026-12-03T04:30:00.000Z` |
| 错误信封 | 所有非 2xx：`{"error":{"code":"STALE_VERSION","message":"中文文案","request_id":"…"}}`，同时响应头回 `X-Request-Id` |
| 设备角色 | 请求头 `X-Device-Role: creator \| screen`；缺失/空 → `creator`；非法值 → `400 INVALID_REQUEST`；写操作以 `screen` 调用 → `403 ROLE_FORBIDDEN` |
| 客户端标识 | 可选头 `X-Client-Id: <UUIDv4>`，用于事件广播排除发送者与限流分桶 |
| 乐观锁 | `PATCH` 必带 `If-Match: <version>`；版本不一致 → `409 STALE_VERSION`；缺失/非整数 → `400 INVALID_REQUEST` |
| 限流 | 单设备 **60 请求/分钟**、**10 事件/秒**；超限 `429 RATE_LIMITED` |
| 请求体上限 | JSON **1 MB**；整包 multipart **8 MB**；事件 payload ≤ **32 768 B** |
| 素材上限 | `sprite` 128 KB（PNG）/ `original` 3 MB（JPG/PNG/WebP）/ `audio` 512 KB（m4a/webm），同时校验 MIME 与文件头魔法数 |
| 分页 | `limit` 默认 30（1..100）+ 不透明 `cursor`；响应 `{items, next_cursor, total}` |

## 2. 端点总表

| # | 方法 | 路径 | 关键请求 | 成功响应 | 主要错误 |
|---|---|---|---|---|---|
| 1 | GET | `/api/health` | — | `200` `{ok,db,version,time}` | `503 SERVICE_BUSY` |
| 2 | GET | `/api/version` | — | `200` `{version,api_version}` | — |
| 3 | GET | `/api/profiles` | `include_deleted?` | `200` `{items:[Profile]}` | `403` |
| 4 | POST | `/api/profiles` | `{name,color,avatar,sort?}` | `201` `{profile}` | `400 INVALID_NAME/INVALID_REQUEST`、`403`、`409 QUOTA_PROFILES` |
| 5 | PATCH | `/api/profiles/{id}` | `If-Match` + `{name?,color?,avatar?,sort?}` | `200` `{profile}` | `400`、`403`、`404`、`409 STALE_VERSION`、`410 PROFILE_DELETED` |
| 6 | DELETE | `/api/profiles/{id}?cascade=` | `cascade=true` 才级联 | `200` `{deleted_planes}` | `403`、`404`、`409 PROFILE_NOT_EMPTY` |
| 7 | GET | `/api/planes` | `profile_id?`,`include_deleted?`,`with_assets?`,`limit`,`cursor` | `200` `{items,next_cursor,total}` | `400`、`403`、`404 PROFILE_NOT_FOUND` |
| 8 | POST | `/api/planes` | 全字段（`id/client_id/profile_id/name/trail_color/sound_kind/flight_style?/contrail_color?/active/created_at/updated_at`） | `201` `{plane,created:true}`；同 `client_id` 已存在 → `200` `{plane,created:false}` | `400`、`403`、`404`、`409 QUOTA_PLANES` |
| 9 | GET | `/api/planes/{id}` | `include_deleted?` | `200` `{plane,assets}` | `403`、`404 PLANE_NOT_FOUND`、`410 PLANE_DELETED` |
| 10 | PATCH | `/api/planes/{id}` | `If-Match` + `{name?,trail_color?,sound_kind?,flight_style?,contrail_color?,active?,updated_at?}` | `200` `{plane}` | `400`、`403`、`404`、`409 STALE_VERSION`、`410` |
| 11 | DELETE | `/api/planes/{id}` | — | `204`（无 body，幂等） | `403`、`404`、`409 PLANE_IN_USE` |
| 12 | POST | `/api/planes/{id}/restore` | 无 body | `200` `{plane}` | `403`、`404`、`409 QUOTA_PLANES`、`410 PROFILE_DELETED` |
| 13 | GET | `/api/planes/{id}/assets` | — | `200` `{items:[PlaneAsset]}` | `404`、`410` |
| 14 | POST | `/api/planes/{id}/assets` | multipart：`kind`(`sprite\|original\|audio`) + `file` | `201` `{asset}`；同 kind 同 sha256 → `200` `{asset,reused:true}` | `400 ASSET_INVALID/PATH_INVALID`、`403`、`404`、`409 ASSET_KIND_EXISTS`、`410`、`413`、`507` |
| 15 | GET | `/api/planes/{id}/download` | — | `200` `image/png` + `Content-Disposition: attachment` | `404 PLANE_NOT_FOUND/MEDIA_NOT_FOUND`、`410` |
| 16 | GET | `/media/{path}` | 路径固定形态（见下） | `200` 文件字节 + `Cache-Control: public, max-age=31536000, immutable` | `400 PATH_INVALID`、`404 MEDIA_NOT_FOUND` |
| 17 | POST | `/api/events` | `{event_id,type,profile_id,plane_id,payload}` | `202` `{accepted:true}`；同 `event_id` → `200` `{duplicate:true}` | `400`、`403`、`413`、`429` |

**全局注入码**（上表不逐行重复）：`429 RATE_LIMITED`、`500 INTERNAL`、`503 SERVICE_BUSY`、`400 INVALID_REQUEST`（含未知路由 404 也回 `INVALID_REQUEST` 信封，不会返回 FastAPI 默认 `{"detail":...}`）。

### 2.1 关键语义

- **幂等 upsert**：`POST /api/planes` 以 `client_id` 为幂等键。首次 `201 created:true`，重复 `200 created:false`（不修改、不广播），**永不 500**。
- **软删**：所有删除为软删。已删对象在默认列表不可见；`GET /api/planes/{id}` → `410 PLANE_DELETED`；`DELETE` 重复调用仍 `204`；`/media` 对已删素材 → `404 MEDIA_NOT_FOUND`，`include_deleted=true` 仅 `creator` 可用。
- **飞机不可换档案**：`PATCH` 含 `profile_id` / `id` / `deleted_at` → `400 INVALID_REQUEST`；`sound_kind` 未知值回退 `jet`。
- **媒体路径**：`/media/<profile_id>/<UTC YYYY-MM>/<plane_id>/<kind>-<sha8>.<ext>`，扩展名白名单 `png|jpg|jpeg|webp|m4a|webm`；不匹配正则、路径穿越、绝对路径一律 `400 PATH_INVALID`。
- **事件类型**：`launch` / `tap` / `theme_change` / `plane_update` / `plane_delete` / `plane_restore`。先落库提交、后广播；广播失败不影响 `202`。
- **v2 广播前 enrichment**：`launch` / `plane_restore` 在广播前会用 DB 权威数据补全 `payload.plane`（`id/name/trail_color/sound_kind/profile_id/flight_style/contrail_color` + 素材 URL），使客户端不必知道服务端 `/media` 路径；落库的 `events.payload_json` 仍是客户端原文。飞机不存在/已删除时原样透传，不报错。
- **v2 飞机字段**：`flight_style ∈ {jet,prop,rocket,balloon}`（缺省 `jet`）；`contrail_color` 为空串或 `#RRGGBB`（入库小写），空串表示「未提取，前端回退 `trail_color`」。老数据库启动时幂等 `ALTER TABLE` 补列，老记录自动取默认值。

## 3. WebSocket `/ws/sky`

### 3.1 握手

```
GET /ws/sky?role=creator|screen&profile_id=<uuid>&client_id=<uuid>
Upgrade: websocket
```

| 参数 | 必填 | 规则 |
|---|---|---|
| `client_id` | 是 | UUIDv4；缺失/非法 → 接受后立即 `error(WS_INVALID_MESSAGE)` + `close(4400)`；同 id 新连接**顶替**旧连接（旧连接收 `error` 后 `close(4409)`） |
| `role` | 否 | `creator`（默认）/ `screen`；非法 → `close(4400)` |
| `profile_id` | 否 | creator 建议携带；screen 可省略（全局天空） |

连接上限 **32**；超出 → `error(RATE_LIMITED,"连接数已满")` + `close(1013)`。握手不做鉴权（局域网模型），`screen` 连接不具备任何写能力（WS 本身无写通道）。

### 3.2 帧信封（双向统一）

```json
{"v":1,"id":"<uuid-v4>","type":"<string>","ts":1764734400000,"source_client_id":"<uuid|null>","payload":{}}
```

`v !== 1` → `error(WS_INVALID_MESSAGE)`（不断连）；客户端帧的 `source_client_id` 必须等于自己的 `client_id`。

### 3.3 客户端 → 服务端（5 种）

| 帧 | payload | 说明 |
|---|---|---|
| `hello` | `{client_id, device_role:"creator\|screen", profile_id?}` | 连接后 **5 s 内**必须发送，否则 `close(4400)` |
| `subscribe` | `{topics:["sky"]}` | 长度 1..8，目前只接受 `"sky"`；未知频道 → `error(WS_INVALID_MESSAGE,"未知频道")`；超 8 → `error(WS_TOO_MANY_SUBSCRIPTIONS)` |
| `pilot_claim` | `{plane_id}` | 成功**不回帧**；被占用 → `error(WS_PILOT_CONFLICT,"这架飞机正在被其他设备驾驶")`；TTL 60 s，任何来自该 client 的帧都会续期 |
| `pilot_release` | `{plane_id}` | 幂等，未占用也视为成功，不回帧 |
| `ping` | `{ts}` | 客户端每 **25 s** 一次 |

```json
{"v":1,"id":"a1b2c3d4-1111-4222-8333-444455556666","type":"hello","ts":1764734400000,"source_client_id":"a1b2c3d4-1111-4222-8333-444455556666","payload":{"client_id":"a1b2c3d4-1111-4222-8333-444455556666","device_role":"creator","profile_id":"9a1c0b2d-2222-4333-8444-555566667777"}}
```

### 3.4 服务端 → 客户端（6 种）

| 帧 | payload | 说明 |
|---|---|---|
| `welcome` | `{server_version, heartbeat_s:25, topics:["sky"]}` | `hello` 接受后单发 |
| `subscribed` | `{topics:["sky"]}` | `subscribe` 成功后 |
| `event` | 业务事件（见下） | `id` = `event_id`；**排除发送者**（`source_client_id` 相同或发送 socket 本身都不收，B-01） |
| `presence` | `{screens, creators}` | 全部连接；最多每 **30 s** 一次，且仅在数量变化时发 |
| `pong` | `{ts}` | 原样回显 `ping.payload.ts`，客户端据此算 RTT |
| `error` | `{code, message}` | 单连接、**默认不断连** |

`event` 的 `payload.type` 与其余字段：

```json
{"v":1,"id":"3e4f5a6b-7777-4888-8999-aaaabbbbcccc","type":"event","ts":1764734400456,"source_client_id":"a1b2c3d4-1111-4222-8333-444455556666","payload":{"type":"launch","plane":{"id":"3f2b9c1d-aaaa-4bbb-8ccc-ddddeeeeffff","name":"彩虹闪电号","sprite_url":"/media/9a1c0b2d-2222-4333-8444-555566667777/2026-12/3f2b9c1d-aaaa-4bbb-8ccc-ddddeeeeffff/sprite-1a2b3c4d.png","trail_color":"#38bdf8","sound_kind":"jet","flight_style":"rocket","contrail_color":"#f97316","audio_url":"/media/…/audio-9f8e7d6c.m4a","profile_id":"9a1c0b2d-2222-4333-8444-555566667777"},"theme":"day"}}
```

| `payload.type` | 其余字段 |
|---|---|
| `launch` | `plane:{id,name,sprite_url,trail_color,sound_kind,flight_style,contrail_color,audio_url?,profile_id}`、`theme:"day\|sunset\|aurora\|night"` |
| `tap` | `plane_id`、`kind:"loop"` |
| `theme_change` | `theme` |
| `plane_update` | `plane_id`、`active:0\|1` |
| `plane_delete` | `plane_id` |
| `plane_restore` | `plane_id`、`plane:{…同 launch}` |

```json
{"v":1,"id":"3d0e1f20-1111-4222-8333-444455556666","type":"error","ts":1764734400300,"source_client_id":null,"payload":{"code":"WS_PILOT_CONFLICT","message":"这架飞机正在被其他设备驾驶"}}
```

WS 允许的错误码：`WS_INVALID_MESSAGE`、`WS_TOO_MANY_SUBSCRIPTIONS`、`WS_PILOT_CONFLICT`、`RATE_LIMITED`（连接数满）、`INTERNAL`。

### 3.5 心跳、超时与重连

| 项 | 值 |
|---|---|
| 客户端 `ping` 间隔 | 25 s |
| 服务端超时 | 收到 `hello` 后 60 s 内无任何帧 → `close(1001)` |
| 服务端主动 ping | 不发（由客户端保活，避免与反代重复） |
| 重连退避 | 1 s → 2 s → 4 s → 8 s → 16 s → 30 s 封顶，±20% 抖动；收到 `welcome` 归零 |
| 重连触发 | `close`/`error`、`online`、`visibilitychange→visible` |

## 4. 错误码表（25 个）

| 错误码 | HTTP / WS | 默认中文文案 | 触发场景 |
|---|---|---|---|
| `INVALID_REQUEST` | 400 | 请求参数不合法 | 非法枚举/JSON/长度、缺失 `If-Match`、未知路由（404 也用此码） |
| `INVALID_NAME` | 400 | 名字需要 1–16 个字符 | 飞机名、档案名超限 |
| `ASSET_INVALID` | 400 | 素材格式不支持 | MIME / 扩展名 / 魔法数不在白名单 |
| `PATH_INVALID` | 400 | 路径不合法 | 路径穿越、非法字符、媒体路径不匹配正则 |
| `ROLE_FORBIDDEN` | 403 | 这台设备是大屏只读模式 | screen 角色调用写端点 |
| `PLANE_NOT_FOUND` | 404 | 找不到这架飞机 | 不存在 / 跨档案 |
| `PROFILE_NOT_FOUND` | 404 | 找不到这个孩子档案 | 档案不存在 / 已软删 |
| `MEDIA_NOT_FOUND` | 404 | 找不到这个素材文件 | 文件缺失 / 素材或飞机已软删 |
| `QUOTA_PLANES` | 409 | 机库已满（每档案最多 500 架），请先删除一些作品 | 存活飞机 ≥500 |
| `QUOTA_PROFILES` | 409 | 档案已满（最多 8 个） | 存活档案 ≥8 |
| `ASSET_KIND_EXISTS` | 409 | 该飞机已有同类素材 | 同 kind 不同 sha256 |
| `ASSET_PLANE_MISMATCH` | 409 | 素材不属于这架飞机 | 素材与飞机不匹配 |
| `PLANE_IN_USE` | 409 | 这架飞机正在驾驶中，请先切换或退出驾驶 | 有 `pilot_claim` |
| `STALE_VERSION` | 409 | 这架飞机刚被其他设备修改过，请刷新后再试 | `If-Match` 版本不一致 |
| `PROFILE_NOT_EMPTY` | 409 | 档案里还有飞机，不能删除 | 删档案未带 `cascade=true` |
| `PLANE_DELETED` | 410 | 这架飞机在回收站里，请先恢复 | 对已软删飞机操作 |
| `PROFILE_DELETED` | 410 | 这个档案已在回收站里 | 对已删档案操作 |
| `PAYLOAD_TOO_LARGE` | 413 | 文件太大了 | 单文件超限、事件 payload >32 KB、请求体超限 |
| `RATE_LIMITED` | 429 | 操作太快了，休息一下 | >10 事件/秒 或 >60 请求/分钟；WS 连接数满 |
| `INSUFFICIENT_STORAGE` | 507 | NAS 空间不足，暂时无法保存 | 磁盘/DB 写满（ENOSPC、EDQUOT） |
| `INTERNAL` | 500 | 服务开小差了，请稍后再试 | 未捕获异常（响应不含堆栈） |
| `SERVICE_BUSY` | 503 | 服务正在启动中，请稍等 | 启动自检未完成 / DB busy 超时 |
| `WS_INVALID_MESSAGE` | WS | 消息格式不正确 | 非 JSON、缺 `type`、`v≠1`、`source_client_id` 不符 |
| `WS_TOO_MANY_SUBSCRIPTIONS` | WS | 单个连接最多订阅 8 个频道 | `subscribe` 超过 8 个频道 |
| `WS_PILOT_CONFLICT` | WS | 这架飞机正在被其他设备驾驶 | 第二台设备 `pilot_claim` 同一飞机 |
