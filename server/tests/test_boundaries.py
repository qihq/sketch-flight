"""Boundary / negative tests (T17 / SPEC §边界与禁止项 B-01 - B-16).

Families covered here: B-03 (ownership), B-04 (terminal state), B-05 (screen
read-only), B-06/B-12/B-13/B-14 (idempotency / concurrency), B-07 (quotas),
B-08 (cascade), B-09 (CAS races), B-11 (soft-delete visibility), B-15 (quota +
disk full), B-16 (file/body security).  B-01 (broadcast self-exclusion) and
B-02 (pilot claim) live in ``test_ws.py`` because they need a live websocket.

Every case asserts the contract; the only intentionally-red assertions are in
``test_api.py`` (content-addressed re-upload status) and ``test_ws.py``
(B-02 pilot claim vs REST delete) — both are real defects documented in
``docs/TEST-REPORT.md``.
"""

from __future__ import annotations

import concurrent.futures
import errno
import uuid

import pytest

from app import repository, storage
from conftest import (
    assert_error_envelope,
    count_rows,
    make_event_body,
    make_plane_body,
    png_bytes,
    upload_asset,
)


# ---------------------------------------------------------------------------
# B-03 ownership / cross-profile isolation
# ---------------------------------------------------------------------------
def test_b03_cross_profile_and_unknown_ids(client, make_profile, make_plane):
    profile_a = make_profile(name="档案A")
    profile_b = make_profile(name="档案B")
    plane_a = make_plane(profile_a["id"], name="A号机")

    # list isolation: profile B cannot see profile A planes
    listed_b = client.get(f"/api/planes?profile_id={profile_b['id']}")
    assert listed_b.status_code == 200
    assert listed_b.json() == {"items": [], "next_cursor": None, "total": 0}

    # G5 (IMPL-BE-API §5.2): detail is scoped by plane id, cross-archive is
    # covered by "unknown id -> 404" + list isolation above.
    assert client.get(f"/api/planes/{plane_a['id']}").status_code == 200
    assert_error_envelope(client.get(f"/api/planes/{uuid.uuid4()}"), 404, "PLANE_NOT_FOUND")

    # a plane cannot be moved to another profile (B-03)
    assert_error_envelope(
        client.patch(
            f"/api/planes/{plane_a['id']}",
            json={"profile_id": profile_b["id"]},
            headers={"If-Match": "1"},
        ),
        400,
        "INVALID_REQUEST",
    )

    # creating references a profile that does not exist -> 404
    assert_error_envelope(
        client.post("/api/planes", json=make_plane_body(str(uuid.uuid4()))),
        404,
        "PROFILE_NOT_FOUND",
    )
    assert_error_envelope(
        client.get(f"/api/planes?profile_id={uuid.uuid4()}"), 404, "PROFILE_NOT_FOUND"
    )


# ---------------------------------------------------------------------------
# B-04 terminal state is immutable except restore
# ---------------------------------------------------------------------------
def test_b04_deleted_plane_is_terminal_except_restore(client, make_profile, make_plane):
    plane = make_plane(make_profile()["id"])
    assert upload_asset(client, plane["id"]).status_code == 201
    assert client.delete(f"/api/planes/{plane['id']}").status_code == 204

    assert_error_envelope(client.get(f"/api/planes/{plane['id']}"), 410, "PLANE_DELETED")
    assert_error_envelope(
        client.patch(
            f"/api/planes/{plane['id']}",
            json={"name": "复活尝试"},
            headers={"If-Match": "2"},
        ),
        410,
        "PLANE_DELETED",
    )
    assert_error_envelope(client.get(f"/api/planes/{plane['id']}/assets"), 410, "PLANE_DELETED")
    assert_error_envelope(
        client.post(
            f"/api/planes/{plane['id']}/assets",
            data={"kind": "sprite"},
            files={"file": ("s.png", png_bytes(b"other"), "image/png")},
        ),
        410,
        "PLANE_DELETED",
    )
    assert_error_envelope(client.get(f"/api/planes/{plane['id']}/download"), 410, "PLANE_DELETED")

    # only POST /restore lifts the terminal state
    restored = client.post(f"/api/planes/{plane['id']}/restore")
    assert restored.status_code == 200
    assert restored.json()["plane"]["deleted_at"] is None


