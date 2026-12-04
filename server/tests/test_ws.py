"""WebSocket protocol tests (T17 / CONTRACT §C.6, SPEC B-01/B-02/B-07).

Everything runs through ``fastapi.testclient.TestClient.websocket_connect``
(in-process ASGI websocket transport, no port/binding needed).

One assertion is intentionally red: ``test_b02_delete_plane_while_piloted``
expects ``409 PLANE_IN_USE`` (CONTRACT §C.2.11 / SPEC B-02) but the current
implementation returns 204 because the REST layer has no access to the
in-memory pilot claims (already recorded as gap G1 in IMPL-BE-API §5.2).
"""

from __future__ import annotations

import uuid

import pytest
from starlette.testclient import WebSocketDisconnect

from conftest import (
    assert_error_envelope,
    fetch_one,
    make_event_body,
    make_plane_body,
    open_sky,
    ping_pong,
    recv_until,
    subscribe_sky,
    ws_frame,
)


# ---------------------------------------------------------------------------
# handshake / heartbeat / subscribe
# ---------------------------------------------------------------------------
def test_hello_is_answered_with_welcome(client):
    with open_sky(client, hello=False) as (ws, cid):
        ws.send_json(
            {
                "v": 1,
                "id": str(uuid.uuid4()),
                "type": "hello",
                "ts": 1_764_734_400_000,
                "source_client_id": cid,
                "payload": {"client_id": cid, "device_role": "creator"},
            }
        )
        welcome, _skipped = recv_until(ws, "welcome")
    assert welcome["v"] == 1
    assert welcome["type"] == "welcome"
    assert welcome["source_client_id"] is None
    payload = welcome["payload"]
    assert payload["server_version"] == "1.0.0"
    assert payload["heartbeat_s"] == 25
    assert "sky" in payload["topics"]
    assert uuid.UUID(str(welcome["id"]))


def test_ping_is_echoed_as_pong(client):
    with open_sky(client) as (ws, cid):
        pong, _skipped = ping_pong(ws, cid, ts=1_764_734_425_000)
    assert pong["type"] == "pong"
    assert pong["payload"]["ts"] == 1_764_734_425_000


def test_subscribe_sky(client):
    with open_sky(client) as (ws, cid):
        subscribed = subscribe_sky(ws, cid)
    assert subscribed["payload"]["topics"] == ["sky"]


def test_subscribe_unknown_topic_keeps_connection(client):
    with open_sky(client) as (ws, cid):
        ws.send_json(ws_frame(cid, "subscribe", {"topics": ["moon"]}))
        error, _skipped = recv_until(ws, "error")
        assert error["payload"]["code"] == "WS_INVALID_MESSAGE"
        # connection must stay usable after a protocol error
        pong, _skipped = ping_pong(ws, cid)
        assert pong["type"] == "pong"


def test_subscribe_over_limit_is_rejected(client):
    with open_sky(client) as (ws, cid):
        ws.send_json(ws_frame(cid, "subscribe", {"topics": ["sky"] * 9}))
        error, _skipped = recv_until(ws, "error")
    assert error["payload"]["code"] == "WS_TOO_MANY_SUBSCRIPTIONS"


def test_invalid_json_does_not_disconnect(client):
    with open_sky(client) as (ws, cid):
        ws.send_text("{this is not json")
        error, _skipped = recv_until(ws, "error")
        assert error["payload"]["code"] == "WS_INVALID_MESSAGE"
        pong, _skipped = ping_pong(ws, cid)
        assert pong["type"] == "pong"


def test_source_client_id_mismatch_is_rejected(client):
    with open_sky(client) as (ws, cid):
        frame = ws_frame(cid, "ping", {"ts": 1})
        frame["source_client_id"] = str(uuid.uuid4())
        ws.send_json(frame)
        error, _skipped = recv_until(ws, "error")
    assert error["payload"]["code"] == "WS_INVALID_MESSAGE"


# ---------------------------------------------------------------------------
# Origin check (IMPL-ADDENDUM A7-R-05)
# ---------------------------------------------------------------------------
def test_invalid_origin_is_closed_with_4403(client):
    cid = str(uuid.uuid4())
    with pytest.raises(WebSocketDisconnect) as excinfo:
        with client.websocket_connect(
            f"/ws/sky?client_id={cid}&role=creator",
            headers={"origin": "http://evil.example"},
        ) as ws:
            ws.receive_json()
    assert excinfo.value.code == 4403


