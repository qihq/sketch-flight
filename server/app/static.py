"""前端静态托管 + SPA catch-all + dist 启动自检（CONTRACT §C.1 / §C.9 第 5 条）。

职责：
  1. ``app.mount("/assets", StaticFiles(...))`` 托管 Vite 构建产物（带 hash 的资源）；
  2. SPA catch-all：非 API / 非媒体前缀的 GET 一律回 ``index.html``，让 ``/screen``
     刷新也能命中前端路由（CONTRACT §A.2 裁定）；
  3. ``NON_SPA_PREFIXES`` 内的路径**不吞**，交给 FastAPI 走标准 404，保证
     ``/api/nope`` 返回统一 JSON 信封（C-01）；
  4. ``startup_dist_check()``：``web/dist/index.html`` 缺失且未设
     ``SKETCH_SKIP_DIST_CHECK=1`` → 日志中文原因 + ``SystemExit(1)``。

注意：本模块必须在**所有** API/WS 路由注册完之后再挂载（``mount_static``），
否则 catch-all 会抢占真实路由。
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Final

from fastapi import APIRouter, FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .config import settings
from .security import NON_SPA_PREFIXES

logger = logging.getLogger("sketch_flight.static")

router = APIRouter(tags=["static"])

#: 允许由 catch-all 直接落盘的静态文件后缀（其余路径 → index.html 交给前端路由）
STATIC_SUFFIXES: Final[frozenset[str]] = frozenset(
    {
        ".html",
        ".js",
        ".mjs",
        ".css",
        ".map",
        ".json",
        ".webmanifest",
        ".png",
        ".jpg",
        ".jpeg",
        ".gif",
        ".svg",
        ".ico",
        ".webp",
        ".woff",
        ".woff2",
        ".ttf",
        ".txt",
        ".xml",
    }
)

#: 需要「每次回源校验」的前端入口文件：Service Worker、注册脚本、入口 HTML、manifest。
#: 这些文件绝不能带长缓存，否则手机/PWA 会长期停在旧版本（v2.0.1 修复）。
NO_CACHE_NAMES: Final[frozenset[str]] = frozenset(
    {"sw.js", "sw-extra.js", "registerSW.js", "index.html", "manifest.webmanifest"}
)
NO_CACHE_HEADERS: Final[dict[str, str]] = {"Cache-Control": "no-store, max-age=0"}

#: SPA fallback 不得吞掉的路径首段（NON_SPA_PREFIXES 带前导斜杠，这里归一化）
RESERVED_PREFIXES: Final[frozenset[str]] = frozenset(
    item.strip("/").lower() for item in NON_SPA_PREFIXES if item.strip("/")
)

#: dist 缺失时的提示响应（HTTP 200 + JSON，方便本机直接看到中文原因）
DIST_MISSING_BODY: Final[dict[str, object]] = {
    "ok": False,
    "message": "前端产物缺失：web/dist/index.html 不存在，请先在 web/ 目录执行 npm run build",
    "hint": "或设置 SKETCH_SKIP_DIST_CHECK=1 仅启动 API（CONTRACT §C.9）",
}


# ---------------------------------------------------------------------------
# 启动自检（C.9 第 5 条）
# ---------------------------------------------------------------------------
def startup_dist_check() -> None:
    """检查 ``web/dist/index.html``；失败按契约 ``SystemExit(1)``。"""
    if settings.dist_available:
        logger.info("前端产物自检通过：web/dist/index.html 存在")
        return
    if settings.skip_dist_check:
        logger.warning(
            "SKETCH_SKIP_DIST_CHECK=1：web/dist 缺失，仅提供 /api、/media（本机开发模式）"
        )
        return
    logger.error(
        "启动自检失败：web/dist/index.html 不存在。"
        "请先在 web/ 执行 npm run build，或设 SKETCH_SKIP_DIST_CHECK=1 跳过（生产必须为 0）"
    )
    raise SystemExit(1)


def _dist_missing_response() -> JSONResponse:
    return JSONResponse(status_code=200, content=DIST_MISSING_BODY)


# ---------------------------------------------------------------------------
# SPA catch-all（放在最后注册）
# ---------------------------------------------------------------------------
@router.get("/{full_path:path}", include_in_schema=False)
async def spa_fallback(full_path: str):
    rel = (full_path or "").strip("/")
    head = rel.split("/", 1)[0].lower() if rel else ""

    # 1) API / 媒体 / WS / 文档前缀不吞 → 交给 FastAPI 抛 404（统一信封，C-01）
    if head and head in RESERVED_PREFIXES:
        raise HTTPException(status_code=404, detail="Not Found")

    # 2) dist 缺失：给中文 JSON 提示而不是 500
    if not settings.dist_available:
        return _dist_missing_response()

    dist_dir = settings.dist_dir
    index_html = settings.index_html

    # 3) 真实存在的静态文件直接回（防目录穿越：resolve 后必须仍在 dist 内）
    if rel:
        try:
            resolved = (dist_dir / rel).resolve()
            resolved.relative_to(dist_dir.resolve())
        except (OSError, ValueError):
            raise HTTPException(status_code=404, detail="Not Found") from None
        if resolved.is_file() and resolved.suffix.lower() in STATIC_SUFFIXES:
            headers: dict[str, str] | None = None
            if resolved.name in NO_CACHE_NAMES or resolved.name.startswith("workbox-"):
                headers = dict(NO_CACHE_HEADERS)
                if resolved.name == "sw.js":
                    # 允许根作用域：/sw.js 控制全站
                    headers["Service-Worker-Allowed"] = "/"
            return FileResponse(resolved, headers=headers)

    # 4) 其余路径 → index.html（前端 router 按 location.pathname 命中 / 或 /screen）
    return FileResponse(index_html, media_type="text/html", headers=dict(NO_CACHE_HEADERS))


# ---------------------------------------------------------------------------
# 挂载入口（main.py 在最后调用）
# ---------------------------------------------------------------------------
def mount_static(app: FastAPI) -> None:
    """挂 ``/assets`` 静态目录并注册 SPA catch-all（必须在所有 API 路由之后）。"""
    assets_dir: Path = settings.dist_dir / "assets"
    # check_dir=False：dist 尚未构建时也不在导入期抛错（由 startup_dist_check 兜底）
    app.mount("/assets", StaticFiles(directory=str(assets_dir), check_dir=False), name="assets")
    app.include_router(router)
    logger.info("静态托管已挂载：/assets + SPA catch-all（dist 可用=%s）", settings.dist_available)


__all__ = ["router", "mount_static", "startup_dist_check", "RESERVED_PREFIXES"]
