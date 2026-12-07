"""T05：``/ws/sky`` WebSocket 连接 / 订阅 / 驾驶占用 / 广播管理器（**单文件实现**）。

契约来源
--------
* ``CONTRACT.md §C.6.1–§C.6.6``：
  - 握手 ``?role=creator|screen&profile_id=<uuid>&client_id=<uuid>``；
  - 帧信封 ``{"v":1,"id","type","ts","source_client_id","payload"}``；
  - 客户端 5 帧：``hello`` / ``subscribe`` / ``pilot_claim`` / ``pilot_release`` / ``ping``；
  - 服务端 6 帧：``welcome`` / ``subscribed`` / ``event`` / ``presence`` / ``pong`` / ``error``；
  - 广播排除 sender（B-01 自反排除）、hello 5s、空闲 60s、连接上限 32、顶替旧连接。
* ``IMPL-ADDENDUM.md A7-R-05``：握手 ``Origin`` host 校验（同 Host 或
  ``SKETCH_ALLOWED_ORIGINS``），违规 ``close(4403)`` 且不发任何业务帧。
* ``SECURITY.md R-05``：慢客户端单次 ``send`` 超时 2s 即断开清理，不阻塞广播锁。

对外接口
--------
* ``router``：``@router.websocket("/ws/sky")``，由 ``main.py`` 唯一挂载。
* ``manager``：模块级 :class:`SkyHub` 单例；``main.py`` 同时挂到 ``app.state.hub``。
* ``broadcast_event(event, *, source_client_id=None, exclude_client_id=None,
  exclude_ws=None) -> int``：``routes_events.py`` 的广播接入点（T05 任务签名
  + T04 CONTRACT §C.6.6 兼容别名），返回实际推送成功连接数。
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlsplit

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from .config import settings
from .errors import ERROR_TABLE
from .models import DEFAULT_FLIGHT_STYLE

logger = logging.getLogger("sketch_flight.ws")

router = APIRouter()

# ---------------------------------------------------------------------------
# 协议常量（CONTRACT §C.6 / SPEC §容量数值）
# ---------------------------------------------------------------------------
WS_PATH = "/ws/sky"

PROTOCOL_VERSION = 1
MAX_SUBSCRIPTIONS = 8            # 单连接最多订阅 8 个频道
KNOWN_TOPICS: frozenset[str] = frozenset({"sky"})
HEARTBEAT_S = 25                 # welcome.heartbeat_s（客户端 ping 间隔）
PILOT_TTL_S = 60.0               # 驾驶占用 TTL（任何帧刷新）
HELLO_TIMEOUT_S = 5.0            # 连接后 5s 内必须 hello
IDLE_TIMEOUT_S = 60.0            # hello 后 60s 无任何帧 → close(1001)
SEND_TIMEOUT_S = 2.0             # 慢客户端：单次 send 超时 2s
MAX_FRAME_BYTES = 64 * 1024      # 单帧 ≤64KB（T05 任务书；超限跳过并记 error）
PRESENCE_THROTTLE_S = 1.0        # presence 最多每 1s 广播一次（T05 任务书）

CLOSE_INVALID = 4400             # 握手参数非法 / hello 超时
CLOSE_ORIGIN = 4403              # Origin 校验失败（A7-R-05）
CLOSE_DUPLICATE = 4409           # 同 client_id 旧连接被顶替
CLOSE_OVERLOAD = 1013            # 连接数已满
CLOSE_IDLE = 1001                # 空闲超时

VALID_ROLES: frozenset[str] = frozenset({"creator", "screen"})
_DEFAULT_ROLE = "creator"

#: v2：``launch`` / ``plane_restore`` 事件 ``payload.plane`` 的缺省补齐值。
#: 服务端实体统一 snake_case（CONTRACT §B.1），故键名与 DB 列一致；只补缺、不覆盖。
LAUNCH_PLANE_V2_DEFAULTS: dict[str, Any] = {
    "flight_style": DEFAULT_FLIGHT_STYLE,
    "contrail_color": "",
}


# ---------------------------------------------------------------------------
# 小工具
# ---------------------------------------------------------------------------
def _now_ms() -> int:
    """毫秒 epoch。"""
    return int(time.time() * 1000)


def _utc_iso() -> str:
    """ISO-8601 UTC（毫秒精度，``Z`` 结尾）；``welcome.server_time`` 用。"""
    return (
        datetime.now(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _dumps(frame: dict[str, Any]) -> str:
    return json.dumps(frame, ensure_ascii=False, separators=(",", ":"))


def _loads(raw: Any) -> dict[str, Any] | None:
    """JSON 解析；非 JSON / 非 object → None（由调用方回 WS_INVALID_MESSAGE）。"""
    if isinstance(raw, (bytes, bytearray)):
        try:
            raw = raw.decode("utf-8")
        except UnicodeDecodeError:
            return None
    if not isinstance(raw, str):
        return None
    try:
        data = json.loads(raw)
    except (ValueError, TypeError):
        return None
    return data if isinstance(data, dict) else None


def _clean(value: Any, max_len: int = 64) -> str | None:
    """取字符串参数：去空白/截断；空串或非字符串 → None。"""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    return text[:max_len]


def _default_message(code: str) -> str:
    entry = ERROR_TABLE.get(code)
    if isinstance(entry, tuple) and len(entry) >= 2 and isinstance(entry[1], str):
        return entry[1]
    return "消息格式不正确"


def _frame(
    frame_type: str,
    payload: dict[str, Any],
    *,
    source_client_id: str | None = None,
    frame_id: str | None = None,
) -> dict[str, Any]:
    """CONTRACT §C.6.2 统一帧信封。"""
    return {
        "v": PROTOCOL_VERSION,
        "id": frame_id or str(uuid.uuid4()),
        "type": frame_type,
        "ts": _now_ms(),
        "source_client_id": source_client_id,
        "payload": payload,
    }


def _error_frame(code: str, message: str | None = None) -> dict[str, Any]:
    return _frame("error", {"code": code, "message": message or _default_message(code)})


def launch_plane_payload(plane: dict[str, Any]) -> dict[str, Any]:
    """``launch`` / ``plane_restore`` 事件 ``payload.plane`` 的 v2 透传封装。

    * 既有键**原样保留**：事件 payload 是宽松透传，不裁剪、不改名、不改写颜色大小写；
    * 只给缺失的 v2 两字段 ``flight_style`` / ``contrail_color`` 补默认值，
      让混合版本（老客户端发的事件 / 新大屏）也能拿到确定形状；
    * 纯函数、不抛错（``plane`` 由调用方保证是 dict）。
    """
    data = dict(plane)
    for key, default in LAUNCH_PLANE_V2_DEFAULTS.items():
        data.setdefault(key, default)
    return data


async def _safe_close(websocket: WebSocket, code: int) -> None:
    """尽最大努力关闭；已断开/重复关闭一律忽略。"""
    try:
        await asyncio.wait_for(websocket.close(code=code), timeout=1.0)
    except Exception:  # pragma: no cover - 断线竞态
        pass


async def _send_raw_error(websocket: WebSocket, code: str, message: str | None = None) -> None:
    """连接尚未包装成 Connection 时（握手拒绝）直接发 error 帧。"""
    try:
        await asyncio.wait_for(
            websocket.send_text(_dumps(_error_frame(code, message))), timeout=1.0
        )
    except Exception:  # pragma: no cover
        pass


# ---------------------------------------------------------------------------
# Origin 校验（IMPL-ADDENDUM A7-R-05）
# ---------------------------------------------------------------------------
def _origin_allowed(websocket: WebSocket) -> bool:
    """``Origin`` host ∈ {Host 头 host} ∪ ``settings.allowed_origins``。

    缺失 ``Origin`` 时放行：非浏览器客户端（websockets/pytest/电视 App）默认
    不带该头，任务书只要求拦截“非法 Origin”（见 IMPL-BE-WS.md 已知缺口）。
    """
    origin = (websocket.headers.get("origin") or "").strip()
    if not origin:
        return True
    try:
        parsed = urlsplit(origin)
    except ValueError:
        return False
    scheme = parsed.scheme.lower()
    if scheme not in {"http", "https", "ws", "wss"}:
        return False
    hostname = (parsed.hostname or "").lower()
    if not hostname or hostname == "null":
        return False

    host_header = (websocket.headers.get("host") or "").strip()
    request_host = ""
    if host_header:
        try:
            request_host = (urlsplit("//" + host_header).hostname or "").lower()
        except ValueError:
            request_host = ""
    if request_host and hostname == request_host:
        return True

    allowed = settings.allowed_origin_set
    if not allowed:
        return False
    netloc = parsed.netloc.lower()
    candidates = {f"{scheme}://{netloc}".rstrip("/"), netloc, hostname}
    if parsed.port:
        candidates.add(f"{hostname}:{parsed.port}")
    return bool(candidates & allowed)


# ---------------------------------------------------------------------------
# 连接对象
# ---------------------------------------------------------------------------
class Connection:
    """一条已握手的 WS 连接（``send_lock`` 串行化同一连接的所有发送）。"""

    __slots__ = (
        "ws",
        "role",
        "profile_id",
        "client_id",
        "subscriptions",
        "send_lock",
        "role_explicit",
        "hello_done",
        "closed",
    )

    def __init__(
        self,
        ws: WebSocket,
        *,
        role: str,
        profile_id: str | None,
        client_id: str | None,
        role_explicit: bool,
    ) -> None:
        self.ws = ws
        self.role = role
        self.profile_id = profile_id
        self.client_id = client_id
        self.subscriptions: set[str] = set()
        self.send_lock = asyncio.Lock()
        self.role_explicit = role_explicit
        self.hello_done = False
        self.closed = False

    async def send_text(self, text: str) -> None:
        async with self.send_lock:
            await asyncio.wait_for(self.ws.send_text(text), timeout=SEND_TIMEOUT_S)

    async def send_frame(self, frame: dict[str, Any]) -> None:
        await self.send_text(_dumps(frame))


# ---------------------------------------------------------------------------
# 广播管理器（SkyHub 单例）
# ---------------------------------------------------------------------------
class SkyHub:
    """连接表 + 订阅 + 驾驶占用 + 广播 + presence 节流（全部在单事件循环内）。"""

    def __init__(self) -> None:
        self._connections: set[Connection] = set()
        self._conn_lock = asyncio.Lock()
        # CONTRACT §C.6.6：广播整轮串行化（SPEC FR-49 单进程内广播串行化）
        self._broadcast_lock = asyncio.Lock()
        self._claims: dict[str, tuple[Connection, float]] = {}
        self._claims_lock = asyncio.Lock()
        self._presence_lock = asyncio.Lock()
        self._presence_task: asyncio.Task[None] | None = None
        self._presence_dirty = False
        self._background: set[asyncio.Task[Any]] = set()
        # routes_events 的同步广播桥（T04 await 层级兼容，见 BroadcastBridge）
        self.bridge = BroadcastBridge(self)

    # -- 后台任务（避免未 await 的 task 被 GC） -----------------------------
    def _spawn(self, coro: Any) -> asyncio.Task[Any]:
        task = asyncio.create_task(coro)
        self._background.add(task)
        task.add_done_callback(self._background.discard)
        return task

    # -- 连接表 -------------------------------------------------------------
    async def count(self) -> int:
        async with self._conn_lock:
            return len(self._connections)

    async def counts(self) -> tuple[int, int]:
        """返回 ``(screens, creators)``；``hello`` 前的连接按握手 role 计入。"""
        async with self._conn_lock:
            screens = sum(1 for conn in self._connections if conn.role == "screen")
            creators = sum(1 for conn in self._connections if conn.role != "screen")
        return screens, creators

    async def add(self, conn: Connection) -> bool:
        """注册连接；满 32 → False；同 client_id 旧连接被顶替（close 4409）。"""
        duplicate: Connection | None = None
        async with self._conn_lock:
            if len(self._connections) >= settings.max_ws_connections:
                return False
            if conn.client_id:
                for existing in self._connections:
                    if existing.client_id == conn.client_id:
                        duplicate = existing
                        break
                if duplicate is not None:
                    self._connections.discard(duplicate)
            self._connections.add(conn)
        if duplicate is not None:
            await self._kick_duplicate(duplicate)
        await self.maybe_presence()
        return True

    async def dedupe(self, conn: Connection) -> None:
        """hello 阶段才解析出 client_id 时补做一次顶替。"""
        if not conn.client_id:
            return
        duplicate: Connection | None = None
        async with self._conn_lock:
            for existing in list(self._connections):
                if existing is not conn and existing.client_id == conn.client_id:
                    duplicate = existing
                    self._connections.discard(existing)
                    break
        if duplicate is not None:
            await self._kick_duplicate(duplicate)

    async def _kick_duplicate(self, conn: Connection) -> None:
        conn.closed = True
        try:
            await conn.send_frame(
                _error_frame("WS_INVALID_MESSAGE", "同一设备已在新连接登录")
            )
        except Exception:  # pragma: no cover - 旧连接可能已断
            pass
        await _safe_close(conn.ws, CLOSE_DUPLICATE)
        await self._release_all(conn)
        logger.info("WS 顶替旧连接 client_id=%s（close 4409）", conn.client_id)

    async def remove(self, conn: Connection) -> None:
        """连接结束时清理：连接表 / 驾驶占用 / presence 节流广播。"""
        async with self._conn_lock:
            self._connections.discard(conn)
        conn.closed = True
        await self._release_all(conn)
        await self.maybe_presence()

    async def _drop(self, conn: Connection) -> None:
        """发送失败/超时的连接：移出连接表并异步关闭（不阻塞广播锁）。"""
        async with self._conn_lock:
            if conn in self._connections:
                self._connections.discard(conn)
        conn.closed = True
        await self._release_all(conn)
        self._spawn(_safe_close(conn.ws, CLOSE_IDLE))
        self._spawn(self.maybe_presence())

    # -- 广播 ---------------------------------------------------------------
    async def _send_to(self, targets: list[Connection], text: str) -> int:
        """向给定连接逐个发送；失败/超时连接清理，返回成功数（调用方持有广播锁）。"""
        sent = 0
        for conn in targets:
            if conn.closed:
                continue
            try:
                await conn.send_text(text)
            except Exception:
                logger.warning(
                    "WS 广播发送失败/超时（2s），清理连接 client_id=%s",
                    conn.client_id,
                )
                await self._drop(conn)
                continue
            sent += 1
        return sent

    def _targets(
        self, *, exclude_client_id: str | None, exclude_ws: WebSocket | None
    ) -> list[Connection]:
        """同步快照目标连接（单事件循环内无 await，快照一致）。"""
        targets: list[Connection] = []
        for conn in list(self._connections):
            if conn.closed:
                continue
            if exclude_client_id is not None and conn.client_id == exclude_client_id:
                continue
            if exclude_ws is not None and conn.ws is exclude_ws:
                continue
            targets.append(conn)
        return targets

    async def broadcast(
        self,
        frame: dict[str, Any],
        *,
        exclude_client_id: str | None = None,
        exclude_ws: WebSocket | None = None,
    ) -> int:
        """广播一帧；排除 sender（B-01）；返回成功发送数。

        * 整轮发送由 ``_broadcast_lock`` 串行化（CONTRACT §C.6.6）；
        * 单帧序列化后 > 64KB → 跳过并记 error（防御）；
        * 单连接 send 超时 2s / 失败 → 清理该连接，继续其它连接。
        """
        text = _dumps(frame)
        if len(text.encode("utf-8")) > MAX_FRAME_BYTES:
            logger.error(
                "WS 广播帧超 %d 字节，已跳过：type=%s id=%s",
                MAX_FRAME_BYTES,
                frame.get("type"),
                frame.get("id"),
            )
            return 0
        async with self._broadcast_lock:
            targets = self._targets(
                exclude_client_id=exclude_client_id, exclude_ws=exclude_ws
            )
            return await self._send_to(targets, text)

    async def _deliver(
        self, targets: list[Connection], text: str
    ) -> int:  # pragma: no cover - 后台任务
        async with self._broadcast_lock:
            return await self._send_to(targets, text)

    def broadcast_event_nowait(
        self,
        event: dict[str, Any],
        *,
        source_client_id: str | None = None,
        exclude_client_id: str | None = None,
        exclude_ws: WebSocket | None = None,
    ) -> int:
        """同步版广播：登记后台串行发送任务，立即返回目标连接数。

        仅供 ``routes_events`` 的同步广播桥使用（T04 的 ``_broadcast_event`` 对
        ``_call_broadcast()`` 只 await 一层，协程结果不会被二次 await，见
        :class:`BroadcastBridge`）。返回值为**目标连接数**（发送前估算），
        真实发送失败会在后台任务中清理连接。
        """
        frame = dict(event) if isinstance(event, dict) else {}
        frame.setdefault("v", PROTOCOL_VERSION)
        frame.setdefault("id", str(uuid.uuid4()))
        frame.setdefault("type", "event")
        frame.setdefault("ts", _now_ms())
        frame.setdefault("source_client_id", None)
        frame.setdefault("payload", {})
        text = _dumps(frame)
        if len(text.encode("utf-8")) > MAX_FRAME_BYTES:
            logger.error(
                "WS 广播帧超 %d 字节，已跳过：type=%s id=%s",
                MAX_FRAME_BYTES,
                frame.get("type"),
                frame.get("id"),
            )
            return 0
        exclude = source_client_id if source_client_id is not None else exclude_client_id
        targets = self._targets(exclude_client_id=exclude, exclude_ws=exclude_ws)
        if targets:
            self._spawn(self._deliver(targets, text))
        return len(targets)

    async def broadcast_event(
        self,
        event: dict[str, Any],
        *,
        source_client_id: str | None = None,
        exclude_client_id: str | None = None,
        exclude_ws: WebSocket | None = None,
    ) -> int:
        """广播 ``event`` 帧（B-01：``client_id == source_client_id`` 的连接不发送）。"""
        frame = dict(event) if isinstance(event, dict) else {}
        frame.setdefault("v", PROTOCOL_VERSION)
        frame.setdefault("id", str(uuid.uuid4()))
        frame.setdefault("type", "event")
        frame.setdefault("ts", _now_ms())
        frame.setdefault("source_client_id", None)
        frame.setdefault("payload", {})
        exclude = source_client_id if source_client_id is not None else exclude_client_id
        return await self.broadcast(frame, exclude_client_id=exclude, exclude_ws=exclude_ws)

    async def broadcast_plane(
        self,
        plane: dict[str, Any],
        *,
        source_client_id: str | None = None,
        theme: str | None = None,
    ) -> int:
        """便捷封装：``launch`` 事件（payload.plane = 完整 LaunchPlane）。

        v2：``payload.plane`` 用 :func:`launch_plane_payload` 透传
        ``flight_style`` / ``contrail_color``（缺省补 ``'jet'`` / ``''``）。
        """
        payload: dict[str, Any] = {
            "type": "launch",
            "plane": launch_plane_payload(plane),
            "theme": theme or str(plane.get("theme") or "day"),
        }
        return await self.broadcast_event(
            {"type": "event", "payload": payload}, source_client_id=source_client_id
        )

    async def broadcast_remove(
        self, plane_id: str, *, source_client_id: str | None = None
    ) -> int:
        """便捷封装：``plane_delete`` 事件。"""
        return await self.broadcast_event(
            {"type": "event", "payload": {"type": "plane_delete", "plane_id": plane_id}},
            source_client_id=source_client_id,
        )

    async def broadcast_theme(
        self, theme_id: str, *, source_client_id: str | None = None
    ) -> int:
        """便捷封装：``theme_change`` 事件。"""
        return await self.broadcast_event(
            {"type": "event", "payload": {"type": "theme_change", "theme": theme_id}},
            source_client_id=source_client_id,
        )

    # -- 驾驶占用（pilot claim，TTL 60s） ------------------------------------
    async def claim(self, conn: Connection, plane_id: str) -> bool:
        """占用成功 → True；被其它连接占用且未过期 → False。"""
        now = time.monotonic()
        async with self._claims_lock:
            current = self._claims.get(plane_id)
            if current is not None:
                owner, expires_at = current
                if owner is not conn and expires_at > now:
                    return False
            self._claims[plane_id] = (conn, now + PILOT_TTL_S)
            return True

    async def touch(self, conn: Connection) -> None:
        """任何来自该连接的帧都刷新其全部占用的 ``expires_at``（CONTRACT §C.6.3）。"""
        expires_at = time.monotonic() + PILOT_TTL_S
        async with self._claims_lock:
            for plane_id, (owner, _expires) in list(self._claims.items()):
                if owner is conn:
                    self._claims[plane_id] = (conn, expires_at)

    async def release(self, conn: Connection, plane_id: str) -> None:
        """幂等释放：未占用 / 已被他人占用 / 已过期都不报错。"""
        async with self._claims_lock:
            current = self._claims.get(plane_id)
            if current is not None and current[0] is conn:
                self._claims.pop(plane_id, None)

    async def _release_all(self, conn: Connection) -> None:
        async with self._claims_lock:
            for plane_id, (owner, _expires) in list(self._claims.items()):
                if owner is conn:
                    self._claims.pop(plane_id, None)

    # -- presence（连接变化时最多每 1s 一次，合并为尾沿广播） ----------------
    async def maybe_presence(self) -> None:
        async with self._presence_lock:
            self._presence_dirty = True
            if self._presence_task is None or self._presence_task.done():
                self._presence_task = self._spawn(self._presence_loop())

    async def _presence_loop(self) -> None:
        while True:
            await asyncio.sleep(PRESENCE_THROTTLE_S)
            async with self._presence_lock:
                if not self._presence_dirty:
                    self._presence_task = None
                    return
                self._presence_dirty = False
            try:
                await self._send_presence()
            except Exception:  # pragma: no cover - 广播异常不影响连接
                logger.exception("WS presence 广播失败")

    async def _send_presence(self) -> None:
        screens, creators = await self.counts()
        frame = _frame(
            "presence",
            {"screens": screens, "creators": creators, "clients": screens + creators},
        )
        await self.broadcast(frame)

    # -- 关闭（测试/停机用） ------------------------------------------------
    async def close(self) -> None:
        async with self._conn_lock:
            targets = list(self._connections)
            self._connections.clear()
        for conn in targets:
            conn.closed = True
            await _safe_close(conn.ws, CLOSE_IDLE)
        async with self._claims_lock:
            self._claims.clear()


class BroadcastBridge:
    """``routes_events._broadcast_event()`` 的**同步**广播适配层。

    T04 现有实现的调用链是::

        result = _call_broadcast(fn, frame, source)   # async，返回 fn() 的返回值
        if inspect.isawaitable(result):
            result = await result                       # 只 await 一层

    当 ``fn`` 是协程函数时，``await`` 得到的是内层协程对象（不会被再次 await，
    实测 RuntimeWarning: coroutine 'broadcast_event' was never awaited）。因此
    ``app.state.hub.broadcast_event`` 必须是**同步可调用**：登记后台串行发送任务
    并同步返回目标连接数。模块级 ``broadcast_event``（T05 任务书要求的 async API）
    与 :meth:`SkyHub.broadcast_event` 保持标准协程语义，供 WS 内部 / 其它异步调用方。
    """

    __slots__ = ("_hub",)

    def __init__(self, hub: SkyHub) -> None:
        self._hub = hub

    def broadcast_event(
        self,
        event: dict[str, Any],
        *,
        exclude_client_id: str | None = None,
        exclude_ws: WebSocket | None = None,
        source_client_id: str | None = None,
    ) -> int:
        return self._hub.broadcast_event_nowait(
            event,
            source_client_id=source_client_id,
            exclude_client_id=exclude_client_id,
            exclude_ws=exclude_ws,
        )

    def is_claimed(self, plane_id: str) -> bool:
        """只读查询：该 ``plane_id`` 当前是否正被某连接驾驶中（B-02 REST 拦截用）。

        判定口径与 :meth:`SkyHub.claim` 一致：占位存在且未过 TTL。不加锁、不改状态
        （单事件循环内同步读 dict，供 ``routes_planes.delete_plane`` 同步调用）。
        """
        current = self._hub._claims.get(plane_id)
        return current is not None and current[1] > time.monotonic()


# 模块级单例（main.py 挂到 ``app.state.hub = manager.bridge``）
manager = SkyHub()


async def broadcast_event(
    event: dict[str, Any],
    *,
    source_client_id: str | None = None,
    exclude_client_id: str | None = None,
    exclude_ws: WebSocket | None = None,
) -> int:
    """模块级广播入口（``routes_events.py`` 接入点；语义见 §C.6.6）。"""
    return await manager.broadcast_event(
        event,
        source_client_id=source_client_id,
        exclude_client_id=exclude_client_id,
        exclude_ws=exclude_ws,
    )


async def broadcast_plane(
    plane: dict[str, Any],
    *,
    source_client_id: str | None = None,
    theme: str | None = None,
) -> int:
    """便捷封装（供 routes 直接调用）：``launch`` 事件广播。"""
    return await manager.broadcast_plane(
        plane, source_client_id=source_client_id, theme=theme
    )


async def broadcast_remove(
    plane_id: str, *, source_client_id: str | None = None
) -> int:
    """便捷封装（供 routes 直接调用）：``plane_delete`` 事件广播。"""
    return await manager.broadcast_remove(plane_id, source_client_id=source_client_id)


async def broadcast_theme(
    theme_id: str, *, source_client_id: str | None = None
) -> int:
    """便捷封装（供 routes 直接调用）：``theme_change`` 事件广播。"""
    return await manager.broadcast_theme(theme_id, source_client_id=source_client_id)


# ---------------------------------------------------------------------------
# 帧处理（hello / welcome 与 5 种客户端帧）
# ---------------------------------------------------------------------------
def _validate_envelope(conn: Connection, msg: dict[str, Any]) -> str | None:
    """校验 §C.6.2 公共字段；返回错误文案（None = 通过）。"""
    frame_type = msg.get("type")
    if not isinstance(frame_type, str) or not frame_type.strip():
        return "缺少 type"
    if "v" in msg and msg.get("v") != PROTOCOL_VERSION:
        return f"不支持的协议版本 v={msg.get('v')!r}"
    source = _clean(msg.get("source_client_id"))
    if conn.client_id and source and source != conn.client_id:
        return "source_client_id 与握手 client_id 不一致"
    return None


async def _send_error(conn: Connection, code: str, message: str | None = None) -> None:
    try:
        await conn.send_frame(_error_frame(code, message))
    except Exception:  # pragma: no cover - 连接已断
        logger.debug("WS error 帧发送失败 client_id=%s", conn.client_id)


async def _welcome_frame() -> dict[str, Any]:
    """§C.6.4 welcome；附加 T05 任务书要求的 ``clients`` / ``server_time``。"""
    screens, creators = await manager.counts()
    return _frame(
        "welcome",
        {
            "server_version": settings.version,
            "heartbeat_s": HEARTBEAT_S,
            "topics": sorted(KNOWN_TOPICS),
            "clients": screens + creators,
            "screens": screens,
            "creators": creators,
            "server_time": _utc_iso(),
        },
    )


async def _handle_hello(conn: Connection, msg: dict[str, Any]) -> str:
    """处理 hello；返回 ``"ok"`` / ``"retry"``（回 error 继续等）/ ``"fatal"``。"""
    envelope_error = _validate_envelope(conn, msg)
    if envelope_error is not None:
        await _send_error(conn, "WS_INVALID_MESSAGE", envelope_error)
        return "retry"

    payload = msg.get("payload")
    if not isinstance(payload, dict):
        await _send_error(conn, "WS_INVALID_MESSAGE", "hello.payload 必须是对象")
        return "retry"

    source = _clean(msg.get("source_client_id"))
    hello_client = _clean(payload.get("client_id"))
    if source and hello_client and source != hello_client:
        await _send_error(
            conn, "WS_INVALID_MESSAGE", "payload.client_id 必须等于 source_client_id"
        )
        return "retry"
    if conn.client_id and hello_client and conn.client_id != hello_client:
        await _send_error(conn, "WS_INVALID_MESSAGE", "hello.client_id 与握手参数不一致")
        return "retry"

    hello_role = _clean(payload.get("device_role"), 16) or _clean(payload.get("role"), 16)
    if hello_role is not None:
        hello_role = hello_role.lower()
        if hello_role not in VALID_ROLES:
            await _send_error(conn, "WS_INVALID_MESSAGE", "device_role 必须是 creator|screen")
            return "retry"
        if conn.role_explicit and hello_role != conn.role:
            await _send_error(conn, "WS_INVALID_MESSAGE", "device_role 与 ?role= 不一致")
            conn.closed = True
            await _safe_close(conn.ws, CLOSE_INVALID)
            return "fatal"
        conn.role = hello_role

    if not conn.client_id:
        conn.client_id = hello_client or source
    profile = _clean(payload.get("profile_id"))
    if profile:
        conn.profile_id = profile
    conn.hello_done = True
    if conn.client_id:
        await manager.dedupe(conn)
    await manager.touch(conn)
    logger.info(
        "WS hello：role=%s client_id=%s profile_id=%s",
        conn.role,
        conn.client_id,
        conn.profile_id,
    )
    return "ok"


async def _await_hello(conn: Connection) -> bool:
    """连接后 5s 内等待合法 hello；超时 close(4400)。"""
    deadline = time.monotonic() + HELLO_TIMEOUT_S
    while not conn.closed:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        try:
            raw = await asyncio.wait_for(conn.ws.receive_text(), timeout=remaining)
        except (asyncio.TimeoutError, TimeoutError):
            break
        except WebSocketDisconnect:
            return False
        except Exception:  # pragma: no cover - 底层断线
            return False
        msg = _loads(raw)
        if msg is None:
            await _send_error(conn, "WS_INVALID_MESSAGE")
            continue
        if str(msg.get("type") or "").strip().lower() != "hello":
            await _send_error(conn, "WS_INVALID_MESSAGE", "必须是 hello 帧")
            continue
        outcome = await _handle_hello(conn, msg)
        if outcome == "ok":
            return True
        if outcome == "fatal":
            return False
    logger.warning("WS hello 5s 超时，关闭 client_id=%s（close 4400）", conn.client_id)
    await _safe_close(conn.ws, CLOSE_INVALID)
    return False


async def _handle_subscribe(conn: Connection, payload: dict[str, Any]) -> None:
    """subscribe：``payload.topics``（CONTRACT）或 ``payload.channels``（T05 任务书）。"""
    raw = payload.get("topics")
    if raw is None:
        raw = payload.get("channels")
    if not isinstance(raw, list) or not raw:
        await _send_error(conn, "WS_INVALID_MESSAGE", "topics 必须是非空数组")
        return
    topics: list[str] = []
    for item in raw:
        if not isinstance(item, str) or not item.strip():
            await _send_error(conn, "WS_INVALID_MESSAGE", "topics 元素必须是非空字符串")
            return
        topics.append(item.strip().lower())
    if len(topics) > MAX_SUBSCRIPTIONS:
        await _send_error(conn, "WS_TOO_MANY_SUBSCRIPTIONS")
        return
    unknown = [topic for topic in topics if topic not in KNOWN_TOPICS]
    if unknown:
        await _send_error(conn, "WS_INVALID_MESSAGE", f"未知频道: {unknown[0]}")
        return
    conn.subscriptions = set(topics)
    await conn.send_frame(
        _frame("subscribed", {"topics": topics, "channels": topics})
    )


async def _handle_pilot_claim(conn: Connection, payload: dict[str, Any]) -> None:
    """pilot_claim：成功静默（不帧）；被他人占用 → error WS_PILOT_CONFLICT。"""
    plane_id = _clean(payload.get("plane_id"))
    if not plane_id:
        await _send_error(conn, "WS_INVALID_MESSAGE", "plane_id 缺失")
        return
    if await manager.claim(conn, plane_id):
        logger.debug("WS pilot_claim 成功 client_id=%s plane_id=%s", conn.client_id, plane_id)
        return
    await _send_error(conn, "WS_PILOT_CONFLICT")


async def _handle_pilot_release(conn: Connection, payload: dict[str, Any]) -> None:
    """pilot_release：幂等，不帧。"""
    plane_id = _clean(payload.get("plane_id"))
    if not plane_id:
        await _send_error(conn, "WS_INVALID_MESSAGE", "plane_id 缺失")
        return
    await manager.release(conn, plane_id)


async def _handle_ping(conn: Connection, msg: dict[str, Any], payload: dict[str, Any]) -> None:
    """ping → pong；``payload.ts`` 原样回显（客户端算 RTT）。"""
    echo = payload.get("ts") if "ts" in payload else msg.get("ts")
    await conn.send_frame(_frame("pong", {"ts": echo}))


async def _dispatch(conn: Connection, msg: dict[str, Any]) -> None:
    """分发一条客户端帧；处理器内未捕获异常 → error INTERNAL（不断连）。"""
    try:
        envelope_error = _validate_envelope(conn, msg)
        if envelope_error is not None:
            await _send_error(conn, "WS_INVALID_MESSAGE", envelope_error)
            return
        frame_type = str(msg.get("type") or "").strip().lower()
        if frame_type == "hello":
            outcome = await _handle_hello(conn, msg)
            if outcome == "ok":
                await conn.send_frame(await _welcome_frame())
            return

        # 任何来自该 client 的帧（含 ping）刷新其全部驾驶占用 TTL
        await manager.touch(conn)

        payload = msg.get("payload")
        if payload is None:
            payload = {}
        if not isinstance(payload, dict):
            await _send_error(conn, "WS_INVALID_MESSAGE", "payload 必须是对象")
            return

        if frame_type == "ping":
            await _handle_ping(conn, msg, payload)
        elif frame_type == "subscribe":
            await _handle_subscribe(conn, payload)
        elif frame_type == "pilot_claim":
            await _handle_pilot_claim(conn, payload)
        elif frame_type == "pilot_release":
            await _handle_pilot_release(conn, payload)
        else:
            await _send_error(conn, "WS_INVALID_MESSAGE", f"未知帧类型: {frame_type}")
    except Exception:  # pragma: no cover - 契约：INTERNAL 不断连
        logger.exception("WS 帧处理未捕获异常 client_id=%s", conn.client_id)
        await _send_error(conn, "INTERNAL")


async def _serve(conn: Connection) -> None:
    """单连接主循环：hello → welcome → 收帧直到断开/空闲超时。"""
    if not await _await_hello(conn):
        return
    try:
        await conn.send_frame(await _welcome_frame())
    except Exception:
        logger.exception("WS welcome 发送失败 client_id=%s", conn.client_id)
        return
    while not conn.closed:
        try:
            raw = await asyncio.wait_for(conn.ws.receive_text(), timeout=IDLE_TIMEOUT_S)
        except (asyncio.TimeoutError, TimeoutError):
            logger.info(
                "WS 空闲超时（%ss 无帧），关闭 client_id=%s（close 1001）",
                IDLE_TIMEOUT_S,
                conn.client_id,
            )
            await _safe_close(conn.ws, CLOSE_IDLE)
            return
        except WebSocketDisconnect:
            return
        except Exception:  # pragma: no cover - 底层断线
            return
        msg = _loads(raw)
        if msg is None:
            await _send_error(conn, "WS_INVALID_MESSAGE")
            continue
        await _dispatch(conn, msg)


# ---------------------------------------------------------------------------
# 端点（唯一挂载点由 main.py 负责）
# ---------------------------------------------------------------------------
@router.websocket(WS_PATH)
async def sky_endpoint(websocket: WebSocket) -> None:
    """``GET /ws/sky``：握手 → （Origin/role 校验）→ hello/welcome → 帧循环。"""
    origin_ok = _origin_allowed(websocket)
    role_raw = (websocket.query_params.get("role") or "").strip().lower()
    role_explicit = bool(role_raw)
    role = role_raw or _DEFAULT_ROLE
    profile_id = _clean(websocket.query_params.get("profile_id"))
    client_id = _clean(websocket.query_params.get("client_id"))

    await websocket.accept()

    if not origin_ok:
        logger.warning(
            "WS 握手被拒绝：Origin=%s Host=%s（close 4403）",
            websocket.headers.get("origin"),
            websocket.headers.get("host"),
        )
        await _safe_close(websocket, CLOSE_ORIGIN)
        return
    if role not in VALID_ROLES:
        await _send_raw_error(websocket, "WS_INVALID_MESSAGE", f"非法 role: {role}")
        await _safe_close(websocket, CLOSE_INVALID)
        return

    conn = Connection(
        websocket,
        role=role,
        profile_id=profile_id,
        client_id=client_id,
        role_explicit=role_explicit,
    )
    if not await manager.add(conn):
        logger.warning("WS 连接数已满（上限 %s），拒绝新连接", settings.max_ws_connections)
        await _send_raw_error(websocket, "RATE_LIMITED", "连接数已满")
        await _safe_close(websocket, CLOSE_OVERLOAD)
        return
    logger.info(
        "WS 连接建立：role=%s client_id=%s profile_id=%s clients=%s",
        conn.role,
        conn.client_id,
        conn.profile_id,
        await manager.count(),
    )
    try:
        await _serve(conn)
    finally:
        await manager.remove(conn)
        logger.info(
            "WS 连接关闭：role=%s client_id=%s clients=%s",
            conn.role,
            conn.client_id,
            await manager.count(),
        )


__all__ = [
    "router",
    "manager",
    "broadcast_event",
    "broadcast_plane",
    "broadcast_remove",
    "broadcast_theme",
    "launch_plane_payload",
    "sky_endpoint",
    "SkyHub",
    "Connection",
]
