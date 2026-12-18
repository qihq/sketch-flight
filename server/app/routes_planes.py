"""飞机（planes）REST 路由 —— CONTRACT §C.2.7 ~ §C.2.12（6 个端点）。

本文件负责：
  * ``GET    /api/planes``                 列表分页（profile_id 可选 / include_deleted 仅 creator）
  * ``POST   /api/planes``                 按 ``client_id`` 幂等 upsert（201 新建 / 200 已存在）
  * ``GET    /api/planes/{id}``            详情（软删 → 410 PLANE_DELETED）
  * ``PATCH  /api/planes/{id}``            ``If-Match`` CAS（冲突 → 409 STALE_VERSION）
  * ``DELETE /api/planes/{id}``            204 幂等软删
  * ``POST   /api/planes/{id}/restore``    恢复（幂等）
  * ``GET    /api/planes/{id}/download``   PNG 附件下载

素材端点（``GET/POST /api/planes/{id}/assets``）与 ``GET /media/{path}`` 在
``routes_media.py``；系统端点（health/version）在 ``main.py``。
"""

from __future__ import annotations

from urllib.parse import quote

from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.responses import FileResponse

from . import db, models, repository, storage
from .errors import ApiError
from .security import parse_if_match, require_creator

router = APIRouter(tags=["planes"])


# ---------------------------------------------------------------------------
# 内部小工具
# ---------------------------------------------------------------------------
def _assert_creator(request: Request) -> None:
    """条件式角色校验（``include_deleted=true`` 仅 creator，§C.2.7 / §C.2.9）。"""
    role = getattr(request.state, "device_role", None) or "creator"
    if role != "creator":
        raise ApiError("ROLE_FORBIDDEN", 403)


# ---------------------------------------------------------------------------
# GET /api/planes（分页；total 为当前过滤条件总数）
# ---------------------------------------------------------------------------
@router.get("/api/planes", response_model=models.PlaneListOut)
async def list_planes(
    request: Request,
    profile_id: str | None = Query(None),
    include_deleted: bool = Query(False),
    with_assets: bool = Query(False),
    limit: int = Query(repository.DEFAULT_PAGE_LIMIT, ge=1, le=repository.MAX_PAGE_LIMIT),
    cursor: str | None = Query(None),
) -> models.PlaneListOut:
    if include_deleted:
        _assert_creator(request)
    items, next_cursor, total = await db.run_read(
        repository.list_planes_page,
        profile_id=profile_id,
        include_deleted=include_deleted,
        limit=limit,
        cursor=cursor,
    )
    # v2.2 下行同步：`with_assets=true` 时一次请求带回素材（/api/* 限流 60/min，
    # 逐架 GET /api/planes/{id} 会撞限流）。默认 false，保持旧契约「列表 assets 留空」。
    if with_assets:
        for item in items:
            item["assets"] = await db.run_read(
                repository.list_assets, item["id"], include_deleted=include_deleted
            )
    return models.PlaneListOut(items=items, next_cursor=next_cursor, total=total)


# ---------------------------------------------------------------------------
# POST /api/planes（client_id 幂等 upsert；201 新建 / 200 已存在且不修改）
# ---------------------------------------------------------------------------
@router.post("/api/planes", status_code=201, response_model=models.PlaneCreateOut)
async def create_plane(
    body: models.PlaneCreate,
    response: Response,
    _role: str = Depends(require_creator),
) -> models.PlaneCreateOut:
    now = db.now_iso()
    plane, created = await db.run_write(
        repository.upsert_plane,
        id=body.id,
        client_id=body.resolved_client_id,
        profile_id=body.profile_id,
        name=body.name,
        trail_color=body.trail_color,
        sound_kind=body.sound_kind,
        flight_style=body.flight_style,
        contrail_color=body.contrail_color,
        active=int(body.active),
        created_at=body.created_at or now,
        updated_at=body.updated_at or now,
        now=now,
    )
    # 契约：新建 201 / 重复 200（默认装饰器状态码是 201，这里就地覆盖）
    response.status_code = 201 if created else 200
    return models.PlaneCreateOut(plane=models.PlaneOut(**plane), created=bool(created))


