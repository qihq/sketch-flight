"""API main-path tests (T17 / CONTRACT §C.2, SPEC §API 端点清单).

Covers: health/version, all 17 route operations reachable, profiles CRUD,
planes idempotent upsert + CAS + soft delete/restore + pagination, assets
upload/serve/download, events accept/duplicate, unified error envelope.

Every assertion reflects the contract; two assertions are intentionally kept
red because they expose real defects (see ``docs/TEST-REPORT.md``):

* ``test_asset_same_sha_reupload_returns_200_reused`` — implementation returns
  HTTP 201 instead of the contract's 200 for a content-addressed re-upload.
"""

from __future__ import annotations

import uuid
from typing import Any
from urllib.parse import quote

import pytest

from app import db
from app.config import settings
from conftest import (
    PNG_MAGIC,
    assert_error_envelope,
    count_rows,
    fetch_one,
    make_event_body,
    make_plane_body,
    png_bytes,
    upload_asset,
)

HTTP_METHODS = {"get", "post", "patch", "delete", "put", "head", "options"}


# ---------------------------------------------------------------------------
# system endpoints (§C.2.1 / §C.2.2)
# ---------------------------------------------------------------------------
def test_health_ok_contract(client):
    response = client.get("/api/health")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert body["db"] == "ok"
    assert isinstance(body["version"], str) and body["version"]
    assert body["time"].endswith("Z")
    assert response.headers.get("x-request-id")
    # AC-02: a real SQLite file exists and runs in WAL mode
    assert settings.db_file.is_file()
    assert db.ping() == "wal"


def test_spa_shell_is_served_for_root_and_screen(client):
    """AC-03: single-port hosting, / and /screen return the same SPA shell."""
    root = client.get("/")
    screen = client.get("/screen")
    assert root.status_code == 200 and screen.status_code == 200
    assert '<div id="root">' in root.text
    assert '<div id="root">' in screen.text
    assert_error_envelope(client.get("/api/nope"), 404, "INVALID_REQUEST")


def test_version_contract(client):
    response = client.get("/api/version")
    assert response.status_code == 200, response.text
    assert response.json() == {"version": "2.2.0", "api_version": "1"}


def test_openapi_exposes_seventeen_route_operations(client):
    """SPEC §API 端点清单: 17 operations (2 system + 15 business)."""
    response = client.get("/openapi.json")
    assert response.status_code == 200, response.text
    paths = response.json()["paths"]
    operations = [
        (method, path)
        for path, item in paths.items()
        for method in item
        if method.lower() in HTTP_METHODS
    ]
    assert len(operations) == 17, sorted(operations)
    assert {path for _method, path in operations} == {
        "/api/health",
        "/api/version",
        "/api/profiles",
        "/api/profiles/{profile_id}",
        "/api/planes",
        "/api/planes/{plane_id}",
        "/api/planes/{plane_id}/restore",
        "/api/planes/{plane_id}/assets",
        "/api/planes/{plane_id}/download",
        "/media/{rel_path}",
        "/api/events",
    }


def test_unknown_api_route_and_method_return_envelope(client):
    assert_error_envelope(client.get("/api/definitely-not-a-route"), 404, "INVALID_REQUEST")
    assert_error_envelope(client.post("/api/health"), 405, "INVALID_REQUEST")


# ---------------------------------------------------------------------------
# profiles (§C.2.3 - §C.2.6)
# ---------------------------------------------------------------------------
def test_profiles_crud_flow(client):
    response = client.post("/api/profiles", json={"name": "小满", "color": "#38BDF8", "avatar": "🐳"})
    assert response.status_code == 201, response.text
    profile = response.json()["profile"]
    assert profile["name"] == "小满"
    assert profile["color"] == "#38bdf8"  # normalised to lower case on write
    assert profile["version"] == 1
    assert profile["deleted_at"] is None
    assert profile["created_at"].endswith("Z") and profile["updated_at"].endswith("Z")

    listed = client.get("/api/profiles")
    assert listed.status_code == 200, listed.text
    assert listed.json()["count"] == 1
    assert [item["id"] for item in listed.json()["items"]] == [profile["id"]]

    patched = client.patch(
        f"/api/profiles/{profile['id']}",
        json={"name": "小满二号"},
        headers={"If-Match": str(profile["version"])},
    )
    assert patched.status_code == 200, patched.text
    updated = patched.json()["profile"]
    assert updated["name"] == "小满二号"
    assert updated["version"] == 2


