"""错误码词表、统一错误信封、异常处理器。

契约：
  * SPEC §拒绝码词表 —— ``code -> (HTTP status, 默认中文文案)`` 单源
  * CONTRACT §C.3 —— 唯一信封形状 ``{"error": {"code", "message", "request_id"}}``
  * 任何 5xx 不得回显堆栈 / 绝对路径 / SQL；响应头同时带 ``X-Request-Id``
"""

from __future__ import annotations

import errno
import logging
import sqlite3
from contextvars import ContextVar
from typing import Any
from uuid import uuid4

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

logger = logging.getLogger("sketch_flight.errors")

# ---------------------------------------------------------------------------
# 拒绝码词表（单一事实源：SPEC.md §拒绝码词表）
# code -> (HTTP status, 默认中文文案)
# ---------------------------------------------------------------------------
ERROR_TABLE: dict[str, tuple[int, str]] = {
    "INVALID_REQUEST": (400, "请求参数不合法"),
    "INVALID_NAME": (400, "名字需要 1–16 个字符"),
    "ASSET_INVALID": (400, "素材格式不支持"),
    "PATH_INVALID": (400, "路径不合法"),
    "ROLE_FORBIDDEN": (403, "这台设备是大屏只读模式"),
    "PLANE_NOT_FOUND": (404, "找不到这架飞机"),
    "PROFILE_NOT_FOUND": (404, "找不到这个孩子档案"),
    "MEDIA_NOT_FOUND": (404, "找不到这个素材文件"),
    "QUOTA_PLANES": (409, "机库已满（每档案最多 500 架），请先删除一些作品"),
    "QUOTA_PROFILES": (409, "档案已满（最多 8 个）"),
    "ASSET_KIND_EXISTS": (409, "该飞机已有同类素材"),
    "ASSET_PLANE_MISMATCH": (409, "素材不属于这架飞机"),
    "PLANE_IN_USE": (409, "这架飞机正在驾驶中，请先切换或退出驾驶"),
    "STALE_VERSION": (409, "这架飞机刚被其他设备修改过，请刷新后再试"),
    "PROFILE_NOT_EMPTY": (409, "档案里还有飞机，不能删除"),
    "PLANE_DELETED": (410, "这架飞机在回收站里，请先恢复"),
    "PROFILE_DELETED": (410, "这个档案已在回收站里"),
    "PAYLOAD_TOO_LARGE": (413, "文件太大了"),
    "RATE_LIMITED": (429, "操作太快了，休息一下"),
    "INSUFFICIENT_STORAGE": (507, "NAS 空间不足，暂时无法保存"),
    "INTERNAL": (500, "服务开小差了，请稍后再试"),
    "SERVICE_BUSY": (503, "服务正在启动中，请稍等"),
    # WS 专用码（本模块只保留词表；WS 侧直接读）
    "WS_INVALID_MESSAGE": (4400, "消息格式不正确"),
    "WS_TOO_MANY_SUBSCRIPTIONS": (4400, "单个连接最多订阅 8 个频道"),
    "WS_PILOT_CONFLICT": (4409, "这架飞机正在被其他设备驾驶"),
}

# 未知 /api 路由与 405 的文案（CONTRACT §C.3 表）
HTTP_FALLBACK_MESSAGES: dict[int, tuple[str, str]] = {
    400: ("INVALID_REQUEST", "请求参数不合法"),
    403: ("ROLE_FORBIDDEN", "这台设备是大屏只读模式"),
    404: ("INVALID_REQUEST", "接口不存在"),
    405: ("INVALID_REQUEST", "请求方法不被允许"),
    406: ("INVALID_REQUEST", "请求参数不合法"),
    413: ("PAYLOAD_TOO_LARGE", "文件太大了"),
    415: ("INVALID_REQUEST", "请求参数不合法"),
    429: ("RATE_LIMITED", "操作太快了，休息一下"),
    500: ("INTERNAL", "服务开小差了，请稍后再试"),
    502: ("SERVICE_BUSY", "服务正在启动中，请稍等"),
    503: ("SERVICE_BUSY", "服务正在启动中，请稍等"),
    507: ("INSUFFICIENT_STORAGE", "NAS 空间不足，暂时无法保存"),
}

# ---------------------------------------------------------------------------
# request_id contextvar（日志过滤器与错误信封共用）
# ---------------------------------------------------------------------------
request_id_ctx: ContextVar[str] = ContextVar("request_id", default="-")


def current_request_id(default: str | None = None) -> str:
    rid = request_id_ctx.get()
    if rid and rid != "-":
        return rid
    return default if default is not None else "-"


def request_id_of(request: Request | None) -> str:
    """优先取中间件写入的 request.state.request_id，其次 contextvar，最后新生成。"""
    if request is not None:
        rid = getattr(request.state, "request_id", None)
        if rid:
            return str(rid)
    rid = request_id_ctx.get()
    if rid and rid != "-":
        return rid
    return str(uuid4())


