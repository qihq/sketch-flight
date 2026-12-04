"""SECURITY 复核修复的 7 项实跑复验（R-11 / R-12 / R-02 / CSP / R-25 相关）。

用法（在仓库根执行）::

    $env:PYTHONIOENCODING='utf-8'
    server\\.venv\\Scripts\\python.exe server\\scripts\\check_secfix.py

全部检查通过时退出码 0；任一 FAIL 退出码 1。脚本只使用标准库 + 项目既有依赖，
**不写真实数据目录**（临时目录），也不修改源码/测试。
"""

from __future__ import annotations

import json
import os
import struct
import sys
import tempfile
import uuid
import zlib
from pathlib import Path

SERVER_ROOT = Path(__file__).resolve().parents[1]
if str(SERVER_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVER_ROOT))

# 必须在导入 app.config 之前把数据目录指到临时位置（settings 是模块级单例）
os.environ["SKETCH_DATA_DIR"] = tempfile.mkdtemp(prefix="sf-secfix-")
os.environ["SKETCH_ENV"] = "development"
os.environ["WEB_CONCURRENCY"] = "1"

from fastapi import Depends, FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import security  # noqa: E402
from app.config import settings  # noqa: E402
from app.errors import register_exception_handlers  # noqa: E402
from app.main import app  # noqa: E402
from app.security import CSP_POLICY, SecurityHeadersMiddleware  # noqa: E402

RESULTS: list[tuple[str, bool, str]] = []


def record(name: str, ok: bool, evidence: str) -> None:
    RESULTS.append((name, ok, evidence))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}: {evidence}")


# ---------------------------------------------------------------------------
# 夹具构造（手写字节，不依赖 Pillow）
# ---------------------------------------------------------------------------
PNG_SIG = b"\x89PNG\r\n\x1a\n"


def png_chunk(kind: bytes, payload: bytes) -> bytes:
    return (
        struct.pack(">I", len(payload))
        + kind
        + payload
        + struct.pack(">I", zlib.crc32(kind + payload) & 0xFFFFFFFF)
    )


def make_png(width: int, height: int, *, rgba: tuple[int, int, int, int] = (56, 189, 248, 255)) -> bytes:
    """真实可解码的 RGBA PNG（zlib 压缩纯色），用于「正常图片」正向用例。"""
    raw = (bytes(rgba) * width + b"\x00") * height  # 每行前置 filter=0
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (
        PNG_SIG
        + png_chunk(b"IHDR", ihdr)
        + png_chunk(b"IDAT", zlib.compress(raw, 9))
        + png_chunk(b"IEND", b"")
    )


def make_png_bomb(width: int = 65535, height: int = 65535) -> bytes:
    """33 字节「尺寸炸弹」：签名 + IHDR 声称 65535×65535（无像素数据）。"""
    return PNG_SIG + png_chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))


def create_profile(client: TestClient, name: str) -> dict:
    resp = client.post("/api/profiles", json={"name": name, "color": "#38bdf8"})
    assert resp.status_code == 201, f"profile create failed: {resp.status_code} {resp.text}"
    return resp.json()["profile"]


def create_plane(client: TestClient, profile_id: str, name: str = "测试机") -> dict:
    body = {
        "id": str(uuid.uuid4()),
        "profile_id": profile_id,
        "name": name,
        "trail_color": "#38bdf8",
        "sound_kind": "jet",
        "active": 1,
    }
    resp = client.post("/api/planes", json=body)
    assert resp.status_code == 201, f"plane create failed: {resp.status_code} {resp.text}"
    return resp.json()["plane"]


def upload(client: TestClient, plane_id: str, data: bytes, *, kind: str = "sprite"):
    return client.post(
        f"/api/planes/{plane_id}/assets",
        data={"kind": kind},
        files={"file": ("sprite.png", data, "image/png")},
    )