# ---------------------------------------------------------------------------
# GET /api/planes/{plane_id}（详情 + 未删素材；404 vs 410 用一次 include_deleted 判定）
# ---------------------------------------------------------------------------
@router.get("/api/planes/{plane_id}", response_model=models.PlaneDetailOut)
async def get_plane(
    plane_id: str,
    request: Request,
    include_deleted: bool = Query(False),
) -> models.PlaneDetailOut:
    if include_deleted:
        _assert_creator(request)
    plane = await db.run_read(repository.get_plane, plane_id, include_deleted=True)
    if plane is None:
        raise ApiError("PLANE_NOT_FOUND", 404)
    if plane.get("deleted_at") and not include_deleted:
        raise ApiError("PLANE_DELETED", 410)
    assets = await db.run_read(
        repository.list_assets, plane_id, include_deleted=include_deleted
    )
    return models.PlaneDetailOut(
        plane=models.PlaneOut(**plane),
        assets=[models.AssetOut(**asset) for asset in assets],
    )


# ---------------------------------------------------------------------------
# PATCH /api/planes/{plane_id}（If-Match CAS；飞机不能更换所属档案 B-03）
# ---------------------------------------------------------------------------
@router.patch("/api/planes/{plane_id}", response_model=models.PlaneEnvelope)
async def patch_plane(
    plane_id: str,
    request: Request,
    body: models.PlanePatch,
    _role: str = Depends(require_creator),
) -> models.PlaneEnvelope:
    expected_version = parse_if_match(request.headers.get("if-match"))
    plane = await db.run_write(
        repository.patch_plane,
        plane_id,
        patch=body.as_patch_dict(),
        expected_version=expected_version,
        now=db.now_iso(),
        client_updated_at=body.updated_at,
    )
    return models.PlaneEnvelope(plane=models.PlaneOut(**plane))


# ---------------------------------------------------------------------------
# DELETE /api/planes/{plane_id}（204；不存在 404，已删仍 204 —— B-06/B-14）
# ---------------------------------------------------------------------------
@router.delete("/api/planes/{plane_id}", status_code=204)
async def delete_plane(
    plane_id: str,
    request: Request,
    _role: str = Depends(require_creator),
) -> Response:
    # B-02 / CONTRACT §C.2.11：正被某 WS 连接 pilot_claim → 409 PLANE_IN_USE
    hub = getattr(request.app.state, "hub", None)
    if hub is not None and hub.is_claimed(plane_id):
        raise ApiError("PLANE_IN_USE")
    # soft_delete_plane：不存在 → DomainError(PLANE_NOT_FOUND) 404；已删 → False（幂等 204）
    await db.run_write(repository.soft_delete_plane, plane_id, now=db.now_iso())
    return Response(status_code=204)


# ---------------------------------------------------------------------------
# POST /api/planes/{plane_id}/restore（幂等；所属档案已删 → 410 PROFILE_DELETED）
# ---------------------------------------------------------------------------
@router.post("/api/planes/{plane_id}/restore", response_model=models.PlaneEnvelope)
async def restore_plane(
    plane_id: str,
    _role: str = Depends(require_creator),
) -> models.PlaneEnvelope:
    plane = await db.run_write(repository.restore_plane, plane_id, now=db.now_iso())
    return models.PlaneEnvelope(plane=models.PlaneOut(**plane))


# ---------------------------------------------------------------------------
# GET /api/planes/{plane_id}/download（sprite → PNG 附件；filename* UTF-8 编码）
# ---------------------------------------------------------------------------
@router.get("/api/planes/{plane_id}/download")
async def download_plane_png(plane_id: str) -> FileResponse:
    plane = await db.run_read(repository.get_plane, plane_id, include_deleted=True)
    if plane is None:
        raise ApiError("PLANE_NOT_FOUND", 404)
    if plane.get("deleted_at"):
        raise ApiError("PLANE_DELETED", 410)

    asset = await db.run_read(repository.get_asset_by_kind, plane_id, "sprite")
    if asset is None:
        raise ApiError("MEDIA_NOT_FOUND", 404)

    file_path = storage.resolve_media_path(str(asset["path"]))
    if not file_path.is_file():
        raise ApiError("MEDIA_NOT_FOUND", 404)

    # CONTRACT §C.2.15 逐字：attachment; filename*=UTF-8''<urlencoded(name)>.png
    filename = quote(f"{plane['name']}.png", safe="")
    headers = {
        "Content-Disposition": f"attachment; filename*=UTF-8''{filename}",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
    }
    return FileResponse(file_path, media_type="image/png", headers=headers)


__all__ = ["router"]
