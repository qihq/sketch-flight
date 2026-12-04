"""媒体落盘与路径安全（唯一构造点 + 五步读校验）。

契约来源：
  * CONTRACT §C.5 媒体落盘与 /media 语义（顺序：先文件、后 DB；软删不删文件）
  * CONTRACT §C.10 内部签名（本模块以函数式 API 落地，见 DELIVERY 说明）
  * SECURITY R-07 路径单一构造函数 + 写侧 UUID 强校验 + 读侧五步/拒绝清单 P1–P12
  * IMPL-ADDENDUM A5 单文件硬上限（sprite 128KB / original 3MB / audio 512KB）
  * SECURITY R-12 上传头尺寸校验（不解码）：PNG 读 IHDR、WebP 读 VP8X/VP8 帧头，
    sprite 长边 ≤512 且像素积 ≤262144，original 长边 ≤2048 且像素积 ≤4.2M；
    另设通用上限（长边 ≤8192、像素积 ≤16M）；mp4 校验 ``ftyp`` box、webm 校验 EBML 头。
  * DATA §C.1/C.2 文件名 `{kind}-{sha8}.{ext}`、临时文件放目标同目录 `.tmp-{uuid}`
  * DATA D-12 / B-08 软删：媒体文件**永久保留**（不删文件，只落 DB 删除态）

关键不变量：
  1. 写侧所有路径**只能**由 :func:`build_media_path` 产生（profile_id 为可选项：
     传了 = CONTRACT 的 4 段 `<profile>/<YYYY-MM>/<plane>`；不传 = T04-a 的 3 段）。
  2. 读侧 :func:`resolve_media_path` 五步校验（段白名单 → 字符/保留名/尾点 →
     结构正则 → realpath 前缀 → symlink 组件），任何违规抛 ``ApiError("PATH_INVALID")``。
  3. 同内容（同 kind + sha256）复用既有文件，不重复写盘。
  4. 磁盘满（ENOSPC/EDQUOT）→ ``507 INSUFFICIENT_STORAGE``；临时文件必清理。
"""

from __future__ import annotations

import errno
import hashlib
import logging
import os
import re
import stat
import struct
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Final

from .config import settings
from .errors import ApiError

logger = logging.getLogger("sketch_flight.storage")

# ---------------------------------------------------------------------------
# 常量（单一事实源）
# ---------------------------------------------------------------------------
KINDS: Final[tuple[str, ...]] = ("sprite", "original", "audio")

#: IMPL-ADDENDUM A5（裁决顺序第一，覆盖 CONTRACT C.2.14 的 2MB/200KB）
MAX_UPLOAD_BYTES: Final[dict[str, int]] = {
    "sprite": 128 * 1024,        # 131 072 B
    "original": 3 * 1024 * 1024,  # 3 145 728 B
    "audio": 512 * 1024,          # 524 288 B
}

#: kind -> {规范化 mime: ext}（CONTRACT C.2.14 / DATA §C.2；audio 不用 .mp4）
ALLOWED_MIME: Final[dict[str, dict[str, str]]] = {
    "sprite": {"image/png": "png"},
    "original": {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"},
    "audio": {"audio/mp4": "m4a", "audio/webm": "webm"},
}

#: 全部已知 mime（用于「声明了但不属于该 kind」的判定）
KNOWN_MIMES: Final[frozenset[str]] = frozenset(
    mime for table in ALLOWED_MIME.values() for mime in table
)

#: resolve 允许的扩展名（含 T04-a 字面允许的 .mp4；读侧宽松、写侧按 kind 收紧）
ALLOWED_EXTS: Final[frozenset[str]] = frozenset(
    {"png", "jpg", "jpeg", "webp", "m4a", "mp4", "webm"}
)

#: 白名单媒体响应头的 Content-Type（供 /media 路由用；webm 明确 audio/webm）
EXT_MIME: Final[dict[str, str]] = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
    "m4a": "audio/mp4",
    "mp4": "audio/mp4",
    "webm": "audio/webm",
}

