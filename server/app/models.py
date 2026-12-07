"""Pydantic v2 请求 / 响应模型（T03 数据层）。

契约来源（裁决顺序）：IMPL-ADDENDUM > CONTRACT > SPEC > DATA
  * ``CONTRACT.md §C.2``  —— 每个端点的字段级形状（逐字段）
  * ``CONTRACT.md §B.1``  —— 服务端实体 JSON（snake_case；``Bit = 0 | 1``）
  * ``schema.sql``        —— DDL 列名是字段名的唯一真源（1:1，不做 camelCase 转换）
  * ``IMPL-ADDENDUM.md A3`` —— API JSON 与 SQLite 列名统一 snake_case，后端不做 camel 转换

硬约束（本模块负责「能映射到 400 的校验」，413 见下方说明）：
  * 请求模型 ``extra="forbid"``：契约要求「服务端不接受 is_sample / deleted_at / version」，
    也要求 PATCH 里出现 profile_id/id/deleted_at 时 400，禁用额外字段即可整体覆盖。
  * 响应模型 ``extra="ignore"``：路由直接 ``PlaneOut(**row)``，DB 列增删不炸。
  * 名字按码点计数（等同前端 ``Array.from(name).length``）：profile 1–12、plane 1–16。
  * 颜色 ``^#[0-9a-fA-F]{6}$``，入库统一小写（schema.sql 注释：应用层统一小写）。
  * avatar 按 UTF-8 字节数 1..8（schema CHECK 同口径）。
  * ``sound_kind`` 未知值回退 ``jet``（SPEC §边界 Case，不报错）。
  * v2：``flight_style`` 是 4 值 ``Literal``（未知值 → 400 INVALID_REQUEST）；
    ``contrail_color`` 允许空串（未提取）或 ``#RRGGBB``，合法色统一小写入库。
  * ``event.type`` 6 种固定；``payload.type`` 若出现必须与 ``type`` 一致（C.7.5）。
  * **413 PAYLOAD_TOO_LARGE 不进模型**：Pydantic 校验失败只会走 errors.py 的
    RequestValidationError → 400 INVALID_REQUEST（全局处理器如此）。事件 payload 的
    32768 上限以 ``EventCreate.payload_too_large`` 暴露给路由，由路由抛
    ``ApiError("PAYLOAD_TOO_LARGE")`` 才能得到 413（C.2.17）。
"""

from __future__ import annotations

import json
import re
import unicodedata
import uuid
from datetime import datetime, timezone
from typing import Any, Final, Literal, TypeVar

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

from .errors import ApiError, DomainError

# ---------------------------------------------------------------------------
# 常量（与 schema.sql / CONTRACT / SPEC 对齐；改这里之前先改契约）
# ---------------------------------------------------------------------------
PROFILE_NAME_MIN_LEN = 1
PROFILE_NAME_MAX_LEN = 12
PLANE_NAME_MIN_LEN = 1
PLANE_NAME_MAX_LEN = 16
AVATAR_MIN_BYTES = 1
AVATAR_MAX_BYTES = 8
DEFAULT_AVATAR = "🙂"
DEFAULT_SOUND_KIND = "jet"
#: v2 飞行风格缺省值（老数据 / 老客户端不传时使用，SPEC v2 §4.1）
DEFAULT_FLIGHT_STYLE = "jet"

COLOR_PATTERN = r"^#[0-9a-fA-F]{6}$"
COLOR_RE = re.compile(COLOR_PATTERN)
#: v2 拉烟主色：允许空串（未提取，回退 trail_color）或 ``#RRGGBB``
CONTRAIL_COLOR_PATTERN = r"^(?:#[0-9a-fA-F]{6})?$"
CONTRAIL_COLOR_RE = re.compile(CONTRAIL_COLOR_PATTERN)

SOUND_KINDS: tuple[str, ...] = ("jet", "prop", "magic", "recorded")
#: v2 飞行风格白名单（与 schema.sql 的 CHECK 同口径）
FLIGHT_STYLES: tuple[str, ...] = ("jet", "prop", "rocket", "balloon")
ASSET_KINDS: tuple[str, ...] = ("sprite", "original", "audio")
EVENT_TYPES: tuple[str, ...] = (
    "launch",
    "tap",
    "theme_change",
    "plane_update",
    "plane_delete",
    "plane_restore",
)
SKY_THEMES: tuple[str, ...] = ("day", "sunset", "aurora", "night")