# ---------------------------------------------------------------------------
# B-05 screen device is read-only
# ---------------------------------------------------------------------------
def test_b05_screen_device_write_attempts_are_forbidden(client, make_profile, make_plane):
    screen = {"X-Device-Role": "screen"}
    profile = make_profile()
    plane = make_plane(profile["id"])

    assert_error_envelope(
        client.post("/api/profiles", json={"name": "大屏建档案", "color": "#000000"}, headers=screen),
        403,
        "ROLE_FORBIDDEN",
    )
    assert_error_envelope(
        client.patch(
            f"/api/profiles/{profile['id']}", json={"name": "改"}, headers={**screen, "If-Match": "1"}
        ),
        403,
        "ROLE_FORBIDDEN",
    )
    assert_error_envelope(client.delete(f"/api/profiles/{profile['id']}", headers=screen), 403,
                          "ROLE_FORBIDDEN")
    assert_error_envelope(
        client.post("/api/planes", json=make_plane_body(profile["id"]), headers=screen),
        403,
        "ROLE_FORBIDDEN",
    )
    assert_error_envelope(
        client.patch(
            f"/api/planes/{plane['id']}",
            json={"name": "改"},
            headers={**screen, "If-Match": "1"},
        ),
        403,
        "ROLE_FORBIDDEN",
    )
    assert_error_envelope(client.delete(f"/api/planes/{plane['id']}", headers=screen), 403,
                          "ROLE_FORBIDDEN")
    assert_error_envelope(
        client.post(f"/api/planes/{plane['id']}/restore", headers=screen), 403, "ROLE_FORBIDDEN"
    )
    assert_error_envelope(
        client.post(
            f"/api/planes/{plane['id']}/assets",
            data={"kind": "sprite"},
            files={"file": ("s.png", png_bytes(), "image/png")},
            headers=screen,
        ),
        403,
        "ROLE_FORBIDDEN",
    )
    assert_error_envelope(
        client.post("/api/events", json=make_event_body(), headers=screen), 403, "ROLE_FORBIDDEN"
    )
    # include_deleted is creator-only
    assert_error_envelope(
        client.get("/api/planes?include_deleted=true", headers=screen), 403, "ROLE_FORBIDDEN"
    )
    assert_error_envelope(
        client.get("/api/profiles?include_deleted=true", headers=screen), 403, "ROLE_FORBIDDEN"
    )
    # unknown role values are rejected before reaching the route
    assert_error_envelope(
        client.get("/api/version", headers={"X-Device-Role": "admin"}), 400, "INVALID_REQUEST"
    )


# ---------------------------------------------------------------------------
# B-06 / B-12 / B-14 idempotency
# ---------------------------------------------------------------------------
def test_b06_idempotency_matrix(client, make_profile, make_plane):
    profile = make_profile()
    plane = make_plane(profile["id"])
    body = {
        "id": plane["id"],
        "profile_id": profile["id"],
        "name": plane["name"],
        "trail_color": plane["trail_color"],
        "sound_kind": plane["sound_kind"],
        "active": 1,
    }
    assert client.post("/api/planes", json=body).status_code == 200
    assert client.post("/api/planes", json=body).json()["created"] is False
    assert count_rows("planes", "id = ?", (plane["id"],)) == 1

    event = make_event_body()
    assert client.post("/api/events", json=event).status_code == 202
    duplicate = client.post("/api/events", json=event)
    assert duplicate.status_code == 200 and duplicate.json() == {"duplicate": True}
    assert count_rows("events", "event_id = ?", (event["event_id"],)) == 1

    assert client.delete(f"/api/planes/{plane['id']}").status_code == 204
    assert client.delete(f"/api/planes/{plane['id']}").status_code == 204  # B-14
    assert client.post(f"/api/planes/{plane['id']}/restore").status_code == 200
    assert client.post(f"/api/planes/{plane['id']}/restore").status_code == 200


