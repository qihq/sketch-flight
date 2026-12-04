"""请求安全中间件 + 角色/限流/路径白名单（CONTRACT §C.3/§C.4/§C.8, SECURITY R-04/R-09/R-10）。

导出（供 ``main.py`` / ``routes_*.py`` / ``static.py`` 使用）：

中间件（标准 ASGI，``app.add_middleware(X)`` 单参数可用；可重复叠加）：
  * :class:`RequestIdMiddleware`     —— 生成/透传 ``X-Request-Id``，注入 ``request.state`` 与 contextvar
  * :class:`DeviceRoleMiddleware`    —— 解析 ``X-Device-Role`` / ``X-Client-Id`` 到 ``request.state``
  * :class:`BodySizeLimitMiddleware` —— Content-Length 预检 + chunked 流式计数（JSON 1MB / multipart 8MB）
  * :class:`RateLimitMiddleware`     —— 内存滑动窗口（60 req/min + 10 events/s），429 + Retry-After
  * :class:`SecurityHeadersMiddleware` —— nosniff / DENY / no-referrer / Permissions-Policy / 生产 CSP / /api no-store

依赖与工具：
  * :func:`require_creator`  —— FastAPI 依赖；screen → 403 ``ROLE_FORBIDDEN``
  * :func:`require_role`     —— 返回 "creator"|"screen"
  * :func:`require_access_code` —— **可选**访问码闸门（R-02 代码路径，缺省放行；
    由部署方按需接入，本模块不会自动挂到任何路由）
  * :func:`parse_device_role`、:func:`parse_if_match`、:func:`set_rate_limit_clock`
  * :data:`NON_SPA_PREFIXES` / :func:`is_non_spa_path` —— SPA 回退白名单（static.py 用）

实现约束：不引入新依赖；只在标准库 + starlette/fastapi 已有面内实现。
"""

from __future__ import annotations

import hmac
import json
import logging
import math
import re
import time
import uuid
from collections import deque
from typing import Callable, Final

from fastapi import Request
from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from .config import settings
from .errors import ApiError, default_message, request_id_ctx

logger = logging.getLogger("sketch_flight.security")

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------
ROLE_HEADER: Final[str] = "X-Device-Role"
CLIENT_HEADER: Final[str] = "X-Client-Id"
REQUEST_ID_HEADER: Final[str] = "X-Request-Id"
ACCESS_CODE_HEADER: Final[str] = "X-Access-Code"

VALID_ROLES: Final[tuple[str, ...]] = ("creator", "screen")
DEFAULT_ROLE: Final[str] = "creator"

#: SPA 静态回退**不得**吞掉的前缀（static.py 用；带前导斜杠，元素不含尾斜杠）
NON_SPA_PREFIXES: Final[tuple[str, ...]] = (
    "/api",
    "/media",
    "/ws",
    "/docs",
    "/redoc",
    "/openapi.json",
)

#: IMPL-ADDENDUM A7 第 5 条，逐字（生产环境注入）；R-09/R-10 复核定稿：
#: 在原有 default-src/img-src/media-src/connect-src/script-src/style-src/frame-ancestors
#: 之上补齐 8 条纵深防御指令（object/base-uri/form-action/frame-src/font-src/
#: worker-src/manifest-src）。
#:
#: ⚠️ 关于 ``upgrade-insecure-requests``（2026-12-03 局域网部署实测修正）：
#: 该指令会让浏览器把所有 http:// 子资源请求升级为 https://。对 localhost 浏览器豁免，
#: 但通过 **局域网 IP + 明文 HTTP** 访问时（如 http://192.0.2.10:8790，文档示例地址）不豁免——
#: 结果 index.html 能拿到，而 /assets/*.js、/assets/*.css 被升级成 https 后命中
#: ERR_SSL_PROTOCOL_ERROR，页面白屏。因此该指令**只在请求本身是 HTTPS 时追加**
#: （见 ``SecurityHeadersMiddleware``），明文 HTTP 访问不注入。
CSP_POLICY: Final[str] = (
    "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; "
    "connect-src 'self' ws: wss:; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; "
    "font-src 'self' data:; worker-src 'self' blob:; manifest-src 'self'; "
    "frame-ancestors 'none'"
)

#: 仅在 HTTPS（含反代 X-Forwarded-Proto: https）下追加，见上方说明。
CSP_UPGRADE_INSECURE: Final[str] = "; upgrade-insecure-requests"

#: SECURITY §5.1 的 Permissions-Policy（T04-a 指定值：仅放开录音/拍照）
PERMISSIONS_POLICY: Final[str] = "geolocation=(), camera=(), microphone=(self)"

_UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
)
#: 透传的 request id 只接受安全字符集，避免响应头注入
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
_IF_MATCH_RE = re.compile(r'^(?:W/)?"?(\d{1,12})"?$')

_WINDOW_REQUESTS = 60.0  # 秒
_WINDOW_EVENTS = 1.0


# ---------------------------------------------------------------------------
# 小工具
# ---------------------------------------------------------------------------
def _is_api_path(path: str) -> bool:
    return path == "/api" or path.startswith("/api/")


def is_non_spa_path(path: str) -> bool:
    """``True`` 表示该路径必须由专用处理器应答，不能回退到 SPA ``index.html``。"""
    if not path:
        return False
    clean = path.split("?", 1)[0]
    if not clean.startswith("/"):
        clean = "/" + clean
    return any(
        clean == prefix or clean.startswith(prefix + "/")
        for prefix in NON_SPA_PREFIXES
    )


def _request_id(scope: Scope) -> str:
    state = scope.get("state") or {}
    rid = state.get("request_id")
    if isinstance(rid, str) and _REQUEST_ID_RE.match(rid):
        return rid
    return str(uuid.uuid4())


def _json_bytes(code: str, request_id: str) -> bytes:
    payload = {"error": {"code": code, "message": default_message(code), "request_id": request_id}}
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


async def _send_error(
    send: Send,
    status: int,
    code: str,
    *,
    scope: Scope,
    extra_headers: list[tuple[bytes, bytes]] | None = None,
) -> None:
    """在中间件层直接回统一错误信封（不读请求体、不进入路由）。"""
    rid = _request_id(scope)
    body = _json_bytes(code, rid)
    headers: list[tuple[bytes, bytes]] = [
        (b"content-type", b"application/json; charset=utf-8"),
        (b"content-length", str(len(body)).encode("ascii")),
        (b"x-request-id", rid.encode("ascii", "ignore")),
        (b"x-content-type-options", b"nosniff"),
        (b"cache-control", b"no-store"),
    ]
    if extra_headers:
        headers.extend(extra_headers)
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": body})


def _client_ip(scope: Scope) -> str:
    client = scope.get("client")
    if isinstance(client, (tuple, list)) and client:
        return str(client[0])
    return "unknown"


def _client_id(headers: Headers) -> str:
    raw = (headers.get(CLIENT_HEADER) or "").strip().lower()
    return raw if _UUID_RE.match(raw) else ""


# ---------------------------------------------------------------------------
# 设备角色（CONTRACT §C.4）
# ---------------------------------------------------------------------------
def parse_device_role(raw: str | None, *, strict: bool = False) -> str:
    """``creator`` / ``screen``（小写归一）；缺失/空白 → ``creator``。

    ``strict=False``（T04-a 默认）：非法值按 ``creator`` 处理（宽容解析，供
    ``require_role`` 使用）；``strict=True``：非法值抛 ``400 INVALID_REQUEST``
    （CONTRACT §C.4 / §C.11 C-10，供写操作网关 ``require_creator`` 使用）。
    """
    value = (raw or "").strip().lower()
    if not value:
        return DEFAULT_ROLE
    if value in VALID_ROLES:
        return value
    if strict:
        raise ApiError("INVALID_REQUEST")
    return DEFAULT_ROLE


def require_role(request: Request) -> str:
    """读 ``request.state.device_role``（优先）或 ``X-Device-Role``，返回角色。"""
    role = getattr(request.state, "device_role", None)
    if role in VALID_ROLES:
        return str(role)
    role = parse_device_role(request.headers.get(ROLE_HEADER))
    try:
        request.state.device_role = role
    except Exception:  # pragma: no cover - state 永远是可写 dict
        pass
    return role


def require_creator(request: Request) -> str:
    """FastAPI 依赖：非 creator（大屏只读）→ ``403 ROLE_FORBIDDEN``。

    写端点统一挂 ``Depends(require_creator)``；非法 ``X-Device-Role`` 在缺少
    DeviceRoleMiddleware 时按 CONTRACT §C.4 抛 ``400 INVALID_REQUEST``。
    """
    role = getattr(request.state, "device_role", None)
    if role not in VALID_ROLES:
        role = parse_device_role(request.headers.get(ROLE_HEADER), strict=True)
        try:
            request.state.device_role = role
        except Exception:  # pragma: no cover
            pass
    if role != "creator":
        raise ApiError("ROLE_FORBIDDEN", 403)
    return str(role)


