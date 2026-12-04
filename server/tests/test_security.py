"""Security / hardening tests (T17 / CONTRACT §C.3/§C.8/§C.9, A7, SPEC B-05/B-15).

Covers: security response headers, CSP conditional on production, /docs closure
in production, no stack/path leakage on 5xx, request-id propagation, rate
limiting (60 req/min + 10 events/s) and the /media + static exemptions.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import uuid

from conftest import SERVER_ROOT, assert_error_envelope, make_event_body, make_plane_body

from app import security

PROD_MARKER = "PROD_PROBE_JSON="

PROD_PROBE_SCRIPT = r"""
import json
from fastapi.testclient import TestClient
from app.main import app

client = TestClient(app)
version = client.get("/api/version")
print("PROD_PROBE_JSON=" + json.dumps({
    "docs": client.get("/docs").status_code,
    "redoc": client.get("/redoc").status_code,
    "openapi": client.get("/openapi.json").status_code,
    "version": version.status_code,
    "csp": version.headers.get("content-security-policy"),
    "xcto": version.headers.get("x-content-type-options"),
    "frame": version.headers.get("x-frame-options"),
}))
"""


# ---------------------------------------------------------------------------
# response headers
# ---------------------------------------------------------------------------
def test_security_headers_on_api(client):
    response = client.get("/api/version")
    assert response.status_code == 200
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["x-frame-options"] == "DENY"
    assert response.headers["referrer-policy"] == "no-referrer"
    assert response.headers["permissions-policy"] == (
        "geolocation=(), camera=(), microphone=(self)"
    )
    assert response.headers["cache-control"] == "no-store"
    assert response.headers.get("x-request-id")


def test_security_headers_are_present_on_error_envelopes(client):
    for response in (
        client.get("/api/definitely-not-a-route"),
        client.post("/api/profiles", json={"name": "x", "color": "nope"}),
    ):
        assert response.status_code in (400, 404)
        assert response.headers["x-content-type-options"] == "nosniff"
        assert response.headers["x-frame-options"] == "DENY"
        assert response.headers["cache-control"] == "no-store"
        assert response.headers.get("x-request-id")


def test_security_headers_on_media(client, make_profile, make_plane):
    from conftest import upload_asset

    plane = make_plane(make_profile()["id"])
    uploaded = upload_asset(client, plane["id"], data=b"\x89PNG\r\n\x1a\n" + b"hdr")
    assert uploaded.status_code == 201, uploaded.text
    url = uploaded.json()["asset"]["url"]

    response = client.get(url)
    assert response.status_code == 200
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["cache-control"] == "public, max-age=31536000, immutable"


def test_dev_environment_has_no_csp(client):
    """CSP is injected only in production (IMPL-ADDENDUM A7 item 5)."""
    response = client.get("/api/version")
    assert response.headers.get("content-security-policy") is None


# ---------------------------------------------------------------------------
# production: docs closed + CSP injected (subprocess keeps the main suite env)
# ---------------------------------------------------------------------------
def test_production_disables_docs_and_injects_csp(tmp_path):
    env = os.environ.copy()
    env.update(
        {
            "SKETCH_ENV": "production",
            "SKETCH_DATA_DIR": str(tmp_path / "prod-data"),
            "SKETCH_SKIP_DIST_CHECK": "1",
            "PYTHONPATH": str(SERVER_ROOT),
            "PYTHONIOENCODING": "utf-8",
        }
    )
    proc = subprocess.run(
        [sys.executable, "-c", PROD_PROBE_SCRIPT],
        cwd=str(SERVER_ROOT),
        env=env,
        capture_output=True,
        text=True,
        timeout=180,
        encoding="utf-8",
        errors="replace",
    )
    assert proc.returncode == 0, proc.stderr
    assert PROD_MARKER in proc.stdout, proc.stdout
    payload = json.loads(proc.stdout.split(PROD_MARKER, 1)[1].splitlines()[0])

    assert payload["docs"] == 404
    assert payload["redoc"] == 404
    assert payload["openapi"] == 404
    assert payload["version"] == 200
    assert payload["csp"] == security.CSP_POLICY
    assert "frame-ancestors 'none'" in payload["csp"]
    assert payload["xcto"] == "nosniff"
    assert payload["frame"] == "DENY"


def test_docs_enabled_in_development(client):
    docs = client.get("/docs")
    assert docs.status_code == 200
    assert "swagger" in docs.text.lower()


# ---------------------------------------------------------------------------
# no internals leak on 5xx
# ---------------------------------------------------------------------------
def test_500_response_does_not_leak_internals(client, monkeypatch):
    from fastapi.testclient import TestClient

    from app import repository
    from app.main import app

    def boom(*_args, **_kwargs):
        raise RuntimeError("secret internal marker /srv/sketch_flight/app/repository.py")

    monkeypatch.setattr(repository, "list_profiles", boom)

    raw_client = TestClient(app, raise_server_exceptions=False)
    try:
        response = raw_client.get("/api/profiles")
    finally:
        raw_client.close()

    envelope = assert_error_envelope(response, 500, "INTERNAL")
    text = response.text
    for leaked in ("Traceback", "RuntimeError", "secret internal marker", "repository.py",
                   str(SERVER_ROOT), "C:\\"):
        assert leaked not in text, f"leaked {leaked!r} in 5xx body: {text}"
    assert envelope["code"] == "INTERNAL"


# ---------------------------------------------------------------------------
# request id propagation
# ---------------------------------------------------------------------------
def test_request_id_is_echoed_and_unsafe_values_are_replaced(client):
    safe = "abcdefgh-1234"
    ok = client.get("/api/version", headers={"X-Request-Id": safe})
    assert ok.headers["x-request-id"] == safe

    error = client.get("/api/definitely-not-a-route", headers={"X-Request-Id": safe})
    assert_error_envelope(error, 404)
    assert error.headers["x-request-id"] == safe
    assert error.json()["error"]["request_id"] == safe

    unsafe = "not a valid request id with spaces"
    replaced = client.get("/api/version", headers={"X-Request-Id": unsafe})
    assert replaced.headers["x-request-id"] != unsafe
    assert len(replaced.headers["x-request-id"]) == 36  # uuid4


# ---------------------------------------------------------------------------
# rate limiting (§C.8 / C-11)
# ---------------------------------------------------------------------------
def test_rate_limit_requests_60_per_minute(client):
    security.get_rate_limiter().reset()
    client_id = str(uuid.uuid4())
    headers = {"X-Client-Id": client_id}

    codes = [client.get("/api/version", headers=headers).status_code for _ in range(61)]
    assert codes[:60] == [200] * 60, codes[:60]
    assert codes[60] == 429, codes

    limited = client.get("/api/version", headers=headers)
    envelope = assert_error_envelope(limited, 429, "RATE_LIMITED")
    assert envelope["code"] == "RATE_LIMITED"
    retry_after = int(limited.headers["retry-after"])
    assert retry_after >= 1


def test_rate_limit_events_10_per_second(client):
    security.get_rate_limiter().reset()
    headers = {"X-Client-Id": str(uuid.uuid4())}
    codes = []
    for _ in range(11):
        response = client.post("/api/events", json=make_event_body(type="tap",
                                                                  payload={"type": "tap"}),
                               headers=headers)
        codes.append(response.status_code)
    assert codes[:10] == [202] * 10, codes
    assert codes[10] == 429, codes


def test_media_and_static_are_exempt_from_api_rate_limit(client):
    security.get_rate_limiter().reset()
    client_id = str(uuid.uuid4())
    headers = {"X-Client-Id": client_id}
    for _ in range(61):
        client.get("/api/version", headers=headers)
    # /api is now limited for this key, but media/static bypass /api/*
    media = client.get("/media/not-a-valid-path.png", headers=headers)
    assert media.status_code == 400, media.status_code  # PATH_INVALID, not 429
    assert media.status_code != 429
    static = client.get("/", headers=headers)
    assert static.status_code == 200