def test_b12_concurrent_same_client_id_creates_one_row(client, make_profile):
    profile = make_profile()
    body = make_plane_body(profile["id"], name="并发号")
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        responses = list(pool.map(lambda _i: client.post("/api/planes", json=body), range(8)))
    codes = [response.status_code for response in responses]
    assert all(code in (200, 201) for code in codes), codes
    assert codes.count(201) == 1, codes
    assert count_rows("planes", "client_id = ?", (body["id"],)) == 1
    listed = client.get(f"/api/planes?profile_id={profile['id']}").json()
    assert listed["total"] == 1


def test_b13_repost_of_deleted_plane_keeps_tombstone(client, make_profile, make_plane):
    profile = make_profile()
    plane = make_plane(profile["id"])
    body = {
        "id": plane["id"],
        "profile_id": profile["id"],
        "name": plane["name"],
        "trail_color": plane["trail_color"],
        "sound_kind": plane["sound_kind"],
        "active": 1,
    }
    assert client.delete(f"/api/planes/{plane['id']}").status_code == 204
    tombstone = client.get(f"/api/planes/{plane['id']}?include_deleted=true").json()["plane"]
    assert tombstone["deleted_at"] is not None

    reposted = client.post("/api/planes", json=body)
    assert reposted.status_code == 200, reposted.text
    assert reposted.json()["created"] is False
    assert reposted.json()["plane"]["deleted_at"] == tombstone["deleted_at"]
    # still invisible in the default list
    assert client.get("/api/planes").json()["total"] == 0

    # a different client_id with the same name is a new, allowed plane
    other = make_plane_body(profile["id"], name=plane["name"])
    assert client.post("/api/planes", json=other).status_code == 201


# ---------------------------------------------------------------------------
# B-07 quotas
# ---------------------------------------------------------------------------
def test_b07_plane_quota_and_asset_kind_quota(client, make_profile, make_plane, monkeypatch):
    monkeypatch.setattr(repository, "PLANE_QUOTA", 2)
    profile = make_profile()

    plane = make_plane(profile["id"], name="素材机")
    assert upload_asset(client, plane["id"], data=png_bytes(b"q1")).status_code == 201
    kind_conflict = upload_asset(client, plane["id"], data=png_bytes(b"q2"))
    assert_error_envelope(kind_conflict, 409, "ASSET_KIND_EXISTS")

    make_plane(profile["id"], name="二号机")  # reaches the (patched) quota of 2
    third = client.post("/api/planes", json=make_plane_body(profile["id"], name="三号机"))
    assert_error_envelope(third, 409, "QUOTA_PLANES")


# ---------------------------------------------------------------------------
# B-08 cascade & counters
# ---------------------------------------------------------------------------
def test_b08_profile_cascade_soft_deletes_planes_and_assets(client, make_profile, make_plane):
    profile = make_profile()
    plane = make_plane(profile["id"])
    upload = upload_asset(client, plane["id"])
    assert upload.status_code == 201
    media_url = upload.json()["asset"]["url"]

    assert_error_envelope(client.delete(f"/api/profiles/{profile['id']}"), 409, "PROFILE_NOT_EMPTY")
    cascaded = client.delete(f"/api/profiles/{profile['id']}?cascade=true")
    assert cascaded.status_code == 200, cascaded.text
    assert cascaded.json() == {"deleted_planes": 1}

    plane_row = client.get(f"/api/planes/{plane['id']}?include_deleted=true").json()["plane"]
    assert plane_row["deleted_at"] is not None
    assert count_rows("planes", "deleted_at IS NOT NULL") == 1
    assert count_rows("plane_assets", "deleted_at IS NOT NULL") == 1
    assert_error_envelope(client.get(media_url), 404, "MEDIA_NOT_FOUND")
    assert client.get("/api/planes").json()["total"] == 0
    assert client.get("/api/planes?include_deleted=true").json()["total"] == 1
    assert client.get("/api/profiles").json()["count"] == 0
    # the plane cannot be restored while its profile is deleted
    assert_error_envelope(
        client.post(f"/api/planes/{plane['id']}/restore"), 410, "PROFILE_DELETED"
    )


