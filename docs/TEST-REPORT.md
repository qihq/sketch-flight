# T17 测试报告 · pytest 自动化测试套件（后端）

> 生成时间：2026-12-03 17:20（Asia/Shanghai）
> 工作区：`C:\Users\qihq\Documents\sketch_flight`
> 被测对象：`server/app/`（FastAPI，`app.main:app`，17 端点 + `/ws/sky`）
> 铁律遵守：只写 `server/tests/` 与本报告；**未修改任何业务代码**（`server/app/*.py` 最后修改时间均 ≤ 16:35，早于本次任务 16:47 开始）。

---

## 1. 结论

| 指标 | 数值 |
|---|---|
| 测试文件 | 5 个（`conftest.py` + 4 个 `test_*.py`） |
| 用例总数 | **71** |
| 通过 | **69** |
| 失败 | **2** |
| 跳过 | 0 |
| 耗时 | 14.64 s（整跑）；分文件 5.32 / 6.06 / 7.35 / 1.23 s |
| pytest 统计行（原文） | `2 failed, 69 passed, 1 warning in 14.64s` |

**发现真实缺陷 2 个**（见 §5）：

1. 【新发现】`POST /api/planes/{id}/assets` 同 sha256 内容复用时应返回 **200** `{asset,reused:true}`，实际返回 **201**（契约 `CONTRACT.md §C.2.14`、`SPEC.md` API 端点清单 443 行）。
2. 【已知缺口】`DELETE /api/planes/{id}` 在 `pilot_claim` 驾驶占用期间应返回 **409 `PLANE_IN_USE`**（SPEC B-02 / CONTRACT §C.2.11），实际返回 **204**；`IMPL-BE-API.md §5.2 G1` 已登记该缺口（T05 内存态未接线），本次测试独立复现。

除这 2 条外，SPEC 边界 B-01~B-16（可自动化部分）、17 端点主路径、错误信封、安全头、限流、WS 协议全部通过。**套件可重复执行**（连续 4 次整跑结果一致：69 passed / 2 failed）。

> 按任务书要求，2 个缺陷用例**保留失败断言**（未用 `xfail` 掩盖），让报告如实呈现红色结果。

---

## 2. 测试环境

| 项 | 值 |
|---|---|
| OS | Windows 10（`10.0.19045`），PowerShell 5.1 |
| Python | 3.12.10（`server/.venv/Scripts/python.exe`） |
| pytest | 9.2.0 |
| pytest-asyncio | 1.5.0（已预装，本套件无 async 用例，未使用其能力） |
| httpx | 0.29.0（`TestClient` 传输层） |
| fastapi / starlette | 0.165.0 / 1.10.0 |
| 浏览器/真实网络 | **未使用**；全程 `fastapi.testclient.TestClient` 进程内 ASGI |
| 8000 端口常驻服务 | **未触碰**（未杀、未请求；所有请求走进程内 transport） |

依赖说明：`pytest / pytest-asyncio / httpx` 在 venv 中已存在且版本可用，**本次没有执行任何 `pip install`**（任务允许的三个包无需新增）。

隔离设计（`server/tests/conftest.py`）：

* `SKETCH_DATA_DIR` 在 **import `app` 之前**指向临时目录（`settings` 是模块单例）；
* 每个用例再通过 `monkeypatch` 把 `data_dir/media_dir/db_path/tmp_dir` 换到 pytest `tmp_path`，并**重新执行 `db.init_db()`**（每个用例一个全新 SQLite 库）；
* 每个用例前后 `rate_limiter.reset()`（60 请求/分钟、10 事件/秒的进程级桶，否则会跨用例泄漏）；
* 整个会话只创建一个 `TestClient`（≈ 一个事件循环）：`db.WRITE_LOCK`、`ws.manager` 的 asyncio 锁在模块级创建，若每个用例新建事件循环会触发 `Lock is bound to a different event loop`（该问题在开发套件过程中已实测并规避）；
* 测试结束后 pytest 自动删除 `tmp_path`；已实测 `server/data` 的 `sketch_flight.db-wal`、`media` 修改时间在跑测试前后**不变**（隔离生效）。

---

## 3. 执行命令与原始输出

### 3.1 命令（在 `server/` 下）

```powershell
$env:PYTHONIOENCODING='utf-8'
.\.venv\Scripts\python.exe -m pytest tests -q --tb=short
```

### 3.2 整跑原始输出（关键段落，未改动断言行）

> 说明：pytest 会为失败用例回放约 1000 行服务端日志（`Captured stderr/log`），属重复内容，按任务书允许在此截断；失败断言与统计行逐字保留。

