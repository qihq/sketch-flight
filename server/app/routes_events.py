"""业务事件路由 —— CONTRACT §C.2.17 ``POST /api/events``（1 个端点）。

流程（逐字按契约）：
  1. 解析 / 校验请求体（``EventCreate``，``payload`` 序列化 >32KB → 413）；
  2. ``insert_event`` 幂等落库（``UNIQUE(event_id)``）→ 已存在则 **200**
     ``{"duplicate": true}`` 且 **不二次广播**；
  3. 先提交（上一步已 COMMIT），再广播 ``event`` 帧（排除 sender，B-01）；
  3b. v2：``launch`` / ``plane_restore`` 广播前用 DB 权威数据补全 ``payload.plane``
     （``sprite_url`` / ``audio_url`` 等，客户端不知道 media URL）；**第 2 步落库的
     payload 仍是客户端原文**，审计语义不变；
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

#: v2 enrichment 作用的事件类型：这两类事件的 ``payload.plane`` 在广播前用 DB 权威值补全
PLANE_BROADCAST_EVENT_TYPES: frozenset[str] = frozenset({"launch", "plane_restore"})

#: 广播时用服务端 DB 行覆盖 ``payload.plane`` 的字段（服务端实体 snake_case，CONTRACT §B.1）
PLANE_AUTHORITATIVE_FIELDS: tuple[str, ...] = (
    "id",
    "name",
    "trail_color",
    "sound_kind",
    "profile_id",
    "flight_style",
    "contrail_color",
)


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


# ---------------------------------------------------------------------------
# v2：launch / plane_restore 广播前的 payload.plane enrichment
#
# 背景：客户端只知道自己本地的飞机对象，不知道服务端 media URL；/screen 要按
# 「谁刚起飞、用什么精灵/录音、什么飞行风格」入场，必须由服务端在广播前用 DB
# 权威数据补全。落库的 events.payload_json 保持客户端原文（审计语义不变）。
# ---------------------------------------------------------------------------
def _event_plane_id(body: models.EventCreate) -> str | None:
    """取 enrichment 的目标飞机 id：顶层 ``plane_id`` 优先，回退 ``payload.plane.id``。"""
    if body.plane_id:
        return body.plane_id
    raw_plane = body.payload.get("plane")
    if isinstance(raw_plane, dict):
        raw_id = raw_plane.get("id")
        if isinstance(raw_id, str) and raw_id.strip():
            return raw_id.strip()
    return None


def _asset_url_by_kind(assets: list[dict[str, Any]], kind: str) -> str | None:
    """取某类素材的 ``/media/...`` URL（每飞机每类至多 1 条未删素材；无则 None）。"""
    for asset in assets:
        if asset.get("kind") == kind:
            url = asset.get("url")
            return str(url) if url else None
    return None


def _enriched_plane_payload(
    payload: dict[str, Any],
    plane: dict[str, Any],
    assets: list[dict[str, Any]],
) -> dict[str, Any]:
    """用服务端权威数据补全 ``payload.plane``（纯函数；不修改入参）。

    * 权威字段：:data:`PLANE_AUTHORITATIVE_FIELDS`（覆盖客户端旧值）；
    * ``sprite_url``：kind=sprite 的 ``/media/...``，无素材 → ``""``；
    * ``audio_url``：kind=audio 的 ``/media/...``，无素材 → **省略该键**
      （对齐前端 ``LaunchPlanePayload.audioUrl?: string`` 的可选语义）；
    * 客户端 payload / plane 里的其它键（如 ``theme``、扩展字段）原样保留。
    """
    enriched = dict(payload)
    raw_plane = payload.get("plane")
    plane_payload: dict[str, Any] = dict(raw_plane) if isinstance(raw_plane, dict) else {}

    for field in PLANE_AUTHORITATIVE_FIELDS:
        value = plane.get(field)
        if value is not None:
            plane_payload[field] = value

    sprite_url = _asset_url_by_kind(assets, "sprite")
    plane_payload["sprite_url"] = sprite_url or ""

    audio_url = _asset_url_by_kind(assets, "audio")
    if audio_url:
        plane_payload["audio_url"] = audio_url
    else:
        plane_payload.pop("audio_url", None)

    enriched["plane"] = plane_payload
    return enriched


async def _enrich_event_payload(body: models.EventCreate) -> dict[str, Any]:
    """广播前 enrichment 入口：不满足条件 / 飞机不存在或已删 / 读库失败 → 原样透传。

    绝不影响 202：任何异常都只记日志并降级为「客户端原文广播」。
    """
    payload = body.payload
    if body.type not in PLANE_BROADCAST_EVENT_TYPES:
        return payload
    inner_type = payload.get("type")
    if inner_type is not None and str(inner_type) != body.type:
        return payload  # 防御：EventCreate 已拒绝该情况，这里再兜一层
    plane_id = _event_plane_id(body)
    if not plane_id:
        return payload
    try:
        plane = await db.run_read(repository.get_plane, plane_id, include_deleted=True)
        if plane is None or plane.get("deleted_at") is not None:
            return payload  # 不存在 / 已进回收站：不 enrichment，原样透传
        assets = await db.run_read(repository.list_assets, plane_id)
    except Exception:  # pragma: no cover - 读库异常不得吞掉事件广播/202
        logger.exception(
            "launch/plane_restore enrichment 读库失败，降级为原样广播 event_id=%s",
            body.event_id,
        )
        return payload
    return _enriched_plane_payload(payload, plane, assets)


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
    # v2：launch / plane_restore 广播前用 DB 权威数据补全 payload.plane
    # （落库的 events.payload_json 已在上面事务里定格为客户端原文，审计不受影响）
    frame["payload"] = await _enrich_event_payload(body)
    sent = await _broadcast_event(request, frame, source_client_id)

    # 回写实际推送连接数（审计 B-01；不是 202 的必要条件）
    if sent > 0:
        try:
            await db.run_write(repository.mark_broadcast, body.event_id, sent)
        except Exception:  # pragma: no cover - 计数失败不回滚事件
            logger.exception("回写 broadcast_count 失败（事件已落库/已广播）")

    return JSONResponse(status_code=202, content={"accepted": True})


__all__ = ["router"]