def require_access_code(request: Request) -> None:
    """FastAPI 依赖：**可选**访问码闸门（SECURITY R-02 代码路径，缺省关闭）。

    * ``settings.access_code`` 为空（默认 ``None``）→ 直接放行，保持零摩擦；
    * 非空 → 必须携带 ``X-Access-Code`` 且与配置完全一致，否则
      ``403 ROLE_FORBIDDEN``（文案「访问码不正确」，复用既有拒绝码，
      不新增错误码 / 前端分支）。

    **本函数不会被自动挂载**：R-02 是「可缺省关闭但代码路径必须存在且可测」的
    可选家庭 PIN。部署方按需接入，例如：

    .. code-block:: python

        # 只保护写端点
        app.include_router(router, dependencies=[Depends(require_access_code)])
        # 或包一层 /api 子应用（见 main.py 的挂载点）

    比较用 :func:`hmac.compare_digest`（常量时间，避免按字节探测）。
    """
    expected = (settings.access_code or "").strip()
    if not expected:
        return None
    provided = (request.headers.get(ACCESS_CODE_HEADER) or "").strip()
    if not hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8")):
        raise ApiError("ROLE_FORBIDDEN", 403, message="访问码不正确")
    return None


def parse_if_match(raw: str | None) -> int:
    """``If-Match`` 解析（CONTRACT §C.10）：接受 ``3`` / ``W/"3"`` / ``"3"``。

    缺失或非整数 → ``400 INVALID_REQUEST``（C.2.7 / C.2.11 必填头）。
    """
    text = (raw or "").strip()
    if not text:
        raise ApiError("INVALID_REQUEST")
    match = _IF_MATCH_RE.match(text)
    if not match:
        raise ApiError("INVALID_REQUEST")
    return int(match.group(1))