```text
.\.venv\Scripts\python.exe -m pytest tests -q --tb=short
..............F.....................................................F..  [100%]

================================== FAILURES ===================================
_______________ test_asset_same_sha_reupload_returns_200_reused _______________
tests\test_api.py:368: in test_asset_same_sha_reupload_returns_200_reused
E   AssertionError: contract requires 200 for content-addressed re-upload, got 201: {"asset":{"id":"06144207-fe37-4357-b2e7-e7cb0dc269ab","plane_id":"9882ed12-3334-4a2b-ba4e-3c62b9045de5",...,"reused":true}
E   assert 201 == 200
E    +  where 201 = <Response [201 Created]>.status_code

_______________ test_b02_delete_plane_while_piloted_returns_409 _______________
tests\test_ws.py:153: in test_b02_delete_plane_while_piloted_returns_409
tests\conftest.py:96: in assert_error_envelope
E   AssertionError: expected HTTP 409, got 204: 
E   assert 204 == 409
E    +  where 204 = <Response [204 No Content]>.status_code

============================== warnings summary ===============================
.venv\Lib\site-packages\fastapi\testclient.py:1
  C:\...\.venv\Lib\site-packages\fastapi\testclient.py:1: StarletteDeprecationWarning:
  Using `httpx` with `starlette.testclient` is deprecated; install `httpx2` instead.

=========================== short test summary info ============================
FAILED tests/test_api.py::test_asset_same_sha_reupload_returns_200_reused - A...
FAILED tests/test_ws.py::test_b02_delete_plane_while_piloted_returns_409 - As...
2 failed, 69 passed, 1 warning in 14.64s
```

> 另有 1 条启动期 `PytestDeprecationWarning`（pytest-asyncio 提示 `asyncio_default_fixture_loop_scope` 未设置；本套件无 async 用例，不影响结果）。
> 第 1 条失败信息中的完整 JSON 响应体已用 `...` 截断（`"reused":true` 与 HTTP 201 为逐字内容）。

### 3.3 分文件执行原始输出

```text
test_api.py        => 1 failed, 24 passed, 1 warning in 5.32s
test_boundaries.py => 23 passed, 1 warning in 6.06s
test_security.py   => 11 passed, 1 warning in 7.35s
test_ws.py         => 1 failed, 11 passed, 1 warning in 1.23s
```

### 3.4 可重复性

| 轮次 | 结果 |
|---|---|
| 第 1 次（70 用例阶段） | `2 failed, 68 passed` in 15.16s |
| 第 2 次 | `2 failed, 68 passed, 1 warning in 18.37s` |
| 第 3 次 | `2 failed, 68 passed, 1 warning in 14.60s` |
| 第 4 次（71 用例） | `2 failed, 69 passed, 1 warning in 14.64s` |
| 第 5 次 | `2 failed, 69 passed, 1 warning in 14.78s` |

失败集合始终是同样的 2 条，无偶发失败。

---

## 4. 用例清单

### 4.1 汇总表

| 文件 | 用例数 | 通过 | 失败 | 跳过 | 覆盖主题 |
|---|---:|---:|---:|---:|---|
| `server/tests/test_api.py` | 25 | 24 | 1 | 0 | 健康/版本、17 端点主路径、幂等、CAS、软删/恢复、分页、素材/媒体/下载、事件、错误信封 |
| `server/tests/test_boundaries.py` | 23 | 23 | 0 | 0 | SPEC B-03~B-16（B-02 在 ws 文件）：归属、终态、screen、幂等、配额、级联、并发 CAS、可见性、磁盘满、路径/MIME/体积安全 |
| `server/tests/test_security.py` | 11 | 11 | 0 | 0 | 安全头、无堆栈泄露、request-id、限流 429、/media 豁免、生产 /docs 关闭 + CSP |
| `server/tests/test_ws.py` | 12 | 11 | 1 | 0 | hello/welcome、ping/pong、subscribe、非法 JSON/Origin、pilot_claim 冲突、B-01 自反广播排除、B-02 |
| **合计** | **71** | **69** | **2** | **0** | |

### 4.2 用例覆盖点（按文件）

**test_api.py**
`health`（200 + ok/db/version/time + 真实 DB 文件 + `PRAGMA journal_mode=wal`）、`version`、`openapi 恰好 17 个 operation`、`SPA / 与 /screen 返回同一 shell + /api 未知 404`、profiles CRUD、If-Match 必填/409、空档案删除/墓碑/410、档案配额 8→409、planes 同 client_id 201+200 且库中 1 行、PATCH CAS 三态、软删 410/列表不含/include_deleted/恢复幂等、游标分页 3 页不重不漏 + 非法 cursor/limit、sprite 上传→/media→assets→detail→download（`attachment; filename*=UTF-8''…`）、同 sha 复用（**失败**）、同 kind 不同 sha→409、audio `ftyp` 正路径、媒体 404/400、事件 202/200 duplicate 且库中 1 行、事件 type/payload.type/32KB→413、请求校验信封、超长名字信封、PATCH 禁改 `profile_id/id/deleted_at/is_sample/version`、未知 `sound_kind` 回退 `jet`、`client_id≠id`→400。

