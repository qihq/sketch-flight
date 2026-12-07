"""v2 增量字段测试：``flight_style`` / ``contrail_color``（Step 3.1）。

覆盖（对应任务验收点）：
* 新库：schema.sql 建出的 ``planes`` 两列带正确 ``NOT NULL`` / ``DEFAULT``，
  创建时不传字段落默认值 ``'jet'`` / ``''``；
* 老库迁移：手工建 v1 旧表（无两列）→ ``db.init_db()`` 用 PRAGMA 存在性检查幂等补列，
  旧行数据零改写、再启动一次仍幂等（不重复 ALTER）；
* 创建 / 读取 / 更新回合：字段随 REST 下发、PATCH 可更新并统一小写、
  ``contrail_color=''`` 可显式清空、``updated_at`` 参与 LWW；
* 校验：非法 ``contrail_color`` / ``flight_style`` → 400 INVALID_REQUEST；
* WS 广播（v2 联机闭环）：``launch`` / ``plane_restore`` 广播前由服务端用 DB 权威
  数据补全 ``payload.plane``（含 ``sprite_url`` / ``audio_url``）；无 DB 行 / 已删飞机
  原样透传；``events.payload_json`` 落库仍是客户端原文（审计不变）；重复事件幂等。
"""

from __future__ import annotations

import json
import sqlite3
import uuid
from pathlib import Path
from typing import Any

import pytest

from app import db
from app.config import settings
from app.ws import launch_plane_payload
from conftest import (
    assert_error_envelope,
    count_rows,
    fetch_one,
    make_plane_body,
    open_sky,
    png_bytes,
    recv_until,
    subscribe_sky,
    upload_asset,
)

# ---------------------------------------------------------------------------
# 老 v1 库（无 v2 两列）的建库脚本：只包含旧 DDL 中本测试需要的表/行，
# 其余表/索引/触发器由 ``init_db()`` 里的 schema.sql 幂等建出。
# ---------------------------------------------------------------------------
LEGACY_PROFILE_ID = "11111111-1111-4111-8111-111111111111"
LEGACY_PLANE_ID = "22222222-2222-4222-8222-222222222222"
LEGACY_NOW = "2026-12-01T08:00:00.000Z"

_LEGACY_V1_DDL = f"""
CREATE TABLE profiles (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  color       TEXT NOT NULL,
  avatar      TEXT NOT NULL DEFAULT '🙂',
  sort        INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  deleted_at  TEXT DEFAULT NULL,
  version     INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE planes (
  id          TEXT PRIMARY KEY,
  client_id   TEXT NOT NULL UNIQUE,
  profile_id  TEXT NOT NULL REFERENCES profiles(id) ON DELETE RESTRICT,
  name        TEXT NOT NULL,
  trail_color TEXT NOT NULL,
  sound_kind  TEXT NOT NULL DEFAULT 'jet',
  active      INTEGER NOT NULL DEFAULT 1,
  is_sample   INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  deleted_at  TEXT DEFAULT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  CONSTRAINT ck_planes_client_id_eq_id CHECK (client_id = id)
);
CREATE TABLE meta (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO profiles
  (id, name, color, avatar, sort, created_at, updated_at, deleted_at, version)
VALUES
  ('{LEGACY_PROFILE_ID}', '小满', '#38bdf8', '🐳', 0,
   '{LEGACY_NOW}', '{LEGACY_NOW}', NULL, 1);
INSERT INTO planes
  (id, client_id, profile_id, name, trail_color, sound_kind,
   active, is_sample, created_at, updated_at, deleted_at, version)
VALUES
  ('{LEGACY_PLANE_ID}', '{LEGACY_PLANE_ID}', '{LEGACY_PROFILE_ID}', '旧号机',
   '#ef4444', 'jet', 1, 0, '{LEGACY_NOW}', '{LEGACY_NOW}', NULL, 1);
INSERT INTO meta (key, value, updated_at) VALUES ('schema_version', '1', '{LEGACY_NOW}');
INSERT INTO meta (key, value, updated_at) VALUES ('migrations', '[]', '{LEGACY_NOW}');
"""


def _create_legacy_v1_db(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path))
    try:
        conn.executescript(_LEGACY_V1_DDL)
        conn.commit()
    finally:
        conn.close()


def _plane_column_info(conn: sqlite3.Connection) -> dict[str, sqlite3.Row]:
    return {str(row["name"]): row for row in conn.execute("PRAGMA table_info(planes)")}


