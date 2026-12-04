"""业务事件路由 —— CONTRACT §C.2.17 ``POST /api/events``（1 个端点）。

流程（逐字按契约）：
  1. 解析 / 校验请求体（``EventCreate``，``payload`` 序列化 >32KB → 413）；
  2. ``insert_event`` 幂等落库（``UNIQUE(event_id)``）→ 已存在则 **200**
     ``{"duplicate": true}`` 且 **不二次广播**；
  3. 先提交（上一步已 COMMIT），再广播 ``event`` 帧（排除 sender，B-01）；
  4. 广播成功数回写 ``events.broadcast_count``（审计用，失败不影响 202）；
  5. 新事件 → **202** ``{"accepted": true}``。

T05 接入点（**延迟导入 + try/except ImportError**，ws.py 后补不阻塞本模块启动）：
  * 期望 ``app/ws/manager.py`` 提供模块级 ``async def broadcast_event(frame, *,
    exclude_client_id=None, exclude_ws=None) -> int``（返回推送成功连接数）；
  * 若只有 CONTRACT §C.6.6 的 ``SkyHub`` 实例，则从 ``request.app.state.hub`` 取
    ``hub.broadcast_event(...)``（同签名），二选一即可；
  * 两者都不存在 → 事件仅落库，202 照常返回（前端/大屏在 T05 联调时接上）。
"""

from __future__ import annotations

import inspect
import logging
from datetime import datetime, timezone
from typing import Any
from uuid import uuid4

from fastapi import APIRouter, Body, Depends, Request
from fastapi.responses import JSONResponse

from . import db, models, repository
from .errors import ApiError
from .security import require_creator

logger = logging.getLogger("sketch_flight.routes_events")

router = APIRouter(tags=["events"])

#: WS 帧协议版本（CONTRACT §C.6.2）
WS_PROTOCOL_VERSION = 1


# ---------------------------------------------------------------------------
# 广播桥（T05 接入点；缺失/异常一律降级为「不广播」，绝不影响 202）
# ---------------------------------------------------------------------------
def _resolve_broadcast(request: Request):
    """延迟解析广播可调用对象；返回 ``(kind, fn)``，找不到时返回 ``(None, None)``。"""
    try:  # 约定点：T05 的模块级函数
        from .ws.manager import broadcast_event  # type: ignore[import-not-found]

        return "fn", broadcast_event
    except ImportError:
        pass
    except Exception:  # pragma: no cover - 防御：ws 模块半成品时不让事件端点 500
        logger.exception("导入 ws.manager.broadcast_event 失败（降级为不广播）")

    hub = getattr(request.app.state, "hub", None)
    if hub is not None and hasattr(hub, "broadcast_event"):
        return "hub", hub.broadcast_event
    return None, None


async def _call_broadcast(fn, frame: dict[str, Any], source_client_id: str | None) -> Any:
    """兼容三种调用形态：契约签名 → 简化签名 → 裸 frame。"""
    try:
        return fn(frame, exclude_client_id=source_client_id, exclude_ws=None)
    except TypeError:
        pass
    try:
        return fn(frame, skip_client_id=source_client_id)
    except TypeError:
        pass
    return fn(frame)


def _sent_count(result: Any) -> int:
    if isinstance(result, bool):
        return int(result)
    if isinstance(result, int):
        return max(result, 0)
    if isinstance(result, (list, tuple, set, dict)):
        return len(result)
    return 0


def build_event_frame(body: models.EventCreate, source_client_id: str | None) -> dict[str, Any]:
    """构造 CONTRACT §C.6.2 的 ``event`` 帧（``id`` 复用 ``event_id``）。"""
    ts_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    return {
        "v": WS_PROTOCOL_VERSION,
        "id": body.event_id,
        "type": "event",
        "ts": ts_ms,
        "source_client_id": source_client_id,
        "payload": body.payload,
    }


async def _broadcast_event(
    request: Request, frame: dict[str, Any], source_client_id: str | None
) -> int:
    kind, fn = _resolve_broadcast(request)
    if fn is None:
        logger.info("ws 广播尚未接入（T05 待挂载 /ws/sky），事件 event_id=%s 仅落库", frame.get("id"))
        return 0
    try:
        result = _call_broadcast(fn, frame, source_client_id)
        if inspect.isawaitable(result):
            result = await result
    except Exception:
        # 契约：广播失败只记日志，不改 202（事件已落库）
        logger.exception("ws 广播失败（kind=%s），事件已落库、响应仍 202", kind)
        return 0
    return _sent_count(result)


# ---------------------------------------------------------------------------
# POST /api/events（202 accepted / 200 duplicate）
# ---------------------------------------------------------------------------
@router.post("/api/events", response_model=None)
async def create_event(
    request: Request,
    raw: dict[str, Any] = Body(...),
    _role: str = Depends(require_creator),
) -> JSONResponse:
    # 用 parse_request 而不是直接标注 EventCreate：保留精确错误码（INVALID_NAME 等）
    body = models.parse_request(models.EventCreate, raw)

    # payload 序列化后 >32768 B → 413 PAYLOAD_TOO_LARGE（C.2.17）
    if body.payload_too_large:
        raise ApiError("PAYLOAD_TOO_LARGE", 413)

    # sender 标识：X-Client-Id（中间件写到 state）> 请求头 > 请求体
    source_client_id = getattr(request.state, "client_id", None)
    if not source_client_id:
        source_client_id = (request.headers.get("x-client-id") or "").strip() or None
    if not source_client_id:
        source_client_id = body.source_client_id
    if source_client_id is not None:
        source_client_id = str(source_client_id)[:64]

    now = db.now_iso()
    created = await db.run_write(
        repository.insert_event,
        id=str(uuid4()),
        event_id=body.event_id,
        type_=body.type,
        profile_id=body.profile_id,
        plane_id=body.plane_id,
        payload_json=body.payload_json,
        source_client_id=source_client_id,
        now=now,
    )

    # 幂等：同 event_id 已存在 → 200，不二次广播（C.2.17）
    if not created:
        return JSONResponse(status_code=200, content={"duplicate": True})

    # 先提交（上面事务已 COMMIT）后广播；广播失败不影响 202
    frame = build_event_frame(body, source_client_id)
    sent = await _broadcast_event(request, frame, source_client_id)

    # 回写实际推送连接数（审计 B-01；不是 202 的必要条件）
    if sent > 0:
        try:
            await db.run_write(repository.mark_broadcast, body.event_id, sent)
        except Exception:  # pragma: no cover - 计数失败不回滚事件
            logger.exception("回写 broadcast_count 失败（事件已落库/已广播）")

    return JSONResponse(status_code=202, content={"accepted": True})


__all__ = ["router"]