**test_boundaries.py**
B-03 跨档案列表隔离/未知 id 404/改属档案 400/引用不存在档案 404；B-04 软删后 GET/PATCH/assets GET+POST/download 全 410、仅 restore 解锁；B-05 screen 对 8 类写端点全部 403 + include_deleted 403 + 非法角色 400；B-06/B-12/B-14 幂等矩阵（planes/events/DELETE×2/restore×2）、8 线程同 client_id → 一条 201 其余 200、库中 1 行；B-07 档案配额真实 409 + `PLANE_QUOTA` monkeypatch 后 409 + `ASSET_KIND_EXISTS`；B-08 cascade 软删飞机/素材、媒体 404、计数、档案删除后 restore→410；B-09 8 线程同 If-Match 仅 1×200 其余 409、version 只 +1；B-10 角色逐请求校验；B-11 软删三处可见性 + 恢复后媒体 200；B-13 软删后重发 POST 返回墓碑且 `deleted_at` 不变、同名新 client_id 可新建；B-15 磁盘满（monkeypatch `storage._atomic_write` → `OSError(ENOSPC)`）→507、1.1MB JSON→413；B-16 5 条编码路径穿越→400、原始 `..` 不泄露系统文件、GIF/JPEG/kind-mismatch→400、200KB sprite→413、9MB multipart→413、空文件→400。

**test_security.py**
A7 安全头（nosniff/DENY/no-referrer/Permissions-Policy/no-store）、错误响应同样带安全头、/media 头（immutable）、开发环境无 CSP、**生产子进程**中 `/docs` `/redoc` `/openapi.json`=404 且 CSP 逐字等于 `security.CSP_POLICY`、500 响应体不含 `Traceback/RuntimeError/路径/仓库路径`、request-id 透传与非法值替换、61 次请求第 61 次 429 + `Retry-After`、11 次事件第 11 次 429、限流触发后 `/media` 与静态仍豁免。

**test_ws.py**
hello→welcome（载荷字段/协议版本）、ping→pong 回显 ts、subscribe sky、未知频道 error 后连接仍可用、9 个订阅→`WS_TOO_MANY_SUBSCRIPTIONS`、非法 JSON→error 不断连、`source_client_id` 不一致→error、非法 Origin→`close(4403)`、pilot_claim 冲突/释放/再占用、**B-01**：A 发事件 B 收 1 条且 A 首帧为 pong（无 event）、`broadcast_count=1`、重复 event 不二次广播、B-02 驾驶中 DELETE（**失败**）。

---

## 5. 失败项详情

### F1（新发现 · P2）内容复用上传返回 201，契约要求 200

* 用例：`tests/test_api.py::test_asset_same_sha_reupload_returns_200_reused`
* 复现：

```powershell
cd C:\Users\qihq\Documents\sketch_flight\server
$env:PYTHONIOENCODING='utf-8'
.\.venv\Scripts\python.exe -m pytest tests/test_api.py::test_asset_same_sha_reupload_returns_200_reused -q --tb=short
```

* 期望：`CONTRACT.md §C.2.14`（1741–1754 行）与 `SPEC.md` API 端点清单 443 行：同 `kind` 同 `sha256` 重复上传 → **200** `{"asset": PlaneAsset, "reused": true}`。
* 实际：**HTTP 201**，body 为 `{"asset": {...}, "reused": true}`（`reused=true` 正确，状态码错误）。
* 错误原文：

```text
E   AssertionError: contract requires 200 for content-addressed re-upload, got 201: {"asset":{...},"reused":true}
E   assert 201 == 200
E    +  where 201 = <Response [201 Created]>.status_code
```

* 定位建议：`server/app/routes_media.py::upload_plane_asset`。路由装饰器固定 `status_code=201`，内容复用分支（`existing is not None and existing.sha256 == saved.sha256` → `return models.AssetEnvelope(..., reused=True)`）没有覆盖 `response.status_code`；对比 `server/app/routes_planes.py::create_plane` 用 `response.status_code = 201 if created else 200` 的正确写法。
* 影响：离线同步端若用 2xx 状态码区分「新建/复用」会误判；与幂等契约（B-06）字面不符。
* 修复方向（未改代码，仅建议）：该端点注入 `response: Response`，在 reused 分支返回前 `response.status_code = 200`。
* 处理方式：保留失败断言（非 xfail）。