MAX_SORT = 1000
MAX_EVENT_PAYLOAD_CHARS = 32768
MAX_EVENT_PAYLOAD_BYTES = 32768

#: R-11 名字字符黑名单（闭区间）：控制字符 / 双向控制符 / 零宽字符 / BOM。
#: 允许中文与 emoji；只禁「肉眼不可见但会破坏顺序、终端或日志」的码点。
NAME_FORBIDDEN_RANGES: Final[tuple[tuple[int, int], ...]] = (
    (0x0000, 0x001F),  # C0 控制字符（含 NUL）
    (0x007F, 0x009F),  # DEL + C1 控制字符
    (0x200B, 0x200F),  # 零宽空格/连接符/LRM/RLM
    (0x202A, 0x202E),  # LRE/RLE/PDF/LRO/RLO（bidi 覆写）
    (0x2066, 0x2069),  # LRI/RLI/FSI/PDI（bidi 隔离）
    (0xFEFF, 0xFEFF),  # BOM / 零宽不换行空格
)
NAME_INVALID_MESSAGE: Final[str] = "名字里有不支持的字符"

SoundKind = Literal["jet", "prop", "magic", "recorded"]
FlightStyle = Literal["jet", "prop", "rocket", "balloon"]
AssetKind = Literal["sprite", "original", "audio"]
EventType = Literal[
    "launch",
    "tap",
    "theme_change",
    "plane_update",
    "plane_delete",
    "plane_restore",
]
Bit = Literal[0, 1]

ModelT = TypeVar("ModelT", bound=BaseModel)

# 特殊约定：request/response 两种基类，避免 extra 策略混淆
_REQUEST_CONFIG = ConfigDict(extra="forbid")
_RESPONSE_CONFIG = ConfigDict(extra="ignore")


# ---------------------------------------------------------------------------
# 校验原语（同时导出给路由做「精确错误码」预校验）
# ---------------------------------------------------------------------------
def _has_forbidden_name_char(text: str) -> bool:
    """R-11：任一码点落在 :data:`NAME_FORBIDDEN_RANGES` → True。"""
    for ch in text:
        code = ord(ch)
        for low, high in NAME_FORBIDDEN_RANGES:
            if low <= code <= high:
                return True
    return False


def validate_name(value: str, *, min_len: int, max_len: int) -> str:
    """NFC 归一化 + 字符黑名单 + trim 后按码点计数；不合法拒绝。

    规则（SECURITY R-11 / SECURITY-VERIFY F-01）：
      * 先 ``unicodedata.normalize("NFC", s)``（组合字符统一，入库即规范形式）；
      * 拒绝 :data:`NAME_FORBIDDEN_RANGES` 内的控制字符 / bidi 控制符 / 零宽字符 /
        BOM —— 这类字符肉眼不可见，却可截断日志、反转显示顺序；
      * 拒绝首尾空白（内部空格允许）；长度按 ``len()``（= 前端 ``Array.from`` 口径）。

    错误码：字符类违规抛 ``ApiError("INVALID_NAME")``（Pydantic 只包装
    ``ValueError``，故它会直达全局处理器 → 精确 400 ``INVALID_NAME``）；
    长度类违规仍抛 ``ValueError``（保持既有 400 ``INVALID_REQUEST`` 语义）。
    """
    if not isinstance(value, str):
        raise ValueError("名字必须是字符串")
    text = unicodedata.normalize("NFC", value)
    if _has_forbidden_name_char(text):
        raise ApiError("INVALID_NAME", message=NAME_INVALID_MESSAGE)
    trimmed = text.strip()
    if not (min_len <= len(trimmed) <= max_len):
        raise ValueError(f"名字需要 {min_len}–{max_len} 个字符")
    if trimmed != text:  # 首尾空白（纯空白已在长度校验里按空名拒绝）
        raise ApiError("INVALID_NAME", message=NAME_INVALID_MESSAGE)
    return trimmed


def validate_profile_name(value: str) -> str:
    return validate_name(value, min_len=PROFILE_NAME_MIN_LEN, max_len=PROFILE_NAME_MAX_LEN)


