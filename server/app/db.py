"""SQLite 连接、PRAGMA、写串行化与启动自检（T03）。

契约来源：CONTRACT §C.7.1（单写者 + 全局写锁）、§C.7.2–§C.7.7（事务形态）、
§C.9（启动自检）、DATA.md §B.3（``init_db()`` 算法）、schema.sql（DDL 唯一真源）。

设计要点（与契约逐条对应）：
  * **单写连接 + 全局 ``asyncio.Lock``**：所有写事务经 ``WRITE_LOCK`` 串行化，事务一律
    ``BEGIN IMMEDIATE``；读操作走**短连接、不加锁**（WAL 读写并发），不按表分锁。
  * 写事务必须短（<50ms）：文件 IO / 上传 / sha256 全部在锁外完成，锁内只写 DB 行。
  * 启动：先做旧骨架/降级探测 → ``executescript(schema.sql)``（幂等）→ v2 纯加列幂等补列
    （``_ensure_plane_columns``：PRAGMA table_info 存在性检查）→ 应用 ``MIGRATIONS``
    → 校验 ``meta.schema_version`` == ``LATEST_SCHEMA_VERSION`` → 结构/完整性自检 → 断言 WAL。
  * 本模块**只有连接/PRAGMA/事务/自检**，不含任何业务 SQL（业务在 repository.py）。

PRAGMA 口径以 ``schema.sql`` §0 为准：WAL / synchronous=NORMAL / busy_timeout=5000 /
foreign_keys=ON / temp_store=MEMORY / cache_size=-4000 / wal_autocheckpoint=1000。
（任务书里写的 ``cache_size=-8000`` 与 DDL 权威 ``-4000`` 冲突，按裁决顺序取 schema.sql。）
"""

from __future__ import annotations

import asyncio
import json
import logging
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterator, TypeVar

from starlette.concurrency import run_in_threadpool

from .config import settings

logger = logging.getLogger("sketch_flight.db")

T = TypeVar("T")

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------
SCHEMA_PATH: Path = Path(__file__).with_name("schema.sql")
LATEST_SCHEMA_VERSION = 1
SCHEMA_VERSION = LATEST_SCHEMA_VERSION  # 兼容旧名字

# 增量迁移台账：``(目标版本号, DDL 脚本)``，必须从 2 起连续编号；全新建库走 schema.sql
# 快路径，不重放历史迁移（DATA.md §B.3）。M0 无增量迁移。
MIGRATIONS: tuple[tuple[int, str], ...] = ()

#: v2 纯加列（幂等补列）：``(列名, 列定义)``。只做 ``ADD COLUMN`` 加法，绝不改/删既有列
#: 与数据；启动时用 ``PRAGMA table_info(planes)`` 判存在性，所以新库（schema.sql 已建列）
#: / 已补过的老库 / 重复启动都是 no-op。不带 CHECK 会与 schema.sql 目标形态分叉，故保留。
PLANES_V2_COLUMNS: tuple[tuple[str, str], ...] = (
    (
        "flight_style",
        "TEXT NOT NULL DEFAULT 'jet' "
        "CHECK (flight_style IN ('jet','prop','rocket','balloon'))",
    ),
    (
        "contrail_color",
        "TEXT NOT NULL DEFAULT '' "
        "CHECK (contrail_color = '' OR contrail_color GLOB "
        "'#[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]')",
    ),
)

#: 启动硬校验要求的 planes v2 列（补列之后仍缺 = 结构被手工破坏，启动即失败）
REQUIRED_PLANE_COLUMNS: frozenset[str] = frozenset(
    {"flight_style", "contrail_color"}
)

REQUIRED_TABLES: frozenset[str] = frozenset({"profiles", "planes", "plane_assets", "events", "meta"})
REQUIRED_INDEXES: frozenset[str] = frozenset(
    {
        "idx_profiles_alive",
        "idx_planes_profile_deleted_created",
        "idx_planes_profile_trash_created",
        "idx_planes_updated_at",
        "idx_planes_alive_active",
        "idx_assets_plane",
        "idx_assets_sha",
        "idx_events_created",
        "idx_events_plane",
    }
)
REQUIRED_TRIGGERS: frozenset[str] = frozenset(
    {
        "trg_planes_soft_delete_assets",
        "trg_planes_restore_assets",
        "trg_assets_reject_deleted_plane",
    }
)