### F2（已知缺口独立复现 · P2）驾驶占用中的飞机可被 DELETE

* 用例：`tests/test_ws.py::test_b02_delete_plane_while_piloted_returns_409`
* 复现：

```powershell
cd C:\Users\qihq\Documents\sketch_flight\server
$env:PYTHONIOENCODING='utf-8'
.\.venv\Scripts\python.exe -m pytest tests/test_ws.py::test_b02_delete_plane_while_piloted_returns_409 -q --tb=short
```

* 期望：`SPEC.md` B-02（第 283 行）「`pilot_claim` 后 DELETE → 409 `PLANE_IN_USE`」；`CONTRACT.md §C.2.11`（1727 行）同样逐字要求。
* 实际：**204**，飞机被软删（随后测试的「释放后再删」同为 204）。WS 端 `pilot_claim` 冲突本身是正常的（`WS_PILOT_CONFLICT` 用例通过），缺失的是 REST 删除侧对内存驾驶态的检查。
* 错误原文：

```text
tests\test_ws.py:153: in test_b02_delete_plane_while_piloted_returns_409
tests\conftest.py:96: in assert_error_envelope
E   AssertionError: expected HTTP 409, got 204: 
E   assert 204 == 409
E    +  where 204 = <Response [204 No Content]>.status_code
```

* 定位建议：`server/app/routes_planes.py::delete_plane`（无 `Request` 参数，未访问 `request.app.state.hub` / `app.ws.manager`）；`server/app/ws.py::SkyHub._claims` 只有 `claim/touch/release`，没有对外 `is_claimed(plane_id)` 查询接口。
* 已知性：`IMPL-BE-API.md §5.2 G1` 已登记「T04 无读取接口，当前为已知缺口」。本用例的价值是把该缺口固化为可回归的自动化断言——接线修复后本用例会转绿。
* 修复方向（未改代码，仅建议）：`SkyHub` 增加 `is_claimed(plane_id) -> bool`（含 TTL 过期判断）；`delete_plane` 注入 `Request`，命中则 `raise ApiError("PLANE_IN_USE", 409)`；WS 断线 `_release_all` 已负责清理。
* 处理方式：保留失败断言（非 xfail）。

---

## 6. 其他观察（不阻断、已由实现方文档记录，未写成失败断言）

| # | 观察 | 证据 | 已知记录 |
|---|---|---|---|
| O1 | 超长档案名/飞机名返回 `400 INVALID_REQUEST`，SPEC 拒绝码词表期望 `INVALID_NAME` | `test_overlong_names_return_400_envelope` 断言 400 信封并允许两码之一；探针实测 code=INVALID_REQUEST | `IMPL-BE-DATA.md D-07` 已裁定「Pydantic 失败统一 400，精确码需改用 `parse_request`」，属有意偏差 |
| O2 | WS 握手缺 `client_id` 仍可 hello 成功（允许匿名连接），CONTRACT §C.6.1 要求「缺失/非法 → error + close(4400)」 | 探针：`with websocket_connect("/ws/sky")` + 无 client_id hello → 收到 welcome | `IMPL-BE-WS.md G8` 已登记（局域网低风险） |
| O3 | `Origin` 缺失时放行（仅拦截非法 Origin） | `test_invalid_origin_is_closed_with_4403` 覆盖非法值；缺失分支为代码审查 | `IMPL-BE-WS.md G3` 已登记 |
| O4 | 原始 `GET /media/../../etc/passwd` 被 httpx 在客户端归一化为 `/etc/passwd`，服务端只收到 SPA 路径（200 HTML，无文件泄露）；真正到达路由的 5 条编码穿越变体全部 `400 PATH_INVALID` | `test_b16_path_traversal_is_rejected`（5 参数）+ `test_b16_raw_dot_segments_do_not_leak_files` | 非缺陷，测试已区分说明 |
| O5 | COOP/CORP/HSTS/X-Robots-Tag 未下发（本套件只断言 A7 已实现的安全头子集） | `test_security_headers_on_api` 断言 5 个头 | `IMPL-BE-API.md §5.2 G3` 已登记 |
| O6 | `pytest` 输出含 1 条 `StarletteDeprecationWarning`（httpx→httpx2）与 1 条 pytest-asyncio 配置提示 | §3.2 | 工具链提示，不影响断言；未升依赖 |

---

## 7. 需求覆盖映射

### 7.1 SPEC 边界 B-01 ~ B-16

