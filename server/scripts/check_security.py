"""T04-a 自检脚本：storage.py + security.py（不依赖 HTTP 服务，直接 import）。

运行（在 server/ 目录）：
    .venv\\Scripts\\python.exe scripts\\check_security.py

覆盖 9 条验收项：
  1) build_media_path 路径形态      2) resolve_media_path 五步拒绝矩阵
  3) save_upload 魔数/超大拒绝       4) 同 sha256 复用
  5) require_creator 对 screen 403   6) BodySizeLimit 9MB → 413（并证明未读 body）
  7) 限流第 61 次 → 429              8) 安全响应头 + 生产 CSP
  9) 汇总（退出码 0）
"""

from __future__ import annotations

import asyncio
import json
import logging
import shutil
import sys
import tempfile
import warnings
from datetime import datetime, timezone
from pathlib import Path

# 本机控制台默认 cp1252，中文输出需显式 UTF-8（否则 UnicodeEncodeError）
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
warnings.filterwarnings("ignore", category=DeprecationWarning)
warnings.filterwarnings("ignore", message=".*httpx2.*")
logging.disable(logging.CRITICAL)  # 只保留本脚本的 PASS/FAIL 输出（关注点更清晰）

SERVER_ROOT = Path(__file__).resolve().parents[1]
if str(SERVER_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVER_ROOT))

from fastapi import Depends, FastAPI, Request  # noqa: E402
from fastapi.responses import JSONResponse  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import security, storage  # noqa: E402
from app.config import settings  # noqa: E402
from app.errors import ApiError, register_exception_handlers  # noqa: E402

PLANE = "243a30c1-412d-45b2-bbe0-9abe711be6f1"
PROFILE = "5a2b4131-0f95-43ea-bef7-1a86d57e40c6"
FIXED_NOW = datetime(2026, 12, 3, 4, 5, 6, tzinfo=timezone.utc)
FIXED_MONTH = "2026-12"

_results: list[tuple[int, str, str]] = []


def expect(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def expect_api_error(code: str, status: int, fn) -> ApiError:
    try:
        fn()
    except ApiError as exc:
        expect(exc.code == code, f"期望 {code}，实际 {exc.code}（{exc.message}）")
        expect(exc.status == status, f"期望 HTTP {status}，实际 {exc.status}")
        return exc
    raise AssertionError(f"期望 ApiError({code})，但未抛异常")


def make_request(headers: dict[str, str] | None = None) -> Request:
    raw = [(k.lower().encode("ascii"), v.encode("ascii")) for k, v in (headers or {}).items()]
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/api/probe",
        "raw_path": b"/api/probe",
        "root_path": "",
        "scheme": "http",
        "query_string": b"",
        "headers": raw,
        "client": ("127.0.0.1", 51234),
        "server": ("testserver", 80),
        "http_version": "1.1",
    }
    return Request(scope)


# ---------------------------------------------------------------------------
# 1) build_media_path
# ---------------------------------------------------------------------------
def check_1() -> str:
    path3 = storage.build_media_path(
        PLANE, "sprite", "png", "abcd1234", FIXED_NOW
    )
    posix = path3.as_posix()
    expect(
        posix.endswith(f"data/media/{FIXED_MONTH}/{PLANE}/sprite-abcd1234.png"),
        f"3 段路径形态不符: {posix}",
    )
    rel3 = storage.media_rel_path(PLANE, "sprite", "png", "abcd1234", FIXED_NOW)
    expect(rel3 == f"{FIXED_MONTH}/{PLANE}/sprite-abcd1234.png", f"3 段 rel 不符: {rel3}")
    expect(
        rel3 == path3.relative_to(Path(settings.media_root)).as_posix(),
        "rel_path 与绝对路径不同源",
    )

    # CONTRACT §C.5 / DATA D-01 的 4 段形态（be-api 选用 A 方案：全程传 profile_id）
    path4 = storage.build_media_path(
        PLANE, "sprite", "png", "abcd1234", FIXED_NOW, profile_id=PROFILE
    )
    posix4 = path4.as_posix()
    expect(
        posix4.endswith(
            f"data/media/{PROFILE}/{FIXED_MONTH}/{PLANE}/sprite-abcd1234.png"
        ),
        f"4 段路径形态不符: {posix4}",
    )
    rel4 = storage.media_rel_path(
        PLANE, "sprite", "png", "abcd1234", FIXED_NOW, profile_id=PROFILE
    )
    expect(
        rel4 == f"{PROFILE}/{FIXED_MONTH}/{PLANE}/sprite-abcd1234.png",
        f"4 段 rel 不符: {rel4}",
    )

    # 写侧强校验：非 UUIDv4 / 非法 kind / 非法扩展名 / 非法 sha8
    expect_api_error("PATH_INVALID", 400, lambda: storage.build_media_path(
        "../../etc", "sprite", "png", "abcd1234", FIXED_NOW))
    expect_api_error("PATH_INVALID", 400, lambda: storage.build_media_path(
        PLANE, "sprite", "png", "ABCD1234", FIXED_NOW))
    expect_api_error("ASSET_INVALID", 400, lambda: storage.build_media_path(
        PLANE, "sprite", "exe", "abcd1234", FIXED_NOW))
    expect_api_error("ASSET_INVALID", 400, lambda: storage.build_media_path(
        PLANE, "music", "png", "abcd1234", FIXED_NOW))

    # 默认 now = 当前 UTC 月份
    auto = storage.build_media_path(PLANE, "audio", "webm", "deadbeef", None)
    now_month = datetime.now(timezone.utc).strftime("%Y-%m")
    expect(f"/{now_month}/" in auto.as_posix(), f"默认 now 月份不符: {auto}")
    return f"3seg={rel3} 4seg={rel4}"


