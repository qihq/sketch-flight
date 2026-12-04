#!/usr/bin/env python
"""T04-b REST 冒烟脚本（纯 stdlib：``http.client``，不依赖 httpx / requests）。

前置：先在 ``server/`` 目录起服务::

    server\\.venv\\Scripts\\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000

再运行本脚本::

    server\\.venv\\Scripts\\python.exe server\\scripts\\smoke_api.py

覆盖（对应任务书「必须实跑并贴原始输出」清单）：
  1.  GET  /api/health                    200 + ok/db
  2.  GET  /api/version                   200
  3.  POST /api/profiles                  201；GET /api/profiles 200
  4.  POST /api/planes 同 client_id ×2    201 / 200，同 id，created=false
  5.  PATCH /api/planes/{id} If-Match     200 version+1；旧 version → 409 STALE_VERSION
  6.  DELETE /api/planes/{id}             204；GET → 410 PLANE_DELETED；
      默认列表不含；include_deleted=true 含
  7.  POST /api/planes/{id}/restore       200
  8.  跨档案隔离                          profile B 列表 0 条；未知 id → 404
  9.  X-Device-Role: screen POST          403 ROLE_FORBIDDEN
  10. GET /media/../../etc/passwd         400/404（不是 200）
  11. 9MB body                           413 PAYLOAD_TOO_LARGE
  12. GET /api/nope                       404 + JSON 信封 + X-Request-Id
  13. GET /                              200 + HTML 含 <div id="root">
附加（非任务书必列，但属 17 端点语义）：素材上传/读取/下载、事件 202/200 幂等、
缺失 If-Match → 400。

退出码：0 = 必列断言全过；1 = 有失败。
"""

from __future__ import annotations

import http.client as httpclient
import json
import sys
import time
import uuid
from typing import Any

HOST = "127.0.0.1"
PORT = 8000
ROLE_CREATOR = {"X-Device-Role": "creator"}
TIMEOUT = 20.0

#: 每次运行用独立 client_id，避免限流桶 / 事件幂等键互相污染
CLIENT_ID = str(uuid.uuid4())
BASE_HEADERS = {"X-Client-Id": CLIENT_ID}

#: 1×1 透明 PNG（合法 PNG，sprite 用）
PNG_1PX = bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000d4944415478da63fcffff3f0300050001a5f645400000000049454e44ae426082"
)

# ---------------------------------------------------------------------------
# 统计
# ---------------------------------------------------------------------------
PASSED = 0
FAILED = 0
FAILURES: list[str] = []
SECTION = ""


def section(title: str) -> None:
    global SECTION
    SECTION = title
    print()
    print(f"== {title} ==")


def check(name: str, ok: bool, detail: str = "") -> bool:
    global PASSED, FAILED
    if ok:
        PASSED += 1
        print(f"  [PASS] {name}")
        return True
    FAILED += 1
    FAILURES.append(f"{SECTION} / {name} :: {detail}")
    print(f"  [FAIL] {name} :: {detail}")
    return False


# ---------------------------------------------------------------------------
# HTTP（http.client：保留原始 path，不做 URL 归一化，用于路径穿越用例）
# ---------------------------------------------------------------------------
def request_raw(
    method: str,
    path: str,
    *,
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    merged = dict(BASE_HEADERS)
    if headers:
        merged.update(headers)
    conn = httpclient.HTTPConnection(HOST, PORT, timeout=TIMEOUT)
    try:
        conn.request(method, path, body=body, headers=merged)
        resp = conn.getresponse()
        raw = resp.read()
        out_headers = {k.lower(): v for k, v in resp.getheaders()}
        return int(resp.status), out_headers, raw
    finally:
        conn.close()


def api(
    method: str,
    path: str,
    *,
    payload: Any | None = None,
    raw_body: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], Any]:
    merged = dict(ROLE_CREATOR)
    body = raw_body
    if payload is not None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        merged["Content-Type"] = "application/json"
    if headers:
        merged.update(headers)
    status, resp_headers, raw = request_raw(method, path, body=body, headers=merged)
    try:
        data = json.loads(raw) if raw else None
    except json.JSONDecodeError:
        data = raw
    return status, resp_headers, data


def error_code(data: Any) -> str | None:
    if isinstance(data, dict) and isinstance(data.get("error"), dict):
        return data["error"].get("code")
    return None