| 边界 | 用例 | 结果 |
|---|---|---|
| B-01 自反广播排除 | `test_ws.py::test_b01_event_broadcast_excludes_sender`（A 收 0 / B 收 1、`broadcast_count=1`、重复事件不发） | PASS |
| B-02 驾驶中删除 | `test_ws.py::test_b02_delete_plane_while_piloted_returns_409` | **FAIL（F2，已知 G1）** |
| B-03 归属/跨父级 | `test_b03_cross_profile_and_unknown_ids`、`test_plane_patch_rejects_identity_and_ownership_fields` | PASS |
| B-04 终态不可变 | `test_b04_deleted_plane_is_terminal_except_restore` | PASS |
| B-05 越权 | `test_b05_screen_device_write_attempts_are_forbidden` | PASS |
| B-06 幂等 | `test_b06_idempotency_matrix`、`test_events_accepted_and_duplicate`、`test_post_plane_is_idempotent_by_client_id` | PASS |
| B-07 基数上限 | `test_profile_quota_is_eight`、`test_b07_plane_quota_and_asset_kind_quota`、`test_subscribe_over_limit_is_rejected` | PASS（`QUOTA_PLANES` 以 monkeypatch 配额=2 做等价验证，避免真建 501 架） |
| B-08 级联与计数 | `test_b08_profile_cascade_soft_deletes_planes_and_assets` | PASS |
| B-09 并发同键 CAS | `test_b09_concurrent_patch_only_one_writer`（8 线程→1×200 + 7×409，version 只 +1） | PASS |
| B-10 权限升降级 | `test_b10_role_is_per_request` | PASS（服务端逐请求校验；前端入口联动未覆盖） |
| B-11 可见性 | `test_b11_soft_deleted_plane_is_invisible_everywhere`、`test_plane_soft_delete_list_and_restore` | PASS |
| B-12 幂等·并发 UUID | `test_b12_concurrent_same_client_id_creates_one_row`（8 线程无 5xx、1 行） | PASS |
| B-13 终态·软删重传 | `test_b13_repost_of_deleted_plane_keeps_tombstone` | PASS |
| B-14 幂等·离线删除 | `test_b06_idempotency_matrix`（DELETE×2 均 204） | PASS |
| B-15 配额与磁盘 | `test_b15_disk_full_returns_507`（monkeypatch ENOSPC）、`test_b15_oversized_json_body_returns_413`、`test_profile_quota_is_eight` | PASS |
| B-16 文件安全 | `test_b16_*`（路径穿越 5 变体、MIME/魔数、200KB sprite、9MB multipart、空文件） | PASS |

### 7.2 SPEC 验收标准 AC-01 ~ AC-30（后端 pytest 可覆盖部分）

