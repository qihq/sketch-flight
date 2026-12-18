/**
 * 彩绘飞翔 / Sketch Flight · 前端类型唯一权威（T06）
 *
 * 约定（IMPL-ADDENDUM A3 裁定，优先于 CONTRACT §B.1 的 snake_case 笔误）：
 * - 本文件所有字段一律 camelCase；API JSON 与 SQLite 列名一律 snake_case。
 * - 唯一转换点 = `lib/api.ts` 的 `toCamel` / `toSnake` + 语义映射：
 *   `active`(0|1) → `isActive`(boolean)、`is_sample`(0|1) → `isSample`(boolean)。
 * - 组件 / store / engine 一律只见到本文件的 camelCase 类型。
 * - 本文件「只放类型」：不写运行时逻辑、不放常量（常量见 lib/*）。
 */

// ============================================================================
// 基础枚举
// ============================================================================

/** 服务端 0|1 位字段的原始形态（仅适配层内部使用；对外一律 boolean）。 */
export type Bit = 0 | 1

/** 四套天空主题（顺序即切换顺序：day → sunset → aurora → night）。 */
export type SkyThemeId = 'day' | 'sunset' | 'aurora' | 'night'

/**
 * 飞机飞行风格（v2 · 文档 §4.1）。
 * 巡航 / 入场差异化表现：jet 默认平稳高速，prop 波浪，rocket 冲天，balloon 漂浮。
 */
export type FlightStyle = 'jet' | 'prop' | 'rocket' | 'balloon'

/** 天空视图模式：巡航（自动飞）/ 驾驶（手指或键盘操控）。 */
export type SkyMode = 'cruise' | 'pilot'

/** 设备角色：创作端（可写）/ 大屏端（只读）。 */
export type DeviceRole = 'creator' | 'screen'

/** 音效种类：3 种内置合成音 + 1 种录音。 */
export type SoundKind = 'jet' | 'prop' | 'magic' | 'recorded'

/** 内置合成音（不含 recorded），用于校准弹窗的 3 选 1。 */
export type SynthSoundKind = Exclude<SoundKind, 'recorded'>

/** 飞机素材种类（每架飞机每种最多 1 份）。 */
export type AssetKind = 'sprite' | 'original' | 'audio'

/** 笔触粗细档位（画室 3 档）。 */
export type BrushSize = 6 | 14 | 26

/** 路由路径（自写路由，仅两条；见 router.tsx）。 */
export type RoutePath = '/' | '/screen'

// ============================================================================
// 天空主题
// ============================================================================

/** 一套天空主题的全部渲染常量（逐字对齐 CONTRACT §B.3 / SPEC §天空主题清单）。 */
export interface SkyTheme {
  id: SkyThemeId
  /** 晴空 / 晚霞 / 极光 / 星空 */
  name: string
  /** ☀️ / 🌅 / 🌌 / 🌙 */
  icon: string
  /** 渐变 0% */
  skyTop: string
  /** 渐变 58% */
  skyMid: string
  /** 渐变 100% */
  skyBot: string
  /** rgba(...) 原样字符串 */
  cloudColor: string
  /** 远山 */
  hillBack: string
  /** 近山 */
  hillFront: string
  celestial: 'sun' | 'sunset' | 'moon'
  stars: boolean
  aurora: boolean
}

// ============================================================================
// 服务端实体（camelCase 视图；wire 为 snake_case，由 api.ts 适配）
// ============================================================================

/** 孩子档案。 */
export interface Profile {
  id: string
  /** 1..12 字符（Array.from 计） */
  name: string
  /** #RRGGBB */
  color: string
  /** emoji，UTF-8 ≤ 8 字节 */
  avatar: string
  sort: number
  /** UTC ISO8601（毫秒） */
  createdAt: string
  updatedAt: string
  deletedAt: string | null
  /** 乐观锁，只增 */
  version: number
}

/**
 * 一架手绘飞机。
 *
 * 字段分两组：
 * 1) 服务端字段（下划线由 api.ts 转换；`active`/`is_sample` 已语义化为 boolean）；
 * 2) 本地派生字段（服务端不下发；由 api.ts / lib/db.ts 适配层填充，默认值见 api.ts）。
 */
export interface Plane {
  /** UUIDv4，= clientId（幂等键） */
  id: string
  clientId: string
  profileId: string
  /** 1..16 字符 */
  name: string
  /** 拉烟色 #RRGGBB */
  trailColor: string
  soundKind: SoundKind
  /** v2：飞行风格（服务端 flight_style；老数据/缺省 = 'jet'） */
  flightStyle: FlightStyle
  /** v2：从画作自动提取的主色调 #RRGGBB（拉烟联动；空串 = 未提取，用 trailColor） */
  contrailColor: string
  /** 服务端 active(0|1) 的布尔视图：true = 正在天空巡航 */
  isActive: boolean
  /** 示例飞机（仅本地示例为 true；服务端恒 false） */
  isSample: boolean
  createdAt: string
  updatedAt: string
  deletedAt: string | null
  version: number