# ---------------------------------------------------------------------------
# B-09 concurrent CAS
# ---------------------------------------------------------------------------
def test_b09_concurrent_patch_only_one_writer(client, make_profile, make_plane):
    plane = make_plane(make_profile()["id"])
    base_version = str(plane["version"])

    def patch(index: int) -> int:
        return client.patch(
            f"/api/planes/{plane['id']}",
            json={"name": f"并发{index}"},
            headers={"If-Match": base_version},
        ).status_code

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        codes = sorted(pool.map(patch, range(8)))
    assert codes == [200] + [409] * 7, codes

    detail = client.get(f"/api/planes/{plane['id']}").json()["plane"]
    assert detail["version"] == plane["version"] + 1
    assert count_rows("planes", "id = ? AND version = ?", (plane["id"], detail["version"])) == 1


# ---------------------------------------------------------------------------
# B-10 role is re-evaluated per request (no sticky elevation)
# ---------------------------------------------------------------------------
def test_b10_role_is_per_request(client, make_profile):
    profile = make_profile()
    screen = {"X-Device-Role": "screen"}
    assert_error_envelope(
        client.post("/api/profiles", json={"name": "大屏", "color": "#000000"}, headers=screen),
        403,
        "ROLE_FORBIDDEN",
    )
    creator = client.post("/api/profiles", json={"name": "创作者", "color": "#000000"})
    assert creator.status_code == 201, creator.text
    # screen again: still forbidden, no sticky state from previous request
    assert_error_envelope(
        client.post(
            "/api/planes", json=make_plane_body(profile["id"]), headers=screen
        ),
        403,
        "ROLE_FORBIDDEN",
    )


# ---------------------------------------------------------------------------
# B-11 soft-delete visibility
# ---------------------------------------------------------------------------
def test_b11_soft_deleted_plane_is_invisible_everywhere(client, make_profile, make_plane):
    plane = make_plane(make_profile()["id"])
    upload = upload_asset(client, plane["id"])
    assert upload.status_code == 201
    media_url = upload.json()["asset"]["url"]
    assert client.get(media_url).status_code == 200

    assert client.delete(f"/api/planes/{plane['id']}").status_code == 204

    assert client.get("/api/planes").json()["items"] == []
    assert_error_envelope(client.get(f"/api/planes/{plane['id']}"), 410, "PLANE_DELETED")
    assert_error_envelope(client.get(media_url), 404, "MEDIA_NOT_FOUND")
    assert_error_envelope(client.get(f"/api/planes/{plane['id']}/assets"), 410, "PLANE_DELETED")

    visible = client.get(f"/api/planes/{plane['id']}?include_deleted=true")
    assert visible.status_code == 200
    assert visible.json()["plane"]["deleted_at"] is not None
    assert_error_envelope(
        client.get(f"/api/planes?include_deleted=true", headers={"X-Device-Role": "screen"}),
        403,
        "ROLE_FORBIDDEN",
    )

    restored = client.post(f"/api/planes/{plane['id']}/restore")
    assert restored.status_code == 200
    assert client.get(media_url).status_code == 200  # assets come back with the plane


# ---------------------------------------------------------------------------
# B-15 quotas / disk full
# ---------------------------------------------------------------------------
def test_b15_disk_full_returns_507(client, make_profile, make_plane, monkeypatch):
    plane = make_plane(make_profile()["id"])

    def disk_full(_target, _data):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(storage, "_atomic_write", disk_full)
    response = upload_asset(client, plane["id"], data=png_bytes(b"disk-full"))
    assert_error_envelope(response, 507, "INSUFFICIENT_STORAGE")
    assert count_rows("plane_assets") == 0