# 全局写锁：所有写事务串行化（CONTRACT §C.7.1）
WRITE_LOCK = asyncio.Lock()

_write_conn: sqlite3.Connection | None = None
_write_conn_thread_lock = threading.RLock()


# ---------------------------------------------------------------------------
# 时间（存储永远 UTC，定宽 ISO8601 毫秒 + Z，保证字典序 = 时间序，BR-11）
# ---------------------------------------------------------------------------
def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def isoformat(value: datetime | None = None) -> str:
    """UTC ISO8601 毫秒精度，例如 ``2026-12-03T04:30:00.000Z``。"""
    moment = value.astimezone(timezone.utc) if value else utcnow()
    return moment.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def now_iso() -> str:
    return isoformat()


def parse_iso(raw: str | None) -> datetime | None:
    """宽松解析 ISO8601（无时区按 UTC）；失败返回 None。"""
    if not raw:
        return None
    try:
        parsed = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def clamp_iso(raw: str | None, *, minutes: int = 5) -> str | None:
    """把客户端 ``updated_at`` 钳制到 ``now ± N 分钟``（BR-14；只用于比较/落库前归一）。"""
    parsed = parse_iso(raw)
    if parsed is None:
        return None
    now = utcnow()
    low = now - timedelta(minutes=minutes)
    high = now + timedelta(minutes=minutes)
    if parsed < low:
        parsed = low
    elif parsed > high:
        parsed = high
    return isoformat(parsed)


# ---------------------------------------------------------------------------
# 连接与 PRAGMA
# ---------------------------------------------------------------------------
def _apply_pragmas(conn: sqlite3.Connection) -> None:
    """每连接生效的 PRAGMA（journal_mode 是持久属性，见 ``_open``）。"""
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA temp_store = MEMORY")
    conn.execute("PRAGMA cache_size = -4000")
    conn.execute("PRAGMA wal_autocheckpoint = 1000")


def _open(path: Path, *, shared: bool) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(
        str(path),
        timeout=5.0,
        isolation_level=None,  # 手动 BEGIN，=`executescript` 之外的语句都由我们控制事务
        check_same_thread=not shared,
    )
    conn.row_factory = sqlite3.Row
    _apply_pragmas(conn)
    mode_row = conn.execute("PRAGMA journal_mode").fetchone()
    mode = str(mode_row[0]).lower() if mode_row else "unknown"
    if mode != "wal":
        conn.execute("PRAGMA journal_mode = WAL").fetchone()
    return conn


def get_write_conn() -> sqlite3.Connection:
    """取全局写连接（``init_db`` 之后可用）；未初始化 → RuntimeError。"""
    if _write_conn is None:
        raise RuntimeError("数据库尚未初始化（init_db 未执行）")
    return _write_conn


def get_db() -> sqlite3.Connection:
    """``get_write_conn`` 的依赖注入别名（路由/FastAPI ``Depends`` 均可引用）。"""
    return get_write_conn()


def is_initialized() -> bool:
    return _write_conn is not None


# ---------------------------------------------------------------------------
# 同步事务上下文（供 scripts / 测试 / 同步代码片段使用）
# ---------------------------------------------------------------------------
@contextmanager
def transaction(conn: sqlite3.Connection | None = None) -> Iterator[sqlite3.Connection]:
    """``BEGIN IMMEDIATE`` + commit/rollback 的同步事务上下文。

    ``async`` 路由请直接用 ``await run_write(fn, ...)``（语义相同，且已持有
    ``WRITE_LOCK``）；本上下文主要用于脚本、同步维护任务与测试。
    禁止在 ``run_write`` 已开启的事务里再次调用（嵌套事务会报错）。
    """
    target = conn if conn is not None else get_write_conn()
    with _write_conn_thread_lock:
        if target.in_transaction:
            raise RuntimeError("事务嵌套：当前连接已有未结束的事务")
        target.execute("BEGIN IMMEDIATE")
        try:
            yield target
        except BaseException:
            try:
                target.execute("ROLLBACK")
            except sqlite3.Error:  # pragma: no cover - 事务已被自动回滚
                pass
            raise
        else:
            target.execute("COMMIT")