def validate_plane_name(value: str) -> str:
    return validate_name(value, min_len=PLANE_NAME_MIN_LEN, max_len=PLANE_NAME_MAX_LEN)


def validate_color(value: str) -> str:
    """``^#[0-9a-fA-F]{6}$``；统一小写入库。"""
    if not isinstance(value, str) or COLOR_RE.match(value) is None:
        raise ValueError("颜色必须是 #RRGGBB")
    return value.lower()


def validate_contrail_color(value: str) -> str:
    """v2 拉烟主色：空串（未提取）或 ``^#[0-9a-fA-F]{6}$``；合法颜色统一小写入库。

    与 ``validate_color`` 的区别只在于「允许空串」——空串表示画作主色尚未提取，
    前端回退用 ``trail_color``；非法值仍抛 ``ValueError``（→ 400 INVALID_REQUEST）。
    """
    if not isinstance(value, str):
        raise ValueError("拉烟主色必须是字符串")
    if value == "":
        return ""
    if COLOR_RE.match(value) is None:
        raise ValueError("拉烟主色必须是空串或 #RRGGBB")
    return value.lower()


def validate_avatar(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError("头像必须是字符串")
    size = len(value.encode("utf-8"))
    if not (AVATAR_MIN_BYTES <= size <= AVATAR_MAX_BYTES):
        raise ValueError(f"头像 UTF-8 字节数需要 {AVATAR_MIN_BYTES}–{AVATAR_MAX_BYTES}")
    return value


def normalize_uuid(value: str) -> str:
    """规范化为小写带连字符的 UUID 字符串（schema 里 id 都是 UUIDv4）。"""
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, AttributeError, TypeError) as exc:  # noqa: TRY003
        raise ValueError("必须是 UUID 字符串") from exc


def normalize_sound_kind(value: str) -> str:
    """未知 sound_kind → 回退 ``jet``（SPEC §边界 Case，不返回 400）。"""
    text = str(value).strip().lower() if value is not None else ""
    return text if text in SOUND_KINDS else DEFAULT_SOUND_KIND


def normalize_iso_timestamp(value: str) -> str:
    """把任意 ISO8601 归一为存储口径 ``YYYY-MM-DDTHH:MM:SS.mmmZ``（UTC）。"""
    try:
        parsed = datetime.fromisoformat(str(value).strip().replace("Z", "+00:00"))
    except ValueError as exc:  # noqa: TRY003
        raise ValueError("时间必须是 ISO8601") from exc
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _error_code_for(exc: ValidationError) -> str:
    """把 Pydantic 校验错误映射到 SPEC 拒绝码（能精确到 INVALID_NAME 就精确）。"""
    for err in exc.errors():
        loc = tuple(err.get("loc") or ())
        if "name" in loc:
            return "INVALID_NAME"
    return "INVALID_REQUEST"


def parse_request(model_cls: type[ModelT], data: Any) -> ModelT:
    """``model_validate`` + 拒绝码映射；抛 ``DomainError``（路由层直接放行给全局处理器）。

    用途：路由若想对「名字超长 → ``400 INVALID_NAME``」而不是笼统的
    ``400 INVALID_REQUEST``，用 ``body: dict = Body(...)`` + 本函数解析即可。
    用普通 ``body: ProfileCreate`` 声明也能工作，只是名字错误会退化为 INVALID_REQUEST。
    """
    try:
        return model_cls.model_validate(data)
    except ValidationError as exc:
        raise DomainError(_error_code_for(exc)) from exc


# ---------------------------------------------------------------------------
# 基础模型
# ---------------------------------------------------------------------------
class _RequestModel(BaseModel):
    model_config = _REQUEST_CONFIG


class _ResponseModel(BaseModel):
    model_config = _RESPONSE_CONFIG


# ---------------------------------------------------------------------------
# Profile（profiles 表）
# ---------------------------------------------------------------------------
class ProfileCreate(_RequestModel):
    """``POST /api/profiles`` 请求体（CONTRACT §C.2.4）。"""

    name: str
    color: str
    avatar: str = DEFAULT_AVATAR
    sort: int | None = Field(default=None, ge=0, le=MAX_SORT)

    @field_validator("name")
    @classmethod
    def _check_name(cls, value: str) -> str:
        return validate_profile_name(value)

    @field_validator("color")
    @classmethod
    def _check_color(cls, value: str) -> str:
        return validate_color(value)

    @field_validator("avatar")
    @classmethod
    def _check_avatar(cls, value: str) -> str:
        return validate_avatar(value)