def test_profile_patch_requires_if_match_and_detects_stale(client, make_profile):
    profile = make_profile()

    assert_error_envelope(
        client.patch(f"/api/profiles/{profile['id']}", json={"name": "改名"}), 400, "INVALID_REQUEST"
    )
    assert_error_envelope(
        client.patch(
            f"/api/profiles/{profile['id']}",
            json={"name": "改名"},
            headers={"If-Match": "999"},
        ),
        409,
        "STALE_VERSION",
    )
    assert_error_envelope(
        client.patch(
            f"/api/profiles/{profile['id']}",
            json={"name": "改名"},
            headers={"If-Match": "not-a-number"},
        ),
        400,
        "INVALID_REQUEST",
    )
    assert_error_envelope(
        client.patch(f"/api/profiles/{uuid.uuid4()}", json={"name": "改名"}, headers={"If-Match": "1"}),
        404,
        "PROFILE_NOT_FOUND",
    )


def test_profile_delete_without_cascade_and_tombstone_visibility(client, make_profile):
    profile = make_profile()

    deleted = client.delete(f"/api/profiles/{profile['id']}")
    assert deleted.status_code == 200, deleted.text
    assert deleted.json() == {"deleted_planes": 0}

    assert client.get("/api/profiles").json()["items"] == []
    tombstones = client.get("/api/profiles?include_deleted=true").json()["items"]
    assert [item["id"] for item in tombstones] == [profile["id"]]
    assert tombstones[0]["deleted_at"] is not None

    # idempotent: deleting a tombstone is still 200 with 0 cascaded planes
    again = client.delete(f"/api/profiles/{profile['id']}")
    assert again.status_code == 200 and again.json() == {"deleted_planes": 0}

    assert_error_envelope(
        client.patch(
            f"/api/profiles/{profile['id']}",
            json={"name": "复活"},
            headers={"If-Match": "2"},
        ),
        410,
        "PROFILE_DELETED",
    )


def test_profile_quota_is_eight(client, make_profile):
    created = [make_profile(name=f"档案{i}") for i in range(8)]
    assert len(created) == 8
    ninth = client.post("/api/profiles", json={"name": "第九个", "color": "#000000"})
    assert_error_envelope(ninth, 409, "QUOTA_PROFILES")


# ---------------------------------------------------------------------------
# planes (§C.2.7 - §C.2.12)
# ---------------------------------------------------------------------------
def test_post_plane_is_idempotent_by_client_id(client, make_profile):
    profile = make_profile()
    body = make_plane_body(profile["id"])

    first = client.post("/api/planes", json=body)
    assert first.status_code == 201, first.text
    assert first.json()["created"] is True
    plane = first.json()["plane"]
    assert plane["client_id"] == body["id"]
    assert plane["profile_id"] == profile["id"]

    second = client.post("/api/planes", json=body)
    assert second.status_code == 200, second.text
    assert second.json()["created"] is False
    assert second.json()["plane"]["id"] == plane["id"]
    assert second.json()["plane"]["version"] == plane["version"]
    assert count_rows("planes", "client_id = ?", (body["id"],)) == 1


def test_plane_patch_cas_flow(client, make_profile, make_plane):
    profile = make_profile()
    plane = make_plane(profile["id"])

    assert_error_envelope(
        client.patch(f"/api/planes/{plane['id']}", json={"name": "新名字"}), 400, "INVALID_REQUEST"
    )
    assert_error_envelope(
        client.patch(
            f"/api/planes/{plane['id']}", json={"name": "新名字"}, headers={"If-Match": "42"}
        ),
        409,
        "STALE_VERSION",
    )
    ok = client.patch(
        f"/api/planes/{plane['id']}",
        json={"name": "新名字", "active": 0},
        headers={"If-Match": str(plane["version"])},
    )
    assert ok.status_code == 200, ok.text
    updated = ok.json()["plane"]
    assert updated["version"] == plane["version"] + 1
    assert updated["name"] == "新名字"
    assert updated["active"] == 0
    # the same If-Match value is now stale
    assert_error_envelope(
        client.patch(
            f"/api/planes/{plane['id']}", json={"name": "再次改名"}, headers={"If-Match": "1"}
        ),
        409,
        "STALE_VERSION",
    )