# ---------------------------------------------------------------------------
# 2) resolve_media_path 五步校验
# ---------------------------------------------------------------------------
def check_2() -> str:
    evil = [
        "../../etc/passwd",
        "C:\\x",
        "\\\\server\\share",
        "a.png:stream",
        "CON",
        "x.png.",
        ".exe",
    ]
    for bad in evil:
        expect_api_error("PATH_INVALID", 400, lambda b=bad: storage.resolve_media_path(b))

    # 额外恶意矩阵（P6/P8/P9/P12）
    for bad in ("%00", "a//b", "/etc/passwd", "a/b/../c.png", "SPRITE-abcd1234.png",
                f"{FIXED_MONTH}/{PLANE}/sprite-abcd1234.png "):
        expect_api_error("PATH_INVALID", 400, lambda b=bad: storage.resolve_media_path(b))

    # 合法：3 段与 4 段都放行
    ok3 = storage.resolve_media_path(f"{FIXED_MONTH}/{PLANE}/sprite-abcd1234.png")
    ok4 = storage.resolve_media_path(
        f"{PROFILE}/{FIXED_MONTH}/{PLANE}/sprite-abcd1234.png"
    )
    root = Path(settings.media_root).resolve()
    expect(ok3.as_posix().endswith("sprite-abcd1234.png"), "3 段合法路径未解析")
    expect(ok4.is_relative_to(root), "4 段合法路径逃出 media_root")
    return f"rejected={len(evil)}+11, ok3={ok3.name}, ok4={ok4.name}"


# ---------------------------------------------------------------------------
# 3) save_upload：魔数 / 超大
# ---------------------------------------------------------------------------
def check_3(tmp_root: Path) -> str:
    bad_magic = b"GIF89a" + b"\x00" * 32
    expect_api_error("ASSET_INVALID", 400, lambda: storage.save_upload(
        PLANE, "sprite", bad_magic, "image/png"))
    oversize = b"\x89PNG\r\n\x1a\n" + b"\x00" * (200 * 1024)  # 200KB > 128KB
    expect_api_error("PAYLOAD_TOO_LARGE", 413, lambda: storage.save_upload(
        PLANE, "sprite", oversize, "image/png"))
    # 声明 mime 与实际字节不一致 / 类型不属于 kind
    png_small = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
    expect_api_error("ASSET_INVALID", 400, lambda: storage.save_upload(
        PLANE, "sprite", png_small, "audio/mp4"))
    expect_api_error("ASSET_INVALID", 400, lambda: storage.save_upload(
        PLANE, "sprite", b"RIFF\x00\x00\x00\x00WEBPVP8 ", "image/png"))
    # 无残留 tmp 文件
    leftovers = list(tmp_root.rglob(".tmp-*"))
    expect(not leftovers, f"存在临时文件残留: {leftovers}")
    return "magic/oversize/mismatch 均拒绝，无 .tmp 残留"


