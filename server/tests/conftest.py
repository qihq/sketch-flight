"""Shared fixtures / helpers for the Sketch Flight backend test suite (T17).

Run from ``server/``::

    $env:PYTHONIOENCODING='utf-8'
    .\\.venv\\Scripts\\python.exe -m pytest tests -q --tb=short

Isolation strategy
------------------
* ``SKETCH_DATA_DIR`` is redirected to a throw-away directory *before* importing
  ``app`` so the settings singleton never touches ``server/data``.
* Every test additionally receives its own data/media/tmp/db paths through
  ``monkeypatch`` (see :func:`test_env`), so test order does not matter and no
  state leaks between tests.
* The process-wide rate limiter (60 req/min, 10 events/s, keyed by client id +
  IP) is reset around every test; otherwise the 60-request budget would leak
  from one test into the next.
* No real server/port is started: everything runs in-process through
  ``fastapi.testclient.TestClient`` (the port-8000 service is left untouched).
"""

from __future__ import annotations

import contextlib
import os
import sys
import tempfile
import uuid
from pathlib import Path
from typing import Any, Iterator

SERVER_ROOT = Path(__file__).resolve().parents[1]
if str(SERVER_ROOT) not in sys.path:  # allow ``python -m pytest`` from server/
    sys.path.insert(0, str(SERVER_ROOT))

# Must be set before ``app.config`` is imported (settings is a module singleton).
os.environ["SKETCH_DATA_DIR"] = tempfile.mkdtemp(prefix="sketch-flight-session-")
os.environ["SKETCH_ENV"] = "development"
os.environ["WEB_CONCURRENCY"] = "1"
os.environ.pop("SKETCH_SKIP_DIST_CHECK", None)

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import db, security  # noqa: E402
from app.config import settings  # noqa: E402
from app.main import app  # noqa: E402

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