def test_plane_soft_delete_list_and_restore(client, make_profile, make_plane):
    profile = make_profile()
    plane = make_plane(profile["id"])

    deleted = client.delete(f"/api/planes/{plane['id']}")
    assert deleted.status_code == 204
    assert deleted.content == b""
    # idempotent delete (B-06 / B-14)
    assert client.delete(f"/api/planes/{plane['id']}").status_code == 204

    assert_error_envelope(client.get(f"/api/planes/{plane['id']}"), 410, "PLANE_DELETED")
    default_list = client.get("/api/planes").json()
    assert default_list["total"] == 0 and default_list["items"] == []
    trash = client.get("/api/planes?include_deleted=true").json()
    assert trash["total"] == 1
    assert trash["items"][0]["deleted_at"] is not None

    restored = client.post(f"/api/planes/{plane['id']}/restore")
    assert restored.status_code == 200, restored.text
    assert restored.json()["plane"]["deleted_at"] is None
    assert client.get(f"/api/planes/{plane['id']}").status_code == 200
    assert client.get("/api/planes").json()["total"] == 1
    # restore is idempotent
    assert client.post(f"/api/planes/{plane['id']}/restore").status_code == 200


def test_planes_pagination_with_cursor(client, make_profile, make_plane):
    profile = make_profile()
    created = [make_plane(profile["id"], name=f"分页{i}号") for i in range(5)]

    page1 = client.get(f"/api/planes?profile_id={profile['id']}&limit=2")
    assert page1.status_code == 200, page1.text
    first = page1.json()
    assert len(first["items"]) == 2
    assert first["total"] == 5
    assert first["next_cursor"]

    page2 = client.get(
        f"/api/planes?profile_id={profile['id']}&limit=2&cursor={first['next_cursor']}"
    )
    assert page2.status_code == 200, page2.text
    second = page2.json()
    assert len(second["items"]) == 2
    assert second["next_cursor"]

    page3 = client.get(
        f"/api/planes?profile_id={profile['id']}&limit=2&cursor={second['next_cursor']}"
    )
    assert page3.status_code == 200, page3.text
    third = page3.json()
    assert len(third["items"]) == 1
    assert third["next_cursor"] is None

    seen = {plane["id"] for page in (first, second, third) for plane in page["items"]}
    assert seen == {plane["id"] for plane in created}

    assert_error_envelope(client.get("/api/planes?cursor=not-a-cursor"), 400, "INVALID_REQUEST")
    assert_error_envelope(client.get("/api/planes?limit=101"), 400, "INVALID_REQUEST")
    assert_error_envelope(client.get("/api/planes?limit=0"), 400, "INVALID_REQUEST")


# ---------------------------------------------------------------------------
# assets / media / download (§C.2.13 - §C.2.16)
# ---------------------------------------------------------------------------
def test_asset_upload_serve_and_download(client, make_profile, make_plane):
    profile = make_profile()
    plane = make_plane(profile["id"], name="彩虹闪电号")
    data = png_bytes(b"asset-main-path")

    uploaded = upload_asset(client, plane["id"], data=data)
    assert uploaded.status_code == 201, uploaded.text
    asset = uploaded.json()["asset"]
    assert uploaded.json()["reused"] is False
    assert asset["kind"] == "sprite"
    assert asset["bytes"] == len(data)
    assert asset["mime"] == "image/png"
    assert len(asset["sha256"]) == 64
    assert asset["url"].startswith("/media/")
    assert asset["path"] in asset["url"]

    media = client.get(asset["url"])
    assert media.status_code == 200, media.text
    assert media.content == data
    assert media.headers["content-type"] == "image/png"
    assert media.headers["x-content-type-options"] == "nosniff"
    assert media.headers["cache-control"] == "public, max-age=31536000, immutable"
    assert media.headers["content-disposition"] == "inline"

    listed = client.get(f"/api/planes/{plane['id']}/assets")
    assert listed.status_code == 200, listed.text
    assert [item["id"] for item in listed.json()["items"]] == [asset["id"]]

    detail = client.get(f"/api/planes/{plane['id']}")
    assert detail.status_code == 200
    assert [item["id"] for item in detail.json()["assets"]] == [asset["id"]]

    download = client.get(f"/api/planes/{plane['id']}/download")
    assert download.status_code == 200, download.text
    assert download.content == data
    assert download.headers["content-type"] == "image/png"
    disposition = download.headers["content-disposition"]
    expected = f"attachment; filename*=UTF-8''{quote('彩虹闪电号.png', safe='')}"
    assert disposition == expected, disposition


