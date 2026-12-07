-- ============================================================================
-- 彩绘飞翔 / Sketch Flight — SQLite 数据定义（DDL 唯一真源）
-- ----------------------------------------------------------------------------
-- schema_version = 1        （M0 = v1，见 DATA.md §B）
-- 方言：SQLite（SPEC pin 3.45+；本文件只用 3.8+ 特性，实测 3.49.1，容器 python:3.12-slim 自带版本更高）
-- 编码：UTF-8，无 BOM
-- 执行：后端启动时 conn.executescript(open("schema.sql", encoding="utf-8").read())
--   · 全语句幂等（CREATE ... IF NOT EXISTS / CREATE TRIGGER IF NOT EXISTS /
--     INSERT OR IGNORE）→ 可安全重复执行，不需要「是否已建库」的额外判断
--   · 本文件只描述「当前目标形态」。增量迁移（ALTER TABLE ...）写在
--     server/app/db.py 的 MIGRATIONS 里，绝不再回到本文件里追加（见 DATA.md §B）
--   · v2 纯加列例外：planes 的 flight_style / contrail_color 只做「可空性 + 默认值」
--     的加法；老库由 db.py 的 _ensure_plane_columns() 在启动时用 PRAGMA table_info
--     做幂等补列（不改变 schema_version，旧数据零影响）。
-- 权威关系：本文件 = DDL 单源。DATA.md §A 只做字段字典/索引用途/PRAGMA 语义，
--   不复制 DDL 正文，避免两份拷贝分叉（AUTHORITY.md 单源化原则）。
-- 与 SPEC.md §数据模型 的差异逐条登记在 DATA.md §0，不做静默改动。
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 0. PRAGMA：分「写库持久」与「每连接生效」两类（语义见 DATA.md §A.3）
-- ---------------------------------------------------------------------------
PRAGMA journal_mode        = WAL;     -- 持久（写进库文件头）；首次切换后一直有效
PRAGMA synchronous         = NORMAL;  -- 每连接；WAL 下崩溃安全且不必每次 fsync
PRAGMA busy_timeout        = 5000;    -- 每连接；拿不到写锁最多等 5s，超时 → 503 SERVICE_BUSY
PRAGMA foreign_keys        = ON;      -- 每连接；必须 ON，否则 FK/ON DELETE CASCADE 形同虚设
PRAGMA temp_store          = MEMORY;  -- 每连接；排序/临时表不落盘，省 NAS IO
PRAGMA cache_size          = -4000;   -- 每连接；4 MiB 页缓存（256MB 容器上限建议，见 §E.3）
PRAGMA wal_autocheckpoint  = 1000;    -- 每连接；WAL 每约 4MB 自动 PASSIVE checkpoint

