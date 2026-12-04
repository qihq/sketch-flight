"""素材（assets）与媒体文件路由 —— CONTRACT §C.2.13 / §C.2.14 / §C.2.16。

本文件负责 3 个端点：
  * ``GET  /api/planes/{id}/assets``   素材列表（只含未删，每项带 ``url``）
  * ``POST /api/planes/{id}/assets``   multipart 上传（sprite|original|audio）
  * ``GET  /media/{path:path}``        媒体字节（显式路由，**不用** ``StaticFiles`` 裸挂载）

安全约束（IMPL-ADDENDUM A7 / CONTRACT §C.5）：
  * 路径只允许 ``storage.resolve_media_path()`` 的 5 步校验产物；
  * 只服务未软删的 plane_assets 行（B-11），且路径与 DB 记录逐字一致；
  * 响应带 ``nosniff`` + 长缓存（sha8 内容寻址）；不列目录、不跟随软链逃逸。
"""

from __future__ import annotations

import logging
import re
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import APIRouter, Depends, File, Form, Request, Response, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from starlette.concurrency import run_in_threadpool

from . import db, models, repository, storage
from .config import settings
from .errors import ApiError, DomainError
from .security import require_creator

logger = logging.getLogger("sketch_flight.routes_media")

router = APIRouter(tags=["assets"])

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------
#: 允许的素材种类（CONTRACT §C.2.14）
ASSET_KINDS: tuple[str, ...] = ("sprite", "original", "audio")

#: 单文件硬上限 —— IMPL-ADDENDUM A5（裁决顺序第一，覆盖 CONTRACT §C.2.14 的旧阈值）：
#: sprite 128KB / original 3MB / audio 512KB。**路由层不重复卡**（由 storage 单一负责，
#: 见 T04-a 接口约定），这里只留总请求体上限兜底。
UPLOAD_CHUNK_SIZE = 64 * 1024
MAX_UPLOAD_BYTES = settings.max_multipart_body  # 8 MB（A5）

#: ``/media`` 相对路径正则（CONTRACT §C.2.16 第 1 步，逐字）：
#: ``<profile_id>/<YYYY-MM>/<plane_id>/<kind>-<sha8>.<ext>``
MEDIA_REL_PATTERN = re.compile(
    r"^[0-9a-f-]{36}/\d{4}-\d{2}/[0-9a-f-]{36}/"
    r"(sprite|original|audio)-[0-9a-f]{8}\.(png|jpg|jpeg|webp|m4a|webm)$"
)

#: 扩展名 → Content-Type 白名单（CONTRACT §C.2.16）
MEDIA_CONTENT_TYPES: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".m4a": "audio/mp4",
    ".webm": "audio/webm",
}


# ---------------------------------------------------------------------------
# 内部工具
# ---------------------------------------------------------------------------
async def _read_upload_capped(file: UploadFile) -> bytes:
    """分块读取上传内容；超过总上限立即中止（不把超大请求读进内存）。"""
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await file.read(UPLOAD_CHUNK_SIZE)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_UPLOAD_BYTES:
            raise ApiError("PAYLOAD_TOO_LARGE", 413)
        chunks.append(chunk)
    if total == 0:
        raise ApiError("ASSET_INVALID", 400)
    return b"".join(chunks)


def _cleanup_written_file(rel_path: str, existing: dict[str, Any] | None) -> None:
    """回滚本次新落的文件（仅当它不是既有行的路径时），避免脏文件。"""
    if existing is not None and str(existing.get("path")) == rel_path:
        return
    try:
        path = storage.resolve_media_path(rel_path)
    except Exception:  # pragma: no cover - 路径非法时无文件可清
        return
    try:
        path.unlink(missing_ok=True)
    except OSError:  # pragma: no cover - 清理失败不影响主错误
        logger.warning("清理临时上传文件失败（忽略）")


def _media_db_probe(conn, rel_path: str) -> bool:
    """B-11：素材行 / 所属飞机 / 所属档案任一已软删 → 不服务（404）。"""
    parts = rel_path.split("/")
    if len(parts) != 4:
        return False
    profile_id, _ym, plane_id, filename = parts
    kind = filename.split("-", 1)[0]

    plane = repository.get_plane(conn, plane_id, include_deleted=True)
    if plane is None or plane.get("deleted_at") is not None:
        return False
    if str(plane.get("profile_id")) != profile_id:
        return False
    if not repository.profile_is_alive(conn, profile_id):
        return False

    asset = repository.get_asset(conn, plane_id, kind, include_deleted=True)
    if asset is None or asset.get("deleted_at") is not None:
        return False
    # 内容寻址：只有 DB 记录的那一个路径可读，避免服务到重新上传后的旧文件
    return str(asset.get("path")) == rel_path


