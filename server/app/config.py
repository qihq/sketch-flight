"""运行配置：环境变量前缀 ``SKETCH_``，支持 ``server/.env``。

契约来源：CONTRACT.md §C.9（配置项表）。所有相对路径统一相对 ``server/`` 解析，
避免因启动 cwd 不同导致库文件/媒体目录漂移。

约定：
  * ``SKETCH_DATA_DIR``   默认 ``./data``              数据卷根
  * ``SKETCH_MEDIA_DIR``  默认 ``<data_dir>/media``    媒体根
  * ``SKETCH_DB_PATH``    默认 ``<data_dir>/sketch_flight.db``
  * ``SKETCH_WEB_DIST``   默认 ``<repo>/web/dist``     前端产物
  * ``SKETCH_ENV``        ``development`` | ``production``（production 关闭 /docs）
"""

from pathlib import Path
from typing import Any

from pydantic_settings import BaseSettings, SettingsConfigDict

SERVER_ROOT = Path(__file__).resolve().parents[1]
PROJECT_ROOT = SERVER_ROOT.parent


def _resolve_under_server(raw: Path | None) -> Path | None:
    """相对路径一律相对 ``server/`` 解析为绝对路径。"""
    if raw is None:
        return None
    path = Path(raw)
    if path.is_absolute():
        return path.resolve()
    return (SERVER_ROOT / path).resolve()


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="SKETCH_",
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_name: str = "彩绘飞翔 API"
    version: str = "2.0.1"
    api_version: str = "1"
    env: str = "development"

    data_dir: Path = Path("./data")
    media_dir: Path | None = None
    db_path: Path | None = None
    tmp_dir: Path | None = None
    web_dist: Path = PROJECT_ROOT / "web" / "dist"

    max_ws_connections: int = 32
    rate_events_per_sec: int = 10
    rate_requests_per_min: int = 60
    skip_dist_check: bool = False

    # WS Origin 白名单（T05 使用；逗号分隔，同 host 永远放行）
    allowed_origins: str = ""

    #: R-02 可选访问码（缺省 None = 关闭，保持零摩擦）；由部署方按需接入
    #: ``security.require_access_code``，见 SECURITY §6.2 C3/C4。
    access_code: str | None = None

    # 上传/请求体硬上限（IMPL-ADDENDUM A5）
    max_json_body: int = 1_048_576          # 1 MB
    max_multipart_body: int = 8_388_608     # 8 MB

    def model_post_init(self, __context: Any) -> None:
        self.data_dir = _resolve_under_server(self.data_dir) or (SERVER_ROOT / "data")
        if self.media_dir is None:
            self.media_dir = self.data_dir / "media"
        else:
            self.media_dir = _resolve_under_server(self.media_dir) or self.data_dir / "media"
        if self.db_path is None:
            self.db_path = self.data_dir / "sketch_flight.db"
        else:
            self.db_path = _resolve_under_server(self.db_path) or self.data_dir / "sketch_flight.db"
        if self.tmp_dir is None:
            self.tmp_dir = self.data_dir / "tmp"
        else:
            self.tmp_dir = _resolve_under_server(self.tmp_dir) or self.data_dir / "tmp"
        if self.env:
            self.env = self.env.strip().lower()
        # 访问码：空白字符串视同未配置（关闭闸门），避免「设置了空串反而锁死」
        code = (self.access_code or "").strip()
        self.access_code = code or None

    # -- 派生属性 -----------------------------------------------------------
    @property
    def is_production(self) -> bool:
        return self.env in {"production", "prod"}

    @property
    def db_file(self) -> Path:
        assert self.db_path is not None  # model_post_init 已兜底
        return self.db_path

    @property
    def media_root(self) -> Path:
        assert self.media_dir is not None
        return self.media_dir

    @property
    def tmp_root(self) -> Path:
        assert self.tmp_dir is not None
        return self.tmp_dir

    @property
    def dist_dir(self) -> Path:
        return self.web_dist

    @property
    def index_html(self) -> Path:
        return self.web_dist / "index.html"

    @property
    def dist_available(self) -> bool:
        return self.index_html.is_file()

    @property
    def allowed_origin_set(self) -> set[str]:
        return {item.strip().lower() for item in self.allowed_origins.split(",") if item.strip()}

    # -- 自检 ---------------------------------------------------------------
    def ensure_dirs(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.media_root.mkdir(parents=True, exist_ok=True)
        self.tmp_root.mkdir(parents=True, exist_ok=True)

    def probe_writable(self, directory: Path) -> None:
        """写-删探针（CONTRACT §C.9 启动自检 1/2）。失败抛 OSError。"""
        directory.mkdir(parents=True, exist_ok=True)
        probe = directory / ".probe"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink(missing_ok=True)


settings = Settings()