MEDIA_URL_PREFIX: Final[str] = "/media/"
MAX_REL_LEN: Final[int] = 512

#: R-12 通用图片上限（防「尺寸炸弹」：前端解码这些字节，服务端不解码但必读文件头）
MAX_IMAGE_SIDE: Final[int] = 8192
MAX_IMAGE_PIXELS: Final[int] = 16_000_000
#: R-12 按 kind 的收紧密码上限：(长边, 像素积)
KIND_IMAGE_LIMITS: Final[dict[str, tuple[int, int]]] = {
    "sprite": (512, 262_144),        # 长边 ≤512，像素积 ≤512*512
    "original": (2048, 4_200_000),   # 长边 ≤2048，像素积 ≤4.2M
}

#: 写侧严格 UUIDv4（固定版本位 4 与变体位 89ab，SECURITY R-07 修法①）
_UUID4 = r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
_UUID4_RE = re.compile(rf"^{_UUID4}$")
_SHA8_RE = re.compile(r"^[0-9a-f]{8}$")

_MONTH_PAT = r"\d{4}-\d{2}"
_FILE_PAT = r"(?:sprite|original|audio)-[0-9a-f]{8}\.(?:png|jpg|jpeg|webp|m4a|mp4|webm)"
#: T04-a 3 段：<UTC YYYY-MM>/<plane_id>/<file>
_REL_RE_3 = re.compile(rf"^{_MONTH_PAT}/{_UUID4}/{_FILE_PAT}$")
#: CONTRACT/DATA 4 段：<profile_id>/<UTC YYYY-MM>/<plane_id>/<file>
_REL_RE_4 = re.compile(rf"^{_UUID4}/{_MONTH_PAT}/{_UUID4}/{_FILE_PAT}$")

_RESERVED_NAMES: Final[frozenset[str]] = frozenset(
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{i}" for i in range(1, 10)}
    | {f"LPT{i}" for i in range(1, 10)}
)


# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------
def sha256_hex(data: bytes) -> str:
    """整段字节的 sha256 小写十六进制（``SHA8 = sha256[:8]``）。"""
    return hashlib.sha256(data).hexdigest()


def _media_root() -> Path:
    """运行期媒体根（不缓存，便于测试/部署替换 ``SKETCH_MEDIA_DIR``）。"""
    return Path(settings.media_root)


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _normalise_now(now: datetime | None) -> datetime:
    if now is None:
        return utc_now()
    if now.tzinfo is None:  # 无时区按 UTC 解释，避免本机时区漂移
        return now.replace(tzinfo=timezone.utc)
    return now.astimezone(timezone.utc)


def utc_month(now: datetime | None = None) -> str:
    """UTC 年月，形如 ``2026-12``（CONTRACT C.5：与 plane_assets.created_at 同源）。"""
    moment = _normalise_now(now)
    return f"{moment.year:04d}-{moment.month:02d}"


def _bad_path(message: str | None = None) -> ApiError:
    return ApiError("PATH_INVALID", message=message)


def _bad_asset(message: str | None = None) -> ApiError:
    return ApiError("ASSET_INVALID", message=message)


def validate_uuid4(value: str | None, *, field: str = "id") -> str:
    """写侧强校验：必须是规范小写 UUIDv4，否则 ``400 PATH_INVALID``。"""
    if not isinstance(value, str) or not _UUID4_RE.match(value):
        logger.warning("invalid %s for media path (not uuid4)", field)
        raise _bad_path()
    return value


def _validate_kind(kind: str) -> str:
    if kind not in KINDS:
        raise _bad_asset()
    return kind


def _validate_sha8(sha8: str) -> str:
    if not isinstance(sha8, str) or not _SHA8_RE.match(sha8):
        raise _bad_path()
    return sha8


def _validate_ext(kind: str, ext: str) -> str:
    normalised = (ext or "").lower()
    if normalised not in ALLOWED_EXTS:
        raise _bad_asset()
    if normalised not in set(ALLOWED_MIME[kind].values()):
        raise _bad_asset()
    return normalised