# ---------------------------------------------------------------------------
# 4) 同 sha256 复用
# ---------------------------------------------------------------------------
def check_4() -> str:
    png = b"\x89PNG\r\n\x1a\n" + bytes(range(64))
    first = storage.save_upload(PLANE, "sprite", png, "image/png", profile_id=PROFILE)
    second = storage.save_upload(PLANE, "sprite", png, "image/png", profile_id=PROFILE)
    expect(first.sha256 == storage.sha256_hex(png), "sha256 不一致")
    expect(first.rel_path == second.rel_path, "同 sha256 未复用同一路径")
    expect(second.reused is True, "第二次保存 reused 不为 True")
    expect(first.reused is False, "首次保存 reused 应为 False")
    expect(first.bytes == len(png) and first.mime == "image/png", "AssetMeta 字段不符")
    expect(first.rel_path.count("/") == 3, f"profile 模式应为 4 段: {first.rel_path}")
    files = list(Path(settings.media_root).rglob("sprite-*.png"))
    expect(len(files) == 1, f"复用后应只有 1 个文件，实际 {len(files)}")
    expect(
        first.to_db_fields()
        == {"path": first.rel_path, "bytes_": len(png), "sha256": first.sha256, "mime": "image/png"},
        "to_db_fields 不符",
    )
    expect(first.url == "/media/" + first.rel_path, "AssetMeta.url 不符")
    return f"rel={first.rel_path} reused={second.reused} files={len(files)}"


# ---------------------------------------------------------------------------
# 5) require_creator / require_role
# ---------------------------------------------------------------------------
def check_5() -> str:
    # 纯函数层
    screen_req = make_request({"X-Device-Role": "screen"})
    expect(security.require_role(screen_req) == "screen", "require_role 未识别 screen")
    expect_api_error("ROLE_FORBIDDEN", 403, lambda: security.require_creator(make_request(
        {"X-Device-Role": "screen"})))
    creator_req = make_request({})
    expect(security.require_creator(creator_req) == "creator", "缺省应为 creator")
    expect(security.require_role(make_request({})) == "creator", "require_role 缺省应为 creator")
    expect(security.parse_device_role(" SCREEN ") == "screen", "角色未小写/trim 归一")
    # 非法值：宽容解析 → creator（T04-a）；写网关严格解析 → 400（CONTRACT §C.4）
    expect(security.parse_device_role("admin") == "creator", "宽容解析非法值应回落 creator")
    expect_api_error("INVALID_REQUEST", 400, lambda: security.require_creator(make_request(
        {"X-Device-Role": "admin"})))

    # HTTP 集成：依赖 + 统一错误信封
    app = FastAPI()
    register_exception_handlers(app)

    @app.post("/api/write")
    def _write(role: str = Depends(security.require_creator)) -> dict:
        return {"ok": True}

    client = TestClient(app)
    screen_resp = client.post("/api/write", headers={"X-Device-Role": "screen"})
    expect(screen_resp.status_code == 403, f"screen 应 403，实际 {screen_resp.status_code}")
    expect(
        screen_resp.json()["error"]["code"] == "ROLE_FORBIDDEN",
        f"403 code 不符: {screen_resp.text}",
    )
    ok_resp = client.post("/api/write", headers={"X-Device-Role": "creator"})
    expect(ok_resp.status_code == 200, f"creator 应 200，实际 {ok_resp.status_code}")
    return f"screen→{screen_resp.status_code} ROLE_FORBIDDEN, creator→{ok_resp.status_code}"


# ---------------------------------------------------------------------------
# 6) BodySizeLimit：9MB multipart → 413 且未进入路由
# ---------------------------------------------------------------------------
def check_6() -> str:
    state = {"calls": 0, "len": 0}

    app = FastAPI()
    app.add_middleware(security.BodySizeLimitMiddleware)

    @app.post("/api/upload")
    async def _upload(request: Request):
        state["calls"] += 1
        body = await request.body()
        state["len"] = len(body)
        return {"len": len(body)}

    client = TestClient(app)
    big = client.post(
        "/api/upload",
        content=b"x" * (9 * 1024 * 1024),
        headers={"Content-Type": "multipart/form-data; boundary=xyz"},
    )
    expect(big.status_code == 413, f"9MB multipart 应 413，实际 {big.status_code}")
    expect(big.json()["error"]["code"] == "PAYLOAD_TOO_LARGE", f"413 code 不符: {big.text}")
    expect(state["calls"] == 0, "超限请求竟进入了路由（说明先读了 body）")

    # JSON 2MB > 1MB → 413
    big_json = client.post(
        "/api/upload",
        content=b'{"x":"' + b"y" * (2 * 1024 * 1024) + b'"}',
        headers={"Content-Type": "application/json"},
    )
    expect(big_json.status_code == 413, f"2MB JSON 应 413，实际 {big_json.status_code}")

    # 正常小 body 透传成功（回放正确）
    small = client.post(
        "/api/upload",
        content=b"hello",
        headers={"Content-Type": "application/octet-stream"},
    )
    expect(small.status_code == 200, f"小 body 应 200，实际 {small.status_code}")
    expect(state["len"] == 5, f"回放 body 长度不符: {state['len']}")

    # chunked（无 Content-Length）流式双保险：直接喂 ASGI receive
    guarded = {"inner_called": False}

    async def inner_app(scope, receive, send):
        guarded["inner_called"] = True
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    middleware = security.BodySizeLimitMiddleware(inner_app)
    scope = {"type": "http", "method": "POST", "path": "/api/upload", "headers": [], "state": {}}
    chunks = [b"x" * 600_000, b"x" * 600_000, b"x" * 600_000, b"x" * 600_000]
    response: dict[str, object] = {}

    async def scenario() -> None:
        queue = list(chunks)
        first = True

        async def receive():
            nonlocal first
            if first:
                first = False
            body = queue.pop(0) if queue else b""
            return {"type": "http.request", "body": body, "more_body": bool(queue)}

        async def send(message):
            if message["type"] == "http.response.start":
                response["status"] = message["status"]
            elif message["type"] == "http.response.body":
                response["body"] = message.get("body", b"")

        await middleware(scope, receive, send)

    asyncio.run(scenario())
    expect(response["status"] == 413, f"chunked 2.4MB 应 413，实际 {response['status']}")
    payload = json.loads(response["body"].decode("utf-8"))
    expect(payload["error"]["code"] == "PAYLOAD_TOO_LARGE", "chunked 413 code 不符")
    expect(guarded["inner_called"] is False, "chunked 超限竟调用了内层 app")
    return f"9MB multipart→413(未读), 2MB json→413, chunked 2.4MB→413, 小 body 透传={state['len']}B"