# ---------------------------------------------------------------------------
# 启动自检（CONTRACT §C.9 / DATA.md §B.3）
# ---------------------------------------------------------------------------
def _table_names(conn: sqlite3.Connection) -> set[str]:
    rows = conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
    return {str(row[0]) for row in rows}


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    """``PRAGMA table_info(<table>)`` → 列名集合（仅存在性检查；table 只传模块内常量）。"""
    return {str(row["name"]) for row in conn.execute(f"PRAGMA table_info({table})")}


def _ensure_plane_columns(conn: sqlite3.Connection) -> list[str]:
    """v2 幂等补列：老库缺 ``flight_style`` / ``contrail_color`` 时 ALTER TABLE 补上。

    设计要点（最小侵入 / 完全向下兼容）：
      * 只做 additive 的 ``ADD COLUMN ... DEFAULT``：既有行自动取默认值
        （``'jet'`` / ``''``），**不 UPDATE、不重建表、不丢任何旧数据**；
      * 用 ``PRAGMA table_info(planes)`` 做存在性检查，因此重复启动、新库
        （schema.sql 已含列）、已补过的老库全部是 no-op；
      * 两条 ALTER 在同一 ``BEGIN IMMEDIATE`` 事务内执行，任一失败整体回滚；
      * 不改 ``meta.schema_version``：这是纯加列兼容，不改变既有版本语义
        （MIGRATIONS 链保持 M0 = v1 不动）。

    返回本次实际新增的列名（幂等 no-op 时为空列表）。
    """
    if "planes" not in _table_names(conn):
        return []  # 空库：schema.sql 会建全；缺表由 _verify_or_die 兜底报错
    existing = _table_columns(conn, "planes")
    missing = [(name, ddl) for name, ddl in PLANES_V2_COLUMNS if name not in existing]
    if not missing:
        return []
    conn.execute("BEGIN IMMEDIATE")
    try:
        for name, ddl in missing:
            conn.execute(f"ALTER TABLE planes ADD COLUMN {name} {ddl}")
        conn.execute("COMMIT")
    except BaseException:
        try:
            conn.execute("ROLLBACK")
        except sqlite3.Error:  # pragma: no cover - 事务可能已被 SQLite 自动回滚
            pass
        raise
    added = [name for name, _ddl in missing]
    logger.info("planes 表幂等补列（v2 加列，旧数据零改写）：%s", added)
    return added


def _read_schema_version(conn: sqlite3.Connection) -> int:
    try:
        row = conn.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()
    except sqlite3.OperationalError:  # meta 表还不存在 = 全新库
        return 0
    if row is None:
        return 0
    try:
        return int(str(row[0]).strip())
    except (TypeError, ValueError):
        return 0


def _assert_not_legacy_or_downgrade(conn: sqlite3.Connection) -> None:
    """裸 ``CREATE TABLE IF NOT EXISTS`` 不会给旧表补列 → 旧骨架库必须显式拒绝。"""
    tables = _table_names(conn)
    if not tables:
        return  # 全新库
    if "meta" not in tables:
        raise RuntimeError(
            "检测到旧骨架库（缺少 meta 表）：本版不做旧库迁移，"
            "请删除 server/data/sketch_flight.db 后重启"
        )
    current = _read_schema_version(conn)
    if current > LATEST_SCHEMA_VERSION:
        raise RuntimeError(
            f"数据库 schema_version={current} 高于程序支持的 {LATEST_SCHEMA_VERSION}，"
            "请勿用旧程序打开新库；如需回退请先备份再手动处理（禁止自动降级）"
        )
    if current == 0 and "planes" in tables:
        raise RuntimeError(
            "检测到旧骨架库（schema_version=0 且 planes 已存在）：本版不做旧库迁移，"
            "请删除 server/data/sketch_flight.db 后重启"
        )


def _record_schema_version(conn: sqlite3.Connection, version: int, *, via: str) -> None:
    """写入 ``meta.schema_version`` 并追加 ``meta.migrations`` 台账（同一事务内）。"""
    moment = now_iso()
    conn.execute(
        "INSERT INTO meta (key, value, updated_at) VALUES ('schema_version', ?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        (str(version), moment),
    )
    row = conn.execute("SELECT value FROM meta WHERE key = 'migrations'").fetchone()
    try:
        ledger = json.loads(str(row[0])) if row is not None else []
        if not isinstance(ledger, list):
            ledger = []
    except (TypeError, ValueError):
        ledger = []
    ledger.append({"v": version, "at": moment, "via": via})
    conn.execute(
        "INSERT INTO meta (key, value, updated_at) VALUES ('migrations', ?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        (json.dumps(ledger, ensure_ascii=False, separators=(",", ":")), moment),
    )