class ProfilePatch(_RequestModel):
    """``PATCH /api/profiles/{id}`` 请求体；至少一个字段（CONTRACT §C.2.5）。"""

    name: str | None = None
    color: str | None = None
    avatar: str | None = None
    sort: int | None = Field(default=None, ge=0, le=MAX_SORT)

    @field_validator("name")
    @classmethod
    def _check_name(cls, value: str | None) -> str | None:
        return None if value is None else validate_profile_name(value)

    @field_validator("color")
    @classmethod
    def _check_color(cls, value: str | None) -> str | None:
        return None if value is None else validate_color(value)

    @field_validator("avatar")
    @classmethod
    def _check_avatar(cls, value: str | None) -> str | None:
        return None if value is None else validate_avatar(value)

    @model_validator(mode="after")
    def _at_least_one(self) -> "ProfilePatch":
        if self.name is None and self.color is None and self.avatar is None and self.sort is None:
            raise ValueError("至少要提供一个字段")
        return self

    def as_patch_dict(self) -> dict[str, Any]:
        """只含显式给出的字段（None 不落 SQL 的 COALESCE）。"""
        return self.model_dump(exclude_none=True)


class ProfileOut(_ResponseModel):
    """Profile 响应实体（CONTRACT §B.1；时间 UTC ISO8601 ms）。"""

    id: str
    name: str
    color: str
    avatar: str = DEFAULT_AVATAR
    sort: int = 0
    version: int = 1
    deleted_at: str | None = None
    created_at: str
    updated_at: str


# ---------------------------------------------------------------------------
# Plane（planes 表）
# ---------------------------------------------------------------------------
class PlaneCreate(_RequestModel):
    """``POST /api/planes`` 请求体（CONTRACT §C.2.8；幂等 upsert 主通道）。

    注意：``client_id`` 可省略（缺省 = id）；若给出且 ≠ id → ``400 INVALID_REQUEST``。
    契约表里的 ``rotation`` / ``muted`` 是前端校准/设置态（引擎 ``rotation45``、
    ``localStorage.muted``），**不是 planes 列**，故不在此模型内。
    """

    id: str
    client_id: str | None = None
    profile_id: str
    name: str
    trail_color: str
    sound_kind: SoundKind = DEFAULT_SOUND_KIND  # type: ignore[assignment]
    # v2（向下兼容）：老客户端不传 → 'jet' / ''（SPEC v2 §4.1 / §4.2）
    flight_style: FlightStyle = "jet"
    contrail_color: str = ""
    active: Bit = 1
    created_at: str | None = None
    updated_at: str | None = None

    @field_validator("id", "client_id", "profile_id", mode="before")
    @classmethod
    def _uuid_fields(cls, value: Any) -> Any:
        return None if value is None else normalize_uuid(value)

    @field_validator("name")
    @classmethod
    def _check_name(cls, value: str) -> str:
        return validate_plane_name(value)

    @field_validator("trail_color")
    @classmethod
    def _check_color(cls, value: str) -> str:
        return validate_color(value)

    @field_validator("sound_kind", mode="before")
    @classmethod
    def _check_sound_kind(cls, value: Any) -> str:
        return normalize_sound_kind(value)

    @field_validator("contrail_color")
    @classmethod
    def _check_contrail_color(cls, value: str) -> str:
        return validate_contrail_color(value)

    @field_validator("created_at", "updated_at")
    @classmethod
    def _check_ts(cls, value: str | None) -> str | None:
        return None if value is None else normalize_iso_timestamp(value)

    @model_validator(mode="after")
    def _client_id_matches_id(self) -> "PlaneCreate":
        if self.client_id is None:
            self.client_id = self.id
        elif self.client_id != self.id:
            raise ValueError("client_id 必须等于 id")
        return self

    @property
    def resolved_client_id(self) -> str:
        return self.client_id or self.id