  // ---- 本地派生字段（服务端不下发） ----
  /** 贴图地址：服务端算好的 `/media/...`；无 sprite 时为 null */
  spriteUrl: string | null
  /** 录音地址：无 audio 素材时为 null（走合成音） */
  audioUrl: string | null
  /** 机头旋转：0..7，单位 45°（校准结果） */
  rotation: number
  /** 水平翻转（校准结果） */
  flipH: boolean
  /** 静音偏好（本地，不落服务端） */
  muted: boolean
  /** 本地同步状态（本地权威；服务端无此字段） */
  syncState: PlaneSyncState
  /** 仅 `listPlanes({ withAssets: true })` / 详情响应携带（下行同步用；不回写到 IndexedDB） */
  assets?: PlaneAsset[]
}

/** 本地记录 = Plane（syncState 已并入 Plane，保留别名以免调用方改名）。 */
export type LocalPlane = Plane

/** 本地同步状态。 */
export type PlaneSyncState = 'synced' | 'pending' | 'deleted' | 'pending_delete'

/** 飞机素材元数据（二进制在 media 目录 / IndexedDB blob store）。 */
export interface PlaneAsset {
  id: string
  planeId: string
  kind: AssetKind
  /** 相对 data/media 的路径，如 `<profile_id>/2026-12/<plane_id>/sprite-1a2b3c4d.png` */
  path: string
  bytes: number
  /** 64 位小写 hex */
  sha256: string
  mime: string
  createdAt: string
  deletedAt: string | null
  /** 服务端计算：`/media/` + path（前端只用 url，不自行拼接） */
  url: string
}

// ============================================================================
// 事件（SPEC §WS 事件清单 + BR-12 的 6 类）
// ============================================================================

export type EventType =
  | 'launch'
  | 'tap'
  | 'theme_change'
  | 'plane_update'
  | 'plane_delete'
  | 'plane_restore'

export interface LaunchPlanePayload {
  id: string
  name: string
  spriteUrl: string
  trailColor: string
  soundKind: SoundKind
  audioUrl?: string
  profileId: string
  /** v2：WS 广播透传的飞行风格（老服务端/老事件缺省 = 'jet'） */
  flightStyle?: FlightStyle
  /** v2：WS 广播透传的拉烟主色（缺省 = ''，前端回退 trailColor） */
  contrailColor?: string
}

export interface LaunchEventPayload {
  type: 'launch'
  plane: LaunchPlanePayload
  theme: SkyThemeId
}

export interface TapEventPayload {
  type: 'tap'
  planeId: string
  kind: 'loop'
}

export interface ThemeChangeEventPayload {
  type: 'theme_change'
  theme: SkyThemeId
}

export interface PlaneUpdateEventPayload {
  type: 'plane_update'
  planeId: string
  isActive: boolean
}

export interface PlaneDeleteEventPayload {
  type: 'plane_delete'
  planeId: string
}

export interface PlaneRestoreEventPayload {
  type: 'plane_restore'
  planeId: string
  plane: LaunchPlanePayload
}

export type EventPayload =
  | LaunchEventPayload
  | TapEventPayload
  | ThemeChangeEventPayload
  | PlaneUpdateEventPayload
  | PlaneDeleteEventPayload
  | PlaneRestoreEventPayload

/** POST /api/events 的请求体（eventId 为幂等键；WS event 帧 id 复用）。 */
export interface EventEnvelopeInput {
  eventId: string
  type: EventType
  profileId: string | null
  planeId: string | null
  payload: EventPayload
}

// ============================================================================
// 本地库（IndexedDB 记录；结构由 lib/db.ts 落地，T10）
// ============================================================================

export interface AssetBlobRecord {
  /** `${planeId}:${kind}` */
  key: string
  planeId: string
  kind: AssetKind
  blob: Blob
  mime: string
  bytes: number
  /** 本地 WebCrypto 计算；与服务端一致才可复用 */
  sha256: string
  createdAt: string
}

export interface DraftStroke {
  id: string
  /** #RRGGBB */
  color: string
  size: BrushSize
  /** 扁平 [x,y,pressure, x,y,pressure, ...] */
  points: number[]
  createdAt: string
}

export interface DraftRecord {
  /** keyPath：每档案 1 份 */
  profileId: string
  /** 画布逻辑宽 */
  width: number
  height: number
  /** 矢量笔画；撤销 = 弹栈重绘 */
  strokes: DraftStroke[]
  updatedAt: string
}