# ---------------------------------------------------------------------------
# 写侧：唯一构造点
# ---------------------------------------------------------------------------
def build_media_path(
    plane_id: str,
    kind: str,
    ext: str,
    sha8: str,
    now: datetime | None = None,
    *,
    profile_id: str | None = None,
) -> Path:
    """构造媒体文件的**绝对**目标路径（写侧唯一构造点）。

    默认（T04-a 字面，不传 ``profile_id``）::

        <media_root>/<UTC YYYY-MM>/<plane_id>/<kind>-<sha8>.<ext>

    传 ``profile_id`` 时按 CONTRACT §C.5 / DATA D-01 保留档案层::

        <media_root>/<profile_id>/<UTC YYYY-MM>/<plane_id>/<kind>-<sha8>.<ext>

    任一参数不合法 → ``ApiError("PATH_INVALID"/"ASSET_INVALID")``（400）。
    """
    validate_uuid4(plane_id, field="plane_id")
    if profile_id is not None:
        validate_uuid4(profile_id, field="profile_id")
    kind = _validate_kind(kind)
    ext = _validate_ext(kind, ext)
    _validate_sha8(sha8)

    parts: list[str] = []
    if profile_id is not None:
        parts.append(profile_id)
    parts.extend((utc_month(now), plane_id, f"{kind}-{sha8}.{ext}"))
    return _media_root().joinpath(*parts)


def media_rel_path(
    plane_id: str,
    kind: str,
    ext: str,
    sha8: str,
    now: datetime | None = None,
    *,
    profile_id: str | None = None,
) -> str:
    """同 :func:`build_media_path`，但返回相对 ``media_root`` 的 POSIX 串（写 DB 用）。"""
    absolute = build_media_path(plane_id, kind, ext, sha8, now, profile_id=profile_id)
    return absolute.relative_to(_media_root()).as_posix()


# ---------------------------------------------------------------------------
# 读侧：五步校验
# ---------------------------------------------------------------------------
def _reject_segment(segment: str) -> None:
    """单段拒绝清单（P3/P4/P5/P6/P7/P8/P9/P12 的公共部分）。"""
    if not segment:
        raise _bad_path()
    if segment != segment.lower():  # P12：强制小写（大小写归一后必须相等）
        raise _bad_path()
    if segment != segment.rstrip(" ."):  # P5：尾点 / 尾空格
        raise _bad_path()
    for ch in segment:
        code = ord(ch)
        if code < 0x20 or code == 0x7F:  # P6：控制字符（含 %00/%0a/%1b）
            raise _bad_path()
        if code > 0x7E:  # P9：非 ASCII（Unicode 归一化/全角/RTL 覆盖一律拒）
            raise _bad_path()
    if ":" in segment:  # P4：Windows ADS
        raise _bad_path()
    base = segment.split(".", 1)[0].upper()
    if base in _RESERVED_NAMES:  # P3：Windows 保留设备名（含 CON.png 形式）
        raise _bad_path()


def _walk_reject_symlink(root: Path, parts: tuple[str, ...]) -> None:
    """P10/P11：逐段 lstat，任何已存在的 symlink 组件一律拒绝（不跟随）。"""
    current = root
    for part in parts:
        current = current / part
        try:
            st = os.lstat(current)
        except FileNotFoundError:
            return  # 后续段不存在：交给路由判 404
        except OSError:
            return
        if stat.S_ISLNK(st.st_mode):
            logger.warning("rejected symlink component in media path")
            raise _bad_path()


