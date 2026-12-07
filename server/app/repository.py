"""数据访问层（T03）：**全部同步函数**，由路由层经 ``app.db.run_read / run_write``
在线程池中调用（CONTRACT §C.7.1 / §C.10）。

分层纪律：
  * 本模块只有参数化 SQL + 事务内业务判定；**不出现 HTTP 概念**
    （无 ``Request`` / ``HTTPException``）。业务错误一律抛
    ``errors.DomainError(code)``，由 ``errors.register_exception_handlers`` 统一映射信封。
  * 写函数假定调用方已用 ``BEGIN IMMEDIATE`` 开启事务（``db.run_write`` /
    ``db.transaction()`` 已内置），**自己不开事务**、不 commit / rollback。
  * 文件 IO 不在这里（媒体落盘在 storage 服务），锁内只做毫秒级 SQL。

契约映射（CONTRACT §C.10 签名逐条落地，另加少量便捷别名）：
  profiles : list_profiles / get_profile / insert_profile / patch_profile /
             soft_delete_profile(_cascade) / count_alive_profiles
  planes   : list_planes_page / get_plane / upsert_plane / patch_plane /
             soft_delete_plane / restore_plane / count_alive_planes / count_by_profile
  assets   : list_assets / get_asset / insert_asset / find_asset_by_sha
  events   : insert_event / mark_broadcast
  cursor   : encode_cursor / decode_cursor

关键不变量（存储层 + 本层双保险）：
  * ``planes.client_id`` UNIQUE → ``INSERT ... ON CONFLICT(client_id) DO NOTHING`` 幂等；
  * PATCH 用 ``UPDATE ... WHERE id=? AND version=?`` 做 CAS，``rowcount==0`` 再分类
    404 / 410 / 409（B-09 / AC-24）；
  * 软删只写 ``deleted_at``（+ ``version+1``），永不物理删除；素材由 schema.sql 的
    触发器随飞机软删/恢复（本层再显式写一次，防旧库缺触发器）；
  * ``deleted_at IS NULL`` 是「存活」的唯一判据，计数/列表默认过滤墓碑。
"""

from __future__ import annotations

import base64
import json
import sqlite3
from typing import Any, Iterable, Sequence

from .db import clamp_iso
from .errors import DomainError

# ---------------------------------------------------------------------------
# 常量（与 CONTRACT §C.7 / §C.2 口径一致）
# ---------------------------------------------------------------------------
PROFILE_QUOTA = 8            # 存活档案上限（IMPL-ADDENDUM A5）
PLANE_QUOTA = 500            # 每档案存活飞机上限（IMPL-ADDENDUM A5）
DEFAULT_PAGE_LIMIT = 30
MAX_PAGE_LIMIT = 100
SKY_PLANES_LIMIT = 30        # 大屏全局天空上限（DATA.md §A.2 idx_planes_alive_active）
STORAGE_SOURCE = "rest"      # WS 不是业务写通道（FR-45）
MEDIA_URL_PREFIX = "/media/"

PROFILE_COLUMNS = "id, name, color, avatar, sort, version, deleted_at, created_at, updated_at"
PLANE_COLUMNS = (
    "id, client_id, profile_id, name, trail_color, sound_kind, flight_style, "
    "contrail_color, active, is_sample, version, deleted_at, created_at, updated_at"
)
ASSET_COLUMNS = "id, plane_id, kind, path, bytes, sha256, mime, deleted_at, created_at"
EVENT_COLUMNS = (
    "id, event_id, type, profile_id, plane_id, payload_json, source, "
    "source_client_id, created_at, broadcast_count"
)


# ---------------------------------------------------------------------------
# 行 → dict
# ---------------------------------------------------------------------------
def _one(row: sqlite3.Row | None) -> dict[str, Any] | None:
    return dict(row) if row is not None else None


def _color(value: str | None) -> str | None:
    """颜色落库前统一小写（schema.sql 注释：``#RRGGBB`` 应用层统一小写）。"""
    return None if value is None else str(value).lower()


def _many(rows: Iterable[sqlite3.Row]) -> list[dict[str, Any]]:
    return [dict(row) for row in rows]


def _asset_dict(row: sqlite3.Row | None) -> dict[str, Any] | None:
    """素材行 + 计算 ``url``（前端只用 url；``path`` 同时保留给 CONTRACT §B.1 实体）。"""
    data = _one(row)
    if data is None:
        return None
    data["url"] = MEDIA_URL_PREFIX + str(data["path"])
    return data