| AC | 覆盖情况 | 对应用例 / 未覆盖原因 |
|---|---|---|
| AC-01 仓库与构建 | 未覆盖 | 前端 `npm --prefix web run build`、`python -m compileall server` 不属 T17 后端 pytest 范围；`web/dist` 存在性由启动自检覆盖 |
| AC-02 后端启动与健康 | **覆盖** | `test_health_ok_contract`：200/ok/db/version/time + DB 文件存在 + `PRAGMA journal_mode=wal`（真实端口启动未跑，用进程内 lifespan 等价覆盖） |
| AC-03 单端口托管 | 部分覆盖 | `test_spa_shell_is_served_for_root_and_screen`（`/`、`/screen` 同一 shell、`/api/nope` 404 JSON）；浏览器 Console 无 CORS 需前端/浏览器 |
| AC-04 主题循环 | 未覆盖 | 前端单测/E2E（`vitest run themes`、Playwright） |
| AC-05 60fps | 未覆盖 | 前端 rAF 性能，需浏览器环境 |
| AC-06 画室基础 | 未覆盖 | 前端画布/撤销栈 |
| AC-07 白纸去底 | 未覆盖 | 前端 BFS/ImageData |
| AC-08 裁边与压缩 | 部分覆盖 | 服务端 sprite 硬上限 `≤128KB`→413 已覆盖（`test_b16_oversized_sprite_returns_413`）；前端压缩质量/尺寸未覆盖 |
| AC-09 校准 | 未覆盖 | 前端矩阵变换/E2E 截图 |
| AC-10 命名 | 部分覆盖 | 服务端名字校验（1–12/1–16、trim、超长拒绝）已覆盖；前端候选池/去重未覆盖 |
| AC-11 录音 | 部分覆盖 | 服务端 `audio/mp4`（`ftyp` 魔数）上传正路径已覆盖（`test_audio_asset_upload_accepts_mp4_magic`）、非白名单 MIME 拒绝已覆盖；浏览器录音/自动停止需 Playwright |
| AC-12 发射闭环 | 部分覆盖 | 后端事件 202 落库 + B-01 广播排除发送者已覆盖（`test_b01_*`）；弹窗/天空渲染/outbox 需 E2E |
| AC-13 机库 | 部分覆盖 | 下载 PNG（attachment + 文件名编码）已覆盖；2/3 列布局、状态角标需前端 |
| AC-14 回收站 | 部分覆盖 | 软删/恢复/默认列表不含/回收站 include_deleted/计数已覆盖；「重启服务后仍在回收站」未单测（SQLite 持久化天然满足，未模拟进程重启） |
| AC-15 巡航互动 | 未覆盖 | 前端粒子/音频 |
| AC-16 驾驶与计分 | 未覆盖 | 前端 E2E 碰撞 |
| AC-17 多孩子档案 | 部分覆盖 | 第 9 个档案→409 `QUOTA_PROFILES` 已覆盖；选择页/记住/切换需前端 |
| AC-18 大屏只读 | 部分覆盖 | `X-Device-Role: screen` 写端点全部 403 已覆盖（`test_b05`）；`/screen` UI 无操作按钮需前端 |
| AC-19 幂等 | **覆盖** | `test_post_plane_is_idempotent_by_client_id`（201+200、库 1 行）、`test_events_accepted_and_duplicate`、`test_b01_*`（`broadcast_count` 不增） |
| AC-20 断网可打开 | 未覆盖 | PWA/Service Worker，需浏览器 |
| AC-21 离线全链路 | 未覆盖 | 前端 Playwright 序列 |
| AC-22 联网补同步 | 未覆盖 | 前端 outbox + 真实文件 sha256 比对；服务端上传/内容寻址已被其他用例覆盖 |
| AC-23 离线删除补发 | 部分覆盖 | DELETE 幂等 204 + 墓碑 `deleted_at` 已覆盖（B-06/B-14）；网络拦截断言需 Playwright |
| AC-24 并发与冲突 | **覆盖（8 线程）** | `test_b09_concurrent_patch_only_one_writer`（1×200 + 7×409、version 只 +1）；20 线程与前端 LWW 展示未覆盖 |
| AC-25 软删可见性 | **覆盖** | `test_b11_soft_deleted_plane_is_invisible_everywhere`（列表/详情 410/媒体 404/include_deleted 仅 creator） |
| AC-26 基数上限 | **覆盖（等价）** | 第 9 档案→409、`ASSET_KIND_EXISTS`→409、WS 第 9 订阅→error、`QUOTA_PLANES` 用配额=2 等价覆盖（真建 501 架成本过高、逻辑同一条 SQL 判断） |
| AC-27 权限与路径安全 | **覆盖** | 跨档案列表隔离 + 未知 id 404、screen 写 403、5 条编码穿越→400、9MB→413、1.1MB JSON→413；11MB「真实网络」未跑，但 8MB 上限逻辑已覆盖 |
| AC-28 部署与容量 | 未覆盖 | `docker build/up`、`docker stats`，属部署冒烟（非 pytest） |
| AC-29 兼容真机 | 未覆盖 | iPad/Safari 真机手测，无设备 |
| AC-30 交付证据 | 部分 | 本报告提供命令/原始输出/失败说明；`REVIEW.md verdict` 属 reviewer |

---

## 8. 限制与风险

1. **进程内测试**：`TestClient` 是进程内 ASGI，不经过 uvicorn 真实 socket、HTTP/1.1 解析、反代与 TLS；uvicorn 层的 `--ws-max-size`/`--limit-concurrency` 未验证（任务明确要求用 TestClient，不起真实端口）。
2. **单进程**：并发用例在单进程 + 单写连接上验证 CAS/幂等，不覆盖多进程部署（架构本身要求 `--workers 1`，启动自检会拦截）。
3. **时间敏感用例**：`test_rate_limit_events_10_per_second` 依赖真实 1s 窗口，机器极慢时 10 个请求可能跨窗口；连续 5 次整跑均稳定通过。`security.set_rate_limit_clock()` 已保留假时钟注入能力，CI 抖动时可改用。
4. **配额等价验证**：`QUOTA_PLANES=500` 未真建 501 架（约 500 次写库），用 `monkeypatch repository.PLANE_QUOTA=2` 做等价断言；`QUOTA_PROFILES=8` 为真实验证。
5. **磁盘满**：用 monkeypatch `storage._atomic_write` 抛 `OSError(ENOSPC)` 模拟，未真实写满 NAS。
6. **生产环境**：`/docs` 关闭与 CSP 用**独立子进程**（`SKETCH_ENV=production` 重新 import app，`TestClient` 不启 lifespan）验证，未起真实生产 uvicorn。
7. **未覆盖项**（真机/60fps/PWA/docker 等）见同目录 run 目录的 `TEST.md`「未实跑项清单」。