# ---------------------------------------------------------------------------
# 7) 限流：第 61 次请求 → 429
# ---------------------------------------------------------------------------
def check_7() -> str:
    limiter = security.RateLimiter(requests_per_min=60, events_per_sec=10)

    app = FastAPI()
    app.add_middleware(security.RateLimitMiddleware, limiter=limiter)

    @app.get("/api/ping")
    def _ping() -> dict:
        return {"ok": True}

    client = TestClient(app)
    statuses = [client.get("/api/ping").status_code for _ in range(61)]
    expect(statuses[:60] == [200] * 60, f"前 60 次应全 200: {statuses[:5]}...")
    expect(statuses[60] == 429, f"第 61 次应 429，实际 {statuses[60]}")
    last = client.get("/api/ping")
    expect(last.json()["error"]["code"] == "RATE_LIMITED", "429 code 不符")
    retry_after = last.headers.get("retry-after")
    expect(retry_after is not None and int(retry_after) >= 1, f"Retry-After 缺失/非法: {retry_after}")
    expect(last.json()["error"]["request_id"], "429 信封缺 request_id")

    # /media 与静态资源不限流
    media_app = FastAPI()
    media_app.add_middleware(
        security.RateLimitMiddleware,
        limiter=security.RateLimiter(requests_per_min=1, events_per_sec=1),
    )

    @media_app.get("/media/x.png")
    def _media() -> dict:
        return {"ok": True}

    media_client = TestClient(media_app)
    codes = [media_client.get("/media/x.png").status_code for _ in range(5)]
    expect(codes == [200] * 5, f"/media 不应被限流: {codes}")

    # 事件桶：10/s，第 11 次 429
    event_app = FastAPI()
    event_app.add_middleware(
        security.RateLimitMiddleware,
        limiter=security.RateLimiter(requests_per_min=60, events_per_sec=10),
    )

    @event_app.post("/api/events")
    def _events() -> dict:
        return {"accepted": True}

    event_client = TestClient(event_app)
    event_codes = [event_client.post("/api/events").status_code for _ in range(11)]
    expect(event_codes[:10] == [200] * 10, f"事件桶前 10 次异常: {event_codes}")
    expect(event_codes[10] == 429, f"事件桶第 11 次应 429，实际 {event_codes[10]}")
    return (
        f"req 61st→429(Retry-After={retry_after}s), media 5/5 放行, "
        f"events 11th→429"
    )