# ---------------------------------------------------------------------------
# pilot claim (B-02 / C.6.3)
# ---------------------------------------------------------------------------
def test_pilot_claim_conflict_and_release(client):
    plane_id = str(uuid.uuid4())
    with open_sky(client) as (ws_a, cid_a), open_sky(client) as (ws_b, cid_b):
        # A claims silently: a following ping/pong proves the claim was handled
        ws_a.send_json(ws_frame(cid_a, "pilot_claim", {"plane_id": plane_id}))
        ping_pong(ws_a, cid_a)

        ws_b.send_json(ws_frame(cid_b, "pilot_claim", {"plane_id": plane_id}))
        conflict, _skipped = recv_until(ws_b, "error")
        assert conflict["payload"]["code"] == "WS_PILOT_CONFLICT"

        # A releases; then B can claim (again verified by A losing the claim)
        ws_a.send_json(ws_frame(cid_a, "pilot_release", {"plane_id": plane_id}))
        ping_pong(ws_a, cid_a)

        ws_b.send_json(ws_frame(cid_b, "pilot_claim", {"plane_id": plane_id}))
        ping_pong(ws_b, cid_b)

        ws_a.send_json(ws_frame(cid_a, "pilot_claim", {"plane_id": plane_id}))
        conflict_again, _skipped = recv_until(ws_a, "error")
        assert conflict_again["payload"]["code"] == "WS_PILOT_CONFLICT"


def test_b02_delete_plane_while_piloted_returns_409(client, make_profile, make_plane):
    """CONTRACT §C.2.11 / SPEC B-02: pilot_claim -> DELETE must be 409 PLANE_IN_USE."""
    plane = make_plane(make_profile()["id"])
    with open_sky(client) as (ws, cid):
        ws.send_json(ws_frame(cid, "pilot_claim", {"plane_id": plane["id"]}))
        ping_pong(ws, cid)  # barrier: claim processed
        response = client.delete(f"/api/planes/{plane['id']}")
        assert_error_envelope(response, 409, "PLANE_IN_USE")
        # release and prove the delete then goes through
        ws.send_json(ws_frame(cid, "pilot_release", {"plane_id": plane["id"]}))
        ping_pong(ws, cid)
    assert client.delete(f"/api/planes/{plane['id']}").status_code == 204


# ---------------------------------------------------------------------------
# B-01 event broadcast: sender excluded, duplicate not re-broadcasted
# ---------------------------------------------------------------------------
def test_b01_event_broadcast_excludes_sender(client):
    with open_sky(client) as (ws_a, cid_a), open_sky(client) as (ws_b, cid_b):
        subscribe_sky(ws_a, cid_a)
        subscribe_sky(ws_b, cid_b)

        event = make_event_body()
        accepted = client.post("/api/events", json=event, headers={"X-Client-Id": cid_a})
        assert accepted.status_code == 202, accepted.text

        received, _skipped = recv_until(ws_b, "event")
        assert received["id"] == event["event_id"]
        assert received["type"] == "event"
        assert received["source_client_id"] == cid_a
        assert received["payload"]["type"] == "launch"

        # A (the sender) must not receive its own event: the first business
        # frame after a ping is the pong, no event sneaks in before it.
        pong, skipped = ping_pong(ws_a, cid_a)
        seen_types = [frame["type"] for frame in skipped] + [pong["type"]]
        assert "event" not in seen_types, seen_types

        # audit column: exactly one receiver (B-01 ``broadcast_count``)
        row = fetch_one("SELECT broadcast_count FROM events WHERE event_id = ?", (event["event_id"],))
        assert row is not None and row["broadcast_count"] == 1

        # duplicate event id -> 200 duplicate, and no second broadcast
        duplicate = client.post("/api/events", json=event, headers={"X-Client-Id": cid_a})
        assert duplicate.status_code == 200
        assert duplicate.json() == {"duplicate": True}
        pong_b, skipped_b = ping_pong(ws_b, cid_b)
        seen_b = [frame["type"] for frame in skipped_b] + [pong_b["type"]]
        assert "event" not in seen_b, seen_b
        row = fetch_one("SELECT broadcast_count FROM events WHERE event_id = ?", (event["event_id"],))
        assert row["broadcast_count"] == 1


def test_event_without_websocket_client_still_accepted(client):
    """No WS subscriber connected: REST event is still committed and 202."""
    event = make_event_body(type="tap", payload={"type": "tap", "kind": "loop"})
    response = client.post("/api/events", json=event)
    assert response.status_code == 202, response.text
    assert fetch_one("SELECT event_id FROM events WHERE event_id = ?", (event["event_id"],))