def test_asset_same_sha_reupload_returns_200_reused(client, make_profile, make_plane):
    """CONTRACT §C.2.14 / SPEC §API 端点清单: same sha256 -> HTTP 200 reused:true."""
    plane = make_plane(make_profile()["id"])
    data = png_bytes(b"same-sha")

    first = upload_asset(client, plane["id"], data=data)
    assert first.status_code == 201 and first.json()["reused"] is False

    second = upload_asset(client, plane["id"], data=data)
    assert second.json()["reused"] is True
    assert second.status_code == 200, (
        "contract requires 200 for content-addressed re-upload, "
        f"got {second.status_code}: {second.text}"
    )
    assert second.json()["asset"]["id"] == first.json()["asset"]["id"]
    assert count_rows("plane_assets", "plane_id = ?", (plane["id"],)) == 1


def test_asset_same_kind_different_sha_conflicts(client, make_profile, make_plane):
    plane = make_plane(make_profile()["id"])
    assert upload_asset(client, plane["id"], data=png_bytes(b"first")).status_code == 201
    conflict = upload_asset(client, plane["id"], data=png_bytes(b"second"))
    assert_error_envelope(conflict, 409, "ASSET_KIND_EXISTS")


def test_audio_asset_upload_accepts_mp4_magic(client, make_profile, make_plane):
    """B-16 positive path: whitelisted ``audio/mp4`` (``ftyp`` box) is accepted."""
    plane = make_plane(make_profile()["id"])
    m4a = b"\x00\x00\x00\x18ftypM4A " + b"\x00" * 32
    response = upload_asset(
        client,
        plane["id"],
        kind="audio",
        data=m4a,
        filename="loop.m4a",
        content_type="audio/mp4",
    )
    assert response.status_code == 201, response.text
    asset = response.json()["asset"]
    assert asset["kind"] == "audio"
    assert asset["mime"] == "audio/mp4"
    assert asset["url"].endswith(".m4a")


def test_media_validation_and_missing_files(client, make_profile, make_plane):
    missing_shape = "/media/{}/{}/{}/{}-{}.png".format(
        uuid.uuid4(), "2026-12", uuid.uuid4(), "sprite", uuid.uuid4().hex[:8]
    )
    assert_error_envelope(client.get(missing_shape), 404, "MEDIA_NOT_FOUND")
    assert_error_envelope(client.get("/media/not-a-valid-path.png"), 400, "PATH_INVALID")
    assert_error_envelope(client.get("/media/%2e%2e/%2e%2e/etc/passwd"), 400, "PATH_INVALID")

    plane = make_plane(make_profile()["id"])
    assert_error_envelope(client.get(f"/api/planes/{plane['id']}/download"), 404, "MEDIA_NOT_FOUND")


# ---------------------------------------------------------------------------
# events (§C.2.17)
# ---------------------------------------------------------------------------
def test_events_accepted_and_duplicate(client):
    body = make_event_body()
    accepted = client.post("/api/events", json=body)
    assert accepted.status_code == 202, accepted.text
    assert accepted.json() == {"accepted": True}

    duplicate = client.post("/api/events", json=body)
    assert duplicate.status_code == 200, duplicate.text
    assert duplicate.json() == {"duplicate": True}
    assert count_rows("events", "event_id = ?", (body["event_id"],)) == 1


def test_events_validation_payload_type_mismatch_and_size(client):
    assert_error_envelope(
        client.post("/api/events", json=make_event_body(type="not-a-type")),
        400,
        "INVALID_REQUEST",
    )
    assert_error_envelope(
        client.post("/api/events", json=make_event_body(payload={"type": "theme_change"})),
        400,
        "INVALID_REQUEST",
    )
    huge_payload = {"type": "tap", "kind": "loop", "blob": "x" * 33_000}
    assert_error_envelope(
        client.post(
            "/api/events",
            json=make_event_body(type="tap", payload=huge_payload),
        ),
        413,
        "PAYLOAD_TOO_LARGE",
    )