class PlanePatch(_RequestModel):
    """``PATCH /api/planes/{id}`` 请求体（CONTRACT §C.2.10）。

    ``extra="forbid"`` 直接覆盖契约要求：出现 ``profile_id`` / ``id`` / ``deleted_at``
    （或其它未知字段）→ 400 INVALID_REQUEST（飞机不能更换所属档案，B-03）。
    """

    name: str | None = None
    trail_color: str | None = None
    sound_kind: SoundKind | None = None
    # v2：两字段可更新；contrail_color 显式传 '' 表示清空（COALESCE 下 '' 不是 NULL）
    flight_style: FlightStyle | None = None
    contrail_color: str | None = None
    active: Bit | None = None
    updated_at: str | None = None  # 只参与 LWW 比较，服务端不落库

    @field_validator("name")
    @classmethod
    def _check_name(cls, value: str | None) -> str | None:
        return None if value is None else validate_plane_name(value)

    @field_validator("trail_color")
    @classmethod
    def _check_color(cls, value: str | None) -> str | None:
        return None if value is None else validate_color(value)

    @field_validator("sound_kind", mode="before")
    @classmethod
    def _check_sound_kind(cls, value: Any) -> Any:
        return None if value is None else normalize_sound_kind(value)

    @field_validator("contrail_color")
    @classmethod
    def _check_contrail_color(cls, value: str | None) -> str | None:
        return None if value is None else validate_contrail_color(value)

    @field_validator("updated_at")
    @classmethod
    def _check_ts(cls, value: str | None) -> str | None:
        return None if value is None else normalize_iso_timestamp(value)

    @model_validator(mode="after")
    def _at_least_one(self) -> "PlanePatch":
        if (
            self.name is None
            and self.trail_color is None
            and self.sound_kind is None
            and self.flight_style is None
            and self.contrail_color is None
            and self.active is None
            and self.updated_at is None
        ):
            raise ValueError("至少要提供一个字段")
        return self

    def as_patch_dict(self) -> dict[str, Any]:
        return self.model_dump(exclude_none=True, exclude={"updated_at"})


class PlaneOut(_ResponseModel):
    """Plane 响应实体（CONTRACT §B.1；``active``/``is_sample`` 为 ``Bit = 0 | 1``）。

    ``assets`` 是便利字段：列表端点留空，详情端点由路由填充（CONTRACT §C.2.9）。
    """

    id: str
    client_id: str
    profile_id: str
    name: str
    trail_color: str
    sound_kind: str
    # v2：老库/老记录缺列时回退默认值（响应模型 extra="ignore" 的向下兼容策略）
    flight_style: FlightStyle = "jet"
    contrail_color: str = ""
    active: Bit = 1  # type: ignore[assignment]
    is_sample: Bit = 0  # type: ignore[assignment]
    version: int = 1
    deleted_at: str | None = None
    created_at: str
    updated_at: str
    assets: list["AssetOut"] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Asset（plane_assets 表）
# ---------------------------------------------------------------------------
class AssetOut(_ResponseModel):
    """素材实体：``path`` 与 ``url`` 同时回显（CONTRACT §B.1 逐字要求，前端只用 url）。"""

    id: str
    plane_id: str
    kind: AssetKind
    path: str
    bytes: int
    sha256: str
    mime: str
    created_at: str
    deleted_at: str | None = None
    url: str


# ---------------------------------------------------------------------------
# Event（events 表；POST /api/events）
# ---------------------------------------------------------------------------
class EventCreate(_RequestModel):
    """``POST /api/events`` 请求体（CONTRACT §C.2.17 / §C.7.5）。

    ``source_client_id`` 对应 DB 列（B-01 广播排除自己）；通常由路由从
    ``X-Client-Id`` 头注入，放请求体也接受（不改变语义）。
    """

    event_id: str
    type: EventType
    payload: dict[str, Any]
    profile_id: str | None = None
    plane_id: str | None = None
    source_client_id: str | None = None

    @field_validator("event_id", "profile_id", "plane_id", mode="before")
    @classmethod
    def _uuid_fields(cls, value: Any) -> Any:
        return None if value is None else normalize_uuid(value)

    @model_validator(mode="after")
    def _payload_type_matches(self) -> "EventCreate":
        inner = self.payload.get("type")
        if inner is not None and str(inner) != self.type:
            raise ValueError("payload.type 必须与 type 一致")
        return self

    # -- 序列化（DB 存 payload_json）-------------------------------------
    @property
    def payload_json(self) -> str:
        return json.dumps(self.payload, ensure_ascii=False, separators=(",", ":"), default=str)

    @property
    def payload_char_len(self) -> int:
        return len(self.payload_json)

    @property
    def payload_byte_len(self) -> int:
        return len(self.payload_json.encode("utf-8"))

    @property
    def payload_too_large(self) -> bool:
        """True → 路由必须抛 ``ApiError("PAYLOAD_TOO_LARGE")``（413）。"""
        return (
            self.payload_char_len > MAX_EVENT_PAYLOAD_CHARS
            or self.payload_byte_len > MAX_EVENT_PAYLOAD_BYTES
        )


