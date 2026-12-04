"""T05 自检：``/ws/sky`` 十项验收（CONTRACT §C.6 + IMPL-ADDENDUM A7-R-05）。

用法（在 ``server/`` 目录，用 venv 的 python 运行）::

    .venv\\Scripts\\python.exe scripts\\check_ws.py

行为：
  * 起 **独立** uvicorn 子进程 ``127.0.0.1:8002``（不占用/不影响 8000 上的服务）；
    数据目录重定向到系统临时目录（``SKETCH_DATA_DIR``），不碰 ``server/data``；
  * 两个 ``websockets`` 客户端 A(creator) / B(screen) 走完：
    hello→welcome → ping/pong → subscribe → ``POST /api/events`` 广播自反排除
    → pilot 冲突 → 非法 JSON 不断连 → 超订阅 → 非法 Origin 4403（含合法 Origin 正例）；
  * 每条打印 ``[PASS]/[FAIL]`` 与原始帧摘要；全过退出码 0，否则 1；退出前杀子进程、清临时目录。
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any

import websockets
from websockets.exceptions import ConnectionClosed

SERVER_DIR = Path(__file__).resolve().parents[1]
HOST = "127.0.0.1"
PORT = 8002
BASE_URL = f"http://{HOST}:{PORT}"
WS_URL = f"ws://{HOST}:{PORT}/ws/sky"
LOG_PATH = SERVER_DIR / "scripts" / ".smoke-logs" / "check_ws_8002.log"

A_ID = str(uuid.uuid4())
B_ID = str(uuid.uuid4())
PROFILE_ID = str(uuid.uuid4())

RESULTS: list[tuple[str, bool, str]] = []


# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------
def now_ms() -> int:
    return int(time.time() * 1000)


def dumps(frame: dict[str, Any]) -> str:
    return json.dumps(frame, ensure_ascii=False, separators=(",", ":"))


def envelope(kind: str, payload: dict[str, Any], source: str | None) -> dict[str, Any]:
    return {
        "v": 1,
        "id": str(uuid.uuid4()),
        "type": kind,
        "ts": now_ms(),
        "source_client_id": source,
        "payload": payload,
    }


def hello_frame(client_id: str, role: str, profile_id: str | None = None) -> dict[str, Any]:
    return envelope(
        "hello",
        {"client_id": client_id, "device_role": role, "profile_id": profile_id},
        client_id,
    )


def record(name: str, ok: bool, detail: str) -> None:
    RESULTS.append((name, ok, detail))
    mark = "PASS" if ok else "FAIL"
    print(f"[{mark}] {name} :: {detail}", flush=True)


SKIP_DEFAULT = frozenset({"presence"})


async def recv_type(
    ws: Any,
    want: str,
    *,
    timeout: float = 5.0,
    ignore: frozenset[str] = SKIP_DEFAULT,
    skipped: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """收帧直到 ``type == want``；``ignore`` 内的帧跳过（默认 presence）。"""
    deadline = time.monotonic() + timeout
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise asyncio.TimeoutError(f"等待 {want} 超时（{timeout}s）")
        raw = await asyncio.wait_for(ws.recv(), timeout=remaining)
        frame = json.loads(raw)
        if frame.get("type") == want:
            return frame
        if frame.get("type") in ignore:
            if skipped is not None:
                skipped.append(frame)
            continue
        raise AssertionError(f"期待 {want}，收到非预期帧：{dumps(frame)}")


async def collect(ws: Any, seconds: float) -> list[dict[str, Any]]:
    """在 ``seconds`` 内收集所有帧（含 presence），超时即返回。"""
    frames: list[dict[str, Any]] = []
    deadline = time.monotonic() + seconds
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return frames
        try:
            raw = await asyncio.wait_for(ws.recv(), timeout=remaining)
        except (asyncio.TimeoutError, TimeoutError):
            return frames
        frames.append(json.loads(raw))


async def connect(client_id: str, role: str, *, origin: str | None = None,
                  profile_id: str | None = None) -> Any:
    query = f"?role={role}&client_id={client_id}"
    if profile_id:
        query += f"&profile_id={profile_id}"
    kwargs: dict[str, Any] = {"open_timeout": 5, "close_timeout": 2}
    if origin is not None:
        kwargs["origin"] = origin
    return await websockets.connect(WS_URL + query, **kwargs)


# ---------------------------------------------------------------------------
# 子进程 / HTTP
# ---------------------------------------------------------------------------
def start_server(data_dir: Path) -> tuple[subprocess.Popen[bytes], Any]:
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["SKETCH_DATA_DIR"] = str(data_dir)
    env["SKETCH_ENV"] = "development"
    env.pop("WEB_CONCURRENCY", None)
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    log_file = open(LOG_PATH, "w", encoding="utf-8")  # noqa: SIM115 - 子进程 stdout 落盘
    proc = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "uvicorn",
            "app.main:app",
            "--host",
            HOST,
            "--port",
            str(PORT),
            "--workers",
            "1",
            "--log-level",
            "info",
        ],
        cwd=str(SERVER_DIR),
        env=env,
        stdout=log_file,
        stderr=subprocess.STDOUT,
    )
    return proc, log_file


def stop_server(proc: subprocess.Popen[bytes] | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
        with contextlib.suppress(Exception):
            proc.wait(timeout=5)


def wait_health(timeout: float = 30.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    last_error = "unknown"
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(BASE_URL + "/api/health", timeout=2) as resp:
                if resp.status == 200:
                    return json.loads(resp.read().decode("utf-8"))
                last_error = f"status={resp.status}"
        except urllib.error.URLError as exc:
            last_error = repr(exc)
        except Exception as exc:  # noqa: BLE001 - 启动竞态
            last_error = repr(exc)
        time.sleep(0.25)
    raise RuntimeError(f"8002 健康检查超时：{last_error}")


def post_event(client_id: str) -> tuple[int, str]:
    """POST /api/events（X-Client-Id=A）→ 触发广播；返回 (status, event_id)。"""
    event_id = str(uuid.uuid4())
    body = {
        "event_id": event_id,
        "type": "theme_change",
        "payload": {"type": "theme_change", "theme": "sunset"},
    }
    request = urllib.request.Request(
        BASE_URL + "/api/events",
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "X-Device-Role": "creator",
            "X-Client-Id": client_id,
        },
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=5) as resp:
        return resp.status, event_id


def tail_log(lines: int = 25) -> str:
    try:
        content = LOG_PATH.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return "(日志不可读)"
    return "\n".join(content[-lines:])


# ---------------------------------------------------------------------------
# 十项自检
# ---------------------------------------------------------------------------
async def main() -> int:
    data_root = Path(tempfile.mkdtemp(prefix="sketch_ws_check_"))
    data_dir = data_root / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    proc: subprocess.Popen[bytes] | None = None
    log_file: Any = None
    conn_a: Any = None
    conn_b: Any = None
    try:
        # [1] 起 8002 子进程 + /api/health
        proc, log_file = start_server(data_dir)
        health = await asyncio.to_thread(wait_health)
        record(
            "[1] uvicorn app.main:app --port 8002",
            health.get("ok") is True and health.get("db") == "ok",
            f"health={dumps(health)} log={LOG_PATH}",
        )

        # [2] A(creator)/B(screen) hello → welcome（v=1 / clients / server_time）
        conn_a = await connect(A_ID, "creator", profile_id=PROFILE_ID)
        conn_b = await connect(B_ID, "screen")
        await conn_a.send(dumps(hello_frame(A_ID, "creator", PROFILE_ID)))
        await conn_b.send(dumps(hello_frame(B_ID, "screen")))
        welcome_a = await recv_type(conn_a, "welcome")
        welcome_b = await recv_type(conn_b, "welcome")
        ok2 = (
            welcome_a.get("v") == 1
            and welcome_b.get("v") == 1
            and welcome_a.get("type") == "welcome"
            and welcome_a.get("payload", {}).get("clients") == 2
            and isinstance(welcome_a.get("payload", {}).get("server_time"), str)
        )
        print("       welcome_a =", dumps(welcome_a), flush=True)
        print("       welcome_b =", dumps(welcome_b), flush=True)
        record(
            "[2] 双连接 hello→welcome（v=1, clients=2, server_time 存在）",
            ok2,
            f"v={welcome_a.get('v')}/{welcome_b.get('v')} clients={welcome_a.get('payload', {}).get('clients')}",
        )

        # [3] ping → pong（payload.ts 原样回显）
        ping_payload = {"ts": 1764734425000}
        await conn_a.send(dumps(envelope("ping", ping_payload, A_ID)))
        pong = await recv_type(conn_a, "pong")
        ok3 = pong.get("v") == 1 and pong.get("payload", {}).get("ts") == ping_payload["ts"]
        print("       pong =", dumps(pong), flush=True)
        record("[3] ping→pong（ts 回显）", ok3, f"pong.payload.ts={pong.get('payload', {}).get('ts')}")

        # [4] subscribe{channels:["sky"]} → subscribed
        await conn_a.send(
            dumps(envelope("subscribe", {"channels": ["sky"]}, A_ID))
        )
        subscribed = await recv_type(conn_a, "subscribed")
        topics = subscribed.get("payload", {}).get("topics") or subscribed.get(
            "payload", {}
        ).get("channels")
        ok4 = subscribed.get("v") == 1 and topics == ["sky"]
        print("       subscribed =", dumps(subscribed), flush=True)
        record("[4] subscribe{channels:[sky]}→subscribed", ok4, f"topics={topics}")

        # [5] POST /api/events（X-Client-Id=A）→ A 收不到 / B 收到 event（B-01）
        status, event_id = await asyncio.to_thread(post_event, A_ID)
        event_frame = await recv_type(conn_b, "event")
        a_frames = await collect(conn_a, 0.8)
        a_got_event = [f for f in a_frames if f.get("type") == "event"]
        ok5 = (
            status == 202
            and event_frame.get("payload", {}).get("type") == "theme_change"
            and event_frame.get("source_client_id") == A_ID
            and not a_got_event
        )
        print("       POST /api/events status =", status, "event_id =", event_id, flush=True)
        print("       B.event =", dumps(event_frame), flush=True)
        print(
            "       A 在 0.8s 内收到的帧 =",
            dumps(a_frames) if a_frames else "[]",
            flush=True,
        )
        record(
            "[5] 广播自反排除：A 收 0 条 / B 收 1 条且 payload.type 存在",
            ok5,
            f"A.event={len(a_got_event)} B.payload.type={event_frame.get('payload', {}).get('type')}",
        )

        # [6] pilot_claim 冲突：A 占 X 后 B 同 X → B 收 WS_PILOT_CONFLICT
        plane_id = str(uuid.uuid4())
        await conn_a.send(dumps(envelope("pilot_claim", {"plane_id": plane_id}, A_ID)))
        # 同连接顺序处理：A 的 pong 到达 ⇒ 前面的 pilot_claim 已被处理
        await conn_a.send(dumps(envelope("ping", {"ts": now_ms()}, A_ID)))
        await recv_type(conn_a, "pong")
        await conn_b.send(dumps(envelope("pilot_claim", {"plane_id": plane_id}, B_ID)))
        conflict = await recv_type(conn_b, "error")
        ok6 = conflict.get("payload", {}).get("code") == "WS_PILOT_CONFLICT"
        print("       B.error =", dumps(conflict), flush=True)
        record(
            "[6] 同 plane_id 被他人占用 → WS_PILOT_CONFLICT",
            ok6,
            f"code={conflict.get('payload', {}).get('code')}",
        )

        # [7] 非法 JSON → WS_INVALID_MESSAGE 且连接不断（随后 ping 仍通）
        await conn_a.send("this-is-not-json{{{")
        invalid = await recv_type(conn_a, "error")
        await conn_a.send(dumps(envelope("ping", {"ts": 42}, A_ID)))
        pong_after = await recv_type(conn_a, "pong")
        ok7 = (
            invalid.get("payload", {}).get("code") == "WS_INVALID_MESSAGE"
            and pong_after.get("payload", {}).get("ts") == 42
        )
        print("       A.error =", dumps(invalid), flush=True)
        print("       连接未断：pong =", dumps(pong_after), flush=True)
        record(
            "[7] 非 JSON → WS_INVALID_MESSAGE 且不断连",
            ok7,
            f"code={invalid.get('payload', {}).get('code')} 后续 pong.ts={pong_after.get('payload', {}).get('ts')}",
        )

        # [8] subscribe 9 个频道 → WS_TOO_MANY_SUBSCRIPTIONS
        await conn_a.send(
            dumps(envelope("subscribe", {"channels": ["sky"] * 9}, A_ID))
        )
        too_many = await recv_type(conn_a, "error")
        ok8 = too_many.get("payload", {}).get("code") == "WS_TOO_MANY_SUBSCRIPTIONS"
        print("       A.error =", dumps(too_many), flush=True)
        record(
            "[8] subscribe 9 频道 → WS_TOO_MANY_SUBSCRIPTIONS",
            ok8,
            f"code={too_many.get('payload', {}).get('code')}",
        )

        # [9] 非法 Origin 握手 → close(4403)；合法同源 Origin 仍能 welcome
        bad_close_code: int | None = None
        bad_detail = ""
        try:
            bad = await websockets.connect(
                WS_URL, origin="http://evil.example", open_timeout=5, close_timeout=2
            )
            try:
                stray = await asyncio.wait_for(bad.recv(), timeout=3)
                bad_detail = f"违规 Origin 仍收到业务帧：{stray}"
            except ConnectionClosed as exc:
                bad_close_code = exc.rcvd.code if exc.rcvd is not None else exc.code
                bad_detail = f"违规 Origin close code={bad_close_code}"
            finally:
                with contextlib.suppress(Exception):
                    await bad.close()
        except Exception as exc:  # noqa: BLE001 - 握手直接失败也要记录
            bad_detail = f"握手阶段异常：{exc!r}"

        origin_client = str(uuid.uuid4())
        good = await connect(
            origin_client, "screen", origin=f"http://{HOST}:{PORT}"
        )
        try:
            await good.send(dumps(hello_frame(origin_client, "screen")))
            good_welcome = await recv_type(good, "welcome")
        finally:
            with contextlib.suppress(Exception):
                await good.close()
        ok9 = bad_close_code == 4403 and good_welcome.get("type") == "welcome"
        print("       ", bad_detail, flush=True)
        print("       合法 Origin welcome =", dumps(good_welcome), flush=True)
        record(
            "[9] 非法 Origin → close(4403)；同源 Origin 正常握手",
            ok9,
            f"bad_close={bad_close_code} good_type={good_welcome.get('type')}",
        )

        # [10] 清理 + 退出码 0
        with contextlib.suppress(Exception):
            await conn_a.close()
        with contextlib.suppress(Exception):
            await conn_b.close()
        conn_a = conn_b = None
        await asyncio.to_thread(stop_server, proc)
        proc = None
        ok10 = all(ok for _name, ok, _detail in RESULTS)
        record(
            "[10] 子进程清理 + 全部自检通过（退出码 0）",
            ok10,
            f"PASS {sum(1 for r in RESULTS if r[1])}/{len(RESULTS)}",
        )
    except Exception as exc:  # noqa: BLE001 - 把异常转成 FAIL 证据
        record("[fatal] 自检中断", False, f"{exc!r}\n----- 服务端日志尾部 -----\n{tail_log()}")
    finally:
        with contextlib.suppress(Exception):
            if conn_a is not None:
                await conn_a.close()
            if conn_b is not None:
                await conn_b.close()
        stop_server(proc)
        if log_file is not None:
            with contextlib.suppress(Exception):
                log_file.close()
        # Windows 上 sqlite/WAL 句柄释放有延迟：rmtree 失败重试几次（目录为空也删掉）
        for _ in range(10):
            shutil.rmtree(data_root, ignore_errors=True)
            if not data_root.exists():
                break
            time.sleep(0.2)

    passed = sum(1 for _name, ok, _detail in RESULTS if ok)
    total = len(RESULTS)
    print("-" * 78, flush=True)
    print(f"CHECK_WS: {passed}/{total} PASS", flush=True)
    failed = [name for name, ok, _detail in RESULTS if not ok]
    if failed:
        print("FAILED:", ", ".join(failed), flush=True)
        print("----- 服务端日志尾部 -----", flush=True)
        print(tail_log(), flush=True)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