def _asset_many(rows: Iterable[sqlite3.Row]) -> list[dict[str, Any]]:
    return [_asset_dict(row) for row in rows]  # type: ignore[list-item]


# ---------------------------------------------------------------------------
# Cursor（base64url(JSON)）；非法 cursor 抛 400 INVALID_REQUEST（CONTRACT §C.7.7）
# ---------------------------------------------------------------------------
def encode_cursor(created_at: str, plane_id: str) -> str:
    raw = json.dumps({"created_at": created_at, "id": plane_id}, separators=(",", ":"))
    return base64.urlsafe_b64encode(raw.encode("utf-8")).decode("ascii").rstrip("=")


def decode_cursor(cursor: str) -> tuple[str, str]:
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        created_at = data["created_at"]
        plane_id = data["id"]
        if not isinstance(created_at, str) or not isinstance(plane_id, str):
            raise ValueError("cursor 字段类型错误")
        if not created_at or not plane_id:
            raise ValueError("cursor 字段为空")
        return created_at, plane_id
    except (KeyError, ValueError, TypeError, UnicodeDecodeError) as exc:
        raise DomainError("INVALID_REQUEST", "cursor 不合法") from exc


# ---------------------------------------------------------------------------
# 通用小工具
# ---------------------------------------------------------------------------
def _require_plane_alive(conn: sqlite3.Connection, plane_id: str) -> sqlite3.Row:
    row = conn.execute("SELECT id, deleted_at FROM planes WHERE id = ?", (plane_id,)).fetchone()
    if row is None:
        raise DomainError("PLANE_NOT_FOUND")
    if row["deleted_at"] is not None:
        raise DomainError("PLANE_DELETED")
    return row


def _classify_plane_miss(conn: sqlite3.Connection, plane_id: str) -> None:
    """CAS/条件 UPDATE 命中 0 行后的分类：404 / 410 / 409。"""
    row = conn.execute("SELECT id, deleted_at FROM planes WHERE id = ?", (plane_id,)).fetchone()
    if row is None:
        raise DomainError("PLANE_NOT_FOUND")
    if row["deleted_at"] is not None:
        raise DomainError("PLANE_DELETED")
    raise DomainError("STALE_VERSION")


def _classify_profile_miss(conn: sqlite3.Connection, profile_id: str) -> None:
    row = conn.execute("SELECT id, deleted_at FROM profiles WHERE id = ?", (profile_id,)).fetchone()
    if row is None:
        raise DomainError("PROFILE_NOT_FOUND")
    if row["deleted_at"] is not None:
        raise DomainError("PROFILE_DELETED")
    raise DomainError("STALE_VERSION")


# ===========================================================================
# profiles
# ===========================================================================
def list_profiles(conn: sqlite3.Connection, *, include_deleted: bool = False) -> list[dict[str, Any]]:
    """档案列表：``sort ASC, created_at ASC, id ASC``（选择页顺序，CONTRACT §C.2.3）。"""
    sql = f"SELECT {PROFILE_COLUMNS} FROM profiles"
    params: list[Any] = []
    if not include_deleted:
        sql += " WHERE deleted_at IS NULL"
    sql += " ORDER BY sort ASC, created_at ASC, id ASC"
    return _many(conn.execute(sql, params).fetchall())


def get_profile(
    conn: sqlite3.Connection, profile_id: str, *, include_deleted: bool = False
) -> dict[str, Any] | None:
    """按 id 取档案；``include_deleted=False`` 时墓碑返回 None。

    路由判定 404/410 的推荐写法：``get_profile(conn, pid, include_deleted=True)``，
    返回 None → 404，``deleted_at`` 非空 → 410。
    """
    row = conn.execute(
        f"SELECT {PROFILE_COLUMNS} FROM profiles WHERE id = ?", (profile_id,)
    ).fetchone()
    if row is None:
        return None
    if row["deleted_at"] is not None and not include_deleted:
        return None
    return dict(row)


def profile_is_alive(conn: sqlite3.Connection, profile_id: str) -> bool:
    row = conn.execute("SELECT deleted_at FROM profiles WHERE id = ?", (profile_id,)).fetchone()
    return bool(row is not None and row["deleted_at"] is None)


