#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""T03 数据层自检脚本（临库，零污染 server/data/）。

运行（必须用 venv）：
    cd server
    .venv\\Scripts\\python.exe scripts\\check_data_layer.py

覆盖任务书要求的 8 项 + 额外契约自检：
  [1] 建库成功 / 五表 / 9 索引 / 3 触发器 / PRAGMA journal_mode=wal
  [2] 建 profile + plane，list 返回 1
  [3] 同 client_id 再 create → 同一条、count 仍 1（幂等）；并发 8 次仍只 1 行
  [4] patch_cas 旧 version → 409 STALE_VERSION；新 version → 成功且 version+1；并发 CAS 只 1 成功
  [5] soft_delete 后 list 不含；get(include_deleted=True) 仍能读到 deleted_at；重复删幂等
  [6] restore 后 list 含；重复 restore 幂等
  [7] 跨 profile 查询不串数据
  [8] （附加）素材/事件幂等/触发器级联/游标分页/quota/旧骨架库拒绝/未污染 data 目录
全部通过 → 退出码 0；否则退出码 1。
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import traceback
import uuid
from pathlib import Path

# Windows 控制台兜底：中文/emoji 输出不因代码页崩溃
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
except Exception:  # pragma: no cover
    pass

SERVER_DIR = Path(__file__).resolve().parents[1]

# 关键：在 import app.* 之前指定临时库，绝不碰 server/data/
TMP_ROOT = Path(tempfile.mkdtemp(prefix="sketch_flight_data_check_"))
os.environ["SKETCH_DATA_DIR"] = str(TMP_ROOT)
os.environ["SKETCH_DB_PATH"] = str(TMP_ROOT / "check.db")
os.environ["SKETCH_MEDIA_DIR"] = str(TMP_ROOT / "media")
os.environ["SKETCH_WEB_DIST"] = str(TMP_ROOT / "no_dist")
os.environ["SKETCH_ENV"] = "development"
sys.path.insert(0, str(SERVER_DIR))

from app import db, models, repository  # noqa: E402
from app.config import settings  # noqa: E402
from app.errors import DomainError  # noqa: E402

PASSED = 0
FAILED = 0


def check(label: str, condition: object, detail: str = "") -> bool:
    global PASSED, FAILED
    ok = bool(condition)
    if ok:
        PASSED += 1
    else:
        FAILED += 1
    suffix = f" :: {detail}" if detail else ""
    print(f"[{'PASS' if ok else 'FAIL'}] {label}{suffix}", flush=True)
    return ok


def show(label: str, value: object) -> None:
    print(f"        {label} = {value!r}", flush=True)


def uid() -> str:
    return str(uuid.uuid4())


async def expect_error(label: str, factory, expected_code: str) -> bool:
    """断言协程工厂抛出指定业务错误码。"""
    try:
        await factory()
    except DomainError as exc:
        return check(label, exc.code == expected_code, f"实际 code={exc.code} 期望={expected_code}")
    except Exception as exc:  # noqa: BLE001
        return check(label, False, f"抛出意外异常 {type(exc).__name__}: {exc}")
    return check(label, False, f"没有抛错，期望 {expected_code}")


async def case_listing(profile_id: str, **overrides):
    kwargs = dict(profile_id=profile_id, include_deleted=False, limit=30, cursor=None)
    kwargs.update(overrides)
    return await db.run_read(repository.list_planes_page, **kwargs)