class DeviceRoleMiddleware:
    """把 ``X-Device-Role`` / ``X-Client-Id`` 解析进 ``request.state``（不拒绝请求）。

    拒绝策略留给端点依赖（``require_creator``），与 CONTRACT §C.3 中间件顺序一致。
    本中间件可重复执行（值已存在则覆盖为同一解析结果），也可由 main.py 自行实现。
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        state = scope.setdefault("state", {})
        state["device_role"] = parse_device_role(headers.get(ROLE_HEADER))
        state["client_id"] = _client_id(headers) or _client_ip(scope)
        await self.app(scope, receive, send)


# ---------------------------------------------------------------------------
# request_id 中间件（CONTRACT §C.3：所有响应带 X-Request-Id）
# ---------------------------------------------------------------------------
class RequestIdMiddleware:
    """生成/透传 ``X-Request-Id``，写入 ``scope["state"]`` 与 errors 的 contextvar。"""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return
        incoming = Headers(scope=scope).get(REQUEST_ID_HEADER)
        rid = incoming.strip() if incoming else ""
        if not _REQUEST_ID_RE.match(rid):
            rid = str(uuid.uuid4())
        scope.setdefault("state", {})["request_id"] = rid

        token = request_id_ctx.set(rid)

        async def send_with_id(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers.setdefault(REQUEST_ID_HEADER, rid)
            await send(message)

        try:
            await self.app(scope, receive, send_with_id)
        finally:
            request_id_ctx.reset(token)


# ---------------------------------------------------------------------------
# 请求体上限（IMPL-ADDENDUM A5 / SECURITY R-04）
# ---------------------------------------------------------------------------
class BodySizeLimitMiddleware:
    """全局 body cap：Content-Length 预检（**读 body 前**拒绝）+ chunked 流式计数。

    * ``multipart/form-data`` → ``settings.max_multipart_body``（8MB）
    * ``application/json`` / ``+json`` → ``settings.max_json_body``（1MB）
    * 其它 → 1MB
    超限一律 ``413 PAYLOAD_TOO_LARGE`` 统一信封，绝不把超限 body 读进内存。
    """

    def __init__(
        self,
        app: ASGIApp,
        *,
        json_limit: int | None = None,
        multipart_limit: int | None = None,
        other_limit: int | None = None,
    ) -> None:
        self.app = app
        self.json_limit = json_limit if json_limit is not None else settings.max_json_body
        self.multipart_limit = (
            multipart_limit if multipart_limit is not None else settings.max_multipart_body
        )
        self.other_limit = other_limit if other_limit is not None else settings.max_json_body

    def _limit_for(self, headers: Headers) -> int:
        ctype = (headers.get("content-type") or "").split(";", 1)[0].strip().lower()
        if ctype == "multipart/form-data":
            return self.multipart_limit
        if ctype == "application/json" or ctype.endswith("+json"):
            return self.json_limit
        return self.other_limit

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = Headers(scope=scope)
        limit = self._limit_for(headers)
        raw_length = headers.get("content-length")
        has_body_method = scope.get("method", "GET").upper() in ("POST", "PUT", "PATCH")

        if raw_length is not None:
            try:
                length = int(raw_length)
            except ValueError:
                await _send_error(send, 400, "INVALID_REQUEST", scope=scope)
                return
            if length < 0:
                await _send_error(send, 400, "INVALID_REQUEST", scope=scope)
                return
            if length > limit:  # 关键：不读 body，直接 413
                logger.warning(
                    "body rejected before read: content-length=%d limit=%d path=%s",
                    length, limit, scope.get("path", ""),
                )
                await _send_error(send, 413, "PAYLOAD_TOO_LARGE", scope=scope)
                return
            await self.app(scope, receive, send)  # Content-Length 已限定帧长
            return

        if not has_body_method:
            await self.app(scope, receive, send)
            return

        # chunked / 无长度：流式读到上限即拒（最多缓存 limit 字节，再回放）
        chunks: list[bytes] = []
        total = 0
        disconnected = False
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                disconnected = True
                break
            chunk = message.get("body", b"")
            if chunk:
                total += len(chunk)
                if total > limit:
                    logger.warning(
                        "streamed body rejected: total>%d path=%s", limit, scope.get("path", "")
                    )
                    await _send_error(send, 413, "PAYLOAD_TOO_LARGE", scope=scope)
                    return
                chunks.append(chunk)
            if not message.get("more_body", False):
                break

        body = b"".join(chunks)
        replayed = False

        async def replay() -> Message:
            nonlocal replayed
            if not replayed:
                replayed = True
                return {"type": "http.request", "body": body, "more_body": False}
            if disconnected:
                return {"type": "http.disconnect"}
            return await receive()

        await self.app(scope, replay, send)


# ---------------------------------------------------------------------------
# 限流（CONTRACT §C.8：内存滑动窗口，单进程）
# ---------------------------------------------------------------------------
Clock = Callable[[], float]
_clock: Clock = time.monotonic


def set_rate_limit_clock(clock: Clock | None) -> None:
    """测试注入时钟（CONTRACT §C.8）；传 ``None`` 恢复 ``time.monotonic``。"""
    global _clock
    _clock = clock if clock is not None else time.monotonic


class RateLimiter:
    """内存滑动窗口：请求桶 60/min、事件桶 10/s；窗口外时间戳惰性清理。

    key = ``X-Client-Id``（校验通过的 UUIDv4）+ 客户端 IP 的组合；缺 ``X-Client-Id``
    时退化为 IP。每个 ``/api/*`` 请求计入请求桶，``/api/events`` 额外计入事件桶。
    """

    def __init__(
        self,
        *,
        requests_per_min: int | None = None,
        events_per_sec: int | None = None,
        clock: Clock | None = None,
    ) -> None:
        self.requests_per_min = (
            requests_per_min if requests_per_min is not None else settings.rate_requests_per_min
        )
        self.events_per_sec = (
            events_per_sec if events_per_sec is not None else settings.rate_events_per_sec
        )
        self._clock_override = clock
        self._buckets: dict[tuple[str, str], deque[float]] = {}
        self._last_sweep = 0.0

    # -- 内部 ---------------------------------------------------------------
    def _now(self) -> float:
        return (self._clock_override or _clock)()

    def _window_limit(self, bucket: str) -> tuple[float, int]:
        if bucket == "event":
            return _WINDOW_EVENTS, self.events_per_sec
        return _WINDOW_REQUESTS, self.requests_per_min

    def _maybe_sweep(self, now: float) -> None:
        if now - self._last_sweep >= _WINDOW_REQUESTS:
            self.cleanup(now)

    # -- 对外 ---------------------------------------------------------------
    def hit(self, key: str, bucket: str) -> tuple[bool, int]:
        """记一次命中；返回 ``(allowed, retry_after_seconds)``。"""
        window, limit = self._window_limit(bucket)
        now = self._now()
        dq = self._buckets.setdefault((bucket, key), deque())
        cutoff = now - window
        while dq and dq[0] <= cutoff:
            dq.popleft()
        if limit <= 0:
            return False, max(1, int(math.ceil(window)))
        if len(dq) >= limit:
            retry = 1
            if dq:
                retry = max(1, int(math.ceil(window - (now - dq[0]))))
            return False, retry
        dq.append(now)
        self._maybe_sweep(now)
        return True, 0

    def cleanup(self, now: float | None = None) -> int:
        """淘汰窗口外时间戳与空桶；返回被删除的桶数量（每 60s 自动执行）。"""
        moment = self._now() if now is None else now
        removed = 0
        for key, dq in list(self._buckets.items()):
            bucket = key[0]
            window, _limit = self._window_limit(bucket)
            cutoff = moment - window
            while dq and dq[0] <= cutoff:
                dq.popleft()
            if not dq:
                del self._buckets[key]
                removed += 1
        self._last_sweep = moment
        return removed

    def reset(self) -> None:
        self._buckets.clear()
        self._last_sweep = 0.0

    @property
    def bucket_count(self) -> int:
        return len(self._buckets)


_default_limiter: RateLimiter | None = None


def get_rate_limiter() -> RateLimiter:
    """进程级单例（中间件与测试共用；测试可用 :meth:`RateLimiter.reset`）。"""
    global _default_limiter
    if _default_limiter is None:
        _default_limiter = RateLimiter()
    return _default_limiter


def _rate_limit_key(headers: Headers, scope: Scope) -> str:
    client_id = _client_id(headers)
    ip = _client_ip(scope)
    return f"{client_id}|{ip}" if client_id else ip


class RateLimitMiddleware:
    """仅作用于 ``/api/*``；``/media`` 与静态资源豁免（CONTRACT §C.8）。"""

    def __init__(self, app: ASGIApp, *, limiter: RateLimiter | None = None) -> None:
        self.app = app
        self.limiter = limiter if limiter is not None else get_rate_limiter()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        path = scope.get("path", "")
        if not _is_api_path(path) or scope.get("method", "").upper() == "OPTIONS":
            await self.app(scope, receive, send)
            return

        headers = Headers(scope=scope)
        key = _rate_limit_key(headers, scope)

        allowed, retry = self.limiter.hit(key, "request")
        if not allowed:
            await _send_error(
                send, 429, "RATE_LIMITED", scope=scope,
                extra_headers=[(b"retry-after", str(retry).encode("ascii"))],
            )
            return

        if path.rstrip("/") == "/api/events" and scope.get("method", "").upper() == "POST":
            allowed, retry = self.limiter.hit(key, "event")
            if not allowed:
                await _send_error(
                    send, 429, "RATE_LIMITED", scope=scope,
                    extra_headers=[(b"retry-after", str(retry).encode("ascii"))],
                )
                return

        await self.app(scope, receive, send)


# ---------------------------------------------------------------------------
# 安全响应头（IMPL-ADDENDUM A7 第 5 条 / SECURITY §5）
# ---------------------------------------------------------------------------
class SecurityHeadersMiddleware:
    """注入 nosniff / X-Frame-Options / Referrer-Policy / Permissions-Policy；
    ``/api/*`` 追加 ``Cache-Control: no-store``；生产环境追加 CSP（A7 逐字）。
    """

    BASE_HEADERS: Final[tuple[tuple[str, str], ...]] = (
        ("X-Content-Type-Options", "nosniff"),
        ("X-Frame-Options", "DENY"),
        ("Referrer-Policy", "no-referrer"),
        ("Permissions-Policy", PERMISSIONS_POLICY),
    )

    def __init__(self, app: ASGIApp, *, csp: bool | None = None) -> None:
        self.app = app
        self._csp = settings.is_production if csp is None else csp

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        is_api = _is_api_path(scope.get("path", ""))
        csp = self._csp
        # 只有「请求本身走 HTTPS」（含群晖反代透传的 X-Forwarded-Proto: https）时，
        # 才追加 upgrade-insecure-requests；明文局域网 HTTP 访问不追加，否则子资源被
        # 强制升级为 https 导致白屏（见 CSP_POLICY 上方说明）。
        raw_headers = dict(scope.get("headers") or [])
        forwarded = raw_headers.get(b"x-forwarded-proto", b"").decode("latin-1")
        is_https = scope.get("scheme") == "https" or forwarded.split(",")[0].strip().lower() == "https"
        csp_value = CSP_POLICY + (CSP_UPGRADE_INSECURE if is_https else "")

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                for name, value in self.BASE_HEADERS:
                    headers.setdefault(name, value)
                if is_api:
                    headers.setdefault("Cache-Control", "no-store")
                if csp:
                    headers.setdefault("Content-Security-Policy", csp_value)
            await send(message)

        await self.app(scope, receive, send_with_headers)