# ---------------------------------------------------------------------------
# 新库：列定义 + 默认值
# ---------------------------------------------------------------------------
def test_new_database_plane_columns_have_v2_defaults(client, make_profile):
    conn = db.get_write_conn()
    info = _plane_column_info(conn)
    assert "flight_style" in info and "contrail_color" in info
    assert info["flight_style"]["notnull"] == 1
    assert info["flight_style"]["dflt_value"] == "'jet'"
    assert info["contrail_color"]["notnull"] == 1
    assert info["contrail_color"]["dflt_value"] == "''"

    profile = make_profile()
    response = client.post("/api/planes", json=make_plane_body(profile["id"]))
    assert response.status_code == 201, response.text
    plane = response.json()["plane"]
    assert plane["flight_style"] == "jet"
    assert plane["contrail_color"] == ""

    row = conn.execute(
        "SELECT flight_style, contrail_color FROM planes WHERE id = ?", (plane["id"],)
    ).fetchone()
    assert dict(row) == {"flight_style": "jet", "contrail_color": ""}


# ---------------------------------------------------------------------------
# 老库（v1 schema）迁移：幂等补列 + 旧数据零改写
# ---------------------------------------------------------------------------
def test_legacy_v1_database_gets_v2_columns_idempotently(tmp_path, monkeypatch):
    legacy_db = tmp_path / "legacy" / "sketch_flight.db"
    _create_legacy_v1_db(legacy_db)

    db.close_db()  # 关掉当前测试库，把 db 模块切到老库
    monkeypatch.setattr(settings, "data_dir", legacy_db.parent)
    monkeypatch.setattr(settings, "media_dir", legacy_db.parent / "media")
    monkeypatch.setattr(settings, "db_path", legacy_db)
    monkeypatch.setattr(settings, "tmp_dir", legacy_db.parent / "tmp")
    settings.ensure_dirs()

    db.init_db()  # 老库启动迁移入口

    conn = db.get_write_conn()
    info = _plane_column_info(conn)
    assert {"flight_style", "contrail_color"} <= set(info)
    assert info["flight_style"]["notnull"] == 1 and info["flight_style"]["dflt_value"] == "'jet'"
    assert info["contrail_color"]["notnull"] == 1 and info["contrail_color"]["dflt_value"] == "''"
    # 纯加列不改变 schema_version（MIGRATIONS 链仍为 M0 = v1）
    assert db.schema_version(conn) == 1

    row = conn.execute(
        "SELECT id, name, trail_color, flight_style, contrail_color, version "
        "FROM planes WHERE id = ?",
        (LEGACY_PLANE_ID,),
    ).fetchone()
    assert dict(row) == {
        "id": LEGACY_PLANE_ID,
        "name": "旧号机",
        "trail_color": "#ef4444",
        "flight_style": "jet",       # 既有行由 DEFAULT 回填
        "contrail_color": "",
        "version": 1,                # 旧数据零改写
    }
    # 旧库只补列，不重建：profiles 旧行也原样还在
    profile_row = conn.execute(
        "SELECT name FROM profiles WHERE id = ?", (LEGACY_PROFILE_ID,)
    ).fetchone()
    assert dict(profile_row) == {"name": "小满"}

    # 幂等：第二次启动初始化不报错、不重复 ALTER、数据不变
    db.close_db()
    db.init_db()
    conn = db.get_write_conn()
    assert {"flight_style", "contrail_color"} <= set(_plane_column_info(conn))
    again = conn.execute(
        "SELECT flight_style, contrail_color FROM planes WHERE id = ?", (LEGACY_PLANE_ID,)
    ).fetchone()
    assert dict(again) == {"flight_style": "jet", "contrail_color": ""}