// ============================================================================
// outbox（离线补发队列；T10 的 sync.ts 消费）
// ============================================================================

export type OutboxOpKind =
  | 'upsert_plane'
  | 'patch_plane'
  | 'put_asset'
  | 'delete_plane'
  | 'restore_plane'
  | 'post_event'

export type OutboxState = 'pending' | 'inflight' | 'done' | 'failed'

export interface OutboxFailure {
  /** 服务端拒绝码，或 CLIENT_NETWORK / CLIENT_OFFLINE / CLIENT_TIMEOUT / CLIENT_ABORTED */
  code: string
  message: string
  /** HTTP 状态；网络错误为 null */
  status: number | null
}

export interface OutboxOp {
  /** IDB 自增主键（keyPath 'seq'），入队后由 IDB 赋值 */
  seq?: number
  /** UUIDv4，跨端排障用 */
  opId: string
  kind: OutboxOpKind
  planeId: string | null
  profileId: string
  payload: OutboxPayload
  /** patch_plane / delete_plane 的 CAS 基线版本 */
  baseVersion: number | null
  /** 排序键（第一顺位） */
  createdAt: string
  /** 已尝试次数（从 0 起） */
  attempts: number
  state: OutboxState
  lastError: OutboxFailure | null
  /** UTC ISO8601；null = 立即可试 */
  nextRetryAt: string | null
}

export type OutboxPayload =
  | { kind: 'upsert_plane'; plane: LocalPlane }
  | {
      kind: 'patch_plane'
      patch: PlanePatch
      prev: Pick<LocalPlane, 'name' | 'trailColor' | 'soundKind' | 'isActive'>
    }
  | { kind: 'put_asset'; assetKind: AssetKind }
  | { kind: 'delete_plane' }
  | { kind: 'restore_plane' }
  | { kind: 'post_event'; event: EventEnvelopeInput }

// ============================================================================
// 请求负载（前端 → api.ts，camelCase；api.ts 负责转 wire）
// ============================================================================

export interface ProfileCreateInput {
  name: string
  color: string
  avatar: string
  sort?: number
}

export interface ProfilePatch {
  name?: string
  color?: string
  avatar?: string
  sort?: number
}

export interface PlaneCreateInput {
  /** 必须 = clientId（幂等键） */
  id: string
  /** 省略时服务端取 id；给了就必须等于 id */
  clientId?: string
  profileId: string
  name: string
  trailColor: string
  soundKind: SoundKind
  /** v2：飞行风格；缺省服务端按 'jet' 落库 */
  flightStyle?: FlightStyle
  /** v2：拉烟主色 #RRGGBB；缺省 ''（未提取） */
  contrailColor?: string
  /** 缺省 true（wire: active=1） */
  isActive?: boolean
  createdAt: string
  updatedAt: string
}

export interface PlanePatch {
  name?: string
  trailColor?: string
  soundKind?: SoundKind
  /** v2：飞行风格 */
  flightStyle?: FlightStyle
  /** v2：拉烟主色 #RRGGBB（空串 = 未提取） */
  contrailColor?: string
  /** wire: active=0|1 */
  isActive?: boolean
  /** LWW 客户端时间，服务端钳制 now±5min */
  updatedAt?: string
}

// ============================================================================
// 分页
// ============================================================================

export interface Page<T> {
  items: T[]
  nextCursor: string | null
  total: number
}

// ============================================================================
// WebSocket（SPEC §WS 事件清单；帧内字段同样 camelCase，接收侧用 api.ts 的 toCamel 归一）
// ============================================================================

export interface WsEnvelope<TType extends string, TPayload> {
  v: 1
  /** 帧 UUIDv4；event 帧复用 eventId */
  id: string
  type: TType
  /** 毫秒 epoch */
  ts: number
  sourceClientId: string | null
  payload: TPayload
}

export type WsClientMessage =
  | WsEnvelope<'hello', { clientId: string; deviceRole: DeviceRole; profileId: string | null }>
  | WsEnvelope<'subscribe', { topics: string[] }>
  | WsEnvelope<'pilot_claim', { planeId: string }>
  | WsEnvelope<'pilot_release', { planeId: string }>
  | WsEnvelope<'ping', { ts: number }>

export type WsServerMessage =
  | WsEnvelope<'welcome', { serverVersion: string; heartbeatS: number; topics: string[] }>
  | WsEnvelope<'subscribed', { topics: string[] }>
  | WsEnvelope<'event', EventPayload>
  | WsEnvelope<'presence', { screens: number; creators: number }>
  | WsEnvelope<'pong', { ts: number }>
  | WsEnvelope<'error', { code: string; message: string }>