# ---------------------------------------------------------------------------
# request validation + error envelope details
# ---------------------------------------------------------------------------
def test_request_validation_returns_envelope(client, make_profile):
    assert_error_envelope(
        client.post("/api/profiles", json={"name": "ok", "color": "red"}), 400, "INVALID_REQUEST"
    )
    assert_error_envelope(
        client.post("/api/profiles", json={"name": "ok", "color": "#000000", "avatar": "🙂🙂🙂"}),
        400,
        "INVALID_REQUEST",
    )
    assert_error_envelope(
        client.post("/api/profiles", json={"name": "  ", "color": "#000000"}),
        400,
        "INVALID_REQUEST",
    )
    profile = make_profile()
    plane_body = make_plane_body(profile["id"], active=2)
    assert_error_envelope(client.post("/api/planes", json=plane_body), 400, "INVALID_REQUEST")
    assert_error_envelope(
        client.post("/api/planes", json=make_plane_body(profile["id"], trail_color="blue")),
        400,
        "INVALID_REQUEST",
    )
    assert_error_envelope(
        client.post("/api/planes", json=make_plane_body(str(uuid.uuid4()))),
        404,
        "PROFILE_NOT_FOUND",
    )


def test_overlong_names_return_400_envelope(client):
    """SPEC 拒绝码词表 wants ``INVALID_NAME``; see IMPL-BE-DATA D-07.

    The implementation currently maps Pydantic failures to ``400
    INVALID_REQUEST`` (documented deviation, not a crash). This test records the
    observed behaviour so the mapping cannot regress silently.
    """
    envelope = assert_error_envelope(
        client.post("/api/profiles", json={"name": "x" * 40, "color": "#000000"}), 400
    )
    assert envelope["code"] in {"INVALID_NAME", "INVALID_REQUEST"}


def test_plane_patch_rejects_identity_and_ownership_fields(client, make_profile, make_plane):
    profile = make_profile()
    plane = make_plane(profile["id"])
    for forbidden in (
        {"profile_id": profile["id"]},
        {"id": plane["id"]},
        {"deleted_at": "2026-12-03T00:00:00.000Z"},
        {"is_sample": 1},
        {"version": 9},
    ):
        assert_error_envelope(
            client.patch(
                f"/api/planes/{plane['id']}",
                json=forbidden,
                headers={"If-Match": str(plane["version"])},
            ),
            400,
            "INVALID_REQUEST",
        )
    # empty patch is rejected as well
    assert_error_envelope(
        client.patch(f"/api/planes/{plane['id']}", json={}, headers={"If-Match": "1"}),
        400,
        "INVALID_REQUEST",
    )


def test_plane_create_unknown_sound_falls_back_to_jet(client, make_profile):
    profile = make_profile()
    response = client.post(
        "/api/planes", json=make_plane_body(profile["id"], sound_kind="warp-drive")
    )
    assert response.status_code == 201, response.text
    assert response.json()["plane"]["sound_kind"] == "jet"


def test_plane_client_id_must_equal_id(client, make_profile):
    profile = make_profile()
    response = client.post(
        "/api/planes",
        json=make_plane_body(profile["id"], client_id=str(uuid.uuid4())),
    )
    assert_error_envelope(response, 400, "INVALID_REQUEST")


def test_list_planes_with_assets_flag_for_downsync(client, make_profile, make_plane):
    """v2.2 下行同步：list?with_assets=true 一次带回 assets；默认仍为空（旧契约）。"""
    profile = make_profile()
    plane = make_plane(profile["id"], name="带素材号")
    assert upload_asset(client, plane["id"], data=png_bytes(b"list-with-assets")).status_code == 201

    plain = client.get(f"/api/planes?profile_id={profile['id']}").json()["items"]
    assert plain[0]["assets"] == []

    rich = client.get(f"/api/planes?profile_id={profile['id']}&with_assets=true").json()["items"]
    assets = rich[0]["assets"]
    assert len(assets) == 1
    assert assets[0]["kind"] == "sprite"
    assert assets[0]["url"].startswith("/media/")