def test_ensure_plane_columns_partial_and_idempotent():
    """直接测补列原语：全缺 → 补两列；再跑 → no-op；只缺一列 → 只补那一列。"""
    conn = sqlite3.connect(":memory:", isolation_level=None)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("CREATE TABLE planes (id TEXT PRIMARY KEY)")
        assert db._ensure_plane_columns(conn) == ["flight_style", "contrail_color"]
        assert db._ensure_plane_columns(conn) == []
        assert set(_plane_column_info(conn)) == {"id", "flight_style", "contrail_color"}
    finally:
        conn.close()

    conn = sqlite3.connect(":memory:", isolation_level=None)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute(
            "CREATE TABLE planes (id TEXT PRIMARY KEY, "
            "flight_style TEXT NOT NULL DEFAULT 'jet')"
        )
        # 手工补过一列的老库：只补缺的 contrail_color
        assert db._ensure_plane_columns(conn) == ["contrail_color"]
        assert db._ensure_plane_columns(conn) == []
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# 创建 / 读取 / 更新回合
# ---------------------------------------------------------------------------
def test_plane_v2_fields_create_read_patch_roundtrip(client, make_profile):
    profile = make_profile()
    body = make_plane_body(profile["id"], flight_style="rocket", contrail_color="#FF8800")
    created = client.post("/api/planes", json=body)
    assert created.status_code == 201, created.text
    plane = created.json()["plane"]
    assert plane["flight_style"] == "rocket"
    assert plane["contrail_color"] == "#ff8800"  # 入库统一小写（同 trail_color 口径）

    detail = client.get(f"/api/planes/{plane['id']}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["plane"]["flight_style"] == "rocket"
    assert detail.json()["plane"]["contrail_color"] == "#ff8800"

    listed = client.get(f"/api/planes?profile_id={profile['id']}")
    assert listed.status_code == 200, listed.text
    item = listed.json()["items"][0]
    assert item["flight_style"] == "rocket"
    assert item["contrail_color"] == "#ff8800"

    patched = client.patch(
        f"/api/planes/{plane['id']}",
        json={"flight_style": "balloon", "contrail_color": "#00FF00"},
        headers={"If-Match": str(plane["version"])},
    )
    assert patched.status_code == 200, patched.text
    updated = patched.json()["plane"]
    assert updated["flight_style"] == "balloon"
    assert updated["contrail_color"] == "#00ff00"
    assert updated["version"] == plane["version"] + 1

    # 只改一个字段不影响另一个；contrail_color='' 是合法的显式清空
    cleared = client.patch(
        f"/api/planes/{plane['id']}",
        json={"contrail_color": ""},
        headers={"If-Match": str(updated["version"])},
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["plane"]["contrail_color"] == ""
    assert cleared.json()["plane"]["flight_style"] == "balloon"


@pytest.mark.parametrize("style", ["jet", "prop", "rocket", "balloon"])
def test_all_flight_styles_accepted(client, make_profile, style):
    profile = make_profile()
    response = client.post("/api/planes", json=make_plane_body(profile["id"], flight_style=style))
    assert response.status_code == 201, response.text
    assert response.json()["plane"]["flight_style"] == style


def test_plane_v2_patch_participates_in_lww(client, make_profile, make_plane):
    plane = make_plane(make_profile()["id"])

    # 客户端 updated_at 早于服务端 → 409 STALE_VERSION（与既有字段同一 LWW 路径）
    stale = client.patch(
        f"/api/planes/{plane['id']}",
        json={"flight_style": "prop", "updated_at": "2000-01-01T00:00:00.000Z"},
        headers={"If-Match": str(plane["version"])},
    )
    assert_error_envelope(stale, 409, "STALE_VERSION")

    fresh = client.patch(
        f"/api/planes/{plane['id']}",
        json={"flight_style": "prop", "updated_at": db.now_iso()},
        headers={"If-Match": str(plane["version"])},
    )
    assert fresh.status_code == 200, fresh.text
    assert fresh.json()["plane"]["flight_style"] == "prop"


# ---------------------------------------------------------------------------
# 非法值 → 400 INVALID_REQUEST
# ---------------------------------------------------------------------------
@pytest.mark.parametrize(
    "bad_color",
    ["red", "#fff", "#GGGGGG", "38bdf8", " #38bdf8", "#38bdf80", "#38bdf8 "],
)
def test_invalid_contrail_color_on_create_is_400(client, make_profile, bad_color):
    profile = make_profile()
    response = client.post(
        "/api/planes", json=make_plane_body(profile["id"], contrail_color=bad_color)
    )
    assert_error_envelope(response, 400, "INVALID_REQUEST")


def test_invalid_contrail_color_on_patch_is_400(client, make_profile, make_plane):
    plane = make_plane(make_profile()["id"])
    response = client.patch(
        f"/api/planes/{plane['id']}",
        json={"contrail_color": "blue"},
        headers={"If-Match": str(plane["version"])},
    )
    assert_error_envelope(response, 400, "INVALID_REQUEST")
    # 校验失败不推进版本
    assert client.get(f"/api/planes/{plane['id']}").json()["plane"]["version"] == plane["version"]


@pytest.mark.parametrize("bad_style", ["ufo", "rocket-plane", ""])
def test_unknown_flight_style_is_400(client, make_profile, bad_style):
    profile = make_profile()
    response = client.post(
        "/api/planes", json=make_plane_body(profile["id"], flight_style=bad_style)
    )
    assert_error_envelope(response, 400, "INVALID_REQUEST")


# ---------------------------------------------------------------------------
# /ws/sky 广播：launch / plane_restore 的 payload.plane enrichment（v2 联机闭环）
#
# 客户端不知道服务端 media URL → 服务端广播前用 DB 权威数据补全 plane，
# 落库的 events.payload_json 仍是客户端原文（审计语义不变）。
# ---------------------------------------------------------------------------

#: 最小合法 m4a（magic ``ftypM4A``）——与 test_api 的 audio 素材用例同口径
M4A_BYTES = b"\x00\x00\x00\x18ftypM4A " + b"\x00" * 32


def _make_plane_event(
    *,
    event_type: str,
    plane_payload: dict[str, Any] | None,
    plane_id: str | None = None,
    theme: str = "day",
) -> dict[str, Any]:
    """构造 launch / plane_restore 事件请求体（payload.type 与 event.type 一致）。"""
    payload: dict[str, Any] = {"type": event_type}
    if plane_payload is not None:
        payload["plane"] = dict(plane_payload)
    if event_type == "launch":
        payload["theme"] = theme
    event: dict[str, Any] = {
        "event_id": str(uuid.uuid4()),
        "type": event_type,
        "payload": payload,
    }
    if plane_id is not None:
        event["plane_id"] = plane_id
    return event


def _upload_audio(client, plane_id: str):
    return upload_asset(
        client,
        plane_id,
        kind="audio",
        data=M4A_BYTES,
        filename="loop.m4a",
        content_type="audio/mp4",
    )


def _broadcast_plane_event(client, event: dict[str, Any]) -> dict[str, Any]:
    """sender + receiver 双连接：发事件并返回接收端收到的 ``event.payload``。"""
    with open_sky(client) as (ws_a, cid_a), open_sky(client) as (ws_b, cid_b):
        subscribe_sky(ws_a, cid_a)
        subscribe_sky(ws_b, cid_b)
        accepted = client.post("/api/events", json=event, headers={"X-Client-Id": cid_a})
        assert accepted.status_code == 202, accepted.text
        received, _skipped = recv_until(ws_b, "event")
    return received["payload"]


@pytest.mark.parametrize("event_type", ["launch", "plane_restore"])
def test_ws_plane_event_enriched_from_db(client, make_profile, make_plane, event_type):
    profile = make_profile()
    plane = make_plane(
        profile["id"],
        name="权威号",
        trail_color="#123456",
        sound_kind="prop",
        flight_style="rocket",
        contrail_color="#ABCDEF",
    )
    sprite = upload_asset(client, plane["id"], data=png_bytes(b"v2-sprite"))
    assert sprite.status_code == 201, sprite.text
    audio = _upload_audio(client, plane["id"])
    assert audio.status_code == 201, audio.text
    sprite_url = sprite.json()["asset"]["url"]
    audio_url = audio.json()["asset"]["url"]
    assert sprite_url.startswith("/media/")
    assert audio_url.startswith("/media/")

    # 客户端 payload.plane 故意填旧值 / 假值：广播必须被 DB 权威值覆盖
    client_plane = {
        "id": plane["id"],
        "name": "客户端旧名",
        "trail_color": "#000000",
        "sound_kind": "jet",
        "profile_id": str(uuid.uuid4()),
        "flight_style": "jet",
        "contrail_color": "#000000",
        "sprite_url": "/media/stale-sprite.png",
        "client_extra": "keep-me",
    }
    # launch 走顶层 plane_id；plane_restore 走 payload.plane.id 回退路径
    event = _make_plane_event(
        event_type=event_type,
        plane_payload=client_plane,
        plane_id=plane["id"] if event_type == "launch" else None,
        theme="sunset",
    )
    payload = _broadcast_plane_event(client, event)

    assert payload["type"] == event_type
    plane_out = payload["plane"]
    for field in (
        "id",
        "name",
        "trail_color",
        "sound_kind",
        "profile_id",
        "flight_style",
        "contrail_color",
    ):
        assert plane_out[field] == plane[field], field
    assert plane_out["sprite_url"] == sprite_url
    assert plane_out["audio_url"] == audio_url
    assert plane_out["client_extra"] == "keep-me"  # 客户端扩展键保留
    if event_type == "launch":
        assert payload["theme"] == "sunset"  # payload.theme 原样保留

    # 落库审计仍是客户端原文（enrichment 只影响广播帧）
    row = fetch_one("SELECT payload_json FROM events WHERE event_id = ?", (event["event_id"],))
    assert row is not None
    assert json.loads(row["payload_json"]) == event["payload"]


def test_ws_launch_event_without_assets_uses_empty_sprite_url(client, make_profile, make_plane):
    plane = make_plane(make_profile()["id"], name="无素材号")
    event = _make_plane_event(
        event_type="launch",
        plane_payload={"id": plane["id"], "name": "客户端名", "flight_style": "balloon"},
        plane_id=plane["id"],
    )
    plane_out = _broadcast_plane_event(client, event)["plane"]

    assert plane_out["name"] == "无素材号"
    assert plane_out["flight_style"] == "jet"  # DB 默认值覆盖客户端
    assert plane_out["sprite_url"] == ""  # 无 sprite → 空串
    assert "audio_url" not in plane_out  # 无 audio → 省略（对齐可选语义）


def test_ws_plane_event_for_deleted_plane_is_passthrough(client, make_profile, make_plane):
    plane = make_plane(make_profile()["id"], name="将删号")
    assert client.delete(f"/api/planes/{plane['id']}").status_code == 204

    client_plane = {
        "id": plane["id"],
        "name": "客户端自称",
        "trail_color": "#111111",
        "sound_kind": "recorded",
        "flight_style": "prop",
        "contrail_color": "#222222",
    }
    event = _make_plane_event(
        event_type="plane_restore", plane_payload=client_plane, plane_id=plane["id"]
    )
    payload = _broadcast_plane_event(client, event)
    # 墓碑行不参与 enrichment：原样透传，不注入 sprite_url、不用墓碑值覆盖
    assert payload["plane"] == client_plane


@pytest.mark.parametrize("event_type", ["launch", "plane_restore"])
def test_ws_plane_event_without_db_row_is_passthrough(client, event_type):
    inner_plane = {
        "id": str(uuid.uuid4()),
        "name": "无库号",
        "trail_color": "#38bdf8",
        "flight_style": "rocket",
        "contrail_color": "#FF8800",
    }
    event = _make_plane_event(event_type=event_type, plane_payload=inner_plane)
    payload = _broadcast_plane_event(client, event)
    assert payload["type"] == event_type
    # 无 DB 行：客户端 payload 原样透传（不补 sprite_url / audio_url）
    assert payload["plane"] == inner_plane


def test_event_enrichment_keeps_audit_payload_and_duplicate_idempotent(
    client, make_profile, make_plane
):
    plane = make_plane(make_profile()["id"], name="幂等号", flight_style="rocket")
    client_plane = {"id": plane["id"], "name": "客户端旧名"}
    event = _make_plane_event(
        event_type="launch", plane_payload=client_plane, plane_id=plane["id"]
    )

    accepted = client.post("/api/events", json=event)
    assert accepted.status_code == 202, accepted.text
    assert accepted.json() == {"accepted": True}

    duplicate = client.post("/api/events", json=event)
    assert duplicate.status_code == 200, duplicate.text
    assert duplicate.json() == {"duplicate": True}
    assert count_rows("events", "event_id = ?", (event["event_id"],)) == 1

    # 审计原文：落库 payload 不带 enrichment 字段
    row = fetch_one("SELECT payload_json FROM events WHERE event_id = ?", (event["event_id"],))
    assert row is not None
    stored = json.loads(row["payload_json"])
    assert stored == event["payload"]
    assert "sprite_url" not in stored["plane"]


def test_launch_plane_payload_fills_missing_v2_fields():
    filled = launch_plane_payload({"id": "p1", "name": "老事件号"})
    assert filled["flight_style"] == "jet"
    assert filled["contrail_color"] == ""
    assert filled["name"] == "老事件号"

    original = {
        "id": "p2",
        "name": "新事件号",
        "flight_style": "balloon",
        "contrail_color": "#00FF00",
        "extra_key": 1,
    }
    passthrough = launch_plane_payload(original)
    assert passthrough == dict(original)  # 不覆盖已有值、不剔除任何键