def next_profile_sort(conn: sqlite3.Connection) -> int:
    """缺省 ``sort`` = 当前存活档案最大值 + 1（CONTRACT §C.2.4）。"""
    row = conn.execute(
        "SELECT COALESCE(MAX(sort), -1) + 1 AS next_sort FROM profiles WHERE deleted_at IS NULL"
    ).fetchone()
    return int(row["next_sort"]) if row is not None else 0


def insert_profile(
    conn: sqlite3.Connection,
    *,
    id: str,
    name: str,
    color: str,
    sort: int,
    now: str,
    avatar: str = "🙂",
) -> dict[str, Any]:
    """插入档案（配额由路由在写事务内用 ``count_alive_profiles`` 判定）。"""
    try:
        conn.execute(
            "INSERT INTO profiles (id, name, color, avatar, sort, version, "
            "created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL)",
            (id, name, _color(color), avatar, int(sort), now, now),
        )
    except sqlite3.IntegrityError as exc:
        text = str(exc)
        if "UNIQUE constraint failed: profiles.id" in text:
            raise DomainError("INVALID_REQUEST", "这个档案 id 已被占用") from exc
        raise
    row = conn.execute(f"SELECT {PROFILE_COLUMNS} FROM profiles WHERE id = ?", (id,)).fetchone()
    assert row is not None
    return dict(row)


def patch_profile(
    conn: sqlite3.Connection,
    profile_id: str,
    *,
    patch: dict[str, Any],
    expected_version: int,
    now: str,
) -> dict[str, Any]:
    """CAS 更新档案：``WHERE id=? AND version=? AND deleted_at IS NULL``。

    命中 0 行 → 404 PROFILE_NOT_FOUND / 410 PROFILE_DELETED / 409 STALE_VERSION。
    ``patch`` 只允许 name/color/avatar/sort（None 表示不改，COALESCE 语义）。
    """
    cursor = conn.execute(
        "UPDATE profiles SET "
        "name = COALESCE(?, name), "
        "color = COALESCE(?, color), "
        "avatar = COALESCE(?, avatar), "
        "sort = COALESCE(?, sort), "
        "updated_at = ?, "
        "version = version + 1 "
        "WHERE id = ? AND version = ? AND deleted_at IS NULL",
        (
            patch.get("name"),
            _color(patch.get("color")),
            patch.get("avatar"),
            patch.get("sort"),
            now,
            profile_id,
            int(expected_version),
        ),
    )
    if cursor.rowcount != 1:
        _classify_profile_miss(conn, profile_id)
    row = conn.execute(f"SELECT {PROFILE_COLUMNS} FROM profiles WHERE id = ?", (profile_id,)).fetchone()
    assert row is not None
    return dict(row)


def soft_delete_profile(
    conn: sqlite3.Connection,
    profile_id: str,
    *,
    now: str,
    cascade: bool = False,
) -> int:
    """软删档案（同一事务内级联软删飞机 + 素材），返回本次删掉的飞机数。

    * 档案不存在 → 404 PROFILE_NOT_FOUND（C.2.6）
    * 已软删 → 幂等返回 0
    * ``cascade=False`` 且存活飞机 >0 → 409 PROFILE_NOT_EMPTY
    """
    row = conn.execute("SELECT id, deleted_at FROM profiles WHERE id = ?", (profile_id,)).fetchone()
    if row is None:
        raise DomainError("PROFILE_NOT_FOUND")
    if row["deleted_at"] is not None:
        return 0

    alive_planes = count_alive_planes(conn, profile_id)
    if not cascade and alive_planes > 0:
        raise DomainError("PROFILE_NOT_EMPTY")

    deleted_planes_row = conn.execute(
        "UPDATE planes SET deleted_at = ?, updated_at = ?, version = version + 1 "
        "WHERE profile_id = ? AND deleted_at IS NULL",
        (now, now, profile_id),
    )
    deleted_planes = int(deleted_planes_row.rowcount)

    # 触发器 trg_planes_soft_delete_assets 已级联；显式再写一次防旧库缺触发器（幂等）。
    conn.execute(
        "UPDATE plane_assets SET deleted_at = ? "
        "WHERE deleted_at IS NULL AND plane_id IN "
        "(SELECT id FROM planes WHERE profile_id = ? AND deleted_at IS NOT NULL)",
        (now, profile_id),
    )
    conn.execute(
        "UPDATE profiles SET deleted_at = ?, updated_at = ?, version = version + 1 "
        "WHERE id = ? AND deleted_at IS NULL",
        (now, now, profile_id),
    )
    return deleted_planes