def default_message(code: str) -> str:
    entry = ERROR_TABLE.get(code)
    return entry[1] if entry else "请求处理失败"


def status_for(code: str, fallback: int = 400) -> int:
    entry = ERROR_TABLE.get(code)
    return entry[0] if entry else fallback


# ---------------------------------------------------------------------------
# 异常类型
# ---------------------------------------------------------------------------
class DomainError(Exception):
    """业务域错误（可被 repository 抛出，不含任何 HTTP 概念）。

    ``code`` 必须是 SPEC 拒绝码词表中的键；HTTP 状态由 ``ERROR_TABLE`` 推导。
    """

    def __init__(self, code: str, message: str | None = None) -> None:
        self.code = code
        self.message = message or default_message(code)
        super().__init__(f"{code}: {self.message}")


class ApiError(DomainError):
    """路由层主动抛出的错误；允许显式覆盖 status / headers。"""

    def __init__(
        self,
        code: str,
        status: int | None = None,
        message: str | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(code, message)
        self.status = status if status is not None else status_for(code)
        self.headers = headers or {}


# ---------------------------------------------------------------------------
# 信封构造
# ---------------------------------------------------------------------------
def envelope_body(code: str, message: str | None, request_id: str) -> dict[str, Any]:
    return {"error": {"code": code, "message": message or default_message(code), "request_id": request_id}}


def error_response(
    status: int,
    code: str,
    *,
    request: Request | None = None,
    message: str | None = None,
    headers: dict[str, str] | None = None,
    request_id: str | None = None,
) -> JSONResponse:
    rid = request_id or request_id_of(request)
    out_headers: dict[str, str] = {"X-Request-Id": rid}
    if headers:
        for key, value in headers.items():
            if key.lower() != "x-request-id":
                out_headers[key] = str(value)
    return JSONResponse(
        status_code=status,
        content=envelope_body(code, message, rid),
        headers=out_headers,
    )


# ---------------------------------------------------------------------------
# 异常处理器注册
# ---------------------------------------------------------------------------
def register_exception_handlers(app: FastAPI) -> None:
    @app.exception_handler(ApiError)
    async def _api_error_handler(request: Request, exc: ApiError) -> JSONResponse:
        return error_response(
            exc.status,
            exc.code,
            request=request,
            message=exc.message,
            headers=exc.headers,
        )

    @app.exception_handler(DomainError)
    async def _domain_error_handler(request: Request, exc: DomainError) -> JSONResponse:
        return error_response(status_for(exc.code), exc.code, request=request, message=exc.message)

    @app.exception_handler(RequestValidationError)
    async def _validation_handler(request: Request, exc: RequestValidationError) -> JSONResponse:
        # Pydantic 422 → 400 INVALID_REQUEST；detail 只进日志，不进响应
        logger.info("request validation failed: %s", exc.errors()[:3])
        return error_response(400, "INVALID_REQUEST", request=request)

    @app.exception_handler(StarletteHTTPException)
    async def _http_exception_handler(request: Request, exc: StarletteHTTPException) -> JSONResponse:
        status = int(exc.status_code)
        code, message = HTTP_FALLBACK_MESSAGES.get(status, ("INVALID_REQUEST", "请求参数不合法"))
        headers: dict[str, str] = {}
        if exc.headers:
            headers.update({str(k): str(v) for k, v in exc.headers.items()})
        return error_response(status, code, request=request, message=message, headers=headers)

    @app.exception_handler(sqlite3.IntegrityError)
    async def _integrity_handler(request: Request, exc: sqlite3.IntegrityError) -> JSONResponse:
        text = str(exc)
        if "PLANE_DELETED" in text:
            return error_response(410, "PLANE_DELETED", request=request)
        # 未识别的完整性错误一律 500（暴露 bug 好过错误语义，CONTRACT §C.3）
        logger.exception("unhandled sqlite integrity error: %s", text)
        return error_response(500, "INTERNAL", request=request)

    @app.exception_handler(sqlite3.OperationalError)
    async def _operational_handler(request: Request, exc: sqlite3.OperationalError) -> JSONResponse:
        logger.error("sqlite operational error: %s", exc)
        return error_response(503, "SERVICE_BUSY", request=request)

    @app.exception_handler(OSError)
    async def _os_error_handler(request: Request, exc: OSError) -> JSONResponse:
        if exc.errno in (errno.ENOSPC, errno.EDQUOT):
            logger.error("disk full while handling request: %s", exc)
            return error_response(507, "INSUFFICIENT_STORAGE", request=request)
        logger.exception("unhandled OSError")
        return error_response(500, "INTERNAL", request=request)

    @app.exception_handler(Exception)
    async def _unhandled_handler(request: Request, exc: Exception) -> JSONResponse:
        # 只记日志（含 request_id），响应不含堆栈 / 绝对路径 / SQL
        logger.exception("unhandled exception: %s", type(exc).__name__)
        return error_response(500, "INTERNAL", request=request)