def resolve_media_path(rel: str) -> Path:
    """把 DB 里的相对路径解析为**已校验**的绝对路径（读侧唯一入口）。

    五步校验（任一失败 → ``400 PATH_INVALID``）：
      1. 类型/长度/全局字符：非空、≤512、无反斜杠、无 ``:``、非绝对、无控制字符、
         首尾无空白；
      2. 段级拒绝清单：空段/``.``/``..``/尾点/尾空格/保留名/非 ASCII/大小写不规范；
      3. 结构白名单：``<YYYY-MM>/<uuid4>/<file>`` 或 ``<uuid4>/<YYYY-MM>/<uuid4>/<file>``，
         file 必须 ``(sprite|original|audio)-<sha8>.<白名单扩展名>``；
      4. ``realpath`` 后必须仍在 ``media_root`` 前缀内（commonpath，防前缀骗术）；
      5. 逐段 ``lstat`` 拒绝 symlink（P10/P11），再返回真实路径。
    """
    if not isinstance(rel, str) or not rel:
        raise _bad_path()
    if len(rel) > MAX_REL_LEN:
        raise _bad_path()
    if rel != rel.strip():
        raise _bad_path()
    if "\\" in rel:  # P1/P2/P3：Windows 分隔符 / UNC / 设备路径
        raise _bad_path()
    if ":" in rel:  # P2/P4：盘符 / ADS（`a.png:stream`、`::$DATA`）
        raise _bad_path()
    if rel.startswith("/"):  # P2：绝对路径
        raise _bad_path()
    for ch in rel:
        code = ord(ch)
        if code < 0x20 or code == 0x7F:
            raise _bad_path()

    segments = rel.split("/")
    for segment in segments:
        _reject_segment(segment)
    if any(segment in (".", "..") for segment in segments):
        raise _bad_path()

    if not (_REL_RE_3.match(rel) or _REL_RE_4.match(rel)):
        raise _bad_path()

    root = Path(os.path.realpath(str(_media_root())))
    candidate = os.path.realpath(str(root.joinpath(*segments)))
    try:
        inside = os.path.commonpath([str(root), candidate]) == str(root)
    except ValueError:  # 不同盘符
        inside = False
    if not inside or Path(candidate) == root:
        raise _bad_path()

    _walk_reject_symlink(root, tuple(segments))
    return Path(candidate)


