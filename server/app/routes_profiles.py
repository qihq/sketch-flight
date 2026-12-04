"""档案（profiles）REST 路由 —— CONTRACT §C.2.3 ~ §C.2.6（4 个端点）。

契约要点：
  * 成功响应形状：``{"profile": Profile}`` / ``{"items": [Profile...]}`` /
    ``{"deleted_planes": n}``；
  * 写端点必须 ``creator`` 角色（``X-Device-Role``），否则 ``403 ROLE_FORBIDDEN``；
  * ``include_deleted=true`` 只允许 creator（§C.2.3 错误行）；
  * ``PATCH`` 的 ``If-Match`` 必填，缺失 / 非整数 → ``400 INVALID_REQUEST``（§C.2.5）；
  * 冲突 → ``409 STALE_VERSION``（由 repository 抛 ``DomainError``）。
"""

from __future__ import annotations

from uuid import uuid4

from fastapi import APIRouter, Depends, Query, Request

from . import db, models, repository
from .errors import ApiError
from .security import parse_if_match, require_creator

router = APIRouter(tags=["profiles"])


# ---------------------------------------------------------------------------
# 内部小工具（路由层专用；不放进 repository/db，避免越界写别人的文件）
# ---------------------------------------------------------------------------
def _assert_creator(request: Request) -> None:
    """条件式角色校验（读端点带 ``include_deleted=true`` 时使用，§C.2.3）。

    ``device_role`` 由 ``main.DeviceRoleMiddleware``（或 security 的可选中间件）
    写入 ``request.state``；缺失时按 §C.4 缺省语义视作 ``creator``。
    """
    role = getattr(request.state, "device_role", None) or "creator"
    if role != "creator":
        raise ApiError("ROLE_FORBIDDEN", 403)


# ---------------------------------------------------------------------------
# GET /api/profiles（公开；include_deleted 仅 creator）
# ---------------------------------------------------------------------------
@router.get("/api/profiles", response_model=models.ProfileListOut)
async def list_profiles(
    request: Request,
    include_deleted: bool = Query(False),
) -> models.ProfileListOut:
    if include_deleted:
        _assert_creator(request)
    items = await db.run_read(repository.list_profiles, include_deleted=include_deleted)
    return models.ProfileListOut(items=items, count=len(items))


# ---------------------------------------------------------------------------
# POST /api/profiles（配额 8 + 缺省 sort 必须与 insert 同事务）
# ---------------------------------------------------------------------------
@router.post("/api/profiles", status_code=201, response_model=models.ProfileEnvelope)
async def create_profile(
    body: models.ProfileCreate,
    _role: str = Depends(require_creator),
) -> models.ProfileEnvelope:
    now = db.now_iso()

    def _create(conn):
        if repository.count_alive_profiles(conn) >= repository.PROFILE_QUOTA:
            raise ApiError("QUOTA_PROFILES", 409)
        sort = body.sort if body.sort is not None else repository.next_profile_sort(conn)
        return repository.insert_profile(
            conn,
            id=str(uuid4()),
            name=body.name,
            color=body.color,
            avatar=body.avatar,
            sort=sort,
            now=now,
        )

    profile = await db.run_write(_create)
    return models.ProfileEnvelope(profile=models.ProfileOut(**profile))


# ---------------------------------------------------------------------------
# PATCH /api/profiles/{profile_id}（If-Match CAS）
# ---------------------------------------------------------------------------
@router.patch("/api/profiles/{profile_id}", response_model=models.ProfileEnvelope)
async def patch_profile(
    profile_id: str,
    request: Request,
    body: models.ProfilePatch,
    _role: str = Depends(require_creator),
) -> models.ProfileEnvelope:
    expected_version = parse_if_match(request.headers.get("if-match"))
    profile = await db.run_write(
        repository.patch_profile,
        profile_id,
        patch=body.as_patch_dict(),
        expected_version=expected_version,
        now=db.now_iso(),
    )
    return models.ProfileEnvelope(profile=models.ProfileOut(**profile))


# ---------------------------------------------------------------------------
# DELETE /api/profiles/{profile_id}?cascade=true（软删；非空且未 cascade → 409）
# ---------------------------------------------------------------------------
@router.delete("/api/profiles/{profile_id}", response_model=models.DeletedPlanesOut)
async def delete_profile(
    profile_id: str,
    cascade: bool = Query(False),
    _role: str = Depends(require_creator),
) -> models.DeletedPlanesOut:
    deleted_planes = await db.run_write(
        repository.soft_delete_profile,
        profile_id,
        now=db.now_iso(),
        cascade=cascade,
    )
    return models.DeletedPlanesOut(deleted_planes=int(deleted_planes))


__all__ = ["router"]