def test_b15_oversized_json_body_returns_413(client):
    huge = {"name": "大鱼", "color": "#000000", "pad": "A" * 1_100_000}
    assert_error_envelope(client.post("/api/profiles", json=huge), 413, "PAYLOAD_TOO_LARGE")
    assert client.get("/api/profiles").json()["count"] == 0


# ---------------------------------------------------------------------------
# B-16 file / path / body security
# ---------------------------------------------------------------------------
TRAVERSAL_PATHS = [
    "/media/..%2F..%2Fetc%2Fpasswd",
    "/media/%2E%2E%2F%2E%2E%2Fetc%2Fpasswd",
    "/media/C:%5Cwindows%5Cwin.ini",
    "/media/..%5C..%5Cwindows%5Cwin.ini",
    "/media/9a1c0b2d-2222-4333-8444-555566667777/..%2F..%2Fetc/passwd",
]


@pytest.mark.parametrize("path", TRAVERSAL_PATHS)
def test_b16_path_traversal_is_rejected(client, path):
    assert_error_envelope(client.get(path), 400, "PATH_INVALID")


def test_b16_raw_dot_segments_do_not_leak_files(client):
    # httpx normalises raw ``..`` segments before they reach the server (the
    # encoded variants above are the ones that hit the router). Either way no
    # system file may be disclosed and no 5xx may occur.
    response = client.get("/media/../../etc/passwd")
    assert response.status_code != 500
    assert "root:x:" not in response.text


def test_b16_non_whitelisted_mime_and_magic_are_rejected(client, make_profile, make_plane):
    plane = make_plane(make_profile()["id"])
    gif = b"GIF89a" + b"\x00" * 32
    assert_error_envelope(
        upload_asset(client, plane["id"], data=gif, filename="a.gif", content_type="image/gif"),
        400,
        "ASSET_INVALID",
    )
    jpeg = b"\xff\xd8\xff\xe0" + b"\x00" * 32
    assert_error_envelope(
        upload_asset(client, plane["id"], data=jpeg, filename="a.jpg", content_type="image/jpeg"),
        400,
        "ASSET_INVALID",
    )
    # png bytes declared as audio (kind/mime mismatch)
    assert_error_envelope(
        upload_asset(
            client,
            plane["id"],
            kind="audio",
            data=png_bytes(b"png-as-audio"),
            filename="a.png",
            content_type="image/png",
        ),
        400,
        "ASSET_INVALID",
    )
    assert_error_envelope(
        upload_asset(client, plane["id"], kind="video", data=png_bytes(), filename="a.png"),
        400,
        "ASSET_INVALID",
    )
    assert count_rows("plane_assets") == 0


def test_b16_oversized_sprite_returns_413(client, make_profile, make_plane):
    plane = make_plane(make_profile()["id"])
    oversized = png_bytes(b"sprite-big", 200 * 1024)  # sprite hard cap = 128 KiB
    assert_error_envelope(upload_asset(client, plane["id"], data=oversized), 413, "PAYLOAD_TOO_LARGE")
    assert count_rows("plane_assets") == 0


def test_b16_oversized_multipart_body_returns_413(client, make_profile, make_plane):
    """AC-27: a ~9 MB multipart request is rejected by the 8 MB body cap."""
    plane = make_plane(make_profile()["id"])
    huge = png_bytes(b"multipart", 9 * 1024 * 1024)
    response = client.post(
        f"/api/planes/{plane['id']}/assets",
        data={"kind": "sprite"},
        files={"file": ("huge.png", huge, "image/png")},
    )
    assert_error_envelope(response, 413, "PAYLOAD_TOO_LARGE")
    assert count_rows("plane_assets") == 0


def test_b16_empty_upload_returns_400(client, make_profile, make_plane):
    plane = make_plane(make_profile()["id"])
    assert_error_envelope(upload_asset(client, plane["id"], data=b""), 400, "ASSET_INVALID")