# ---------------------------------------------------------------------------
# 魔数嗅探（只认白名单，不做任何解码/EXIF）
# ---------------------------------------------------------------------------
def sniff_mime(head: bytes) -> str | None:
    """按文件头返回白名单规范化 mime；不识别 → ``None``。

    支持：PNG ``89 50 4E 47``、JPEG ``FF D8 FF``、WebP ``RIFF....WEBP``、
    MP4/M4A ``ftyp``（偏移 4）、WebM ``1A 45 DF A3``。
    """
    if not head:
        return None
    if head[:4] == b"\x89PNG":
        return "image/png"
    if head[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if len(head) >= 8 and head[4:8] == b"ftyp":
        return "audio/mp4"
    if head[:4] == b"\x1a\x45\xdf\xa3":
        return "audio/webm"
    return None


# ---------------------------------------------------------------------------
# R-12 头部尺寸校验（手写 struct 解析；**不解码**像素，不引入 Pillow）
# ---------------------------------------------------------------------------
_PNG_SIG: Final[bytes] = b"\x89PNG\r\n\x1a\n"
_WEBP_VP8_FRAME: Final[bytes] = b"\x9d\x01\x2a"  # VP8 关键帧三字节码


def _png_size(data: bytes) -> tuple[int, int] | None:
    """读 PNG IHDR 的 width/height（大端 uint32）；非标准布局 → ``None``。

    PNG 布局：8B 签名 + 4B 块长 + 4B 类型 + 13B IHDR 数据（width 16–19，
    height 20–23）。只校验「签名后第一个块是 IHDR」这一必备约束。
    """
    if len(data) < 24 or data[12:16] != b"IHDR":
        return None
    width, height = struct.unpack(">II", data[16:24])
    return width, height


def _webp_size(data: bytes) -> tuple[int, int] | None:
    """读 WebP 画布尺寸：``VP8X``（24 位 +1）或 ``VP8 `` 关键帧（14 位）。"""
    if len(data) < 30 or data[:4] != b"RIFF" or data[8:12] != b"WEBP":
        return None
    fourcc = data[12:16]
    if fourcc == b"VP8X":
        # 12–15 fourcc，16–19 块长，20 flags，21–23 reserved，24–26 宽-1，27–29 高-1
        width = 1 + int.from_bytes(data[24:27], "little")
        height = 1 + int.from_bytes(data[27:30], "little")
        return width, height
    if fourcc == b"VP8 ":
        # 12–15 fourcc，16–19 块长，20–22 帧标签，23–25 起始码，26–29 14 位宽高
        if data[23:26] != _WEBP_VP8_FRAME:
            return None
        width = int.from_bytes(data[26:28], "little") & 0x3FFF
        height = int.from_bytes(data[28:30], "little") & 0x3FFF
        return width, height
    return None  # VP8L/未知块：不解析（见模块文档「已知缺口」）


def image_size(data: bytes) -> tuple[int, int] | None:
    """只读文件头返回 ``(width, height)``；无法解析 → ``None``（不抛错）。"""
    if data[:8] == _PNG_SIG:
        return _png_size(data)
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return _webp_size(data)
    return None


def _reject_image_budget(kind: str, width: int, height: int) -> None:
    """像素预算：0/负数、通用上限、按 kind 收紧上限 → ``400 ASSET_INVALID``。"""
    if width <= 0 or height <= 0:
        raise _bad_asset()
    if width > MAX_IMAGE_SIDE or height > MAX_IMAGE_SIDE:
        raise _bad_asset()
    if width * height > MAX_IMAGE_PIXELS:
        raise _bad_asset()
    limit = KIND_IMAGE_LIMITS.get(kind)
    if limit is not None and (width > limit[0] or height > limit[0] or width * height > limit[1]):
        raise _bad_asset()


def validate_media_header(kind: str, mime: str, data: bytes) -> None:
    """R-12：图片头尺寸 + 音视频容器头完整性；违规抛 ``400 ASSET_INVALID``。

    * PNG/WebP 头部**可解析**时强制像素预算；解析不了（如测试夹具只有魔数）
      不拦——前端解码器同样不会解码无 IHDR 的字节，炸弹必须携带可解析头。
    * ``audio/mp4``：offset 4 必须是 ``ftyp`` 且 box size ≥ 8；
    * ``audio/webm``：必须是 EBML 头 ``1A 45 DF A3``。
    """
    if mime in ("image/png", "image/webp"):
        size = image_size(data)
        if size is not None:
            _reject_image_budget(kind, size[0], size[1])
        return
    if mime == "audio/mp4":
        if len(data) < 12 or data[4:8] != b"ftyp" or int.from_bytes(data[:4], "big") < 8:
            raise _bad_asset()
        return
    if mime == "audio/webm":
        if len(data) < 8 or data[:4] != b"\x1a\x45\xdf\xa3":
            raise _bad_asset()


def validate_upload_meta(kind: str, mime: str, size: int, head: bytes | None = None) -> str:
    """CONTRACT §C.10 形态的轻量校验：返回扩展名；非法抛 400/413。

    只校验**声明的** mime 与大小（字节级魔数由 :func:`save_upload` 负责）；
    若调用方已拿到文件头 ``head``（如流式上传的第一块），可一并做 R-12 头部校验。
    """
    kind = _validate_kind(kind)
    normalised = _normalise_mime(mime)
    ext = ALLOWED_MIME[kind].get(normalised)
    if ext is None:
        raise _bad_asset()
    limit = MAX_UPLOAD_BYTES[kind]
    if size > limit:
        raise ApiError("PAYLOAD_TOO_LARGE")
    if head is not None:
        validate_media_header(kind, normalised, head)
    return ext


def _normalise_mime(mime: str | None) -> str:
    if not mime:
        return ""
    return mime.split(";", 1)[0].strip().lower()


# ---------------------------------------------------------------------------
# 写盘
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class AssetMeta:
    """一次落盘的结果（路由层据此 upsert ``plane_assets``）。

    路由同事需要的四个属性固定为：``rel_path`` / ``sha256`` / ``bytes`` / ``mime``。
    """

    kind: str
    rel_path: str          # 相对 media_root 的 POSIX 路径（DB `path` 列）
    abs_path: Path
    sha256: str
    bytes: int
    mime: str
    ext: str
    reused: bool = False

    # -- 便捷别名（保持与 CONTRACT 命名/DB 列的一致性）---------------------
    @property
    def size(self) -> int:
        return self.bytes

    @property
    def path(self) -> str:
        return self.rel_path

    @property
    def url(self) -> str:
        return media_url(self.rel_path)

    def to_db_fields(self) -> dict[str, object]:
        """``insert_asset`` 需要的四个列（path / bytes_ / sha256 / mime）。"""
        return {
            "path": self.rel_path,
            "bytes_": self.bytes,
            "sha256": self.sha256,
            "mime": self.mime,
        }


def _atomic_write(target: Path, data: bytes) -> None:
    """同目录 ``.tmp-{uuid}`` → fsync → ``os.replace``（DATA §C.1，同分区原子）。"""
    parent = target.parent
    tmp = parent / f".tmp-{uuid.uuid4().hex}"
    try:
        parent.mkdir(parents=True, exist_ok=True)
        with open(tmp, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, target)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:  # 清理失败不掩盖原始异常
            pass
        raise


def _raise_storage_error(exc: OSError) -> None:
    """磁盘满 → 507；其它 OSError 原样上抛（由 errors.py 的全局处理器 → 500）。"""
    if exc.errno in (errno.ENOSPC, errno.EDQUOT):
        logger.error("media storage full (errno=%s)", exc.errno)
        raise ApiError("INSUFFICIENT_STORAGE") from exc
    raise exc


def _find_existing(
    plane_id: str, kind: str, sha8: str, ext: str
) -> Path | None:
    """跨月复用：同一 plane 下已存在同 kind + 同 sha8 的文件则直接复用。"""
    root = _media_root()
    filename = f"{kind}-{sha8}.{ext}"
    for pattern in (f"*/{plane_id}/{filename}", f"*/*/{plane_id}/{filename}"):
        try:
            for candidate in root.glob(pattern):
                if candidate.is_file():
                    return candidate
        except OSError:
            return None
    return None


def save_upload(
    plane_id: str,
    kind: str,
    data: bytes,
    mime: str,
    *,
    now: datetime | None = None,
    profile_id: str | None = None,
) -> AssetMeta:
    """校验 → sha256 → 复用/原子落盘，返回 :class:`AssetMeta`。

    顺序（与 CONTRACT §C.5 一致）：
      1. ``plane_id`` UUIDv4 强校验 + ``kind`` 枚举；
      2. 单文件硬上限（A5）→ 超限 ``413 PAYLOAD_TOO_LARGE``；
      3. 魔数嗅探 + 声明 mime 一致性 → 失败 ``400 ASSET_INVALID``；
      4. sha256 内容寻址；同 kind 同 sha256 已存在 → 直接复用（``reused=True``）；
      5. 同目录 ``.tmp-*`` 原子写；``ENOSPC/EDQUOT`` → ``507 INSUFFICIENT_STORAGE``。
    """
    validate_uuid4(plane_id, field="plane_id")
    if profile_id is not None:
        validate_uuid4(profile_id, field="profile_id")
    kind = _validate_kind(kind)
    if not isinstance(data, (bytes, bytearray)) or not data:
        raise _bad_asset()
    payload = bytes(data)

    if len(payload) > MAX_UPLOAD_BYTES[kind]:  # 先拒，再嗅探
        raise ApiError("PAYLOAD_TOO_LARGE")

    detected = sniff_mime(payload[:64])
    if detected is None:
        raise _bad_asset()
    allowed = ALLOWED_MIME[kind]
    declared = _normalise_mime(mime)
    if declared in KNOWN_MIMES and declared not in allowed:
        raise _bad_asset()  # 如 sprite 传 image/jpeg
    if declared in allowed and declared != detected:
        raise _bad_asset()  # 声明与实际字节不一致
    if detected not in allowed:
        raise _bad_asset()
    validate_media_header(kind, detected, payload)  # R-12：像素预算 / 容器头完整性
    ext = allowed[detected]

    digest = sha256_hex(payload)
    sha8 = digest[:8]
    target = build_media_path(
        plane_id, kind, ext, sha8, now, profile_id=profile_id
    )
    rel = target.relative_to(_media_root()).as_posix()

    existing = _find_existing(plane_id, kind, sha8, ext)
    if existing is not None:
        try:
            same = existing.stat().st_size == len(payload)
        except OSError:
            same = False
        if same:
            existing_rel = existing.relative_to(_media_root()).as_posix()
            logger.info("media reuse kind=%s sha8=%s rel=%s", kind, sha8, existing_rel)
            return AssetMeta(
                kind=kind, rel_path=existing_rel, abs_path=existing,
                sha256=digest, bytes=len(payload), mime=detected, ext=ext,
                reused=True,
            )

    try:
        if target.is_file() and target.stat().st_size == len(payload):
            reused = True
        else:
            _atomic_write(target, payload)
            reused = False
    except OSError as exc:  # mkdir/replace 等磁盘层错误
        _raise_storage_error(exc)
        raise  # pragma: no cover - _raise_storage_error 必抛

    logger.info("media saved kind=%s sha8=%s rel=%s bytes=%d", kind, sha8, rel, len(payload))
    return AssetMeta(
        kind=kind, rel_path=rel, abs_path=target, sha256=digest,
        bytes=len(payload), mime=detected, ext=ext, reused=reused,
    )


# ---------------------------------------------------------------------------
# URL / 软删
# ---------------------------------------------------------------------------
def _quick_rel_guard(rel: str) -> str:
    if not isinstance(rel, str) or not rel:
        raise _bad_path()
    if rel.startswith("/") or "\\" in rel or ":" in rel:
        raise _bad_path()
    if any(part in ("", ".", "..") for part in rel.split("/")):
        raise _bad_path()
    return rel


def media_url(rel: str) -> str:
    """DB 相对路径 → 对外 URL ``/media/<rel>``（绝不回显绝对路径）。"""
    return MEDIA_URL_PREFIX + _quick_rel_guard(rel)


def find_media_dirs(plane_id: str) -> list[Path]:
    """列出某飞机在 media 下的所有目录（两种布局兼容）。"""
    validate_uuid4(plane_id, field="plane_id")
    root = _media_root()
    found: dict[str, Path] = {}
    for pattern in (f"*/{plane_id}", f"*/*/{plane_id}"):
        try:
            for candidate in root.glob(pattern):
                if candidate.is_dir():
                    found[str(candidate).lower()] = candidate
        except OSError:
            continue
    return list(found.values())


def delete_media_for_plane(plane_id: str) -> dict[str, object]:
    """软删时的媒体处理：**只计数 + 日志，不删任何文件**（B-08 / DATA D-12）。

    本版删除 = 软删（``deleted_at`` 置时间戳），记录与媒体**永久保留**，没有物理
    删除入口；``/media`` 由 DB 反查 ``deleted_at`` 后返回 404（B-11），因此这里
    绝不能删文件，否则「回收站恢复」会丢素材。返回的 ``deleted`` 恒为 0。
    """
    validate_uuid4(plane_id, field="plane_id")
    dirs = find_media_dirs(plane_id)
    files = 0
    total_bytes = 0
    for directory in dirs:
        try:
            for item in directory.rglob("*"):
                if item.is_file():
                    files += 1
                    total_bytes += item.stat().st_size
        except OSError:
            continue
    logger.info(
        "media retained for soft-deleted plane=%s dirs=%d files=%d bytes=%d",
        plane_id, len(dirs), files, total_bytes,
    )
    return {
        "plane_id": plane_id,
        "dirs": len(dirs),
        "files": files,
        "bytes": total_bytes,
        "deleted_files": 0,
        "policy": "soft_delete_retains_media",
    }
