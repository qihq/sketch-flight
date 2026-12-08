"""彩绘飞翔 / Sketch Flight —— FastAPI 应用组装（CONTRACT §C.1 / §C.3 / §C.9 / §C.10）。

本文件只做「组装」，不含业务 SQL：
  * ``lifespan``：启动自检（目录可写 → SQLite init/迁移/WAL → dist → 单进程断言）
    → ``db.init_db()``；关闭时 ``db.close_db()``（§C.9，失败 ``SystemExit(1)``）；
  * 中间件顺序（§C.3）：``RequestId`` → ``AccessLog`` → ``SecurityHeaders`` →
    ``BodySizeLimit`` → ``RateLimit`` → ``DeviceRole`` → 路由（Starlette 是后加先跑，
    因此下面的代码块按**逆序** add_middleware）；
  * 同源部署：**不启用 CORS**（前端与 API 同一个容器/端口）；
  * 统一错误信封：``errors.register_exception_handlers(app)``（§C.3）；
  * 17 个端点：health/version 在本文件，其余 15 个在 4 个 routes_*.py；
  * 生产（``SKETCH_ENV=production``）关闭 ``/docs``、``/redoc``、``/openapi.json``；
  * 静态托管 + SPA catch-all 由 ``static.mount_static(app)`` 最后挂载。

启动：``server/.venv/Scripts/python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000``
"""

from __future__ import annotations

import logging
import os
import sys
import time
from contextlib import asynccontextmanager
from typing import Final

from fastapi import FastAPI, Request
from starlette.datastructures import Headers
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from . import db, errors, models, static
from .config import settings
from .errors import ApiError, current_request_id, error_response

logger = logging.getLogger("sketch_flight")

#: 设备角色白名单（§C.4）
DEVICE_ROLES: Final[frozenset[str]] = frozenset({"creator", "screen"})

#: 单进程断言要提示的错误文案（§C.9 第 6 条）
_SINGLE_PROCESS_HINT: Final[str] = (
    "启动自检失败：WebSocket 广播需要单进程，检测到多 worker 配置。"
    "请移除 --workers / 设置 WEB_CONCURRENCY=1（CONTRACT §C.9 第 6 条）"
)


# ===========================================================================
# 日志（§C.9：格式含 request_id；不记请求体 / 文件内容 / 绝对路径）
# ===========================================================================
class _RequestIdLogFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:  # noqa: A003 - logging API
        record.request_id = current_request_id("-")
        return True


def _configure_logging() -> None:
    level = logging.INFO
    formatter = logging.Formatter(
        "%(asctime)s %(levelname)s %(name)s request_id=%(request_id)s %(message)s"
    )
    app_logger = logging.getLogger("sketch_flight")
    if not any(isinstance(f, _RequestIdLogFilter) for h in app_logger.handlers for f in h.filters):
        handler = logging.StreamHandler(sys.stderr)
        handler.addFilter(_RequestIdLogFilter())
        handler.setFormatter(formatter)
        app_logger.addHandler(handler)
    app_logger.setLevel(level)
    # uvicorn 的 logger 单独输出，不重复；业务日志只走 sketch_flight 命名空间
    app_logger.propagate = False


# ===========================================================================
# 中间件（RequestIdMiddleware 复用 security.py 的实现，其余在本文件）
# ===========================================================================
class AccessLogMiddleware:
    """§C.3 第二层：访问日志；``/api/health`` 不刷 info（§C.9 日志要求）。"""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path = str(scope.get("path", ""))
        method = str(scope.get("method", "GET"))
        started = time.perf_counter()
        status_code = 500

        async def send_wrapper(message: Message) -> None:
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = int(message["status"])
            await send(message)

        try:
            await self.app(scope, receive, send_wrapper)
        finally:
            elapsed_ms = (time.perf_counter() - started) * 1000.0
            if path != "/api/health":
                logger.info(
                    "%s %s -> %s %.1fms",
                    method,
                    path,
                    status_code,
                    elapsed_ms,
                )