-- ---------------------------------------------------------------------------
-- 1. profiles —— 孩子档案（父级；软删；`sort` 决定选择页顺序）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS profiles (
  id          TEXT    PRIMARY KEY,                 -- UUIDv4（客户端生成）
  name        TEXT    NOT NULL
                      CHECK (length(name) BETWEEN 1 AND 12),   -- BR-09：1–12 字符
  color       TEXT    NOT NULL
                      CHECK (color GLOB '#[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]'),
                                                   -- BR-09：'#RRGGBB'（大小写均可，应用层统一小写）
  avatar      TEXT    NOT NULL DEFAULT '🙂'
                      CHECK (length(CAST(avatar AS BLOB)) BETWEEN 1 AND 8),
                                                   -- BR-09：emoji，UTF-8 字节数 ≤ 8
  sort        INTEGER NOT NULL DEFAULT 0,          -- 选择页手工顺序（升序）
  created_at  TEXT    NOT NULL
                      CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'),
                                                   -- BR-11：UTC ISO8601，定宽前缀保证字典序 = 时间序
  updated_at  TEXT    NOT NULL
                      CHECK (updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'),
  deleted_at  TEXT    DEFAULT NULL                 -- BR-10：NULL = 存活；非 NULL = 回收站
                      CHECK (deleted_at IS NULL
                             OR deleted_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'),
  version     INTEGER NOT NULL DEFAULT 1
                      CHECK (version >= 1)         -- 乐观锁；PATCH 用 CAS，见 §B/D
);

-- ---------------------------------------------------------------------------
-- 2. planes —— 飞机（主键 = 客户端 UUIDv4 = 幂等键 client_id；软删 + 乐观锁）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS planes (
  id          TEXT    PRIMARY KEY,                 -- UUIDv4，客户端生成（离线可重放）
  client_id   TEXT    NOT NULL UNIQUE,             -- 幂等键（B-06/B-12）；UNIQUE 即存储级保证
  profile_id  TEXT    NOT NULL
                      REFERENCES profiles(id) ON DELETE RESTRICT,
                                                   -- B-03：归属单一档案；档案只软删，禁止物理删除有飞机的档案
  name        TEXT    NOT NULL
                      CHECK (length(name) BETWEEN 1 AND 16),   -- BR-08/BR-09：1–16 字符，不强制唯一
  trail_color TEXT    NOT NULL
                      CHECK (trail_color GLOB '#[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]'),
                                                   -- 拉烟主色 '#RRGGBB'（与精灵图主色一致）
  sound_kind  TEXT    NOT NULL DEFAULT 'jet'
                      CHECK (sound_kind IN ('jet','prop','magic','recorded')),
                                                   -- 'recorded' = 有 audio 素材；其余为 Web Audio 合成音
  flight_style TEXT   NOT NULL DEFAULT 'jet'
                      CHECK (flight_style IN ('jet','prop','rocket','balloon')),
                                                   -- v2：飞行风格（老库由 db.py 启动时幂等补列）
  contrail_color TEXT NOT NULL DEFAULT ''
                      CHECK (contrail_color = '' OR contrail_color GLOB
                             '#[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]'),
                                                   -- v2：画作主色 '#RRGGBB'；'' = 未提取，回退 trail_color
  active      INTEGER NOT NULL DEFAULT 1
                      CHECK (active IN (0,1)),     -- 1=飞行中 / 0=停机坪（FR-28/FR-43；DB 用 0/1，API/TS 用 boolean）
  is_sample   INTEGER NOT NULL DEFAULT 0
                      CHECK (is_sample IN (0,1)),  -- 1=本地示例飞机（BR-15）；服务端永远写 0
  created_at  TEXT    NOT NULL
                      CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'),
  updated_at  TEXT    NOT NULL
                      CHECK (updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'),
                                                   -- BR-14 LWW 比较键；服务端钳制到 now±5min
  deleted_at  TEXT    DEFAULT NULL                 -- BR-10/B-11：软删标记；永久保留，本版不物理删
                      CHECK (deleted_at IS NULL
                             OR deleted_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'),
  version     INTEGER NOT NULL DEFAULT 1
                      CHECK (version >= 1),        -- B-09：SELECT ... WHERE version=? 的 CAS 目标
  -- 幂等键同一性：SPEC「主键即客户端 UUIDv4，client_id 与之相同」→ 存储层锁死，杜绝两条同 id 记录
  CONSTRAINT ck_planes_client_id_eq_id CHECK (client_id = id)
);

-- ---------------------------------------------------------------------------
-- 3. plane_assets —— 飞机素材（每飞机每类 1 条；随飞机软删；文件名内容寻址）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS plane_assets (
  id          TEXT    PRIMARY KEY,                 -- UUIDv4
  plane_id    TEXT    NOT NULL
                      REFERENCES planes(id) ON DELETE CASCADE,
                                                   -- B-08：物理清理（未来）时随飞机级联；软删由 §5 触发器保证
  kind        TEXT    NOT NULL
                      CHECK (kind IN ('sprite','original','audio')),
                                                   -- 精灵图 / 拍照原图 / 录音
  path        TEXT    NOT NULL
                      CHECK (length(path) BETWEEN 1 AND 512
                             AND path NOT LIKE '/%'      -- 必须是相对路径（相对 data/media）
                             AND path NOT LIKE '%..%'    -- B-16：拒绝路径穿越
                             AND path NOT LIKE '%\%'),   -- 只许 POSIX 分隔符，避免跨平台歧义
  bytes       INTEGER NOT NULL
                      CHECK (bytes > 0),           -- 真实落盘字节数（服务端实测，不信客户端声明）
  sha256      TEXT    NOT NULL
                      CHECK (length(sha256) = 64
                             AND sha256 GLOB '[0-9a-f]*'),  -- 小写 hex；大小写不同会导致去重失效
  mime        TEXT    NOT NULL,                    -- 规范化后不含参数（后端剥掉 ";codecs=..."）
  created_at  TEXT    NOT NULL
                      CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'),
  deleted_at  TEXT    DEFAULT NULL                 -- 随飞机软删（B-08）；恢复时清空
                      CHECK (deleted_at IS NULL
                             OR deleted_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'),
  -- B-07：每飞机每类只有 1 条（UNIQUE 即存储级保证；并发第二份由唯一冲突拒绝）
  CONSTRAINT uq_assets_plane_kind UNIQUE (plane_id, kind),
  -- 文件 ↔ 行 1:1：一个物理文件只被一行引用（不做跨飞机内容共享，理由见 DATA.md §C.3）。
  -- 该 UNIQUE 同时是 /media 反查用的索引：GET /media/{...} 必须先按 path 查 mime 与
  -- deleted_at（B-11 已删飞机的媒体必须 404），不能纯静态挂载后靠扩展名猜 Content-Type。
  CONSTRAINT uq_assets_path UNIQUE (path),
  -- 单件硬上限 + kind↔MIME 白名单（B-16/AC-08）。API 层应先校验并返回 400 ASSET_INVALID，
  -- 本 CHECK 是最后一道防线（命中即 500 INTERNAL，属于后端 bug，不是用户输入问题）。
  -- 数值口径：sprite ≤128KB 硬上限；original ≤3MB；audio ≤512KB（见 DATA.md §C.5）
  CONSTRAINT ck_assets_kind_size_mime CHECK (
        (kind = 'sprite'
         AND bytes <= 131072
         AND mime = 'image/png')
     OR (kind = 'original'
         AND bytes <= 3145728
         AND (mime LIKE 'image/png%' OR mime LIKE 'image/jpeg%' OR mime LIKE 'image/webp%'))
     OR (kind = 'audio'
         AND bytes <= 524288
         AND (mime LIKE 'audio/mp4%' OR mime LIKE 'audio/webm%'))
  )
);

-- ---------------------------------------------------------------------------
-- 4. events —— 广播事件审计（event_id 唯一 = 幂等；payload ≤32KB）
--    刻意为「无外键」的审计表：事件可能先于/晚于实体到达，实体删除后审计仍需可读。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS events (
  id               TEXT    PRIMARY KEY,            -- 服务端生成 UUIDv4（DB 行 id）
  event_id         TEXT    NOT NULL UNIQUE,        -- B-06/BR-12：客户端幂等键；UNIQUE → 重复提交只剩 1 条
  type             TEXT    NOT NULL
                   CHECK (type IN ('launch','tap','theme_change',
                                   'plane_update','plane_delete','plane_restore')),
                                                   -- BR-12：type 限 6 种，不得扩展
  profile_id       TEXT    DEFAULT NULL,           -- 逻辑引用（无 FK，理由见上）
  plane_id         TEXT    DEFAULT NULL,           -- 逻辑引用（无 FK）
  payload_json     TEXT    NOT NULL
                   CHECK (length(payload_json) <= 32768),   -- SPEC 口径：字符数
  source           TEXT    NOT NULL DEFAULT 'rest'
                   CHECK (source = 'rest'),        -- WS 不是业务写通道（FR-45）
  source_client_id TEXT    DEFAULT NULL,           -- B-01：广播排除该 client 自身连接
  created_at       TEXT    NOT NULL
                   CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'),
  broadcast_count  INTEGER NOT NULL DEFAULT 0
                   CHECK (broadcast_count >= 0)    -- B-01 可观测断言：实际推送的连接数
);

-- ---------------------------------------------------------------------------
-- 5. meta —— 元信息（schema_version / 当前全局主题 / 安装时间 / 迁移台账）
--    KV 形态与前端 IndexedDB 的 meta store（keyPath='key'）同构，便于对齐。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS meta (
  key        TEXT PRIMARY KEY
             CHECK (key GLOB '[a-z][a-z0-9_]*' AND length(key) BETWEEN 1 AND 64),
                                                   -- 保留键见 DATA.md §A.1.5；命名空间小写下划线
  value      TEXT NOT NULL
             CHECK (length(value) BETWEEN 0 AND 8192),   -- 迁移台账 JSON 也放得下
  updated_at TEXT NOT NULL
             CHECK (updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*')
);

-- ---------------------------------------------------------------------------
-- 6. 索引（9 个显式索引；另有 5 个 PK 自动索引 + 3 个 UNIQUE 自动索引，共 17）
--    逐条用途见 DATA.md §A.2（含 EXPLAIN QUERY PLAN 实测证据）
-- ---------------------------------------------------------------------------
-- 档案选择页：WHERE deleted_at IS NULL ORDER BY sort, created_at（≤8 行，索引为契约完整性保留）
CREATE INDEX IF NOT EXISTS idx_profiles_alive
    ON profiles (sort, created_at)
    WHERE deleted_at IS NULL;

-- 机库列表 / 回收站 / 档案切换：一条复合索引同时服务「存活倒序分页」与「回收站倒序」
--   WHERE profile_id=?           AND deleted_at IS NULL ORDER BY created_at DESC, id DESC
--   WHERE profile_id=?           AND deleted_at IS NOT NULL ORDER BY created_at DESC
-- 4 列含 id：cursor 分页在同一毫秒多架飞机时用 (created_at,id) 破平，避免翻页重复/丢行
CREATE INDEX IF NOT EXISTS idx_planes_profile_deleted_created
    ON planes (profile_id, deleted_at, created_at DESC, id DESC);

-- 回收站倒序（部分索引，只收已删行）：WHERE profile_id=? AND deleted_at IS NOT NULL
--   ORDER BY created_at DESC, id DESC
-- 不加这条时上面的复合索引只能做等值 seek + 范围过滤，排序要 USE TEMP B-TREE；
-- 回收站虽然行数少，但它是用户可见视图（AC-14），避免临时排序更稳。
CREATE INDEX IF NOT EXISTS idx_planes_profile_trash_created
    ON planes (profile_id, created_at DESC, id DESC)
    WHERE deleted_at IS NOT NULL;

-- LWW 增量同步：WHERE updated_at > ? ORDER BY updated_at（客户端重连补差量）
CREATE INDEX IF NOT EXISTS idx_planes_updated_at
    ON planes (updated_at);

-- 大屏全局天空：WHERE deleted_at IS NULL AND active=1 ORDER BY created_at DESC LIMIT 30
-- 部分索引只收存活行，体量 ≈ 全部飞机的 1/1，命中率最高
CREATE INDEX IF NOT EXISTS idx_planes_alive_active
    ON planes (active, created_at DESC, id DESC)
    WHERE deleted_at IS NULL;

-- 详情页素材：WHERE plane_id=? AND deleted_at IS NULL
-- 注意：UNIQUE(plane_id,kind) 的自动索引已能服务 plane_id 等值查询，本索引额外覆盖
--       deleted_at 过滤（免回表判断）；保留命名以对齐契约
CREATE INDEX IF NOT EXISTS idx_assets_plane
    ON plane_assets (plane_id, deleted_at);

-- 内容去重复用（BR-13）：WHERE sha256=? AND kind=? LIMIT 1
CREATE INDEX IF NOT EXISTS idx_assets_sha
    ON plane_assets (sha256);

-- 事件审计翻页 / 未来按时间清理：ORDER BY created_at DESC
CREATE INDEX IF NOT EXISTS idx_events_created
    ON events (created_at DESC);

-- 单架飞机的历史事件（大屏回放、排障）：WHERE plane_id=? ORDER BY created_at DESC
CREATE INDEX IF NOT EXISTS idx_events_plane
    ON events (plane_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 7. 触发器：把 B-08（软删级联）/ B-04（终态不可变）下沉到存储层
--    后端仍必须自己算计数与状态；触发器只保证「素材不会与飞机删除态脱钩」。
-- ---------------------------------------------------------------------------
-- B-08 前向：飞机 soft-delete → 同事务内把素材一起软删（deleted_at 与飞机同值）
CREATE TRIGGER IF NOT EXISTS trg_planes_soft_delete_assets
AFTER UPDATE OF deleted_at ON planes
WHEN new.deleted_at IS NOT NULL AND old.deleted_at IS NULL
BEGIN
  UPDATE plane_assets
     SET deleted_at = new.deleted_at
   WHERE plane_id = new.id
     AND deleted_at IS NULL;
END;

-- B-08 反向：飞机 restore → 素材一并恢复
CREATE TRIGGER IF NOT EXISTS trg_planes_restore_assets
AFTER UPDATE OF deleted_at ON planes
WHEN new.deleted_at IS NULL AND old.deleted_at IS NOT NULL
BEGIN
  UPDATE plane_assets
     SET deleted_at = NULL
   WHERE plane_id = new.id;
END;

-- B-04 终态：已进回收站的飞机不得再挂新素材（RAISE 文本即错误码，后端映射 410 PLANE_DELETED）
CREATE TRIGGER IF NOT EXISTS trg_assets_reject_deleted_plane
BEFORE INSERT ON plane_assets
WHEN (SELECT deleted_at FROM planes WHERE id = new.plane_id) IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'PLANE_DELETED');
END;

-- ---------------------------------------------------------------------------
-- 8. 种子行（幂等）：schema_version / 全局主题 / 安装时间
--    迁移台账（migrations）由 db.py 在首次建库后追加，见 DATA.md §B.3
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO meta (key, value, updated_at)
VALUES ('schema_version', '1', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

INSERT OR IGNORE INTO meta (key, value, updated_at)
VALUES ('theme', 'day', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

INSERT OR IGNORE INTO meta (key, value, updated_at)
VALUES ('installed_at', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