---

## 9. 复现与清理

```powershell
# 整跑（约 15 s）
cd C:\Users\qihq\Documents\sketch_flight\server
$env:PYTHONIOENCODING='utf-8'
.\.venv\Scripts\python.exe -m pytest tests -q --tb=short

# 只跑两个失败用例（验证缺陷仍在）
.\.venv\Scripts\python.exe -m pytest tests/test_api.py::test_asset_same_sha_reupload_returns_200_reused tests/test_ws.py::test_b02_delete_plane_while_piloted_returns_409 -q --tb=short
```

清理：无需手工清理——所有数据写入 pytest `tmp_path`（系统临时目录），用例结束自动删除；已实测 `server/data` 未被测试触碰。8000 端口常驻服务未受影响。

---

## 10. 测试文件清单

| 文件 | 说明 |
|---|---|
| `server/tests/conftest.py` | 临时 data fixture / TestClient / 档案与飞机工厂 / WS 辅助 / 错误信封断言 |
| `server/tests/test_api.py` | 主路径 + 幂等 + CAS + 软删/恢复 + 分页 + 素材/媒体/下载 + 事件 |
| `server/tests/test_boundaries.py` | B-03~B-16 负向断言 + 并发 |
| `server/tests/test_ws.py` | WS 协议 + B-01 + B-02 |
| `server/tests/test_security.py` | 安全头 / 无泄露 / 限流 / 生产 /docs+CSP |

---

## 11. v2.0 自动化验收追加（2026-12-07）

> 范围：本文 §1–§10 为 v1.0.0 的验收记录；本节记录 v2.0（画室进阶 / 去底精修 / 飞行玩法）新增的自动化证据。
> 命令均在仓库根执行，真实输出摘录。

### 11.1 后端（pytest）

```powershell
server\.venv\Scripts\python.exe -m pytest server -q
# 99 passed, 1 warning in 17.94s（v1 基线 71 + v2 新增 28）
```

v2 用例文件 `server/tests/test_v2_plane_fields.py`（28 条）覆盖：

- 新库 `flight_style/contrail_color` 默认值 + 老库幂等补列（旧行零改写、重复 init 幂等、`schema_version` 不变）；
- 创建 / 读取 / 列表 / PATCH 回合，`''` 清空语义，非法 `contrail_color` 与未知 `flight_style` → 400；
- `plane_restore/plane_update` LWW 语义不回退；
- `/ws/sky` `launch` / `plane_restore` 广播前 enrichment：DB 权威字段覆盖、`sprite_url` / `audio_url` 补全、无 DB 行/已删飞机原样透传、落库审计 payload 保持客户端原文、duplicate 幂等。

### 11.2 前端（类型 + 构建）

```powershell
npm --prefix web run build
# tsc --noEmit: 0 error
# vite build: ✓ 2291 modules transformed, 17.37s
#   dist/assets/index-*.js   532.01 kB │ gzip: 166.78 kB
#   dist/assets/index-*.css   49.27 kB │ gzip:   9.74 kB
#   PWA precache 13 entries (607.70 KiB)
```

（`vite build` 输出一条 >500 kB chunk 提示，为已知体积提示、非错误。）

### 11.3 纯函数自检（可复跑，已入仓）

```powershell
node web/scripts/floodfill-selfcheck.mjs    # 38/38 通过
node web/scripts/color-selfcheck.mjs        # 20 项通过 20，失败 0（含 512×512 性能项）
```

floodFill 自检覆盖：空画布、封闭矩形、透明区域、1px 边界扩张、容差内外、越界/非法尺寸、同色跳过、颜色工具；color 自检覆盖：纯色图、灰度回退、半透明边缘忽略、alpha 阈值边界、空图保护、众数桶、alpha 加权、输出格式。

### 11.4 真浏览器 E2E（Playwright + 生产构建 + 真实 uvicorn + 临时数据库）

```powershell
python .runtime/e2e/v2_smoke.py    # 27/27 PASS（.runtime 为本地忽略目录，脚本随环境保留）
```

覆盖链路与断言：