# ---------------------------------------------------------------------------
# payload builders
# ---------------------------------------------------------------------------
def png_bytes(tag: bytes = b"qa", size: int = 64) -> bytes:
    """Minimal byte blob with a valid PNG magic number (content is not decoded)."""
    tag = tag or b"qa"
    body = (tag * (size // len(tag) + 1))[: max(0, size - len(PNG_MAGIC))]
    return PNG_MAGIC + body


def make_plane_body(profile_id: str, **overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "id": str(uuid.uuid4()),
        "profile_id": profile_id,
        "name": "彩虹闪电号",
        "trail_color": "#38bdf8",
        "sound_kind": "jet",
        "active": 1,
    }
    body.update(overrides)
    return body


def make_event_body(**overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "event_id": str(uuid.uuid4()),
        "type": "launch",
        "payload": {"type": "launch", "theme": "day"},
    }
    body.update(overrides)
    return body


# ---------------------------------------------------------------------------
# assertions
# ---------------------------------------------------------------------------
def assert_error_envelope(
    response: Any,
    status: int,
    code: str | None = None,
    *,
    codes: set[str] | None = None,
) -> dict[str, Any]:
    """Assert the single unified error envelope (CONTRACT §C.3)."""
    assert response.status_code == status, (
        f"expected HTTP {status}, got {response.status_code}: {response.text}"
    )
    body = response.json()
    assert set(body) == {"error"}, body
    envelope = body["error"]
    assert set(envelope) == {"code", "message", "request_id"}, envelope
    if code is not None:
        assert envelope["code"] == code, envelope
    if codes is not None:
        assert envelope["code"] in codes, envelope
    assert isinstance(envelope["message"], str) and envelope["message"], envelope
    assert isinstance(envelope["request_id"], str) and envelope["request_id"], envelope
    assert response.headers.get("x-request-id") == envelope["request_id"]
    return envelope


def upload_asset(
    client: TestClient,
    plane_id: str,
    *,
    kind: str = "sprite",
    data: bytes | None = None,
    filename: str = "sprite.png",
    content_type: str = "image/png",
    headers: dict[str, str] | None = None,
):
    """POST multipart asset bytes (returns the raw response for assertions)."""
    return client.post(
        f"/api/planes/{plane_id}/assets",
        data={"kind": kind},
        files={"file": (filename, data if data is not None else png_bytes(), content_type)},
        headers=headers or {},
    )


# ---------------------------------------------------------------------------
# DB helpers (white-box; DB is still open while the ``client`` fixture is live)
# ---------------------------------------------------------------------------
def fetch_one(sql: str, params: tuple[Any, ...] = ()) -> dict[str, Any] | None:
    row = db.get_write_conn().execute(sql, params).fetchone()
    return dict(row) if row is not None else None


def count_rows(table: str, where: str = "", params: tuple[Any, ...] = ()) -> int:
    sql = f"SELECT COUNT(*) AS n FROM {table}"
    if where:
        sql += f" WHERE {where}"
    row = fetch_one(sql, params)
    return int(row["n"]) if row else 0


# ---------------------------------------------------------------------------
# WebSocket helpers
# ---------------------------------------------------------------------------
def ws_frame(cid: str, frame_type: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    return {
        "v": 1,
        "id": str(uuid.uuid4()),
        "type": frame_type,
        "ts": 1_764_734_400_000,
        "source_client_id": cid,
        "payload": payload or {},
    }


def hello_frame(cid: str, *, role: str = "creator", profile_id: str | None = None):
    payload: dict[str, Any] = {"client_id": cid, "device_role": role}
    if profile_id is not None:
        payload["profile_id"] = profile_id
    return ws_frame(cid, "hello", payload)


def recv_until(ws: Any, wanted: str, *, max_frames: int = 12):
    """Receive frames until ``wanted`` arrives; returns ``(frame, skipped_frames)``."""
    skipped: list[dict[str, Any]] = []
    for _ in range(max_frames):
        frame = ws.receive_json()
        if frame.get("type") == wanted:
            return frame, skipped
        skipped.append(frame)
    raise AssertionError(f"did not receive {wanted!r}; skipped={skipped}")


def recv_ws(ws: Any) -> dict[str, Any]:
    """Receive the next WS frame, asserting it is valid JSON with a type."""
    frame = ws.receive_json()
    assert isinstance(frame, dict) and frame.get("type"), frame
    return frame


@contextlib.contextmanager
def open_sky(
    client: TestClient,
    *,
    client_id: str | None = None,
    role: str = "creator",
    hello: bool = True,
    headers: dict[str, str] | None = None,
) -> Iterator[tuple[Any, str]]:
    """Open ``/ws/sky``; by default performs the hello handshake and awaits welcome."""
    cid = client_id or str(uuid.uuid4())
    url = f"/ws/sky?client_id={cid}&role={role}"
    with client.websocket_connect(url, headers=headers or {}) as ws:
        if hello:
            ws.send_json(hello_frame(cid, role=role))
            recv_until(ws, "welcome")
        yield ws, cid


def subscribe_sky(ws: Any, cid: str) -> dict[str, Any]:
    ws.send_json(ws_frame(cid, "subscribe", {"topics": ["sky"]}))
    frame, _skipped = recv_until(ws, "subscribed")
    return frame


def ping_pong(ws: Any, cid: str, *, ts: int = 1_764_734_425_000):
    """Send a ping and return ``(pong_frame, skipped_frames)``."""
    ws.send_json(ws_frame(cid, "ping", {"ts": ts}))
    return recv_until(ws, "pong")


# ---------------------------------------------------------------------------
# fixtures
# ---------------------------------------------------------------------------
#: One in-process TestClient / event loop for the whole session.  The app keeps
#: module-level asyncio primitives (``db.WRITE_LOCK``, ``ws.manager`` locks);
#: recreating the event loop for every test would bind them to the first loop and
#: explode with "Lock is bound to a different event loop" as soon as a request
#: contends.  Per-test isolation is achieved by resetting the SQLite database
#: (below) instead of restarting the application.
@pytest.fixture(scope="session")
def app_client() -> Iterator[TestClient]:
    with TestClient(app) as session_client:
        yield session_client


@pytest.fixture(autouse=True)
def test_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, app_client: TestClient) -> Iterator[Path]:
    """Give every test a freshly initialised, disposable data directory."""
    if db.is_initialized():
        db.close_db()
    data_root = tmp_path / "data"
    monkeypatch.setenv("SKETCH_DATA_DIR", str(data_root))
    monkeypatch.setattr(settings, "data_dir", data_root)
    monkeypatch.setattr(settings, "media_dir", data_root / "media")
    monkeypatch.setattr(settings, "db_path", data_root / "sketch_flight.db")
    monkeypatch.setattr(settings, "tmp_dir", data_root / "tmp")
    security.set_rate_limit_clock(None)
    security.get_rate_limiter().reset()
    settings.ensure_dirs()
    db.init_db()
    try:
        yield data_root
    finally:
        security.get_rate_limiter().reset()
        if db.is_initialized():
            db.close_db()


@pytest.fixture
def client(app_client: TestClient) -> TestClient:
    """The shared in-process TestClient bound to the per-test database."""
    return app_client


@pytest.fixture
def make_profile(client: TestClient):
    """Factory: create a profile and return its response entity."""
    counter = {"n": 0}

    def _make(
        name: str | None = None,
        color: str = "#38BDF8",
        avatar: str = "🐳",
        **overrides: Any,
    ) -> dict[str, Any]:
        counter["n"] += 1
        body: dict[str, Any] = {
            "name": name if name is not None else f"档案{counter['n']}",
            "color": color,
            "avatar": avatar,
        }
        body.update(overrides)
        response = client.post("/api/profiles", json=body)
        assert response.status_code == 201, response.text
        return response.json()["profile"]

    return _make


@pytest.fixture
def make_plane(client: TestClient):
    """Factory: create a plane under a profile and return its response entity."""
    counter = {"n": 0}

    def _make(profile_id: str, name: str | None = None, **overrides: Any) -> dict[str, Any]:
        counter["n"] += 1
        body = make_plane_body(
            profile_id,
            name=name if name is not None else f"飞机{counter['n']}号",
        )
        body.update(overrides)
        response = client.post("/api/planes", json=body)
        assert response.status_code == 201, response.text
        return response.json()["plane"]

    return _make