def _apply_migrations(conn: sqlite3.Connection) -> int:
    """按版本号顺序补增量迁移，返回迁移后的版本号（M0 无增量 → 原样返回）。"""
    current = _read_schema_version(conn)
    for want, sql in MIGRATIONS:
        if want <= current:
            continue
        if want != current + 1:  # 跳号 = 代码缺陷，启动即失败
            raise RuntimeError(f"迁移链断档：当前 v{current}，下一条是 v{want}")
        conn.executescript(f"BEGIN IMMEDIATE;\n{sql}\nCOMMIT;")
        _record_schema_version(conn, want, via=f"migration-v{want}")
        logger.info("migration v%d applied", want)
        current = want
    return current


def _ensure_meta_seed(conn: sqlite3.Connection) -> None:
    """补种子键（schema.sql 已幂等写入；这里兜底 ``migrations`` 台账键）。"""
    conn.execute(
        "INSERT OR IGNORE INTO meta (key, value, updated_at) VALUES ('migrations', '[]', ?)",
        (now_iso(),),
    )


def _verify_or_die(conn: sqlite3.Connection) -> None:
    """启动硬校验：版本 / 必备结构 / 页完整 / 外键 / WAL；任一失败抛 RuntimeError。"""
    version = _read_schema_version(conn)
    if version != LATEST_SCHEMA_VERSION:
        raise RuntimeError(
            f"数据库版本与程序不匹配：期望 v{LATEST_SCHEMA_VERSION}，实际 v{version}"
        )

    rows = conn.execute("SELECT type, name FROM sqlite_master").fetchall()
    tables = {str(r[1]) for r in rows if str(r[0]) == "table"}
    indexes = {str(r[1]) for r in rows if str(r[0]) == "index"}
    triggers = {str(r[1]) for r in rows if str(r[0]) == "trigger"}
    missing_tables = REQUIRED_TABLES - tables
    missing_indexes = REQUIRED_INDEXES - indexes
    missing_triggers = REQUIRED_TRIGGERS - triggers
    missing_columns = REQUIRED_PLANE_COLUMNS - _table_columns(conn, "planes")
    if missing_tables or missing_indexes or missing_triggers or missing_columns:
        raise RuntimeError(
            "数据库结构不完整，可能被手工改过："
            f"缺表={sorted(missing_tables)} 缺索引={sorted(missing_indexes)} "
            f"缺触发器={sorted(missing_triggers)} 缺列={sorted(missing_columns)}"
        )

    quick = conn.execute("PRAGMA quick_check").fetchone()
    if not quick or str(quick[0]).lower() != "ok":
        raise RuntimeError("数据库文件损坏，请从 backup/ 恢复")

    broken = conn.execute("PRAGMA foreign_key_check").fetchall()
    if broken:
        raise RuntimeError(f"数据库存在孤儿引用（{len(broken)} 行），请从 backup/ 恢复")

    mode_row = conn.execute("PRAGMA journal_mode").fetchone()
    mode = str(mode_row[0]).lower() if mode_row else "unknown"
    if mode != "wal":
        conn.execute("PRAGMA journal_mode = WAL").fetchone()
        mode_row = conn.execute("PRAGMA journal_mode").fetchone()
        mode = str(mode_row[0]).lower() if mode_row else "unknown"
    if mode != "wal":
        raise RuntimeError(f"无法启用 WAL（当前 journal_mode={mode}）")


def init_db() -> None:
    """建库/升级 + 结构自检 + 断言 WAL；失败抛 ``RuntimeError``（lifespan 负责退出）。"""
    global _write_conn

    settings.ensure_dirs()
    conn = _open(settings.db_file, shared=True)
    try:
        _assert_not_legacy_or_downgrade(conn)

        schema_sql = SCHEMA_PATH.read_text(encoding="utf-8")
        conn.executescript(schema_sql)  # 全语句幂等（CREATE IF NOT EXISTS / INSERT OR IGNORE）
        _ensure_plane_columns(conn)     # v2 纯加列：老库幂等补列（新库 schema.sql 已建好）
        _apply_migrations(conn)
        _ensure_meta_seed(conn)
        _verify_or_die(conn)
        _write_conn = conn
    except BaseException:
        conn.close()
        raise
    logger.info(
        "sqlite ready: journal_mode=wal schema_version=v%s path=%s",
        LATEST_SCHEMA_VERSION,
        settings.db_file,
    )