// ============================================================================
// 同步（T10 的 sync.ts 对外快照）
// ============================================================================

export type SyncState = 'offline' | 'syncing' | 'synced' | 'error'

export type FlushReason = 'online' | 'visibility' | 'startup' | 'manual' | 'timer'

export interface SyncSnapshot {
  state: SyncState
  /** 未完成（pending + inflight + failed）总数，用于「待同步 N」 */
  pending: number
  /** 其中永久失败数 */
  failed: number
  lastSyncAt: string | null
  lastError: OutboxFailure | null
  nextRetryAt: string | null
}

// ============================================================================
// 画室 / 校准 / 发射（UI 状态，不落服务端）
// ============================================================================

/** 画室工具：画笔 / 橡皮 / 油漆桶 / 贴纸（v2 新增 fill §2.3、stamp §2.4）。 */
export type StudioTool = 'pen' | 'eraser' | 'fill' | 'stamp'

/** 儿童笔刷种类（v2 · 文档 §2.2）：蜡笔 / 马克笔 / 彩虹笔 / 星尘笔。 */
export type BrushKind = 'crayon' | 'marker' | 'rainbow' | 'sparkle'

/**
 * 临摹线稿模板（v2 · 文档 §2.5）。
 * 'blank' = 空白纸（不画线稿）；其余 5 套为内置 SVG 虚线卡通线稿。
 */
export type GuideTemplateId = 'blank' | 'jet' | 'biplane' | 'rocket' | 'helicopter' | 'balloon'

/** 去底修补笔（v2 · 文档 模块二）：erase = 擦除笔，restore = 从原始裁剪图还原。 */
export type PhotoBrushTool = 'erase' | 'restore'

/** 去底修补笔画刷大小（CSS px 直径，3 档；文档 模块二「小 / 中 / 大」）。 */
export type PhotoBrushSize = 10 | 24 | 48

export interface StudioState {
  open: boolean
  /** 10 色之一 */
  color: string
  brushSize: BrushSize
  tool: StudioTool
  /** v2：画笔种类（`tool === 'pen'` 时生效；橡皮 / 油漆桶忽略本字段） */
  brushKind: BrushKind
  penOnly: boolean
  showGuide: boolean
  /** v2：当前临摹线稿模板（默认 'jet'，空白 = 不画线稿；文档 §2.5） */
  guideTemplate: GuideTemplateId
  /** v2：临摹线稿不透明度（0 / 0.25 / 0.5 三档；0 等同看不见） */
  guideOpacity: number
  /** 当前可撤销步数（上限 20） */
  undoDepth: number
  /** v2：当前可重做步数（与 undoDepth 对称，上限 20） */
  redoDepth: number
  /** adjust = 去底微调条可见 */
  photoMode: 'off' | 'adjust'
  /** 15..95，默认 42 */
  cutoutThreshold: number
  /** 导出/去底计算中（防重复点击） */
  busy: boolean
}

export interface CalibrationState {
  open: boolean
  /** 0..7，单位 45°；「右转」+1、「左转」-1 */
  rotation45: number
  flipH: boolean
  /** 1..16；空串表示用随机名 */
  name: string
  recBlob: Blob | null
  recMime: string | null
  synth: SynthSoundKind
  /** v2：飞行风格（默认 jet） */
  flightStyle: FlightStyle
  /** v2：自动提取的拉烟主色 #RRGGBB（空串 = 未提取，回退主题色） */
  contrailColor: string
  busy: boolean
}

/** 发射成功后的本地交接数据（进天空）。 */
export interface LaunchPayload {
  plane: LocalPlane
  sprite: HTMLImageElement
  audio: Blob | null
}

/** 每帧输入快照（engine.setInput）。 */
export interface PilotInput {
  pointer: { x: number; y: number; active: boolean } | null
  /** KeyboardEvent.code 集合：ArrowUp/Down/Left/Right、KeyW/A/S/D */
  keys: ReadonlySet<string>
  /** DeviceOrientationEvent */
  tilt: { gamma: number; beta: number } | null
}

// ============================================================================
// 壳层 / UI 通用
// ============================================================================

/** 全局 Toast 种类（与 ui/Toast.tsx 的 ToastKind 对齐）。 */
export type ToastKind = 'info' | 'success' | 'error'

/** 一条 Toast 消息（App 壳的全局容器消费）。 */
export interface ToastMessage {
  id: string
  kind: ToastKind
  message: string
  /** 缺省 2400ms */
  durationMs?: number
}

/** 应用级异步编排状态（App 壳启动流程）。 */
export type AppBootState = 'booting' | 'needs-profile' | 'ready' | 'error'