# ---------------------------------------------------------------------------
# 响应信封（CONTRACT §C.2 逐端点）
# ---------------------------------------------------------------------------
class HealthOut(_ResponseModel):
    """``GET /api/health``：必须含这 4 个字段。"""

    ok: bool = True
    db: str = "ok"
    version: str
    time: str


class VersionOut(_ResponseModel):
    version: str
    api_version: str = "1"


class ProfileEnvelope(_ResponseModel):
    profile: ProfileOut


class ProfileListOut(_ResponseModel):
    items: list[ProfileOut]
    count: int = 0


class PlaneEnvelope(_ResponseModel):
    plane: PlaneOut


class PlaneCreateOut(_ResponseModel):
    plane: PlaneOut
    created: bool


class PlaneListOut(_ResponseModel):
    """``GET /api/planes``（CONTRACT §C.2.7：``items`` + ``next_cursor`` + ``total``）。"""

    items: list[PlaneOut]
    next_cursor: str | None = None
    total: int = 0

    @property
    def count(self) -> int:
        """``total`` 的别名（旧骨架/UI 的 ``count`` 口径沿用）。"""
        return self.total


class PlaneDetailOut(_ResponseModel):
    plane: PlaneOut
    assets: list[AssetOut] = Field(default_factory=list)


class AssetEnvelope(_ResponseModel):
    asset: AssetOut
    reused: bool = False


class AssetListOut(_ResponseModel):
    items: list[AssetOut]


class DeletedPlanesOut(_ResponseModel):
    deleted_planes: int = 0


class EventAcceptedOut(_ResponseModel):
    accepted: bool = True


class EventDuplicateOut(_ResponseModel):
    duplicate: bool = True


__all__ = [
    # 常量
    "ASSET_KINDS",
    "AVATAR_MAX_BYTES",
    "COLOR_PATTERN",
    "CONTRAIL_COLOR_PATTERN",
    "DEFAULT_AVATAR",
    "DEFAULT_FLIGHT_STYLE",
    "DEFAULT_SOUND_KIND",
    "EVENT_TYPES",
    "FLIGHT_STYLES",
    "MAX_EVENT_PAYLOAD_BYTES",
    "MAX_EVENT_PAYLOAD_CHARS",
    "MAX_SORT",
    "PLANE_NAME_MAX_LEN",
    "PROFILE_NAME_MAX_LEN",
    "SKY_THEMES",
    "SOUND_KINDS",
    "AssetKind",
    "Bit",
    "EventType",
    "FlightStyle",
    "SoundKind",
    # 校验原语
    "normalize_iso_timestamp",
    "normalize_sound_kind",
    "normalize_uuid",
    "parse_request",
    "validate_avatar",
    "validate_color",
    "validate_contrail_color",
    "validate_name",
    "validate_plane_name",
    "validate_profile_name",
    # 请求模型
    "EventCreate",
    "PlaneCreate",
    "PlanePatch",
    "ProfileCreate",
    "ProfilePatch",
    # 响应模型
    "AssetEnvelope",
    "AssetListOut",
    "AssetOut",
    "DeletedPlanesOut",
    "EventAcceptedOut",
    "EventDuplicateOut",
    "HealthOut",
    "PlaneCreateOut",
    "PlaneDetailOut",
    "PlaneEnvelope",
    "PlaneListOut",
    "PlaneOut",
    "ProfileEnvelope",
    "ProfileListOut",
    "ProfileOut",
    "VersionOut",
]