| 段 | 断言 |
|---|---|
| A 启动 | 档案选择 → 新建档案 → 天空渲染；`/screen` 大屏可打开 |
| B 画室 v2 | 6 套临摹模板 / 50% 透明度生效；蜡笔落笔、彩虹+马克笔、撤销/重做、油漆桶填色（墨水像素 3 207 → 96 526）、10 枚贴纸、盖章合并 |
| C 发射 | 校准弹窗 4 种飞行风格、选中态、拉烟色预览；发射完成回天空 |
| D 落库 | `/api/planes` 返回 `flight_style=rocket`、`contrail_color=#ef4444`；events 表有 launch 事件且 payload 含风格字段 |
| E 联机 | `/screen` WebSocket 收到 launch 广播；服务端补全 `sprite_url=/media/...`；`flight_style/contrail_color` 透传正确 |
| F 稳定性 | 全程 0 pageerror / 0 console error |

### 11.5 开发期模块级临时探针（未入仓，仅记录）

| 模块 | 探针范围 | 结果 |
|---|---|---|
| 画室（Studio-1/2） | 临时 Vite + Playwright，桌面 / 320px 手机 / iPad 竖屏；模板、笔刷、填色、贴纸、photo-edit、导出、撤销栈上限、resize | 64/64 PASS（另：flood fill 38/38、栈上限 7/7、撤销重做对称 20 步） |
| 天空引擎 | Node + esbuild 天气状态机；Playwright 无头引擎冒烟（4 风格速度、火箭入场、8 架上限离场、问候/伴飞、彩虹闪光、pilot 钳制、0 console error）；60 批换血 + 强制 GC | 22/22 PASS、20/20 PASS；8 架上限稳态 60 fps，30 架压力落在 v1 基线波动区间，无泄漏迹象 |

### 11.6 v2 未覆盖 / 需真人验收

- iPad 真机压感 / 掌拒 / 陀螺仪 / PWA 安装、iOS 麦克风授权；
- 真实 GPU 上 60 fps 采样（含天气彩蛋长挂）；
- 群晖反代 WSS 与家庭局域网真实多端（两 iPad + 大屏）体验；
- 对应手测项见 `docs/MANUAL-TEST.md` §12（V2-01 ~ V2-20）。

---

## 12. v2.0.1 PWA 更新修复验证（2026-12-08）

> 主题：手机 / 已安装 PWA 在 NAS 升级后仍显示旧版本。修复后按「旧客户端真实升级」路径复现验证。

### 12.1 本地 SW 机制（真实构建 + uvicorn + Playwright + 真实 Service Worker）

```powershell
python .runtime/e2e/sw_update_test.py    # 11/11 PASS
```

- `/sw.js`、`/sw-extra.js`、`index.html` 均为 `Cache-Control: no-store, max-age=0`；`sw.js` 带 `Service-Worker-Allowed: /`；
- 首次安装不额外刷新（导航 1 次）；SW `activated`；HUD 显示版本砖 `v2.0.1`；
- 改写 `dist/sw.js` 模拟发版 → `registration.update()` → 新 SW 接管 → 页面自动刷新 1 次（约 2.3 s）；
- mock `/api/version = 9.9.9` → 天空界面出现「✨ 发现新版本 v9.9.9，点这里更新」横幅；
- 全程 0 pageerror / 0 console error。

### 12.2 HTTPS 真机原地址的「旧客户端升级」复现

手机实际入口：`https://qhqtc100.synology.me:6611/`（DSM nginx 反代 → `127.0.0.1:8790`）。

1. 部署前打开页面（当时为 v2.0.0）：无版本砖、旧 SW 已接管；
2. 升级 NAS 到 v2.0.1；
3. 模拟用户重新打开 App（`Page.reload`）：旧 SW 先返回缓存的旧 index → 浏览器发现新 `sw.js` → 安装并激活 → `sw-extra.js` 对受控窗口 `navigate()` → 自动整页刷新。

```powershell
python .runtime/e2e/https_stale_update_test.py    # 5/5 PASS
```

结果：旧客户端**自动升级到 v2.0.1**（HUD 版本砖 = `v2.0.1`）、页面正常、0 console error。

### 12.3 v2 功能回归

```powershell
python .runtime/e2e/v2_smoke.py    # 27/27 PASS
```

画室 / 校准（4 风格 + 拉烟色）/ 发射 / 落库 / events / WS 广播 / `/screen` 全链路不受本次 PWA 改动影响。

### 12.4 NAS 升级（v2.0.0 → v2.0.1）

- 升级前热备 `data.bak-v2.0.0-20261208-104532/`；旧镜像 `de449d22a342` 保留可回滚；
- `GET /api/health`、`/api/version` 返回 `2.0.1`；7 架飞机 / 1 个档案 / 10 个素材零丢失；
- HTTPS 反代下 `sw.js` / `sw-extra.js` / `index.html` / `manifest.webmanifest` 均 `no-store`；
- 前端资产哈希随版本更新（`index-BvcXvUwl.js`）。