def close_db() -> None:
    """关闭写连接（顺手 checkpoint 收尾 WAL；可重复调用）。"""
    global _write_conn
    with _write_conn_thread_lock:
        conn = _write_conn
        _write_conn = None
        if conn is not None:
            try:
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            except sqlite3.Error:  # pragma: no cover - 只读介质/已有读者时忽略
                pass
            finally:
                conn.close()
            logger.info("sqlite closed")


# ---------------------------------------------------------------------------
# 读写执行器（路由层唯一入口；业务函数全部同步、第一个参数是 conn）
# ---------------------------------------------------------------------------
def _execute_write(fn: Callable[..., T], args: tuple[Any, ...], kwargs: dict[str, Any]) -> T:
    conn = get_write_conn()
    with _write_conn_thread_lock:
        if conn.in_transaction:  # pragma: no cover - 说明上一笔事务泄漏
            raise RuntimeError("写事务泄漏：连接上仍有未结束的事务")
        conn.execute("BEGIN IMMEDIATE")
        try:
            result = fn(conn, *args, **kwargs)
            conn.execute("COMMIT")
            return result
        except BaseException:
            try:
                conn.execute("ROLLBACK")
            except sqlite3.Error:  # pragma: no cover - 事务可能已被 SQLite 自动回滚
                pass
            raise


async def run_write(fn: Callable[..., T], /, *args: Any, **kwargs: Any) -> T:
    """串行执行一个写事务：``WRITE_LOCK`` → 线程池 → ``BEGIN IMMEDIATE``/COMMIT/ROLLBACK。

    用法::

        plane, created = await db.run_write(
            repository.upsert_plane, id=pid, client_id=pid, ...
        )
    """
    async with WRITE_LOCK:
        return await run_in_threadpool(_execute_write, fn, args, kwargs)


def _execute_read(fn: Callable[..., T], args: tuple[Any, ...], kwargs: dict[str, Any]) -> T:
    conn = _open(settings.db_file, shared=False)
    try:
        return fn(conn, *args, **kwargs)
    finally:
        conn.close()


async def run_read(fn: Callable[..., T], /, *args: Any, **kwargs: Any) -> T:
    """只读执行器：短连接、不加锁（WAL 允许读写并发，CONTRACT §C.7.1）。"""
    return await run_in_threadpool(_execute_read, fn, args, kwargs)


# ---------------------------------------------------------------------------
# 探针（/api/health 与测试）
# ---------------------------------------------------------------------------
def ping_sync(conn: sqlite3.Connection) -> str:
    conn.execute("SELECT 1").fetchone()
    row = conn.execute("PRAGMA journal_mode").fetchone()
    return str(row[0]).lower() if row else "unknown"


def ping() -> str:
    """打开一次短连接并返回 ``journal_mode``；打不开直接抛异常（health 映射 503）。"""
    conn = _open(settings.db_file, shared=False)
    try:
        return ping_sync(conn)
    finally:
        conn.close()


def schema_version(conn: sqlite3.Connection | None = None) -> int:
    """读 ``meta.schema_version``（供 health/诊断；不在事务内）。"""
    if conn is not None:
        return _read_schema_version(conn)
    short = _open(settings.db_file, shared=False)
    try:
        return _read_schema_version(short)
    finally:
        short.close()


__all__ = [
    "LATEST_SCHEMA_VERSION",
    "MIGRATIONS",
    "PLANES_V2_COLUMNS",
    "REQUIRED_PLANE_COLUMNS",
    "SCHEMA_PATH",
    "SCHEMA_VERSION",
    "WRITE_LOCK",
    "clamp_iso",
    "close_db",
    "get_db",
    "get_write_conn",
    "init_db",
    "is_initialized",
    "isoformat",
    "now_iso",
    "parse_iso",
    "ping",
    "ping_sync",
    "run_read",
    "run_write",
    "schema_version",
    "transaction",
    "utcnow",
]