# ---------------------------------------------------------------------------
# 8) 安全响应头 + 生产 CSP
# ---------------------------------------------------------------------------
def check_8() -> str:
    app = FastAPI()
    app.add_middleware(security.SecurityHeadersMiddleware, csp=True)

    @app.get("/")
    def _root() -> dict:
        return {"ok": True}

    @app.get("/api/health")
    def _health() -> dict:
        return {"ok": True}

    client = TestClient(app)
    root = client.get("/")
    for name, value in (
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
        ("referrer-policy", "no-referrer"),
        ("permissions-policy", security.PERMISSIONS_POLICY),
    ):
        expect(root.headers.get(name) == value, f"响应头 {name} 缺失/不符: {root.headers.get(name)}")
    expect(root.headers.get("content-security-policy") == security.CSP_POLICY,
           f"CSP 非 A7 逐字值: {root.headers.get('content-security-policy')}")
    health = client.get("/api/health")
    expect(health.headers.get("cache-control") == "no-store", "/api 未加 no-store")
    expect(health.status_code == 200, "/api/health 应 200")
    # 静态路径不加 no-store
    expect(root.headers.get("cache-control") != "no-store", "/ 被误加 no-store")

    # 生产环境默认注入 CSP；开发环境默认不注入（Vite HMR 冲突，SECURITY §5.3）
    original_env = settings.env
    try:
        settings.env = "production"
        prod_app = FastAPI()
        prod_app.add_middleware(security.SecurityHeadersMiddleware)

        @prod_app.get("/")
        def _prod_root() -> dict:
            return {"ok": True}

        prod_resp = TestClient(prod_app).get("/")
        expect(prod_resp.headers.get("content-security-policy") == security.CSP_POLICY,
               "production 未默认注入 CSP")
        settings.env = "development"
        dev_app = FastAPI()
        dev_app.add_middleware(security.SecurityHeadersMiddleware)

        @dev_app.get("/")
        def _dev_root() -> dict:
            return {"ok": True}

        dev_resp = TestClient(dev_app).get("/")
        expect("content-security-policy" not in dev_resp.headers, "development 不应注入严格 CSP")
    finally:
        settings.env = original_env

    # SPA 白名单
    for path, expected in (
        ("/api", True), ("/api/health", True), ("/media/x.png", True), ("/ws/sky", True),
        ("/docs", True), ("/openapi.json", True), ("/", False), ("/screen", False),
        ("/assets/index.js", False), ("/apiary", False),
    ):
        expect(security.is_non_spa_path(path) is expected,
               f"is_non_spa_path({path!r}) 应为 {expected}")
    expect(set(security.NON_SPA_PREFIXES) >= {"/api", "/media", "/ws", "/docs", "/openapi.json"},
           "NON_SPA_PREFIXES 缺项")
    return "nosniff/DENY/no-referrer/Permissions-Policy/CSP逐字 + /api no-store + SPA 白名单 10 例"


# ---------------------------------------------------------------------------
# 9) 汇总
# ---------------------------------------------------------------------------
def main() -> int:
    print("=" * 78)
    print("T04-a 自检：server/app/storage.py + server/app/security.py")
    print(f"python: {sys.version.split()[0]}  media_root: {settings.media_root}")
    print("=" * 78)

    tmp_root = Path(tempfile.mkdtemp(prefix="sf-media-check-"))
    original_media_dir = settings.media_dir
    failures = 0

    def run(number: int, title: str, fn) -> None:
        nonlocal failures
        try:
            detail = fn()
        except AssertionError as exc:
            failures += 1
            print(f"[FAIL] {number}) {title} :: {exc}")
            _results.append((number, title, "FAIL"))
        except Exception as exc:  # noqa: BLE001
            failures += 1
            print(f"[FAIL] {number}) {title} :: {type(exc).__name__}: {exc}")
            _results.append((number, title, "FAIL"))
        else:
            print(f"[PASS] {number}) {title} :: {detail}")
            _results.append((number, title, "PASS"))

    try:
        run(1, "build_media_path 路径形态（3 段 + 4 段）", check_1)
        run(2, "resolve_media_path 五步校验拒绝矩阵", check_2)
        # 落盘类检查改用临时 media 根，避免污染 server/data/media
        settings.media_dir = tmp_root
        try:
            run(3, "save_upload 魔数/超大拒绝", lambda: check_3(tmp_root))
            run(4, "同 sha256 复用同路径", check_4)
        finally:
            settings.media_dir = original_media_dir
        run(5, "require_creator 对 screen → 403 ROLE_FORBIDDEN", check_5)
        run(6, "BodySizeLimit 9MB → 413（未读 body）", check_6)
        run(7, "限流第 61 次 → 429 + Retry-After", check_7)
        run(8, "安全响应头 + 生产 CSP", check_8)
    finally:
        settings.media_dir = original_media_dir
        shutil.rmtree(tmp_root, ignore_errors=True)

    passed = sum(1 for _n, _t, status in _results if status == "PASS")
    total = len(_results) + 1  # 9 = 8 项功能 + 1 项汇总
    print("-" * 78)
    print(f"9) 汇总：{passed}/{total - 1} 项功能通过，失败 {failures} 项")
    if failures == 0:
        print("ALL 9 CHECKS PASSED")
        print("EXIT CODE 0")
        return 0
    print("CHECKS FAILED")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