# ---------------------------------------------------------------------------
# GET /api/planes/{plane_id}/assets（只含未删素材）
# ---------------------------------------------------------------------------
@router.get("/api/planes/{plane_id}/assets", response_model=models.AssetListOut)
async def list_plane_assets(plane_id: str) -> models.AssetListOut:
    plane = await db.run_read(repository.get_plane, plane_id, include_deleted=True)
    if plane is None:
        raise ApiError("PLANE_NOT_FOUND", 404)
    if plane.get("deleted_at"):
        raise ApiError("PLANE_DELETED", 410)
    items = await db.run_read(repository.list_assets, plane_id)
    return models.AssetListOut(items=[models.AssetOut(**asset) for asset in items])


# ---------------------------------------------------------------------------
# POST /api/planes/{plane_id}/assets（multipart；201 新建 / 200 同 sha 复用）
# ---------------------------------------------------------------------------
@router.post(
    "/api/planes/{plane_id}/assets",
    response_model=models.AssetEnvelope,
)
async def upload_plane_asset(
    plane_id: str,
    kind: str = Form(...),
    file: UploadFile = File(...),
    _role: str = Depends(require_creator),
) -> Response:
    if kind not in ASSET_KINDS:
        raise ApiError("ASSET_INVALID", 400)

    plane = await db.run_read(repository.get_plane, plane_id, include_deleted=True)
    if plane is None:
        raise ApiError("PLANE_NOT_FOUND", 404)
    if plane.get("deleted_at"):
        raise ApiError("PLANE_DELETED", 410)

    # ① 收字节（先收完再落盘：sha256/复用/原子写由 storage 单一负责）
    data = await _read_upload_capped(file)
    mime = (file.content_type or "application/octet-stream").split(";", 1)[0].strip()

    # ② storage 落盘（同步 IO → 线程池；profile_id 决定 CONTRACT 的 4 段路径）
    #    校验/上限/复用/原子写全部由 storage 负责；其 ApiError(413/400/507) 直通信封。
    saved = await run_in_threadpool(
        storage.save_upload,
        plane_id,
        kind,
        data,
        mime,
        profile_id=str(plane["profile_id"]),
    )

    # ③ 同 kind 同 sha256 → 200 reused（内容寻址复用，不建新行）
    existing = await db.run_read(repository.get_asset, plane_id, kind, include_deleted=True)
    if (
        existing is not None
        and existing.get("deleted_at") is None
        and str(existing.get("sha256")) == str(saved.sha256)
    ):
        return JSONResponse(
            status_code=200,
            content=models.AssetEnvelope(
                asset=models.AssetOut(**existing), reused=True
            ).model_dump(),
        )

    # ④ 事务内 upsert 行；同 kind 不同 sha → 409 ASSET_KIND_EXISTS（回滚刚落的文件）
    try:
        asset = await db.run_write(
            repository.insert_asset,
            id=str(uuid4()),
            plane_id=plane_id,
            kind=kind,
            path=str(saved.rel_path),
            bytes_=int(saved.bytes),
            sha256=str(saved.sha256),
            mime=str(saved.mime),
            now=db.now_iso(),
        )
    except DomainError as exc:
        _cleanup_written_file(str(saved.rel_path), existing)
        raise exc

    return JSONResponse(
        status_code=201,
        content=models.AssetEnvelope(
            asset=models.AssetOut(**asset), reused=False
        ).model_dump(),
    )


# ---------------------------------------------------------------------------
# GET /media/{rel_path}（显式路由；带 nosniff + 长缓存）
# ---------------------------------------------------------------------------
@router.get("/media/{rel_path:path}", response_model=None)
async def serve_media(rel_path: str) -> FileResponse:
    # 1) 正则白名单（含 kind / 扩展名 / sha8 形状）
    if not MEDIA_REL_PATTERN.match(rel_path):
        raise ApiError("PATH_INVALID", 400)

    # 2) 路径安全 5 步校验（拒绝 .. / 绝对路径 / 盘符 / UNC / ADS / 保留名 / 尾点 / 逃逸）
    file_path: Path = storage.resolve_media_path(rel_path)

    # 3) 文件不存在
    if not file_path.is_file():
        raise ApiError("MEDIA_NOT_FOUND", 404)

    # 4) 软删对象不服务（B-11）
    alive = await db.run_read(_media_db_probe, rel_path)
    if not alive:
        raise ApiError("MEDIA_NOT_FOUND", 404)

    suffix = file_path.suffix.lower()
    media_type = MEDIA_CONTENT_TYPES.get(suffix)
    if media_type is None:  # pragma: no cover - 正则已限定扩展名
        raise ApiError("PATH_INVALID", 400)

    headers = {
        # sha8 内容寻址 → 可长缓存（CONTRACT §C.2.16 / §C.5）
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": "inline",
    }
    return FileResponse(file_path, media_type=media_type, headers=headers)


__all__ = ["router"]