def wait_ready(timeout: float = 30.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            status, _headers, data = api("GET", "/api/health")
            if status == 200 and isinstance(data, dict) and data.get("ok") is True:
                return True
        except OSError:
            pass
        time.sleep(0.3)
    return False


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------
def main() -> int:
    print(f"smoke_api.py → http://{HOST}:{PORT}  client_id={CLIENT_ID}")
    if not wait_ready():
        print("[FATAL] 服务未就绪：请先在工作目录 server/ 启动 uvicorn app.main:app")
        return 1

    # ---- 1) health / version ---------------------------------------------
    section("1. 系统端点")
    status, headers, data = api("GET", "/api/health")
    check("GET /api/health → 200", status == 200, f"status={status}")
    check(
        "health.ok=true / db=ok",
        isinstance(data, dict) and data.get("ok") is True and data.get("db") == "ok",
        json.dumps(data, ensure_ascii=False),
    )
    check(
        "health 含 version/time",
        isinstance(data, dict) and isinstance(data.get("version"), str) and bool(data.get("time")),
        json.dumps(data, ensure_ascii=False),
    )
    check("响应头 X-Request-Id 存在", bool(headers.get("x-request-id")), str(headers))
    check("响应头 X-Content-Type-Options: nosniff", headers.get("x-content-type-options") == "nosniff", str(headers))

    status, _headers, data = api("GET", "/api/version")
    check("GET /api/version → 200", status == 200, f"status={status}")
    check(
        "version/api_version 字段",
        isinstance(data, dict) and data.get("version") and data.get("api_version") == "1",
        json.dumps(data, ensure_ascii=False),
    )

    # ---- 2) profiles ------------------------------------------------------
    section("2. 档案 CRUD")
    status, _headers, data = api(
        "POST",
        "/api/profiles",
        payload={"name": "冒烟宝宝", "color": "#38bdf8", "avatar": "🐳", "sort": 0},
    )
    check("POST /api/profiles → 201", status == 201, f"status={status} body={data}")
    profile = (data or {}).get("profile") or {}
    profile_id = profile.get("id")
    check("返回 profile.id / version=1", bool(profile_id) and profile.get("version") == 1, json.dumps(data, ensure_ascii=False))

    status, _headers, data = api("GET", "/api/profiles")
    items = (data or {}).get("items") if isinstance(data, dict) else None
    check("GET /api/profiles → 200", status == 200, f"status={status}")
    check(
        "档案列表含新建档案",
        isinstance(items, list) and any(item.get("id") == profile_id for item in items),
        json.dumps(data, ensure_ascii=False)[:300],
    )

    # ---- 3) planes 幂等 --------------------------------------------------
    section("3. 飞机 upsert 幂等（同 client_id）")
    plane_id = str(uuid.uuid4())
    plane_payload = {
        "id": plane_id,
        "client_id": plane_id,
        "profile_id": profile_id,
        "name": "彩虹闪电号",
        "trail_color": "#38bdf8",
        "sound_kind": "jet",
        "active": 1,
    }
    status, _headers, data = api("POST", "/api/planes", payload=plane_payload)
    first = (data or {}).get("plane") or {}
    check("POST /api/planes 首次 → 201", status == 201, f"status={status} body={data}")
    check(
        "created=true 且 id 一致",
        (data or {}).get("created") is True and first.get("id") == plane_id,
        json.dumps(data, ensure_ascii=False),
    )
    version = first.get("version")

    status, _headers, data = api("POST", "/api/planes", payload=plane_payload)
    second = (data or {}).get("plane") or {}
    check("POST /api/planes 重复 → 200", status == 200, f"status={status} body={data}")
    check(
        "created=false 且同 id（未二次创建）",
        (data or {}).get("created") is False and second.get("id") == plane_id,
        json.dumps(data, ensure_ascii=False),
    )

    # ---- 4) PATCH CAS -----------------------------------------------------
    section("4. PATCH If-Match CAS")
    status, _headers, data = api(
        "PATCH",
        f"/api/planes/{plane_id}",
        payload={"name": "改名闪电号"},
        headers={"If-Match": f'"{version}"'},
    )
    patched = (data or {}).get("plane") or {}
    check("PATCH 带正确 If-Match → 200", status == 200, f"status={status} body={data}")
    check(
        f"version {version} → {patched.get('version')}",
        patched.get("version") == (version or 0) + 1,
        json.dumps(data, ensure_ascii=False),
    )
    check("改名生效", patched.get("name") == "改名闪电号", json.dumps(data, ensure_ascii=False))

    status, _headers, data = api(
        "PATCH",
        f"/api/planes/{plane_id}",
        payload={"name": "旧版本必失败"},
        headers={"If-Match": f'"{version}"'},
    )
    check("PATCH 旧 version → 409", status == 409, f"status={status} body={data}")
    check("错误码 STALE_VERSION", error_code(data) == "STALE_VERSION", json.dumps(data, ensure_ascii=False))

    status, _headers, data = api("PATCH", f"/api/planes/{plane_id}", payload={"name": "缺头"})
    check("PATCH 缺 If-Match → 400 INVALID_REQUEST", status == 400 and error_code(data) == "INVALID_REQUEST", f"status={status} body={data}")

    # ---- 5) DELETE / 410 / 列表过滤 --------------------------------------
    section("5. 软删 204 / 410 / 列表过滤")
    status, _headers, raw = request_raw("DELETE", f"/api/planes/{plane_id}", headers=ROLE_CREATOR)
    check("DELETE → 204", status == 204, f"status={status} body={raw!r}")

    status, _headers, data = api("GET", f"/api/planes/{plane_id}")
    check("GET 已删 → 410", status == 410, f"status={status} body={data}")
    check("错误码 PLANE_DELETED", error_code(data) == "PLANE_DELETED", json.dumps(data, ensure_ascii=False))

    status, _headers, data = api("GET", "/api/planes")
    ids = [item.get("id") for item in ((data or {}).get("items") or [])] if isinstance(data, dict) else []
    check("默认列表不含已删飞机", status == 200 and plane_id not in ids, f"status={status} contains={plane_id in ids}")

    status, _headers, data = api("GET", "/api/planes?include_deleted=true")
    ids = [item.get("id") for item in ((data or {}).get("items") or [])] if isinstance(data, dict) else []
    check("include_deleted=true 含已删飞机", status == 200 and plane_id in ids, f"status={status} contains={plane_id in ids}")

    # ---- 6) restore -------------------------------------------------------
    section("6. 恢复")
    status, _headers, data = api("POST", f"/api/planes/{plane_id}/restore")
    restored = (data or {}).get("plane") or {}
    check("POST restore → 200", status == 200, f"status={status} body={data}")
    check("deleted_at=null", restored.get("deleted_at") is None, json.dumps(data, ensure_ascii=False))

    # ---- 7) 跨档案隔离 ----------------------------------------------------
    section("7. 跨档案隔离")
    status, _headers, data = api(
        "POST", "/api/profiles", payload={"name": "另一个宝宝", "color": "#f43f5e", "avatar": "🦊"}
    )
    other_profile = ((data or {}).get("profile") or {}).get("id")
    status, _headers, data = api("GET", f"/api/planes?profile_id={other_profile}")
    other_ids = [item.get("id") for item in ((data or {}).get("items") or [])] if isinstance(data, dict) else []
    check(
        "档案 B 列表不含档案 A 的飞机",
        status == 200 and plane_id not in other_ids and (data or {}).get("total") == 0,
        f"status={status} body={json.dumps(data, ensure_ascii=False)[:300]}",
    )
    status, _headers, data = api("GET", f"/api/planes/{uuid.uuid4()}")
    check("未知/跨档案 plane id → 404", status == 404, f"status={status} body={data}")
    check("错误码 PLANE_NOT_FOUND", error_code(data) == "PLANE_NOT_FOUND", json.dumps(data, ensure_ascii=False))

    # ---- 8) 设备角色 ------------------------------------------------------
    section("8. 设备角色（screen 只读）")
    status, _headers, data = api(
        "POST",
        "/api/profiles",
        payload={"name": "大屏不该能建", "color": "#38bdf8"},
        headers={"X-Device-Role": "screen"},
    )
    check("X-Device-Role: screen POST → 403", status == 403, f"status={status} body={data}")
    check("错误码 ROLE_FORBIDDEN", error_code(data) == "ROLE_FORBIDDEN", json.dumps(data, ensure_ascii=False))

    status, _headers, data = api(
        "POST", "/api/profiles", payload={"name": "非法角色", "color": "#38bdf8"},
        headers={"X-Device-Role": "admin"},
    )
    check("非法 X-Device-Role → 400 INVALID_REQUEST（C-10）", status == 400 and error_code(data) == "INVALID_REQUEST", f"status={status} body={data}")

    # ---- 9) 路径穿越 ------------------------------------------------------
    section("9. /media 路径安全")
    status, _headers, raw = request_raw("GET", "/media/../../etc/passwd")
    check("GET /media/../../etc/passwd → 400/404（非 200）", status in (400, 404), f"status={status} body={raw[:200]!r}")
    status, _headers, raw = request_raw("GET", "/media/%2e%2e/%2e%2e/etc/passwd")
    check("URL 编码 ../ 同样被拒", status in (400, 404), f"status={status} body={raw[:200]!r}")
    status, _headers, raw = request_raw("GET", "/media/not-a-valid-path.png")
    check("非白名单形状 → 400 PATH_INVALID", status == 400, f"status={status} body={raw[:200]!r}")

    # ---- 10) 请求体上限 ---------------------------------------------------
    section("10. 体积上限")
    big = b'{"event_id": "' + str(uuid.uuid4()).encode() + b'", "type": "tap", "payload": {"type": "tap"}, "pad": "' + b"x" * (9 * 1024 * 1024) + b'"}'
    status, _headers, raw = request_raw("POST", "/api/events", body=big, headers={**ROLE_CREATOR, "Content-Type": "application/json"})
    check("9MB body → 413", status == 413, f"status={status} body={raw[:200]!r}")
    check("413 错误码 PAYLOAD_TOO_LARGE", b"PAYLOAD_TOO_LARGE" in raw, f"body={raw[:200]!r}")

    # ---- 11) 未知路由信封 -------------------------------------------------
    section("11. 404 信封")
    status, headers, data = api("GET", "/api/nope")
    check("GET /api/nope → 404", status == 404, f"status={status}")
    check("是 JSON 信封（error.code=INVALID_REQUEST）", error_code(data) == "INVALID_REQUEST", json.dumps(data, ensure_ascii=False)[:300])
    check("404 也带 X-Request-Id", bool(headers.get("x-request-id")), str(headers))

    # ---- 12) SPA ----------------------------------------------------------
    section("12. 前端静态托管")
    status, headers, raw = request_raw("GET", "/")
    body_text = raw.decode("utf-8", "replace")
    check("GET / → 200", status == 200, f"status={status}")
    check("HTML 含 <div id=\"root\">", '<div id="root">' in body_text, body_text[:200])
    check("Content-Type text/html", "text/html" in headers.get("content-type", ""), str(headers))
    status, _headers, raw = request_raw("GET", "/screen")
    check("GET /screen → 200（SPA catch-all）", status == 200 and b'<div id="root">' in raw, f"status={status}")

    # ---- 13) 附加：素材上传 / 读取 / 下载 ---------------------------------
    section("13. 附加：素材与事件")
    boundary = "----smoke" + uuid.uuid4().hex
    parts = [
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"kind\"\r\n\r\nsprite\r\n".encode(),
        (
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; "
            f"filename=\"sprite.png\"\r\nContent-Type: image/png\r\n\r\n"
        ).encode(),
        PNG_1PX,
        f"\r\n--{boundary}--\r\n".encode(),
    ]
    multipart = b"".join(parts)
    status, _headers, data = request_raw(
        "POST",
        f"/api/planes/{plane_id}/assets",
        body=multipart,
        headers={
            **ROLE_CREATOR,
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
    )
    try:
        asset_data = json.loads(data)
    except Exception:
        asset_data = {}
    asset = (asset_data or {}).get("asset") or {}
    check("POST /api/planes/{id}/assets → 201", status in (200, 201), f"status={status} body={data[:300]!r}")
    check("asset 含 path/url/sha256", bool(asset.get("path")) and bool(asset.get("url")) and bool(asset.get("sha256")), json.dumps(asset_data, ensure_ascii=False)[:300])
    if asset.get("url"):
        status, headers, raw = request_raw("GET", str(asset["url"]))
        check("GET /media/<path> → 200", status == 200 and len(raw) > 0, f"status={status}")
        check("media 头 nosniff + immutable", headers.get("x-content-type-options") == "nosniff" and "immutable" in headers.get("cache-control", ""), str(headers))
    status, headers, raw = request_raw("GET", f"/api/planes/{plane_id}/download")
    check("GET download → 200 image/png", status == 200 and headers.get("content-type") == "image/png", f"status={status} ct={headers.get('content-type')}")
    check("Content-Disposition attachment", headers.get("content-disposition", "").startswith("attachment;"), str(headers.get("content-disposition")))

    status, _headers, data = api("GET", f"/api/planes/{plane_id}/assets")
    check("GET /api/planes/{id}/assets → 200 且含 1 项", status == 200 and len(((data or {}).get("items") or [])) == 1, f"status={status} body={json.dumps(data, ensure_ascii=False)[:300]}")

    event = {
        "event_id": str(uuid.uuid4()),
        "type": "tap",
        "profile_id": profile_id,
        "plane_id": plane_id,
        "payload": {"type": "tap", "plane_id": plane_id, "kind": "loop"},
    }
    status, _headers, data = api("POST", "/api/events", payload=event)
    check("POST /api/events 首次 → 202 accepted", status == 202 and (data or {}).get("accepted") is True, f"status={status} body={data}")
    status, _headers, data = api("POST", "/api/events", payload=event)
    check("同 event_id 重放 → 200 duplicate", status == 200 and (data or {}).get("duplicate") is True, f"status={status} body={data}")

    # B-11：飞机软删后，其 /media 文件必须 404（不泄露存在性）；恢复后重新可读
    if asset.get("url"):
        status, _headers, raw = request_raw("DELETE", f"/api/planes/{plane_id}", headers=ROLE_CREATOR)
        check("（B-11）软删飞机 → 204", status == 204, f"status={status}")
        status, _headers, raw = request_raw("GET", str(asset["url"]))
        check("（B-11）已删飞机的 /media → 404 MEDIA_NOT_FOUND", status == 404 and b"MEDIA_NOT_FOUND" in raw, f"status={status} body={raw[:160]!r}")
        status, _headers, data = api("GET", f"/api/planes/{plane_id}/assets")
        check("（B-11）已删飞机的 assets 列表 → 410", status == 410 and error_code(data) == "PLANE_DELETED", f"status={status} body={data}")
        status, _headers, data = api("POST", f"/api/planes/{plane_id}/restore")
        check("（B-11）恢复飞机 → 200", status == 200 and ((data or {}).get("plane") or {}).get("deleted_at") is None, f"status={status} body={data}")
        status, _headers, raw = request_raw("GET", str(asset["url"]))
        check("（B-11）恢复后 /media → 200", status == 200 and len(raw) > 0, f"status={status}")

    # 无 sprite 的飞机下载 → 404 MEDIA_NOT_FOUND
    empty_plane_id = str(uuid.uuid4())
    status, _headers, data = api(
        "POST",
        "/api/planes",
        payload={
            "id": empty_plane_id,
            "client_id": empty_plane_id,
            "profile_id": profile_id,
            "name": "没图的飞机",
            "trail_color": "#f43f5e",
        },
    )
    check("（前置）新建无素材飞机 → 201", status == 201, f"status={status} body={data}")
    status, _headers, data = api("GET", f"/api/planes/{empty_plane_id}/download")
    check("无 sprite 下载 → 404 MEDIA_NOT_FOUND", status == 404 and error_code(data) == "MEDIA_NOT_FOUND", f"status={status} body={data}")

    # ---- 清理：级联软删两个档案（不留脏数据）-----------------------------
    section("14. 清理")
    for pid in (profile_id, other_profile):
        if pid:
            status, _headers, data = api("DELETE", f"/api/profiles/{pid}?cascade=true")
            check(f"DELETE profile {str(pid)[:8]}…?cascade=true → 200", status == 200, f"status={status} body={data}")

    # ---- 汇总 -------------------------------------------------------------
    print()
    print("=" * 72)
    total = PASSED + FAILED
    print(f"结果：{PASSED}/{total} 通过，{FAILED} 失败")
    if FAILURES:
        print("失败明细：")
        for item in FAILURES:
            print("  -", item)
        return 1
    print("全部断言通过 ✅")
    return 0


if __name__ == "__main__":
    sys.exit(main())