# ===========================================================================
# 各段自检
# ===========================================================================
async def section_1_schema() -> None:
    print("\n=== [1] 建库 / 五表 / PRAGMA ===", flush=True)
    db.init_db()
    conn = db.get_write_conn()
    tables = sorted(str(r["name"]) for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table'"))
    indexes = sorted(str(r["name"]) for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'"))
    triggers = sorted(str(r["name"]) for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE type = 'trigger'"))
    journal_mode = str(conn.execute("PRAGMA journal_mode").fetchone()[0]).lower()
    foreign_keys = int(conn.execute("PRAGMA foreign_keys").fetchone()[0])
    busy_timeout = int(conn.execute("PRAGMA busy_timeout").fetchone()[0])
    cache_size = int(conn.execute("PRAGMA cache_size").fetchone()[0])
    synchronous = int(conn.execute("PRAGMA synchronous").fetchone()[0])
    temp_store = int(conn.execute("PRAGMA temp_store").fetchone()[0])
    version_row = conn.execute(
        "SELECT value FROM meta WHERE key = 'schema_version'").fetchone()
    migrations_row = conn.execute(
        "SELECT value FROM meta WHERE key = 'migrations'").fetchone()

    print(".tables  ->", tables, flush=True)
    show("indexes", indexes)
    show("triggers", triggers)
    show("PRAGMA journal_mode", journal_mode)
    show("PRAGMA foreign_keys", foreign_keys)
    show("PRAGMA busy_timeout", busy_timeout)
    show("PRAGMA cache_size", cache_size)
    show("PRAGMA synchronous(=1 NORMAL)", synchronous)
    show("PRAGMA temp_store(=2 MEMORY)", temp_store)
    show("meta.schema_version", version_row["value"] if version_row else None)
    show("meta.migrations", migrations_row["value"] if migrations_row else None)

    check("建库成功且五表齐全", tables == ["events", "meta", "plane_assets", "planes", "profiles"],
          str(tables))
    check("9 个显式索引齐全", len(indexes) == 9, str(len(indexes)))
    check("3 个触发器齐全", len(triggers) == 3, str(len(triggers)))
    check("PRAGMA journal_mode = wal", journal_mode == "wal", journal_mode)
    check("PRAGMA foreign_keys = 1", foreign_keys == 1, str(foreign_keys))
    check("PRAGMA busy_timeout = 5000", busy_timeout == 5000, str(busy_timeout))
    check("schema_version = 1", bool(version_row and version_row["value"] == "1"),
          version_row["value"] if version_row else "None")
    check("migrations 台账已初始化",
          bool(migrations_row) and json.loads(migrations_row["value"]) == [],
          migrations_row["value"] if migrations_row else "None")
    db_file = Path(str(settings.db_file))
    check("临时库不在 server/data/ 下",
          SERVER_DIR / "data" not in db_file.parents and db_file.parent == TMP_ROOT,
          str(db_file))


async def section_2_create_and_list() -> tuple[str, str]:
    print("\n=== [2] 建 profile + plane，list 返回 1 ===", flush=True)
    profile_id, plane_id = uid(), uid()
    now = db.now_iso()
    profile = await db.run_write(
        repository.insert_profile,
        id=profile_id, name="小满", color="#38BDF8", avatar="🐳", sort=0, now=now,
    )
    show("profile", {k: profile[k] for k in ("id", "name", "color", "avatar", "sort", "version")})
    plane, created = await db.run_write(
        repository.upsert_plane,
        id=plane_id, client_id=plane_id, profile_id=profile_id,
        name="彩虹闪电号", trail_color="#38BDF8", sound_kind="jet", active=1,
        created_at=now, updated_at=now, now=now,
    )
    show("plane", {k: plane[k] for k in ("id", "client_id", "name", "sound_kind", "active", "version")})
    items, next_cursor, total = await case_listing(profile_id)
    show("list(profile_id).total", total)
    show("list(profile_id).items", [(i["id"][:8], i["name"]) for i in items])

    check("profile 创建成功（version=1, color 小写）",
          profile["version"] == 1 and profile["color"] == "#38bdf8")
    check("plane 创建成功 created=true", created is True and plane["id"] == plane_id)
    check("list 返回 1 条", total == 1 and len(items) == 1 and items[0]["id"] == plane_id)
    check("list total 与 items 一致", total == len(items), f"total={total} len={len(items)}")
    check("next_cursor 为 None（未满页）", next_cursor is None, str(next_cursor))
    return profile_id, plane_id


async def section_3_idempotency(profile_id: str, plane_id: str) -> None:
    print("\n=== [3] 同 client_id 幂等 upsert ===", flush=True)
    now = db.now_iso()
    again, created_again = await db.run_write(
        repository.upsert_plane,
        id=plane_id, client_id=plane_id, profile_id=profile_id,
        name="不应覆盖的名字", trail_color="#FFFFFF", sound_kind="prop", active=0,
        created_at=now, updated_at=now, now=now,
    )
    show("second upsert created", created_again)
    show("second upsert name", again["name"])
    items, _, total = await case_listing(profile_id)
    check("同 client_id 再 create → created=false", created_again is False)
    check("返回同一条（同 id）", again["id"] == plane_id)
    check("count 仍 1（未新增行）", total == 1, f"total={total}")
    check("幂等命中不修改已有行（B-06）",
          again["name"] == "彩虹闪电号" and again["trail_color"] == "#38bdf8",
          f"name={again['name']} trail={again['trail_color']}")

    # 并发 8 次同 client_id（新飞机）→ 只允许 1 个 created=true
    race_id = uid()
    results = await asyncio.gather(*[
        db.run_write(
            repository.upsert_plane,
            id=race_id, client_id=race_id, profile_id=profile_id,
            name="并发号", trail_color="#111111", sound_kind="jet", active=1,
            created_at=now, updated_at=now, now=now,
        )
        for _ in range(8)
    ])
    created_count = sum(1 for _, created in results if created)
    _, _, total_after = await case_listing(profile_id)
    show("并发 8 次 created=true 次数", created_count)
    show("并发后 total", total_after)
    check("并发同 client_id 只插入 1 行", created_count == 1 and total_after == 2,
          f"created={created_count} total={total_after}")


async def section_4_cas(profile_id: str, plane_id: str) -> None:
    print("\n=== [4] patch_cas 乐观锁 ===", flush=True)
    now = db.now_iso()
    ok = await expect_error(
        "旧 version → STALE_VERSION",
        lambda: db.run_write(
            repository.patch_plane, plane_id,
            patch={"name": "旧版本改"}, expected_version=999, now=now,
        ),
        "STALE_VERSION",
    )
    patched = await db.run_write(
        repository.patch_plane, plane_id,
        patch={"name": "新名字", "trail_color": "#FDE68A"}, expected_version=1, now=now,
    )
    show("patched", {k: patched[k] for k in ("name", "trail_color", "version", "updated_at")})
    check("新 version → 成功且 version+1",
          ok and patched["version"] == 2 and patched["name"] == "新名字",
          f"version={patched['version']}")

    # 并发 CAS：同一 expected_version 只允许 1 个成功
    race_id = uid()
    await db.run_write(
        repository.upsert_plane,
        id=race_id, client_id=race_id, profile_id=profile_id,
        name="CAS 并发号", trail_color="#222222", sound_kind="jet", active=1,
        created_at=now, updated_at=now, now=now,
    )
    results = await asyncio.gather(*[
        db.run_write(
            repository.patch_plane, race_id,
            patch={"name": f"并发改名-{i}"}, expected_version=1, now=now,
        )
        for i in range(6)
    ], return_exceptions=True)
    success = sum(1 for r in results if isinstance(r, dict))
    stale = sum(1 for r in results if isinstance(r, DomainError) and r.code == "STALE_VERSION")
    show("并发 CAS success / STALE_VERSION", (success, stale))
    check("并发 CAS 只 1 成功、其余 STALE_VERSION", success == 1 and stale == 5,
          f"success={success} stale={stale}")


async def section_5_soft_delete(profile_id: str, plane_id: str) -> None:
    print("\n=== [5] soft_delete 后 list 不含、get 仍可读到 deleted_at ===", flush=True)
    now = db.now_iso()
    deleted = await db.run_write(repository.soft_delete_plane, plane_id, now=now)
    items, _, total = await case_listing(profile_id)
    tomb = await db.run_read(repository.get_plane, plane_id, include_deleted=True)
    alive_default = await db.run_read(repository.get_plane, plane_id, include_deleted=False)
    again = await db.run_write(repository.soft_delete_plane, plane_id, now=db.now_iso())
    show("soft_delete 返回", deleted)
    show("list total after delete", total)
    show("tombstone", {k: tomb[k] for k in ("id", "version", "deleted_at")} if tomb else None)
    check("soft_delete 返回 True", deleted is True)
    check("软删后 list 不含该飞机",
          total == 2 and plane_id not in {i["id"] for i in items}, f"total={total}")
    check("get(include_deleted=True) 仍能读到且 deleted_at 非空",
          tomb is not None and tomb["deleted_at"] is not None,
          tomb["deleted_at"] if tomb else "None")
    check("get(include_deleted=False) 返回 None", alive_default is None)
    check("软删 version+1", bool(tomb) and tomb["version"] == 3, tomb["version"] if tomb else None)
    check("重复删除幂等（返回 False，不再 +version）", again is False)


async def section_6_restore(profile_id: str, plane_id: str) -> None:
    print("\n=== [6] restore 后 list 含 ===", flush=True)
    restored = await db.run_write(repository.restore_plane, plane_id, now=db.now_iso())
    items, _, total = await case_listing(profile_id)
    again = await db.run_write(repository.restore_plane, plane_id, now=db.now_iso())
    show("restored", {k: restored[k] for k in ("id", "version", "deleted_at")})
    check("restore 后 deleted_at 清空", restored["deleted_at"] is None)
    check("restore 后 list 含该飞机",
          total == 3 and plane_id in {i["id"] for i in items}, f"total={total}")
    check("restore version+1", restored["version"] == 4, restored["version"])
    check("重复 restore 幂等（version 不变）", again["version"] == restored["version"],
          f"{again['version']} vs {restored['version']}")


async def section_7_cross_profile(profile_a: str, plane_a: str) -> str:
    print("\n=== [7] 跨 profile 查询不串数据 ===", flush=True)
    profile_b, plane_b = uid(), uid()
    now = db.now_iso()
    await db.run_write(
        repository.insert_profile,
        id=profile_b, name="小二", color="#f472b6", avatar="🚀", sort=1, now=now,
    )
    await db.run_write(
        repository.upsert_plane,
        id=plane_b, client_id=plane_b, profile_id=profile_b,
        name="小二的飞机", trail_color="#f472b6", sound_kind="prop", active=1,
        created_at=now, updated_at=now, now=now,
    )
    items_a, _, total_a = await case_listing(profile_a)
    items_b, _, total_b = await case_listing(profile_b)
    ids_a = {i["id"] for i in items_a}
    ids_b = {i["id"] for i in items_b}
    show("profile A planes", sorted(i[:8] for i in ids_a))
    show("profile B planes", sorted(i[:8] for i in ids_b))
    check("A 只看到自己的飞机", plane_a in ids_a and plane_b not in ids_a,
          f"ids_a={len(ids_a)}")
    check("B 只看到自己的飞机", plane_b in ids_b and plane_a not in ids_b,
          f"ids_b={len(ids_b)}")
    check("A/B total 各自正确", total_a == 3 and total_b == 1,
          f"A={total_a} B={total_b}")
    check("A 的飞机 profile_id 全部 = A",
          all(i["profile_id"] == profile_a for i in items_a))
    return profile_b


async def section_8_extras(profile_a: str, plane_a: str, profile_b: str) -> None:
    print("\n=== [8] 附加：素材 / 事件 / 触发器 / 分页 / quota / 旧骨架库 ===", flush=True)

    # --- 素材插入 + url + 唯一 kind ---
    sha = hashlib.sha256(b"fake-png-bytes").hexdigest()
    asset_path = f"{profile_a}/2026-12/{plane_a}/sprite-{sha[:8]}.png"
    asset = await db.run_write(
        repository.insert_asset,
        id=uid(), plane_id=plane_a, kind="sprite", path=asset_path,
        bytes_=1234, sha256=sha, mime="image/png", now=db.now_iso(),
    )
    assets = await db.run_read(repository.list_assets, plane_a)
    by_kind = await db.run_read(repository.get_asset, plane_a, "sprite")
    show("asset.url", asset["url"])
    show("assets count", len(assets))
    check("素材插入返回 url（/media/ 前缀）",
          asset["url"] == "/media/" + asset_path, asset["url"])
    check("get_asset_by_kind 命中", by_kind is not None and by_kind["sha256"] == sha)
    await expect_error(
        "同飞机同 kind 第二次插入 → ASSET_KIND_EXISTS",
        lambda: db.run_write(
            repository.insert_asset,
            id=uid(), plane_id=plane_a, kind="sprite",
            path=f"{profile_a}/2026-12/{plane_a}/sprite-{sha[:7]}f.png",
            bytes_=1, sha256="0" * 64, mime="image/png", now=db.now_iso(),
        ),
        "ASSET_KIND_EXISTS",
    )

    # --- 触发器：飞机软删 → 素材级联软删；恢复 → 素材恢复 ---
    await db.run_write(repository.soft_delete_plane, plane_a, now=db.now_iso())
    assets_after_delete = await db.run_read(repository.list_assets, plane_a)
    tomb_assets = await db.run_read(repository.list_assets, plane_a, include_deleted=True)
    show("assets alive / total after plane soft-delete",
         (len(assets_after_delete), len(tomb_assets)))
    check("飞机软删 → 素材级联软删（B-08 触发器）",
          len(assets_after_delete) == 0 and len(tomb_assets) == 1)
    await expect_error(
        "已删飞机挂新素材 → PLANE_DELETED",
        lambda: db.run_write(
            repository.insert_asset,
            id=uid(), plane_id=plane_a, kind="original",
            path=f"{profile_a}/2026-12/{plane_a}/original-{sha[:8]}.png",
            bytes_=10, sha256=sha, mime="image/png", now=db.now_iso(),
        ),
        "PLANE_DELETED",
    )
    await db.run_write(repository.restore_plane, plane_a, now=db.now_iso())
    assets_after_restore = await db.run_read(repository.list_assets, plane_a)
    check("飞机恢复 → 素材一并恢复", len(assets_after_restore) == 1,
          f"count={len(assets_after_restore)}")

    # --- 事件幂等 + broadcast_count ---
    event_id = uid()
    now = db.now_iso()
    first = await db.run_write(
        repository.insert_event,
        id=uid(), event_id=event_id, type_="launch", profile_id=profile_a,
        plane_id=plane_a, payload_json=json.dumps({"type": "launch", "theme": "day"}),
        source_client_id=uid(), now=now,
    )
    second = await db.run_write(
        repository.insert_event,
        id=uid(), event_id=event_id, type_="launch", profile_id=profile_a,
        plane_id=plane_a, payload_json=json.dumps({"type": "launch", "theme": "day"}),
        source_client_id=uid(), now=now,
    )
    await db.run_write(repository.mark_broadcast, event_id, 3)
    event_row = await db.run_read(repository.get_event, event_id)
    show("insert_event first/second", (first, second))
    show("events.broadcast_count", event_row["broadcast_count"] if event_row else None)
    check("事件首次插入 True、重复 False（B-06 幂等）", first is True and second is False)
    check("mark_broadcast 回写生效", event_row is not None and event_row["broadcast_count"] == 3)

    # --- 游标分页（B 档案补到 3 架）---
    now = db.now_iso()
    for i in range(2):
        pid = uid()
        await db.run_write(
            repository.upsert_plane,
            id=pid, client_id=pid, profile_id=profile_b,
            name=f"分页号{i}", trail_color="#333333", sound_kind="jet", active=1,
            created_at=now, updated_at=now, now=now,
        )
    page1, cursor1, total_b = await case_listing(profile_b, limit=2)
    page2, cursor2, _ = await case_listing(profile_b, limit=2, cursor=cursor1)
    page3: list = []
    cursor3 = None
    if cursor2:
        page3, cursor3, _ = await case_listing(profile_b, limit=2, cursor=cursor2)
    seen = [i["id"] for i in page1] + [i["id"] for i in page2] + [i["id"] for i in page3]
    show("pagination total", total_b)
    show("page sizes", (len(page1), len(page2), len(page3)))
    show("cursors", (cursor1, cursor2, cursor3))
    check("游标分页总条数正确", total_b == 3)
    check("第一页 cursor 非空且第二页继续", cursor1 is not None and len(page2) >= 1)
    check("分页无重复/无丢行", len(seen) == 3 and len(set(seen)) == 3, str(len(set(seen))))
    await expect_error(
        "非法 cursor → INVALID_REQUEST",
        lambda: db.run_read(
            repository.list_planes_page, profile_id=profile_b,
            include_deleted=False, limit=30, cursor="@@not-a-cursor@@",
        ),
        "INVALID_REQUEST",
    )

    # --- 配额（临时把上限改成 2 验证边界）---
    profile_c = uid()
    await db.run_write(
        repository.insert_profile,
        id=profile_c, name="配额号", color="#22c55e", sort=2, now=db.now_iso(),
    )
    old_quota = repository.PLANE_QUOTA
    repository.PLANE_QUOTA = 2
    try:
        for i in range(2):
            pid = uid()
            await db.run_write(
                repository.upsert_plane,
                id=pid, client_id=pid, profile_id=profile_c,
                name=f"配额机{i}", trail_color="#444444", sound_kind="jet", active=1,
                created_at=db.now_iso(), updated_at=db.now_iso(), now=db.now_iso(),
            )
        over_id = uid()
        await expect_error(
            "存活数达上限 → QUOTA_PLANES",
            lambda: db.run_write(
                repository.upsert_plane,
                id=over_id, client_id=over_id, profile_id=profile_c,
                name="超额机", trail_color="#555555", sound_kind="jet", active=1,
                created_at=db.now_iso(), updated_at=db.now_iso(), now=db.now_iso(),
            ),
            "QUOTA_PLANES",
        )
        count_c = await db.run_read(repository.count_alive_planes, profile_c)
        check("count_alive_planes 只计未删（=2）", count_c == 2, str(count_c))
    finally:
        repository.PLANE_QUOTA = old_quota

    # --- 旧骨架库拒绝（H-08：不静默半新半旧）---
    legacy_dir = Path(tempfile.mkdtemp(prefix="sketch_flight_legacy_"))
    legacy_db = legacy_dir / "legacy.db"
    import sqlite3
    legacy = sqlite3.connect(str(legacy_db))
    legacy.execute("CREATE TABLE planes (id TEXT PRIMARY KEY, profile_id TEXT, name TEXT)")
    legacy.commit()
    legacy.close()
    env = dict(os.environ)
    env["SKETCH_DATA_DIR"] = str(legacy_dir)
    env["SKETCH_DB_PATH"] = str(legacy_db)
    env["PYTHONIOENCODING"] = "utf-8"
    proc = subprocess.run(
        [sys.executable, "-c", "import sys; sys.path.insert(0, r'%s'); from app import db; db.init_db()" % SERVER_DIR],
        cwd=str(SERVER_DIR), env=env, capture_output=True, text=True,
        encoding="utf-8", errors="replace", timeout=120,
    )
    show("legacy init_db returncode", proc.returncode)
    show("legacy init_db stderr tail", (proc.stderr or "").strip().splitlines()[-1] if proc.stderr else "")
    check("旧骨架库被显式拒绝（退出码非 0）", proc.returncode != 0 and "旧骨架库" in (proc.stderr or ""))
    shutil.rmtree(legacy_dir, ignore_errors=True)


async def main() -> int:
    print("=" * 82)
    print("T03 数据层自检 | 临时数据目录:", TMP_ROOT)
    print("python:", sys.version.split()[0], "| sqlite:", __import__("sqlite3").sqlite_version)
    print("db_path:", settings.db_file)
    print("=" * 82, flush=True)
    try:
        await section_1_schema()
        profile_a, plane_a = await section_2_create_and_list()
        await section_3_idempotency(profile_a, plane_a)
        await section_4_cas(profile_a, plane_a)
        await section_5_soft_delete(profile_a, plane_a)
        await section_6_restore(profile_a, plane_a)
        profile_b = await section_7_cross_profile(profile_a, plane_a)
        await section_8_extras(profile_a, plane_a, profile_b)
    except Exception:  # noqa: BLE001
        traceback.print_exc()
        print("\n[FATAL] 自检脚本异常中止")
        return 1

    print("\n" + "=" * 82)
    print(f"自检结果: PASS={PASSED} FAIL={FAILED} TOTAL={PASSED + FAILED}")
    if FAILED == 0:
        print("ALL CHECKS PASSED ✔  （退出码 0）")
        print("=" * 82, flush=True)
        return 0
    print("存在失败项 ✘（退出码 1）")
    print("=" * 82, flush=True)
    return 1


if __name__ == "__main__":
    exit_code = 1
    try:
        exit_code = asyncio.run(main())
    finally:
        db.close_db()
        shutil.rmtree(TMP_ROOT, ignore_errors=True)
        try:
            shutil.rmtree(settings.media_root, ignore_errors=True)
        except Exception:  # pragma: no cover
            pass
    sys.exit(exit_code)