# ===========================================================================
# 中间件 3：DeviceRole（解析 X-Device-Role / X-Client-Id 到 request.state）
# ===========================================================================
class DeviceRoleMiddleware:
    """§C.4：角色归一化到 ``request.state.device_role``；非法值 → 400 INVALID_REQUEST。

    * 缺省 / 空串 / 仅空白 → ``creator``；
    * 大小写归一化；
    * 非法值（如 ``admin``）→ 400（C-10，不自造 ROLE 码、不静默放行）；
    * 只对 ``/api/*`` 强制校验（静态资源 / ``/media`` 不受设备角色头影响）；
    * T05 的 ``require_creator`` 依赖直接读 ``request.state.device_role``。
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path = str(scope.get("path", ""))
        headers = Headers(scope=scope)
        raw_role = headers.get("x-device-role")
        role = (raw_role or "").strip().lower() or "creator"
        state = scope.setdefault("state", {})

        if role not in DEVICE_ROLES:
            if path.startswith("/api/"):
                request = Request(scope, receive=receive)
                response = error_response(
                    400,
                    "INVALID_REQUEST",
                    request=request,
                    message="设备角色不合法（只允许 creator 或 screen）",
                )
                await response(scope, receive, send)
                return
            role = "creator"

        state["device_role"] = role
        client_id = (headers.get("x-client-id") or "").strip() or None
        if client_id is not None:
            client_id = client_id[:64]
        state["client_id"] = client_id
        await self.app(scope, receive, send)


# ===========================================================================
# 启动自检（CONTRACT §C.9 六条）
# ===========================================================================
def _assert_single_process() -> None:
    """第 6 条：WS 广播要求单进程（``WEB_CONCURRENCY`` / ``--workers``）。"""
    workers_env = (os.environ.get("WEB_CONCURRENCY") or "1").strip() or "1"
    if workers_env != "1":
        logger.error("%s（WEB_CONCURRENCY=%s）", _SINGLE_PROCESS_HINT, workers_env)
        raise SystemExit(1)

    argv = list(sys.argv)
    for index, arg in enumerate(argv):
        low = arg.lower()
        value: str | None = None
        if low == "--workers" and index + 1 < len(argv):
            value = argv[index + 1]
        elif low.startswith("--workers="):
            value = arg.split("=", 1)[1]
        if value is not None and value.strip() not in ("", "1"):
            logger.error("%s（--workers=%s）", _SINGLE_PROCESS_HINT, value.strip())
            raise SystemExit(1)


def _startup_self_check() -> None:
    """目录可写 → SQLite 初始化/迁移/WAL → dist → 单进程；任一失败 SystemExit(1)。"""
    # 1) data / tmp 可写；2) media 可写（C.9 第 1/2 条）
    for label, path in (
        ("data", settings.data_dir),
        ("media", settings.media_root),
        ("tmp", settings.tmp_root),
    ):
        try:
            settings.probe_writable(path)
        except OSError:
            logger.error("启动自检失败：%s 目录不可写，请检查挂载权限", label)
            raise SystemExit(1) from None

    # 3) DB 可打开 + WAL；4) schema_migrations 迁移到最新（db.init_db 内含）
    try:
        db.init_db()
    except SystemExit:
        raise
    except Exception:  # pragma: no cover - 具体原因已由 db.py 打日志
        logger.error("启动自检失败：SQLite 初始化 / 迁移 / WAL 断言未通过")
        raise SystemExit(1) from None

    # 5) web/dist/index.html 存在（static.py 内做 skip 开关判断）
    static.startup_dist_check()

    # 6) 单进程
    _assert_single_process()

    logger.info(
        "启动自检通过：data/media/tmp 可写、DB=WAL、dist=%s、单进程",
        "ok" if settings.dist_available else "skip",
    )


# ===========================================================================
# lifespan
# ===========================================================================
@asynccontextmanager
async def lifespan(_app: FastAPI):
    _configure_logging()
    logger.info("启动 %s v%s（env=%s）", settings.app_name, settings.version, settings.env)
    _startup_self_check()
    try:
        yield
    finally:
        try:
            db.close_db()
        except Exception:  # pragma: no cover - 关闭失败不掩盖退出
            logger.exception("关闭 SQLite 连接失败（忽略）")
        logger.info("服务已停止")


# ===========================================================================
# 应用实例
# ===========================================================================
_DOCS_ENABLED = not settings.is_production

app = FastAPI(
    title=settings.app_name,
    version=settings.version,
    description="彩绘飞翔 / Sketch Flight —— 家庭私人版手绘飞机同步后端",
    lifespan=lifespan,
    # 生产关闭交互文档与 schema（CONTRACT §C.9 / IMPL-ADDENDUM A7-R09）
    docs_url="/docs" if _DOCS_ENABLED else None,
    redoc_url="/redoc" if _DOCS_ENABLED else None,
    openapi_url="/openapi.json" if _DOCS_ENABLED else None,
)

# 统一错误信封（§C.3：ApiError / DomainError / RequestValidationError / HTTPException /
# sqlite3 / OSError / 兜底 Exception）
errors.register_exception_handlers(app)

# 同源部署，不启用 CORS：前端与 API 同容器同端口，浏览器视为 same-origin。
# （若将来前后端分域，须在此显式加白名单，禁止 allow_origins=["*"] + credentials。）

# ---------------------------------------------------------------------------
# 中间件装配（Starlette 后加先跑，故按「执行顺序的逆序」添加）
# ---------------------------------------------------------------------------
# 执行顺序：RequestId → AccessLog → SecurityHeaders → BodySizeLimit → RateLimit → DeviceRole
from .security import (  # noqa: E402  - 依赖 security.py 的中间件，放在 app 创建后导入便于定位
    BodySizeLimitMiddleware,
    RateLimitMiddleware,
    RequestIdMiddleware,
    SecurityHeadersMiddleware,
)

app.add_middleware(DeviceRoleMiddleware)              # 最内层（贴近路由）
app.add_middleware(RateLimitMiddleware)               # 仅 /api/*（C-11）
app.add_middleware(BodySizeLimitMiddleware)           # JSON 1MB / multipart 8MB（A5）
app.add_middleware(SecurityHeadersMiddleware)         # nosniff / CSP / no-store（R-09）
app.add_middleware(AccessLogMiddleware)
app.add_middleware(RequestIdMiddleware)               # 最外层（rid 对日志/错误都可见）


# ===========================================================================
# 系统端点（17 端点中的 2 个）
# ===========================================================================
@app.get("/api/health", response_model=models.HealthOut, tags=["system"])
async def api_health() -> models.HealthOut:
    """§C.2.1：必须含 ok/db/version/time；DB 打开失败或非 WAL → 503 SERVICE_BUSY。"""
    try:
        journal_mode = await db.run_read(db.ping_sync)
    except Exception:
        logger.error("健康检查失败：SQLite 探针异常")
        raise ApiError("SERVICE_BUSY", 503) from None
    if str(journal_mode).lower() != "wal":
        logger.error("健康检查失败：journal_mode=%s（期望 wal）", journal_mode)
        raise ApiError("SERVICE_BUSY", 503)
    return models.HealthOut(ok=True, db="ok", version=settings.version, time=db.now_iso())


@app.get("/api/version", response_model=models.VersionOut, tags=["system"])
async def api_version() -> models.VersionOut:
    """§C.2.2：``{"version":"2.0.1","api_version":"1"}``。"""
    return models.VersionOut(version=settings.version, api_version=settings.api_version)


# ===========================================================================
# 业务路由（15 端点）
# ===========================================================================
from .routes_events import router as events_router  # noqa: E402
from .routes_media import router as media_router  # noqa: E402
from .routes_planes import router as planes_router  # noqa: E402
from .routes_profiles import router as profiles_router  # noqa: E402

app.include_router(profiles_router)   # GET/POST /api/profiles、PATCH/DELETE /api/profiles/{id}
app.include_router(planes_router)     # /api/planes*（7 个）
app.include_router(media_router)      # /api/planes/{id}/assets、/media/{path}
app.include_router(events_router)     # POST /api/events

# ---------------------------------------------------------------------------
# WebSocket 广播（T05）：/ws/sky —— 必须在 static.mount_static(app) **之前**挂载，
# 保持「业务路由 → WS → 静态/SPA catch-all」顺序（WS 走 websocket scope，
# 不会被 GET catch-all 命中，但顺序统一，避免将来静态路由变化后吞掉 /ws）。
# ---------------------------------------------------------------------------
from app.ws import manager as ws_manager  # noqa: E402  - SkyHub 单例（其 .bridge 是 T04 同步广播桥）
from app.ws import router as ws_router  # noqa: E402

app.include_router(ws_router)           # @router.websocket("/ws/sky")（CONTRACT §C.6）
app.state.hub = ws_manager.bridge       # routes_events._resolve_broadcast() 的第二接入点

# ===========================================================================
# 静态托管 + SPA catch-all（必须最后：catch-all 会吞掉未匹配的 GET）
# ===========================================================================
static.mount_static(app)


__all__ = ["app", "lifespan", "AccessLogMiddleware", "DeviceRoleMiddleware"]