def main() -> int:
    with TestClient(app) as client:
        # -- 1) R-11：NUL 名 → 400 ----------------------------------------
        resp = client.post("/api/profiles", json={"name": "x\u0000y", "color": "#38bdf8"})
        code = (resp.json().get("error") or {}).get("code")
        record("1 NUL 名 -> 400", resp.status_code == 400, f"status={resp.status_code} code={code}")

        # -- 2) R-11：bidi 覆写名 → 400 -----------------------------------
        resp = client.post("/api/profiles", json={"name": "a\u202eb", "color": "#38bdf8"})
        code = (resp.json().get("error") or {}).get("code")
        record("2 bidi 名 -> 400", resp.status_code == 400, f"status={resp.status_code} code={code}")

        # -- 3) R-11：正常中文名 → 201（未被误伤，NFC 入库） --------------
        resp = client.post("/api/profiles", json={"name": "试飞员", "color": "#38bdf8"})
        stored = (resp.json().get("profile") or {}).get("name")
        ok = resp.status_code == 201 and stored == "试飞员"
        record("3 正常中文名 -> 201", ok, f"status={resp.status_code} stored_name={stored!r}")

        profile = create_profile(client, "复验档案")
        plane = create_plane(client, profile["id"])

        # -- 4) R-12：33 字节 IHDR 尺寸炸弹 → 400 ASSET_INVALID -----------
        bomb = make_png_bomb()
        resp = upload(client, plane["id"], bomb)
        code = (resp.json().get("error") or {}).get("code")
        record(
            f"4 尺寸炸弹 PNG({len(bomb)}B, 65535x65535) -> 400",
            resp.status_code == 400 and code == "ASSET_INVALID",
            f"status={resp.status_code} code={code}",
        )

        # -- 5) R-12：正常 512×512 PNG（sprite 上限）→ 201 ----------------
        good = make_png(512, 512)
        resp = upload(client, plane["id"], good)
        asset = (resp.json().get("asset") or {}) if resp.headers.get("content-type", "").startswith("application/json") else {}
        ok = resp.status_code == 201 and asset.get("mime") == "image/png"
        record(
            "5 正常 512x512 PNG -> 201",
            ok,
            f"status={resp.status_code} bytes={len(good)} mime={asset.get('mime')}",
        )

        # -- 6) CSP：实际下发的头含 8 条新指令 ----------------------------
        required = [
            "object-src 'none'",
            "base-uri 'none'",
            "form-action 'none'",
            "frame-src 'none'",
            "font-src 'self' data:",
            "worker-src 'self' blob:",
            "manifest-src 'self'",
            "upgrade-insecure-requests",
        ]
        mini = FastAPI()

        @mini.get("/api/health")
        def _health() -> dict:
            return {"status": "ok"}

        with TestClient(SecurityHeadersMiddleware(mini, csp=True)) as csp_client:
            header = csp_client.get("/api/health").headers.get("content-security-policy", "")
        missing = [item for item in required if item not in header]
        record(
            "6 CSP 8 条新指令实际下发",
            not missing and header == CSP_POLICY,
            f"missing={missing} header_len={len(header)}",
        )

    # -- 7) R-02：访问码空放行 / 非空 403 ROLE_FORBIDDEN -------------------
    probe = FastAPI()
    register_exception_handlers(probe)  # 独立小应用也要有统一错误信封

    @probe.get("/probe")
    def _probe(_code: None = Depends(security.require_access_code)) -> dict:
        return {"ok": True}

    original = settings.access_code
    try:
        with TestClient(probe) as client:
            settings.access_code = None
            open_r = client.get("/probe")
            settings.access_code = "abc"
            missing_r = client.get("/probe")
            wrong_r = client.get("/probe", headers={"X-Access-Code": "nope"})
            right_r = client.get("/probe", headers={"X-Access-Code": "abc"})
        missing_code = (missing_r.json().get("error") or {}).get("code")
        wrong_code = (wrong_r.json().get("error") or {}).get("code")
        ok = (
            open_r.status_code == 200
            and missing_r.status_code == 403
            and missing_code == "ROLE_FORBIDDEN"
            and wrong_r.status_code == 403
            and wrong_code == "ROLE_FORBIDDEN"
            and right_r.status_code == 200
        )
        record(
            "7 访问码空放行 / 非空 403",
            ok,
            f"empty->{open_r.status_code} missing->{missing_r.status_code}/{missing_code} "
            f"wrong->{wrong_r.status_code}/{wrong_code} right->{right_r.status_code}",
        )
    finally:
        settings.access_code = original

    failed = [name for name, ok, _ in RESULTS if not ok]
    print(f"\ncheck_secfix: {len(RESULTS) - len(failed)}/{len(RESULTS)} PASS")
    if failed:
        print("FAILED: " + json.dumps(failed, ensure_ascii=False))
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