def soft_delete_profile_cascade(
    conn: sqlite3.Connection, profile_id: str, *, now: str
) -> int:
    """``cascade=true`` 的档案删除（CONTRACT §C.7.6）。"""
    return soft_delete_profile(conn, profile_id, now=now, cascade=True)


def count_alive_profiles(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT COUNT(*) AS n FROM profiles WHERE deleted_at IS NULL").fetchone()
    return int(row["n"]) if row is not None else 0


# ===========================================================================
# planes
# ===========================================================================
def get_plane(
    conn: sqlite3.Connection, plane_id: str, *, include_deleted: bool = False
) -> dict[str, Any] | None:
    """按 id 取飞机；墓碑默认返回 None（判定 404/410 用 ``include_deleted=True``）。"""
    row = conn.execute(
        f"SELECT {PLANE_COLUMNS} FROM planes WHERE id = ?", (plane_id,)
    ).fetchone()
    if row is None:
        return None
    if row["deleted_at"] is not None and not include_deleted:
        return None
    return dict(row)


def list_planes_page(
    conn: sqlite3.Connection,
    *,
    profile_id: str | None,
    include_deleted: bool = False,
    limit: int = DEFAULT_PAGE_LIMIT,
    cursor: str | None = None,
) -> tuple[list[dict[str, Any]], str | None, int]:
    """机库/回收站分页（CONTRACT §C.7.7）：返回 ``(items, next_cursor, total)``。

    * 排序固定 ``created_at DESC, id DESC``；``cursor`` = 上一页最后一行（base64url）。
    * ``total`` 是「当前过滤条件」的不分页总数。
    * ``profile_id`` 给了但档案不存在 / 已软删（且未 include_deleted）→ 404 PROFILE_NOT_FOUND。
    """
    limit = max(1, min(int(limit), MAX_PAGE_LIMIT))
    where: list[str] = []
    params: list[Any] = []

    if profile_id is not None:
        profile = conn.execute(
            "SELECT deleted_at FROM profiles WHERE id = ?", (profile_id,)
        ).fetchone()
        if profile is None or (profile["deleted_at"] is not None and not include_deleted):
            raise DomainError("PROFILE_NOT_FOUND")
        where.append("profile_id = ?")
        params.append(profile_id)

    if not include_deleted:
        where.append("deleted_at IS NULL")

    count_sql = "SELECT COUNT(*) AS n FROM planes"
    if where:
        count_sql += " WHERE " + " AND ".join(where)
    total = int(conn.execute(count_sql, params).fetchone()["n"])

    if cursor:
        cursor_created_at, cursor_id = decode_cursor(cursor)
        where.append("(created_at < ? OR (created_at = ? AND id < ?))")
        params.extend([cursor_created_at, cursor_created_at, cursor_id])

    sql = f"SELECT {PLANE_COLUMNS} FROM planes"
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY created_at DESC, id DESC LIMIT ?"
    rows = conn.execute(sql, [*params, limit]).fetchall()

    items = _many(rows)
    next_cursor: str | None = None
    if len(items) >= limit:
        last = items[-1]
        next_cursor = encode_cursor(str(last["created_at"]), str(last["id"]))
    return items, next_cursor, total


def list_planes_by_profile(
    conn: sqlite3.Connection,
    profile_id: str,
    *,
    include_deleted: bool = False,
    limit: int = DEFAULT_PAGE_LIMIT,
    offset: int = 0,
) -> list[dict[str, Any]]:
    """不分页的档案内飞机列表（便捷函数；正规分页走 ``list_planes_page``）。"""
    limit = max(1, min(int(limit), MAX_PAGE_LIMIT))
    sql = f"SELECT {PLANE_COLUMNS} FROM planes WHERE profile_id = ?"
    params: list[Any] = [profile_id]
    if not include_deleted:
        sql += " AND deleted_at IS NULL"
    sql += " ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?"
    params.extend([limit, max(0, int(offset))])
    return _many(conn.execute(sql, params).fetchall())


def list_sky_planes(conn: sqlite3.Connection, *, limit: int = SKY_PLANES_LIMIT) -> list[dict[str, Any]]:
    """大屏全局天空：``deleted_at IS NULL AND active=1 ORDER BY created_at DESC LIMIT 30``。"""
    limit = max(1, min(int(limit), MAX_PAGE_LIMIT))
    rows = conn.execute(
        f"SELECT {PLANE_COLUMNS} FROM planes WHERE deleted_at IS NULL AND active = 1 "
        "ORDER BY created_at DESC, id DESC LIMIT ?",
        (limit,),
    ).fetchall()
    return _many(rows)


def count_alive_planes(conn: sqlite3.Connection, profile_id: str) -> int:
    """某档案下「存活」飞机数（配额与删除前判定都用它；墓碑不计）。"""
    row = conn.execute(
        "SELECT COUNT(*) AS n FROM planes WHERE profile_id = ? AND deleted_at IS NULL",
        (profile_id,),
    ).fetchone()
    return int(row["n"]) if row is not None else 0


def count_by_profile(
    conn: sqlite3.Connection, profile_id: str, *, include_deleted: bool = False
) -> int:
    """``count_alive_planes`` 的带过滤别名（include_deleted=True 时含回收站）。"""
    sql = "SELECT COUNT(*) AS n FROM planes WHERE profile_id = ?"
    if not include_deleted:
        sql += " AND deleted_at IS NULL"
    row = conn.execute(sql, (profile_id,)).fetchone()
    return int(row["n"]) if row is not None else 0


def count_planes(
    conn: sqlite3.Connection, *, profile_id: str | None = None, include_deleted: bool = False
) -> int:
    sql = "SELECT COUNT(*) AS n FROM planes"
    where: list[str] = []
    params: list[Any] = []
    if profile_id is not None:
        where.append("profile_id = ?")
        params.append(profile_id)
    if not include_deleted:
        where.append("deleted_at IS NULL")
    if where:
        sql += " WHERE " + " AND ".join(where)
    row = conn.execute(sql, params).fetchone()
    return int(row["n"]) if row is not None else 0


def upsert_plane(
    conn: sqlite3.Connection,
    *,
    id: str,
    client_id: str,
    profile_id: str,
    name: str,
    trail_color: str,
    sound_kind: str,
    active: int,
    created_at: str,
    updated_at: str,
    now: str,
    flight_style: str = "jet",
    contrail_color: str = "",
) -> tuple[dict[str, Any], bool]:
    """幂等 upsert（CONTRACT §C.7.2）：返回 ``(plane, created)``。

    顺序：① 档案存在且未删（否则 404）→ ② 配额（≥500 → 409）
          → ③ ``INSERT ... ON CONFLICT(client_id) DO NOTHING``
          → ④ 无论插没插都按 ``client_id`` 查回权威行。
    ``created=False`` 时**不修改**已有行（B-06），已软删的同 client_id 也原样返回（B-13）。

    v2：``flight_style`` / ``contrail_color`` 带缺省值（老脚本/老调用方不传时落
    ``'jet'`` / ``''``），颜色落库前统一小写（同 ``trail_color``）。
    """
    profile = conn.execute(
        "SELECT deleted_at FROM profiles WHERE id = ?", (profile_id,)
    ).fetchone()
    if profile is None or profile["deleted_at"] is not None:
        raise DomainError("PROFILE_NOT_FOUND")

    if count_alive_planes(conn, profile_id) >= PLANE_QUOTA:
        raise DomainError("QUOTA_PLANES")

    # 客户端时间：created_at 原样（缺失兜底 now）；updated_at 钳制到 now±5min（BR-14）。
    created_value = created_at or now
    updated_value = clamp_iso(updated_at) or now

    try:
        cursor = conn.execute(
            "INSERT INTO planes (id, client_id, profile_id, name, trail_color, sound_kind, "
            "flight_style, contrail_color, active, is_sample, created_at, updated_at, "
            "deleted_at, version) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, 1) "
            "ON CONFLICT(client_id) DO NOTHING",
            (
                id,
                client_id,
                profile_id,
                name,
                _color(trail_color),
                sound_kind,
                flight_style,
                _color(contrail_color) or "",
                int(active),
                created_value,
                updated_value,
            ),
        )
    except sqlite3.IntegrityError as exc:
        # 外键（档案刚被并发删）/ CHECK / PK 冲突：契约要求永不 500（B-12），按 400 处理。
        raise DomainError("INVALID_REQUEST", "飞机写入冲突") from exc

    created = int(cursor.rowcount) == 1
    row = conn.execute(
        f"SELECT {PLANE_COLUMNS} FROM planes WHERE client_id = ?", (client_id,)
    ).fetchone()
    if row is None:  # pragma: no cover - 插入/冲突后查不回属代码缺陷
        raise DomainError("INTERNAL", "飞机写入后查不到记录")
    return dict(row), created


def patch_plane(
    conn: sqlite3.Connection,
    plane_id: str,
    *,
    patch: dict[str, Any],
    expected_version: int,
    now: str,
    client_updated_at: str | None = None,
) -> dict[str, Any]:
    """CAS 更新飞机（CONTRACT §C.7.3）：``WHERE id=? AND version=? AND deleted_at IS NULL``。

    * ``client_updated_at``（可选）先做 LWW：服务端更新 → 直接 409 STALE_VERSION。
    * 命中 0 行分类：无行 404 PLANE_NOT_FOUND / 墓碑 410 PLANE_DELETED / 版本不符 409 STALE_VERSION。
    * ``updated_at`` 一律写服务端 ``now``（客户端值只参与 LWW，不落库）。
    * ``patch`` 只允许 name/trail_color/sound_kind/flight_style/contrail_color/active
      （None 表示不改，COALESCE 语义；``contrail_color=''`` 是显式清空，不是 None）。
    """
    if client_updated_at:
        current = conn.execute(
            "SELECT updated_at FROM planes WHERE id = ?", (plane_id,)
        ).fetchone()
        clamped = clamp_iso(client_updated_at)
        if current is not None and clamped is not None and clamped < str(current["updated_at"]):
            raise DomainError("STALE_VERSION")

    cursor = conn.execute(
        "UPDATE planes SET "
        "name = COALESCE(?, name), "
        "trail_color = COALESCE(?, trail_color), "
        "sound_kind = COALESCE(?, sound_kind), "
        "flight_style = COALESCE(?, flight_style), "
        "contrail_color = COALESCE(?, contrail_color), "
        "active = COALESCE(?, active), "
        "updated_at = ?, "
        "version = version + 1 "
        "WHERE id = ? AND version = ? AND deleted_at IS NULL",
        (
            patch.get("name"),
            _color(patch.get("trail_color")),
            patch.get("sound_kind"),
            patch.get("flight_style"),
            _color(patch.get("contrail_color")),
            patch.get("active"),
            now,
            plane_id,
            int(expected_version),
        ),
    )
    if cursor.rowcount != 1:
        _classify_plane_miss(conn, plane_id)
    row = conn.execute(f"SELECT {PLANE_COLUMNS} FROM planes WHERE id = ?", (plane_id,)).fetchone()
    assert row is not None
    return dict(row)


def soft_delete_plane(conn: sqlite3.Connection, plane_id: str, *, now: str) -> bool:
    """软删飞机（幂等，CONTRACT §C.7.4）：返回 True 表示本次真的删了。

    * 不存在 → 404 PLANE_NOT_FOUND
    * 已软删 → 返回 False（路由仍回 204，B-06/B-14）
    * 素材同事务软删（与 schema.sql 触发器同口径）
    """
    row = conn.execute("SELECT id, deleted_at FROM planes WHERE id = ?", (plane_id,)).fetchone()
    if row is None:
        raise DomainError("PLANE_NOT_FOUND")
    if row["deleted_at"] is not None:
        return False

    conn.execute(
        "UPDATE planes SET deleted_at = ?, updated_at = ?, version = version + 1 "
        "WHERE id = ? AND deleted_at IS NULL",
        (now, now, plane_id),
    )
    conn.execute(
        "UPDATE plane_assets SET deleted_at = ? WHERE plane_id = ? AND deleted_at IS NULL",
        (now, plane_id),
    )
    return True


def restore_plane(conn: sqlite3.Connection, plane_id: str, *, now: str) -> dict[str, Any]:
    """恢复飞机（幂等；CONTRACT §C.2.12 / §C.7.4）。

    * 不存在 → 404 PLANE_NOT_FOUND
    * 所属档案已删 → 410 PROFILE_DELETED
    * 未删 → 幂等返回当前行
    * 恢复会超机库上限 → 409 QUOTA_PLANES
    素材随飞机恢复（触发器 + 显式 UPDATE 双保险）。
    """
    row = conn.execute(
        f"SELECT {PLANE_COLUMNS} FROM planes WHERE id = ?", (plane_id,)
    ).fetchone()
    if row is None:
        raise DomainError("PLANE_NOT_FOUND")
    plane = dict(row)

    profile = conn.execute(
        "SELECT deleted_at FROM profiles WHERE id = ?", (plane["profile_id"],)
    ).fetchone()
    if profile is None or profile["deleted_at"] is not None:
        raise DomainError("PROFILE_DELETED")

    if plane["deleted_at"] is None:
        return plane  # 幂等：没删过就原样返回

    if count_alive_planes(conn, str(plane["profile_id"])) >= PLANE_QUOTA:
        raise DomainError("QUOTA_PLANES")

    conn.execute(
        "UPDATE planes SET deleted_at = NULL, updated_at = ?, version = version + 1 "
        "WHERE id = ? AND deleted_at IS NOT NULL",
        (now, plane_id),
    )
    conn.execute("UPDATE plane_assets SET deleted_at = NULL WHERE plane_id = ?", (plane_id,))
    restored = conn.execute(
        f"SELECT {PLANE_COLUMNS} FROM planes WHERE id = ?", (plane_id,)
    ).fetchone()
    assert restored is not None
    return dict(restored)


# ===========================================================================
# plane_assets
# ===========================================================================
def list_assets(
    conn: sqlite3.Connection, plane_id: str, *, include_deleted: bool = False
) -> list[dict[str, Any]]:
    """飞机素材列表（默认只含未删；每项带计算字段 ``url``）。"""
    sql = f"SELECT {ASSET_COLUMNS} FROM plane_assets WHERE plane_id = ?"
    if not include_deleted:
        sql += " AND deleted_at IS NULL"
    sql += " ORDER BY kind ASC, created_at ASC"
    return _asset_many(conn.execute(sql, (plane_id,)).fetchall())


def list_assets_by_plane(
    conn: sqlite3.Connection, plane_id: str, *, include_deleted: bool = False
) -> list[dict[str, Any]]:
    """``list_assets`` 的别名（对齐任务书命名）。"""
    return list_assets(conn, plane_id, include_deleted=include_deleted)


def get_asset(
    conn: sqlite3.Connection,
    plane_id: str,
    kind: str,
    *,
    include_deleted: bool = False,
) -> dict[str, Any] | None:
    """按 ``(plane_id, kind)`` 取素材（UNIQUE(plane_id, kind) 保证至多 1 条）。"""
    sql = f"SELECT {ASSET_COLUMNS} FROM plane_assets WHERE plane_id = ? AND kind = ?"
    if not include_deleted:
        sql += " AND deleted_at IS NULL"
    row = conn.execute(sql, (plane_id, kind)).fetchone()
    return _asset_dict(row)


def get_asset_by_kind(
    conn: sqlite3.Connection,
    plane_id: str,
    kind: str,
    *,
    include_deleted: bool = False,
) -> dict[str, Any] | None:
    """``get_asset`` 的别名（对齐任务书命名）。"""
    return get_asset(conn, plane_id, kind, include_deleted=include_deleted)


def find_asset_by_sha(
    conn: sqlite3.Connection,
    *,
    sha256: str,
    kind: str,
    plane_id: str | None = None,
    include_deleted: bool = False,
) -> dict[str, Any] | None:
    """内容去重复用查询（BR-13）：``WHERE sha256=? AND kind=? LIMIT 1``。"""
    sql = f"SELECT {ASSET_COLUMNS} FROM plane_assets WHERE sha256 = ? AND kind = ?"
    params: list[Any] = [sha256, kind]
    if plane_id is not None:
        sql += " AND plane_id = ?"
        params.append(plane_id)
    if not include_deleted:
        sql += " AND deleted_at IS NULL"
    sql += " LIMIT 1"
    return _asset_dict(conn.execute(sql, params).fetchone())


def insert_asset(
    conn: sqlite3.Connection,
    *,
    id: str,
    plane_id: str,
    kind: str,
    path: str,
    bytes_: int,
    sha256: str,
    mime: str,
    now: str,
) -> dict[str, Any]:
    """插入素材行（返回带 ``url`` 的 dict）。

    错误映射：飞机不存在 → 404；飞机已删 → 410（触发器与预检双保险）；
    ``UNIQUE(plane_id, kind)`` 冲突 → 409 ASSET_KIND_EXISTS。
    """
    _require_plane_alive(conn, plane_id)
    try:
        conn.execute(
            "INSERT INTO plane_assets (id, plane_id, kind, path, bytes, sha256, mime, "
            "created_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
            (id, plane_id, kind, path, int(bytes_), sha256, mime, now),
        )
    except sqlite3.IntegrityError as exc:
        text = str(exc)
        if "PLANE_DELETED" in text:
            raise DomainError("PLANE_DELETED") from exc
        if "plane_assets.plane_id, plane_assets.kind" in text or "uq_assets_plane_kind" in text:
            raise DomainError("ASSET_KIND_EXISTS") from exc
        if "plane_assets.path" in text or "uq_assets_path" in text:
            raise DomainError("ASSET_KIND_EXISTS", "同内容素材已存在") from exc
        raise
    row = conn.execute(f"SELECT {ASSET_COLUMNS} FROM plane_assets WHERE id = ?", (id,)).fetchone()
    assert row is not None
    return _asset_dict(row)  # type: ignore[return-value]


# ===========================================================================
# events
# ===========================================================================
def insert_event(
    conn: sqlite3.Connection,
    *,
    id: str,
    event_id: str,
    type_: str,
    profile_id: str | None,
    plane_id: str | None,
    payload_json: str,
    source_client_id: str | None,
    now: str,
) -> bool:
    """事件幂等落库（CONTRACT §C.7.5）：返回 True=新插入，False=重复（不广播）。"""
    cursor = conn.execute(
        "INSERT INTO events (id, event_id, type, profile_id, plane_id, payload_json, "
        "source, source_client_id, created_at, broadcast_count) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0) "
        "ON CONFLICT(event_id) DO NOTHING",
        (
            id,
            event_id,
            type_,
            profile_id,
            plane_id,
            payload_json,
            STORAGE_SOURCE,
            source_client_id,
            now,
        ),
    )
    return int(cursor.rowcount) == 1


def insert_event_idempotent(
    conn: sqlite3.Connection,
    *,
    id: str,
    event_id: str,
    type_: str,
    profile_id: str | None,
    plane_id: str | None,
    payload_json: str,
    source_client_id: str | None,
    now: str,
) -> bool:
    """``insert_event`` 的别名（对齐任务书命名）。"""
    return insert_event(
        conn,
        id=id,
        event_id=event_id,
        type_=type_,
        profile_id=profile_id,
        plane_id=plane_id,
        payload_json=payload_json,
        source_client_id=source_client_id,
        now=now,
    )


def get_event(conn: sqlite3.Connection, event_id: str) -> dict[str, Any] | None:
    """按客户端幂等键取事件（排障 / 测试用；内部字段不外泄由序列化白名单控制）。"""
    row = conn.execute(
        f"SELECT {EVENT_COLUMNS} FROM events WHERE event_id = ?", (event_id,)
    ).fetchone()
    return _one(row)


def mark_broadcast(conn: sqlite3.Connection, event_id: str, count: int) -> None:
    """提交后回写实际广播连接数（B-01 可观测断言）。"""
    conn.execute(
        "UPDATE events SET broadcast_count = ? WHERE event_id = ?",
        (max(0, int(count)), event_id),
    )


# ---------------------------------------------------------------------------
# 公开导出（routes 同事按需 import；全部同步、第一个参数是 sqlite3.Connection）
# ---------------------------------------------------------------------------
__all__: Sequence[str] = (
    # 常量
    "DEFAULT_PAGE_LIMIT",
    "MAX_PAGE_LIMIT",
    "MEDIA_URL_PREFIX",
    "PLANE_QUOTA",
    "PROFILE_QUOTA",
    "SKY_PLANES_LIMIT",
    "STORAGE_SOURCE",
    # cursor
    "decode_cursor",
    "encode_cursor",
    # profiles
    "count_alive_planes",
    "count_alive_profiles",
    "get_profile",
    "insert_profile",
    "list_profiles",
    "next_profile_sort",
    "patch_profile",
    "profile_is_alive",
    "soft_delete_profile",
    "soft_delete_profile_cascade",
    # planes
    "count_by_profile",
    "count_planes",
    "get_plane",
    "list_planes_by_profile",
    "list_planes_page",
    "list_sky_planes",
    "patch_plane",
    "restore_plane",
    "soft_delete_plane",
    "upsert_plane",
    # assets
    "find_asset_by_sha",
    "get_asset",
    "get_asset_by_kind",
    "insert_asset",
    "list_assets",
    "list_assets_by_plane",
    # events
    "get_event",
    "insert_event",
    "insert_event_idempotent",
    "mark_broadcast",
)
