/**
 * engine/skyEngine.ts —— 天空引擎（T07；CONTRACT §B.12 逐字契约）
 *
 * 纪律：
 * 1. **不得 import React**（契约硬约束）：本文件只依赖 `../types` 的纯类型 + engine 内部子模块。
 * 2. 引擎自持 rAF 与内部状态，React 只通过 `engineRef` + 事件回调通信（CONTRACT §B.15）。
 * 3. 60fps / 内存：对象池（粒子、云）、DPR 上限 2、尾迹 26 点/架（环形缓冲，零分配）、
 *    同屏飞行 ≤30 架（超出把最旧置停机坪）、`dt` 钳制 0.05。
 * 4. 飞行物理与常量逐字移植 `sketch_flight_mvp.html` 的 `updateAndDrawSky`（946–1320 行）。
 * 5. v2（Step 3.3）：4 种飞行风格差异化（速度 / 倾角 / 专属尾迹 / 入场）、无惩罚动态天气
 *    （`engine/weather.ts`）、兄弟同屏互动（问好彩蛋 / 编队伴飞 / 优雅离场）。v2 只在
 *    「巡航 + 入场」生效，驾驶模式物理保持原样（仅叠视觉倾角）；飞行速度差异不影响
 *    pilot 边界钳制、点击命中、筋斗、收集物与三级降载逻辑。
 *
 * 渲染层序（FR-01，不得调换，远→近）：
 *   天空渐变 → 星辰/极光 → 日/月 → 远景云 → 远山 → 近山 → 中景云 → 飞机与尾迹
 *   → 前景云 → 粒子
 *   收集物（仅驾驶模式）插在「中景云之后、飞机之前」（与 MVP 一致）。
 *
 * 主题常量在 `renderer.ts` 内联（原因见该文件头注释），本文件以
 * `SKY_THEMES / SKY_THEME_ORDER / getSkyTheme / nextThemeId` 统一出口，
 * 这样 `web/src/sky/*` 只需 `import ... from '../engine/skyEngine'`（A11 的跨模块出口纪律）。
 */

import type { FlightStyle, PilotInput, SkyMode, SkyThemeId, SoundKind } from '../types'
import { CollectibleField } from './collectibles'
import { ParticleSystem } from './particles'
import {
  SkyRenderer,
  SKY_THEMES,
  mixRenderTheme,
  getSkyTheme,
  resolveRenderTheme,
  type RenderTheme,
} from './renderer'
import { WeatherSystem } from './weather'
import type { WeatherDebug } from './weather'

export { SKY_THEMES, SKY_THEME_ORDER, getSkyTheme, nextThemeId } from './renderer'
export type { WeatherDebug, WeatherEventKind, WeatherNpcKind } from './weather'

// ============================================================================
// 契约类型（CONTRACT §B.12，逐字照抄；不得改字段名/可空性）
// ============================================================================

/** 天空中的一架飞机（调用方负责解码 sprite；引擎不做网络请求）。 */
export interface SkyPlane {
  id: string
  name: string
  sprite: HTMLImageElement
  spriteUrl: string
  trailColor: string
  soundKind: SoundKind
  audioUrl: string | null
  profileId: string
  active: 0 | 1
  /** v2：飞行风格（文档 §4.1；老数据/非法值引擎回落 'jet'） */
  flightStyle: FlightStyle
  /** v2：从画作提取的主色调 #RRGGBB（空串 = 未提取 → 回退 trailColor） */
  contrailColor: string
}

/** 引擎构造选项（逐字对齐契约）。 */
export interface SkyEngineOptions {
  /** 设备像素比上限，默认 2（SPEC §性能与容量预算） */
  dprMax?: number
  /** 同屏飞行上限，默认 30（SPEC BR-04） */
  maxFlying?: number
  /** 自动降载，默认 true（连续 3s FPS<45 或连续 20 帧 <50fps 触发，FR-08） */
  autoQuality?: boolean
  /** 每 1s 的帧率回调（与 `fps` 事件同源） */
  onFps?: (fps: number) => void
}

/** 引擎事件表（逐字对齐契约）。 */
export type SkyEngineEventMap = {
  planeTap: { planeId: string }
  scoreChange: { score: number; delta: number; kind: 'star' | 'ring' }
  launchComplete: { planeId: string }
  /** 0=无降载；1..3=逐级降载（FR-08） */
  fps: { fps: number; degraded: 0 | 1 | 2 | 3 }
}

/** v2 调试快照：兄弟同屏互动（只读；`getInteractionDebug()` 返回，供验证/排障）。 */
export interface InteractionDebug {
  /** 当前飞机数（含离场中） */
  flying: number
  /** 正在播放优雅离场动画的飞机数 */
  departing: number
  /** 正在编队伴飞的飞机数 */
  wingmen: number
  /** 仍在 15s 问候冷却中的飞机对数 */
  greetingCooldownPairs: number
  /** 正在彩虹闪光中的飞机数 */
  rainbowFlashPlanes: number
  /** 因超编进入停机坪的 id 数 */
  parked: number
}

// ============================================================================
// 内部常量（移植 MVP + 契约表）
// ============================================================================

/** 同屏飞行上限默认值（BR-04 / 契约）。 */
const DEFAULT_MAX_FLYING = 30
/** DPR 上限默认值（契约 / SPEC）。 */
const DEFAULT_DPR_MAX = 2
/** 尾迹点缀存上限（每架）。 */
const TRAIL_MAX = 26
/** 点击飞机命中半径（CSS px，派工要求 60px）。 */
const TAP_RADIUS = 60
/** 同机点击冷却（FR-37 / AC-15：1s）。 */
const TAP_COOLDOWN_MS = 1000
/** 筋斗时长（契约：0.9s）。 */
const LOOP_DURATION_S = 0.9
/** 筋斗速度（契约：240）。 */
const LOOP_SPEED = 240
/** 飞机绘制宽度（MVP：108）。 */
const PLANE_SIZE = 108
/** 驾驶收集判定半径（MVP：42）。 */
const PILOT_HIT_RADIUS = 42
/** 驾驶边界钳制（契约：x∈[40,w-40]、y∈[70,h-95]）。 */
const PILOT_MARGIN_X = 40
const PILOT_MARGIN_TOP = 70
const PILOT_MARGIN_BOTTOM = 95
/** 键盘方向键 → 方向分量。 */
const KEY_DIRECTIONS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowRight: [1, 0],
  ArrowLeft: [-1, 0],
  ArrowDown: [0, 1],
  ArrowUp: [0, -1],
  KeyD: [1, 0],
  KeyA: [-1, 0],
  KeyS: [0, 1],
  KeyW: [0, -1],
}
/** 键盘 code 固定顺序（避免每帧 `Object.entries` 分配）。 */
const KEY_CODES: readonly string[] = [
  'ArrowRight',
  'ArrowLeft',
  'ArrowDown',
  'ArrowUp',
  'KeyD',
  'KeyA',
  'KeyS',
  'KeyW',
]
/** 驾驶时参与键盘监听/阻止默认行为的键。 */
const PILOT_KEYS: ReadonlySet<string> = new Set<string>(KEY_CODES)

/** 空输入集合（避免每帧 new Set）。 */
const EMPTY_KEYS: ReadonlySet<string> = new Set<string>()

/** 主题交叉过渡默认时长（契约：400ms）。 */
const DEFAULT_THEME_FADE_MS = 400

/** 降载后 DPR 上限（SPEC 降级顺序：DPR 至 1.5）。 */
const DEGRADED_DPR = 1.5

// ============================================================================
// v2 飞行风格（文档 §4.1；巡航/入场生效，驾驶模式物理不变）
// ============================================================================

/** 巡航速度倍率（同时作用于 launchBoost 期的目标速度）。 */
const STYLE_SPEED_MUL: Readonly<Record<FlightStyle, number>> = {
  jet: 1.25,
  prop: 0.9,
  rocket: 1.4,
  balloon: 0.65,
}
/** 转弯视觉倾角增益（jet 最大：「转弯倾角更大」）。 */
const STYLE_BANK_GAIN: Readonly<Record<FlightStyle, number>> = {
  jet: 0.45,
  prop: 0.18,
  rocket: 0.12,
  balloon: 0.1,
}
/** 巡航正弦浮动幅度倍率（prop 更明显、rocket 更平直）。 */
const STYLE_WAVE_AMP: Readonly<Record<FlightStyle, number>> = {
  jet: 1,
  prop: 1.75,
  rocket: 0.7,
  balloon: 1.5,
}
/** 巡航浮动频率倍率（balloon 最慢：「缓慢漂浮 + 上下轻晃」）。 */
const STYLE_WAVE_FREQ: Readonly<Record<FlightStyle, number>> = {
  jet: 1,
  prop: 1.3,
  rocket: 0.85,
  balloon: 0.4,
}
/** 风格粒子发射间隔（秒；jet 的火焰由尾迹绘制承担，只偶尔飘余烬）。 */
const STYLE_PARTICLE_INTERVAL: Readonly<Record<FlightStyle, number>> = {
  jet: 0.6,
  prop: 0.72,
  rocket: 0.16,
  balloon: 0.7,
}
/** rocket 入场：从画布左下角大仰角冲天，再转入巡航。 */
const ROCKET_LAUNCH_X = -110
const ROCKET_LAUNCH_VX = 165
const ROCKET_LAUNCH_VY = -430
const ROCKET_LAUNCH_ANGLE = -1.12
const ROCKET_LAUNCH_BOOST_S = 1.9
/** rocket 入场爬升目标高度（画布高度比例）。 */
const ROCKET_LAUNCH_BASEY_RATIO = 0.24
/** rocket 爬升垂直速度上限（避免大画布下瞬移）。 */
const ROCKET_MAX_CLIMB_VY = 560

/** 尾迹 / 粒子配色（模块常量：每帧只做数组下标，不拼颜色字符串）。 */
const JET_FLAME_COLORS: readonly string[] = ['#f97316', '#fb923c', '#fde047']
const ROCKET_FLAME_COLORS: readonly string[] = ['#ef4444', '#fdba74', '#fef08a']
const ROCKET_SPARK_COLORS: readonly string[] = ['#fde047', '#fef08a', '#fbbf24']
const JET_EMBER_COLOR = '#fb923c'
const BALLOON_DOT_COLORS: readonly string[] = ['#fb7185', '#fde047', '#38bdf8', '#86efac', '#c084fc', '#fb923c']
const PROP_BUBBLE_COLOR = '#f8fafc'
const PROP_DASH_COLOR = 'rgba(248, 250, 252, 0.85)'
/** prop 虚线气流（模块级可变数组：setLineDash 需要 number[]）。 */
const PROP_DASH_ARRAY: number[] = [10, 9]
/** 机身彩虹闪光调色板（6 色循环，避免每帧生成色相字符串）。 */
const RAINBOW_COLORS: readonly string[] = ['#fb7185', '#fdba74', '#fde047', '#86efac', '#38bdf8', '#c084fc']
/** 空中问好的爱心 / 烟花配色。 */
const GREETING_COLORS: readonly string[] = ['#fb7185', '#fde047', '#38bdf8', '#a78bfa', '#fb923c', '#86efac']

// ============================================================================
// v2 兄弟同屏互动（问好彩蛋 / 编队伴飞 / 优雅离场）
// ============================================================================

/** 空中问好触发距离（文档：中心距 <120px）。 */
const GREETING_DISTANCE_SQ = 120 * 120
/** 同一对飞机的问候冷却（文档：15s）。 */
const GREETING_COOLDOWN_MS = 15_000
/** 问候冷却环槽位数（固定数组，长挂大屏不累积 Map/字符串 key）。 */
const GREETING_COOLDOWN_SLOTS = 24
const GREETING_BURST_COUNT = 16
const GREETING_HEART_COUNT = 6
/** 编队伴飞时长（文档：8s）与斜后方站位偏移。 */
const FORMATION_DURATION_S = 8
const FORMATION_BACK_PX = 88
const FORMATION_SIDE_PX = 54
/** 伴飞解除距离（相对画布宽度；leader 回卷到另一侧时安全解除）。 */
const FORMATION_RELEASE_RATIO = 0.85
/** 问候爆发粒子的最小全局间隔（多机密集时避免同帧几十簇烟花打爆粒子池）。 */
const GREETING_BURST_MIN_GAP_MS = 260
/** 装饰粒子占用上限：超过即暂停风格粒子发射（把池让给尾迹/互动反馈，稳帧率）。 */
const STYLE_PARTICLE_BUDGET = 160
/** 问候烟花占用上限：粒子池接近饱和时不再爆发（避免挤出飞行尾迹）。 */
const GREETING_PARTICLE_BUDGET = 230
/** 飞机绘制裁剪边距（完全离屏的飞机不画尾迹/贴图，省绘制调用）。 */
const PLANE_CULL_MARGIN = 180
/** 优雅离场：时长区间 / 加速上限 / 同时离场架数上限。 */
const DEPARTURE_DURATION_MIN_S = 1.05
const DEPARTURE_DURATION_MAX_S = 1.4
const DEPARTURE_MAX_SPEED = 620
/** 同时播放离场动画的上限（超出走既有「硬停机坪」兜底，保证上限不被拖长）。 */
const MAX_DEPARTING = 3
/** 彩虹雨云命中后的机身彩虹闪光时长（文档：6s）。 */
const RAINBOW_FLASH_MS = 6_000

/** 合法的 #RRGGBB（contrailColor 校验；非法则回退 trailColor，避免 canvas 保留旧色）。 */
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/

function isHexColor(value: string): boolean {
  return value.length === 7 && HEX_COLOR_PATTERN.test(value)
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function randomBetween(min: number, max: number): number {
  return min + Math.random() * (max - min)
}

/** 焦点在输入框时不抢键盘（避免影响命名/搜索输入）。 */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false
  }
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

/**
 * 问候彩蛋的「飞机对」冷却环（v2）：
 * 用固定槽位记录最近触发的机场对，满槽覆写最旧记录 —— 长挂 `/screen` 也不会因为
 * 持续触发而累积 Map / 字符串 key（运行期零分配，`isCooling` 只做字符串比较）。
 */
class PairCooldownRing {
  private readonly idA: (string | null)[] = []
  private readonly idB: (string | null)[] = []
  private readonly until: number[] = []
  private cursor = 0

  constructor(size: number) {
    for (let i = 0; i < size; i += 1) {
      this.idA.push(null)
      this.idB.push(null)
      this.until.push(0)
    }
  }

  /** 该机对是否还在冷却中（无向：A/B 顺序不敏感）。 */
  isCooling(idA: string, idB: string, nowMs: number): boolean {
    const idsA = this.idA
    const idsB = this.idB
    const until = this.until
    for (let i = 0; i < idsA.length; i += 1) {
      if ((until[i] ?? 0) <= nowMs) {
        continue
      }
      const first = idsA[i]
      if (first === null) {
        continue
      }
      const second = idsB[i]
      if ((first === idA && second === idB) || (first === idB && second === idA)) {
        return true
      }
    }
    return false
  }

  /** 记录一次触发（覆写游标处最旧记录）。 */
  mark(idA: string, idB: string, nowMs: number, cooldownMs: number): void {
    const index = this.cursor
    this.idA[index] = idA
    this.idB[index] = idB
    this.until[index] = nowMs + cooldownMs
    this.cursor = (index + 1) % this.idA.length
  }

  /** 仍在冷却中的机对数（调试用）。 */
  countCooling(nowMs: number): number {
    let count = 0
    for (let i = 0; i < this.until.length; i += 1) {
      if ((this.until[i] ?? 0) > nowMs) {
        count += 1
      }
    }
    return count
  }
}

/** 飞行中的一架飞机（含运行态；与契约 SkyPlane 分离，避免污染调用方对象实例）。 */
interface FlightPlane {
  meta: SkyPlane
  x: number
  y: number
  vx: number
  vy: number
  angle: number
  /** 巡航浮动中轴 */
  baseY: number
  waveAmp: number
  waveFreq: number
  wavePhase: number
  /** 绘制宽度（CSS px） */
  size: number
  /** 筋斗计时（0 = 不在筋斗） */
  loopTimer: number
  /** 尾迹环形缓冲（零分配） */
  trailX: Float32Array
  trailY: Float32Array
  trailLen: number
  trailHead: number
  /** 发射加速剩余秒数（>0 时 targetVx=220） */
  launchBoost: number
  /** 发射完成是否已上报（launchComplete 只发一次） */
  launchAnnounced: boolean
  /** 入场时间（BR-04 的「最旧」判据） */
  launchedAt: number
  /** 上次点击时间（ms，冷却用） */
  lastTapAt: number
  // ---- v2：飞行风格运行态 ----
  /** 已解析的飞行风格（非法值回落 jet） */
  style: FlightStyle
  /** 已解析的拉烟色（contrailColor 有效时优先，否则回退 trailColor） */
  contrailColor: string
  /** 视觉倾角（转弯倾斜，绘制层叠加，不参与物理） */
  bank: number
  /** 风格粒子累加器（秒） */
  effectAccum: number
  /** 彩虹雨云命中后的闪光截止时间（ms；0 = 未触发） */
  rainbowUntil: number
  // ---- v2：编队伴飞 ----
  /** 伴飞目标机 id（null = 不伴飞） */
  formationTargetId: string | null
  /** 伴飞剩余秒数 */
  formationTimer: number
  /** 伴飞侧位（-1 = 左后，1 = 右后） */
  formationSide: -1 | 1
  // ---- v2：优雅离场 ----
  /** 是否正在播放「超编平滑飞出」离场动画（不再参与巡航/点击/问候） */
  departing: boolean
  /** 离场动画已播放秒数 */
  departTimer: number
  /** 离场动画总时长（秒） */
  departDuration: number
  /** 离场速度（px/s，逐步加速冲出画布） */
  departVx: number
  departVy: number
  /** 离场淡出系数（1 → 0） */
  departAlpha: number
  /** 已从 planes 数组移除（帧内标记，循环结束后统一 filter） */
  removed: boolean
}

// ============================================================================
// SkyEngine
// ============================================================================

export class SkyEngine {
  private readonly canvas: HTMLCanvasElement
  private readonly ctx: CanvasRenderingContext2D | null
  private readonly renderer = new SkyRenderer()
  private readonly particles: ParticleSystem
  private readonly collectibles = new CollectibleField({ width: 1, height: 1, count: 7 })
  /** v2：无惩罚动态天气调度器（固定池；见 engine/weather.ts） */
  private readonly weather: WeatherSystem
  /** v2：空中问好机对冷却环（固定槽位，零分配） */
  private readonly pairCooldown = new PairCooldownRing(GREETING_COOLDOWN_SLOTS)
  /** v2：上次问候烟花爆发时间（全局节流，避免密集机群同帧刷屏） */
  private lastGreetingBurstAt = -Infinity

  private readonly dprMax: number
  private readonly maxFlying: number
  private readonly autoQuality: boolean
  private readonly onFps: ((fps: number) => void) | undefined

  // ---- 视口 ----
  private width = 0
  private height = 0

  // ---- 主题 ----
  private themeId: SkyThemeId = 'day'
  private themeFrom: (typeof SKY_THEMES)[SkyThemeId] | null = null
  private themeStartedAt = 0
  private themeDurationMs = 0

  // ---- 模式 / 输入 ----
  private mode: SkyMode = 'cruise'
  private pilotPlaneId: string | null = null
  private pilotScore = 0
  private input: PilotInput = { pointer: null, keys: EMPTY_KEYS, tilt: null }
  private readonly pressedKeys = new Set<string>()

  // ---- 飞行体 ----
  private planes: FlightPlane[] = []
  /** 因超出 maxFlying 被置停机坪的机 id（批量 sync 不复活；显式 launch/upsert 才复活） */
  private readonly parkedIds = new Set<string>()
  /** 本帧是否有飞机完成离场（循环结束后统一 filter，避免边遍历边删） */
  private removedDirty = false

  // ---- 生命周期 ----
  private mounted = false
  private paused = false
  private rafId = 0
  private lastTs = 0
  private now = 0
  private frameCount = 0
  private resizeObserver: ResizeObserver | null = null

  // ---- FPS / 降载 ----
  private fpsValue = 60
  private fpsFrames = 0
  private fpsWindowStart = 0
  private instantFps = 60
  private lowFrameStreak = 0
  private lowWindowStreak = 0
  private degradeLevel: 0 | 1 | 2 | 3 = 0

  // ---- 事件 ----
  private readonly listeners: {
    [K in keyof SkyEngineEventMap]: Set<(payload: SkyEngineEventMap[K]) => void>
  } = {
    planeTap: new Set(),
    scoreChange: new Set(),
    launchComplete: new Set(),
    fps: new Set(),
  }

  constructor(canvas: HTMLCanvasElement, opts?: SkyEngineOptions) {
    this.canvas = canvas
    this.ctx = canvas.getContext('2d')
    this.dprMax = clamp(opts?.dprMax ?? DEFAULT_DPR_MAX, 1, 3)
    this.maxFlying = Math.floor(clamp(opts?.maxFlying ?? DEFAULT_MAX_FLYING, 1, 60))
    this.autoQuality = opts?.autoQuality ?? true
    this.onFps = opts?.onFps
    // 派工上限 300；ParticleSystem 自身默认仍是契约的 240
    this.particles = new ParticleSystem({ max: 300 })
    // v2：动态天气 —— 彩虹云命中只记录「谁闪多久」，绘制叠加由引擎逐帧查询
    this.weather = new WeatherSystem({
      onRainbowHit: (planeId: string) => {
        const plane = this.findPlane(planeId)
        if (plane !== null) {
          plane.rainbowUntil = this.now + RAINBOW_FLASH_MS
        }
      },
    })
    this.weather.setTheme(this.themeId)
    this.weather.setMode(this.mode)
    // 画布禁止浏览器默认手势（滚动/双击缩放）；样式层也由 SkyCanvas 兜底
    canvas.style.touchAction = 'none'
    this.now = typeof performance !== 'undefined' ? performance.now() : Date.now()
  }

  // ==========================================================================
  // 生命周期
  // ==========================================================================

  /** 启动 rAF 循环 + ResizeObserver + 键盘监听。可重复调用（幂等）。 */
  mount(): void {
    if (this.mounted) {
      return
    }
    this.mounted = true
    this.resize()
    if (typeof ResizeObserver !== 'undefined') {
      const target = this.canvas.parentElement ?? this.canvas
      this.resizeObserver = new ResizeObserver(() => this.resize())
      this.resizeObserver.observe(target)
    }
    window.addEventListener('keydown', this.handleKeyDown)
    window.addEventListener('keyup', this.handleKeyUp)
    this.startLoop()
  }

  /** 停止 rAF、解绑监听、清空对象池；canvas 内容清空。幂等。 */
  destroy(): void {
    this.mounted = false
    this.paused = false
    this.stopLoop()
    if (this.resizeObserver !== null) {
      this.resizeObserver.disconnect()
      this.resizeObserver = null
    }
    window.removeEventListener('keydown', this.handleKeyDown)
    window.removeEventListener('keyup', this.handleKeyUp)
    this.pressedKeys.clear()
    this.planes = []
    this.parkedIds.clear()
    this.removedDirty = false
    this.lastGreetingBurstAt = -Infinity
    this.particles.clear()
    this.collectibles.reset()
    this.weather.dispose()
    this.renderer.dispose()
    this.pilotPlaneId = null
    this.pilotScore = 0
    this.input = { pointer: null, keys: EMPTY_KEYS, tilt: null }
    this.degradeLevel = 0
    this.lowFrameStreak = 0
    this.lowWindowStreak = 0
    if (this.ctx !== null) {
      this.ctx.setTransform(1, 0, 0, 1, 0, 0)
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height)
    }
  }

  /** 弹窗打开时暂停渲染（不销毁，省电：直接停 rAF）。 */
  setPaused(paused: boolean): void {
    if (this.paused === paused) {
      return
    }
    this.paused = paused
    if (paused) {
      this.stopLoop()
    } else {
      this.startLoop()
    }
  }

  /** 父容器尺寸变化时的手动兜底（ResizeObserver 已在 mount 内挂载）。 */
  resize(): void {
    this.applySize(false)
  }

  // ==========================================================================
  // 主题
  // ==========================================================================

  /** 切主题（默认 400ms 交叉淡化；颜色插值，不重绘两遍场景）。 */
  setTheme(id: SkyThemeId, opts?: { animateMs?: number }): void {
    // v2：天气先同步（流星雨只在 aurora/night 合法，切走时立即停用）
    this.weather.setTheme(id)
    const next = getSkyTheme(id)
    const animateMs = Math.max(0, opts?.animateMs ?? DEFAULT_THEME_FADE_MS)
    if (id === this.themeId && this.themeFrom === null) {
      return
    }
    this.themeFrom = getSkyTheme(this.themeId)
    this.themeStartedAt = this.timeNow()
    this.themeDurationMs = animateMs
    this.themeId = next.id
  }

  getTheme(): SkyThemeId {
    return this.themeId
  }

  // ==========================================================================
  // 模式 / 驾驶目标 / 输入
  // ==========================================================================

  setMode(mode: SkyMode): void {
    // v2：驾驶模式下流星生成速率翻倍（天气模块自持判断，随时可切）
    this.weather.setMode(mode)
    if (mode === this.mode) {
      return
    }
    this.mode = mode
    // 切模式清掉指针目标，避免「切回驾驶时飞机被旧坐标拽走」
    this.input = { pointer: null, keys: this.input.keys, tilt: this.input.tilt }
    if (mode === 'pilot' && this.pilotPlaneId === null) {
      const first = this.planes[0]
      this.pilotPlaneId = first?.meta.id ?? null
    }
  }

  getMode(): SkyMode {
    return this.mode
  }

  /** 驾驶目标；null = 退出驾驶（分数保留，FR-41/FR-42）。 */
  setPilotPlane(planeId: string | null): void {
    if (planeId === null) {
      this.pilotPlaneId = null
      return
    }
    this.pilotPlaneId = this.findPlane(planeId) !== null ? planeId : null
  }

  /** 每帧输入（pointer 已由 React 层换算成 canvas 逻辑坐标；引擎内部键盘集合会与之合并）。 */
  setInput(input: PilotInput): void {
    const previousActive = this.input.pointer?.active ?? false
    this.input = {
      pointer:
        input.pointer === null
          ? null
          : { x: input.pointer.x, y: input.pointer.y, active: input.pointer.active },
      keys: input.keys,
      tilt: input.tilt === null ? null : { gamma: input.tilt.gamma, beta: input.tilt.beta },
    }
    const nextActive = this.input.pointer?.active ?? false
    if (!previousActive && nextActive && this.input.pointer !== null) {
      this.now = this.timeNow()
      this.handleTap(this.input.pointer.x, this.input.pointer.y)
    }
  }

  // ==========================================================================
  // 飞机集合
  // ==========================================================================

  /** 全量对齐（机库 / 档案切换 / 首次加载）：存在的保留运行态，新增的入场，缺失的移除。 */
  syncPlanes(planes: SkyPlane[]): void {
    // v2：清理已从下发列表消失的停机坪 id（长挂大屏不累积历史 id；召回后再起飞也能复活）
    if (this.parkedIds.size > 0) {
      const incoming = new Set<string>()
      for (const plane of planes) {
        incoming.add(plane.id)
      }
      for (const id of this.parkedIds) {
        if (!incoming.has(id)) {
          this.parkedIds.delete(id)
        }
      }
    }
    const desired = new Map<string, SkyPlane>()
    for (const plane of planes) {
      // active=0 = 停机坪：不上天；批量同步不复活被挤出停机坪的飞机（BR-04）
      if (plane.active === 1 && !this.parkedIds.has(plane.id)) {
        desired.set(plane.id, plane)
      }
    }
    this.planes = this.planes.filter((plane) => desired.has(plane.meta.id))
    for (const plane of desired.values()) {
      const existing = this.findPlane(plane.id)
      if (existing !== null) {
        this.applyMeta(existing, plane)
      } else {
        this.planes.push(this.createFlightPlane(plane, 'pop'))
      }
    }
    if (this.pilotPlaneId !== null && this.findPlane(this.pilotPlaneId) === null) {
      this.pilotPlaneId = null
    }
    // v2：/screen 通过 maxFlying=8 限制同屏；超编最旧平滑飞出（不硬消失）
    this.enforceFlyingCap()
  }

  /** 单架新增/更新（active 切换走这里）。 */
  upsertPlane(plane: SkyPlane): void {
    this.parkedIds.delete(plane.id)
    if (plane.active !== 1) {
      this.removePlane(plane.id)
      return
    }
    const existing = this.findPlane(plane.id)
    if (existing !== null) {
      this.applyMeta(existing, plane)
      return
    }
    if (this.liveFlyingCount() >= this.maxFlying) {
      this.evictOldest()
    }
    this.planes.push(this.createFlightPlane(plane, 'pop'))
  }

  removePlane(planeId: string): void {
    this.planes = this.planes.filter((plane) => plane.meta.id !== planeId)
    this.parkedIds.delete(planeId)
    if (this.pilotPlaneId === planeId) {
      this.pilotPlaneId = null
    }
  }

  /** 发射：从画布左下角以 launchBoost（1.2s）加速入场，尾迹 + 彩烟，完成后触发 launchComplete。 */
  launch(plane: SkyPlane): void {
    const meta: SkyPlane = { ...plane, active: 1 }
    this.parkedIds.delete(meta.id)
    const existing = this.findPlane(meta.id)
    if (existing !== null) {
      this.resetForLaunch(existing, meta)
      this.spawnLaunchBurst(existing)
      return
    }
    if (this.liveFlyingCount() >= this.maxFlying) {
      this.evictOldest()
    }
    const flight = this.createFlightPlane(meta, 'launch')
    this.planes.push(flight)
    this.spawnLaunchBurst(flight)
  }

  // ==========================================================================
  // 分数
  // ==========================================================================

  getScore(): number {
    return this.pilotScore
  }

  resetScore(): void {
    this.pilotScore = 0
  }

  /** 最近 1s 滑动平均帧率。 */
  getFps(): number {
    return this.fpsValue
  }

  /** 当前降载级别（契约外只读查询，方便调试/测试断言）。 */
  getDegradeLevel(): 0 | 1 | 2 | 3 {
    return this.degradeLevel
  }

  /** 当前飞行中飞机数（契约外只读查询）。 */
  getFlyingCount(): number {
    return this.planes.length
  }

  /**
   * v2 调试：动态天气调度只读快照（不推进状态、不触发事件）。
   * 用法（浏览器控制台 / 自动化）：`engine.getWeatherDebug()` →
   * `{ event, phase, nextEventInMs, meteorCount, meteorRateMultiplier, ... }`。
   */
  getWeatherDebug(): WeatherDebug {
    return this.weather.debug(this.now)
  }

  /** v2 调试：兄弟同屏互动只读计数（伴飞 / 问候冷却 / 离场 / 彩虹闪光）。 */
  getInteractionDebug(): InteractionDebug {
    let departing = 0
    let wingmen = 0
    let rainbowFlashPlanes = 0
    for (const plane of this.planes) {
      if (plane.departing) {
        departing += 1
      }
      if (plane.formationTargetId !== null && plane.formationTimer > 0) {
        wingmen += 1
      }
      if (plane.rainbowUntil > this.now) {
        rainbowFlashPlanes += 1
      }
    }
    return {
      flying: this.planes.length,
      departing,
      wingmen,
      greetingCooldownPairs: this.pairCooldown.countCooling(this.now),
      rainbowFlashPlanes,
      parked: this.parkedIds.size,
    }
  }

  // ==========================================================================
  // 事件
  // ==========================================================================

  /** 订阅引擎事件；返回取消函数。 */
  on<K extends keyof SkyEngineEventMap>(
    event: K,
    cb: (payload: SkyEngineEventMap[K]) => void,
  ): () => void {
    const set = this.listeners[event]
    set.add(cb)
    return () => {
      set.delete(cb)
    }
  }

  // ==========================================================================
  // 帧循环
  // ==========================================================================

  private readonly frame = (timestamp: number): void => {
    if (!this.mounted || this.paused) {
      this.rafId = 0
      return
    }
    this.rafId = requestAnimationFrame(this.frame)
    this.now = timestamp
    const rawDelta = this.lastTs === 0 ? 1 / 60 : (timestamp - this.lastTs) / 1000
    this.lastTs = timestamp
    // dt 钳制 0.05（切后台回来 / 掉帧不产生巨大位移）
    const dt = clamp(rawDelta, 0, 0.05)
    this.frameCount += 1
    this.stepFps(timestamp, dt)
    this.step(dt)
    this.render()
  }

  private startLoop(): void {
    if (!this.mounted || this.paused || this.rafId !== 0) {
      return
    }
    this.lastTs = 0
    this.rafId = requestAnimationFrame(this.frame)
  }

  private stopLoop(): void {
    if (this.rafId !== 0) {
      cancelAnimationFrame(this.rafId)
      this.rafId = 0
    }
  }

  // ==========================================================================
  // FPS / 三级降载（FR-08）
  // ==========================================================================

  private stepFps(timestamp: number, dt: number): void {
    this.fpsFrames += 1
    if (this.fpsWindowStart === 0) {
      this.fpsWindowStart = timestamp
    }
    if (dt > 0) {
      this.instantFps = 1 / dt
    }
    // 触发条件 A：连续 20 帧瞬时帧率 < 50（派工口径，快速兜底）
    if (this.instantFps < 50) {
      this.lowFrameStreak += 1
    } else {
      this.lowFrameStreak = 0
    }
    if (this.autoQuality && this.degradeLevel < 3 && this.lowFrameStreak >= 20) {
      this.lowFrameStreak = 0
      this.degrade()
    }
    // 触发条件 B：连续 3 个 1s 窗口均值 < 45（契约口径）
    const elapsed = timestamp - this.fpsWindowStart
    if (elapsed >= 1000) {
      const fps = (this.fpsFrames * 1000) / elapsed
      this.fpsValue = fps
      this.fpsFrames = 0
      this.fpsWindowStart = timestamp
      if (fps < 45) {
        this.lowWindowStreak += 1
      } else {
        this.lowWindowStreak = 0
      }
      if (this.autoQuality && this.degradeLevel < 3 && this.lowWindowStreak >= 3) {
        this.lowWindowStreak = 0
        this.degrade()
      }
      this.onFps?.(fps)
      this.emit('fps', { fps, degraded: this.degradeLevel })
    }
  }

  private degrade(): void {
    if (this.degradeLevel >= 3) {
      return
    }
    this.degradeLevel = (this.degradeLevel + 1) as 0 | 1 | 2 | 3
    this.applyQuality()
  }

  /** 降载顺序（SPEC）：粒子 → 前景云 → 云层数 → DPR 1.5。 */
  private applyQuality(): void {
    const level = this.degradeLevel
    this.renderer.setQuality(level)
    if (level >= 2) {
      this.particles.setQuality(2)
    } else if (level >= 1) {
      this.particles.setQuality(1)
    }
    // v2：降载 2 起流星生成减半、云下雨点关闭（天气模块内部兜底）
    this.weather.setQuality(level)
    if (level >= 3) {
      this.applySize(true) // DPR 降级需要强制重建 backing store
    }
    this.emit('fps', { fps: this.fpsValue, degraded: this.degradeLevel })
  }

  // ==========================================================================
  // 每帧更新
  // ==========================================================================

  private step(dt: number): void {
    this.renderer.update(dt)
    const t = this.now / 1000
    for (const plane of this.planes) {
      this.stepPlane(plane, dt, t)
    }
    // v2：离场动画结束的飞机统一在本帧尾部移除（避免边遍历边删）
    if (this.removedDirty) {
      this.planes = this.planes.filter((plane) => !plane.removed)
      this.removedDirty = false
    }
    this.collectibles.update(this.now)
    this.stepPilotCollision()
    this.stepSiblingInteractions()
    // v2：动态天气（无惩罚氛围层；只读飞机坐标，不改飞行状态）
    this.weather.update(dt, this.now, this.planes, this.particles)
    this.particles.update(dt)
  }

  private stepPlane(plane: FlightPlane, dt: number, t: number): void {
    // v2：优雅离场中 —— 只走离场动画，不再参与巡航/驾驶/点击/问候
    if (plane.departing) {
      this.stepDeparture(plane, dt)
      return
    }
    // 发射加速倒计时（契约：launchBoost 默认 1.2s）
    if (plane.launchBoost > 0) {
      plane.launchBoost = Math.max(0, plane.launchBoost - dt)
      if (plane.launchBoost === 0 && !plane.launchAnnounced) {
        plane.launchAnnounced = true
        this.emit('launchComplete', { planeId: plane.meta.id })
      }
    }
    const isPilot = this.mode === 'pilot' && plane.meta.id === this.pilotPlaneId
    if (isPilot) {
      this.stepPilot(plane, dt)
    } else {
      this.stepCruise(plane, dt, t)
    }
    // 尾迹点：机尾 = 机身中心沿速度方向回退 38px（契约 / MVP）
    const tailX = plane.x - Math.cos(plane.angle) * 38
    const tailY = plane.y - Math.sin(plane.angle) * 38
    // 降载 1 起：尾迹采样减半（派工要求）
    if (this.degradeLevel === 0 || this.frameCount % 2 === 0) {
      this.pushTrail(plane, tailX, tailY)
    }
    // v2：风格专属粒子（泡泡 / 星尘 / 彩点 / 余烬）
    this.emitStyleParticles(plane, dt, tailX, tailY)
  }

  /** 巡航：正弦浮动 + 速度矢量倾角 + 出右边界从左重入场（契约表逐字）。 */
  private stepCruise(plane: FlightPlane, dt: number, t: number): void {
    if (plane.loopTimer > 0) {
      // 360° 筋斗（0.9s）
      plane.loopTimer += dt
      const progress = Math.min(1, plane.loopTimer / LOOP_DURATION_S)
      const loopAngle = progress * Math.PI * 2
      plane.vx = Math.cos(loopAngle) * LOOP_SPEED
      plane.vy = -Math.sin(loopAngle) * LOOP_SPEED
      plane.x += plane.vx * dt
      plane.y += plane.vy * dt
      plane.angle = Math.atan2(plane.vy, plane.vx)
      // 彩色筋斗烟（70% 概率，5 色调色板；粒子池限流）
      if (Math.random() < 0.7) {
        this.particles.spawnTrail(plane.x, plane.y, randomLoopColor(), randomBetween(5, 11))
      }
      if (plane.loopTimer >= LOOP_DURATION_S) {
        plane.loopTimer = 0
        plane.vx = 95 + Math.random() * 45
        plane.vy = 0
        plane.baseY = clamp(plane.y, 100, Math.max(100, this.height - 170))
      }
      return
    }
    // v2：编队伴飞优先（斜后方跟随 8s；结束后自然恢复巡航）
    if (plane.formationTimer > 0 && this.stepFormation(plane, dt)) {
      return
    }
    // v2：风格速度倍率（jet 1.25 / prop 0.90 / rocket 1.40 / balloon 0.65）
    const speedMul = STYLE_SPEED_MUL[plane.style]
    const targetVx = (plane.launchBoost > 0 ? 220 : 85 + plane.waveFreq * 28) * speedMul
    plane.vx += (targetVx - plane.vx) * Math.min(1, dt * 2.5)
    const targetY = plane.baseY + Math.sin(t * plane.waveFreq + plane.wavePhase) * plane.waveAmp
    if (plane.style === 'rocket' && plane.launchBoost > 0) {
      // v2 rocket 入场：大仰角持续爬升（-430 → -130 衰减），接近巡航高度后由 spring 接管
      const climbRatio = plane.launchBoost / ROCKET_LAUNCH_BOOST_S
      const climbVy = ROCKET_LAUNCH_VY * (0.3 + 0.7 * climbRatio)
      const springVy = (plane.baseY - plane.y) * 3.6
      plane.vy = Math.max(climbVy, springVy)
    } else {
      const rawVy = (targetY - plane.y) * 2.2
      // rocket 巡航期的垂直限速：避免大画布上瞬移
      plane.vy = plane.style === 'rocket' ? clamp(rawVy, -ROCKET_MAX_CLIMB_VY, ROCKET_MAX_CLIMB_VY) : rawVy
    }
    plane.x += plane.vx * dt
    plane.y += plane.vy * dt
    plane.angle = Math.atan2(plane.vy, plane.vx)
    // v2：转弯倾角（视觉层；jet 更明显，其余轻微）
    const targetBank = clamp(plane.vy / 150, -1, 1) * STYLE_BANK_GAIN[plane.style]
    plane.bank += (targetBank - plane.bank) * Math.min(1, dt * 5)
    // 出右边界 → 从左重新入场 + 重置浮动中轴（契约）
    if (plane.x > this.width + 90) {
      plane.x = -90
      plane.baseY = 100 + Math.random() * Math.max(150, this.height - 270)
      plane.y = plane.baseY
      plane.trailLen = 0
      plane.trailHead = 0
    }
  }

  /** 驾驶：键盘方向向量 / 指针跟随 / 体感；边界钳制（契约表逐字）。 */
  private stepPilot(plane: FlightPlane, dt: number): void {
    const keyboard = this.readKeyboardDirection()
    if (keyboard !== null) {
      const [dx, dy] = keyboard
      plane.vx += (dx * 290 - plane.vx) * Math.min(1, dt * 6)
      plane.vy += (dy * 290 - plane.vy) * Math.min(1, dt * 6)
    } else if (this.input.pointer !== null && this.input.pointer.active) {
      const targetX = this.input.pointer.x - plane.x
      const targetY = this.input.pointer.y - plane.y
      const distance = Math.hypot(targetX, targetY)
      if (distance > 14) {
        const speed = Math.min(340, distance * 2.4)
        plane.vx += ((targetX / distance) * speed - plane.vx) * Math.min(1, dt * 7)
        plane.vy += ((targetY / distance) * speed - plane.vy) * Math.min(1, dt * 7)
      }
    } else if (this.input.tilt !== null) {
      // 体感：gamma 左右、beta 前后；死区 12% 防抖（可选输入，降级不报错）
      const dx = clamp(this.input.tilt.gamma / 30, -1, 1)
      const dy = clamp((this.input.tilt.beta - 45) / 30, -1, 1)
      if (Math.abs(dx) > 0.12 || Math.abs(dy) > 0.12) {
        const length = Math.hypot(dx, dy) || 1
        plane.vx += ((dx / length) * 290 - plane.vx) * Math.min(1, dt * 4)
        plane.vy += ((dy / length) * 290 - plane.vy) * Math.min(1, dt * 4)
      }
    }
    plane.x += plane.vx * dt
    plane.y += plane.vy * dt
    plane.x = clamp(plane.x, PILOT_MARGIN_X, Math.max(PILOT_MARGIN_X, this.width - PILOT_MARGIN_X))
    plane.y = clamp(plane.y, PILOT_MARGIN_TOP, Math.max(PILOT_MARGIN_TOP, this.height - PILOT_MARGIN_BOTTOM))
    plane.angle = Math.atan2(plane.vy, plane.vx)
    // v2：驾驶只叠轻微视觉倾角（速度 / 边界钳制 / 手感保持契约原样）
    const targetBank = clamp(plane.vy / 320, -1, 1) * STYLE_BANK_GAIN[plane.style] * 0.6
    plane.bank += (targetBank - plane.bank) * Math.min(1, dt * 6)
  }

  /** 驾驶模式：撞收集物 → 计分 + 粒子 + scoreChange。 */
  private stepPilotCollision(): void {
    if (this.mode !== 'pilot' || this.pilotPlaneId === null) {
      return
    }
    const plane = this.findPlane(this.pilotPlaneId)
    if (plane === null) {
      return
    }
    const hit = this.collectibles.hitTest(plane.x, plane.y, PILOT_HIT_RADIUS, this.now)
    if (hit === null) {
      return
    }
    this.pilotScore += hit.points
    this.particles.spawnBurst(
      plane.x,
      plane.y,
      hit.kind === 'ring' ? '#38bdf8' : '#fde047',
      20,
    )
    this.emit('scoreChange', {
      score: this.pilotScore,
      delta: hit.points,
      kind: hit.kind,
    })
  }

  /** 巡航点击：最近飞机 60px 命中 → 一次筋斗 + 彩色粒子 + planeTap（1s 冷却）。 */
  private handleTap(x: number, y: number): void {
    if (this.mode !== 'cruise') {
      return
    }
    let target: FlightPlane | null = null
    let bestDistance = TAP_RADIUS
    for (const plane of this.planes) {
      // v2：离场中的飞机不再响应点击（正在飞出画布）
      if (plane.departing || plane.removed) {
        continue
      }
      const distance = Math.hypot(plane.x - x, plane.y - y)
      if (distance <= bestDistance) {
        target = plane
        bestDistance = distance
      }
    }
    if (target === null) {
      return
    }
    if (this.now - target.lastTapAt < TAP_COOLDOWN_MS) {
      return
    }
    target.lastTapAt = this.now
    target.loopTimer = 0.0001
    this.particles.spawnBurst(target.x, target.y, target.meta.trailColor, 22)
    // v2：编队伴飞彩蛋 —— 最近的另一架到斜后方跟随 8s（只剩一架时安全跳过）
    this.assignWingman(target)
    this.emit('planeTap', { planeId: target.meta.id })
  }

  /** 读取键盘合成方向（归一化）；无方向返回 null。按固定 code 数组遍历，零每帧分配。 */
  private readKeyboardDirection(): readonly [number, number] | null {
    let dx = 0
    let dy = 0
    for (let i = 0; i < KEY_CODES.length; i += 1) {
      const code = KEY_CODES[i]
      if (code === undefined || !this.isDown(code)) {
        continue
      }
      const direction = KEY_DIRECTIONS[code]
      if (direction === undefined) {
        continue
      }
      dx += direction[0]
      dy += direction[1]
    }
    if (dx === 0 && dy === 0) {
      return null
    }
    const length = Math.hypot(dx, dy)
    return [dx / length, dy / length]
  }

  private isDown(code: string): boolean {
    return this.pressedKeys.has(code) || this.input.keys.has(code)
  }

  // ==========================================================================
  // 渲染
  // ==========================================================================

  private render(): void {
    const ctx = this.ctx
    if (ctx === null || this.width <= 0 || this.height <= 0) {
      return
    }
    const theme = this.currentRenderTheme()
    const t = this.now / 1000
    // ---- 层序冻结（FR-01）----
    this.renderer.drawSky(ctx, theme, t)
    // v2：流星雨（天空渐变/星辰之后，云层之前 —— 不改变既有层序）
    this.weather.drawSky(ctx)
    this.renderer.drawCloudLayer(ctx, theme, 0) // 远景云
    // v2：彩虹雨云 / 友好 NPC（远景云之后、山丘之前，作为背景道具）
    this.weather.drawBackground(ctx)
    this.renderer.drawHills(ctx, theme, t) // 远山 + 近山
    this.renderer.drawCloudLayer(ctx, theme, 1) // 中景云
    if (this.mode === 'pilot') {
      this.collectibles.draw(ctx, this.now)
    }
    for (const plane of this.planes) {
      this.drawPlane(ctx, plane)
    }
    this.renderer.drawCloudLayer(ctx, theme, 2) // 前景云
    this.particles.draw(ctx)
  }

  private drawPlane(ctx: CanvasRenderingContext2D, plane: FlightPlane): void {
    // v2：离场中按 departAlpha 整体淡出（尾迹与机身一起）
    const fade = plane.departing ? plane.departAlpha : 1
    if (fade <= 0.01) {
      return
    }
    // 完全离屏（回卷前后）不绘制，省掉尾迹/火焰的多余 stroke
    if (plane.x < -PLANE_CULL_MARGIN || plane.x > this.width + PLANE_CULL_MARGIN) {
      return
    }
    this.drawTrail(ctx, plane, fade)
    const isPilot = this.mode === 'pilot' && plane.meta.id === this.pilotPlaneId
    ctx.save()
    ctx.globalAlpha = fade
    ctx.translate(plane.x, plane.y)
    if (isPilot) {
      // 金色虚线光环（UI.md §2.2 驾驶标记）
      ctx.strokeStyle = 'rgba(253, 224, 71, 0.85)'
      ctx.lineWidth = 3
      ctx.setLineDash([6, 5])
      ctx.beginPath()
      ctx.arc(0, 0, 58, 0, Math.PI * 2)
      ctx.stroke()
      ctx.setLineDash([])
    }
    // v2：叠视觉倾角（jet 转弯更明显；不影响物理与贴图翻转判据）
    ctx.rotate(plane.angle + plane.bank)
    // 倒飞时翻转贴图，保持飞机「正着」（MVP 同款）
    if (Math.abs(plane.angle) > Math.PI / 2 && plane.loopTimer === 0) {
      ctx.scale(1, -1)
    }
    const sprite = plane.meta.sprite
    if (sprite.complete && sprite.naturalWidth > 0 && sprite.naturalHeight > 0) {
      const aspect = sprite.naturalWidth / sprite.naturalHeight
      const drawWidth = plane.size
      const drawHeight = drawWidth / aspect
      ctx.drawImage(sprite, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight)
    } else {
      // 贴图未 decode 完的兜底：画一个机身主色小三角，避免「飞机消失」
      ctx.fillStyle = plane.meta.trailColor
      ctx.beginPath()
      ctx.moveTo(20, 0)
      ctx.lineTo(-16, 12)
      ctx.lineTo(-16, -12)
      ctx.closePath()
      ctx.fill()
    }
    ctx.restore()
    // v2：彩虹雨云命中闪烁（绘制层叠加 / 色彩循环，不修改 sprite 数据）
    if (plane.rainbowUntil > this.now) {
      this.drawRainbowFlash(ctx, plane, fade)
    }
  }

  /**
   * 尾迹按飞行风格分支（v2）：所有分支共用 26 点环形缓冲；颜色全部取自模块常量或
   * 飞机运行态缓存（`contrailColor`），每帧不拼颜色字符串、不做数组分配。
   */
  private drawTrail(ctx: CanvasRenderingContext2D, plane: FlightPlane, fade: number): void {
    if (plane.trailLen < 3) {
      return
    }
    switch (plane.style) {
      case 'jet':
        // 细长拉烟（画作主色）+ 双股渐变火焰
        this.strokeTrailBuckets(ctx, plane, plane.contrailColor, 0.5, 0.8, fade, null, 0, 1)
        this.drawFlameStrands(ctx, plane, JET_FLAME_COLORS, fade, 5.5)
        break
      case 'prop':
        // 虚线白色气流（小泡泡由粒子负责）
        this.strokeTrailBuckets(ctx, plane, PROP_DASH_COLOR, 0.95, 0.72, fade, PROP_DASH_ARRAY, 0, 1)
        break
      case 'rocket':
        // 细拉烟 + 炽热尾焰
        this.strokeTrailBuckets(ctx, plane, plane.contrailColor, 0.5, 0.5, fade, null, 0, 0.7)
        this.drawFlameStrands(ctx, plane, ROCKET_FLAME_COLORS, fade, 4.2)
        break
      case 'balloon':
        // 极淡的漂浮痕迹（彩色小圆点由粒子负责）
        this.strokeTrailBuckets(ctx, plane, plane.meta.trailColor, 0.55, 0.3, fade, null, 0, 0.9)
        break
    }
  }

  /**
   * 尾迹通用描边：按 5 个渐变桶各 stroke 一次，保留 MVP 的「越靠机身越粗越实」观感，
   * 同时把每架飞机的绘制调用控制在 5 次以内（v2 仍保持该预算）。
   * `start01/end01` 可取尾迹的一段（如 rocket 只画前半段）。
   */
  private strokeTrailBuckets(
    ctx: CanvasRenderingContext2D,
    plane: FlightPlane,
    color: string,
    widthScale: number,
    alphaScale: number,
    fade: number,
    dash: number[] | null,
    start01: number,
    end01: number,
  ): void {
    const length = plane.trailLen
    if (length < 3) {
      return
    }
    const capacity = TRAIL_MAX
    const start = (plane.trailHead - length + capacity * 2) % capacity
    const from = Math.max(0, Math.floor(length * start01))
    const to = Math.min(length, Math.ceil(length * end01))
    const span = to - from
    if (span < 2) {
      return
    }
    ctx.save()
    ctx.strokeStyle = color
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    if (dash !== null) {
      ctx.setLineDash(dash)
    }
    // 3 个渐变桶（原 MVP 为 5 桶）：每架 ≤3 次 stroke，给 v2 风格火焰留出绘制预算
    for (let bucket = 0; bucket < 3; bucket += 1) {
      ctx.beginPath()
      let started = false
      for (let i = from + 1; i < to; i += 1) {
        const bucketIndex = Math.min(2, Math.floor(((i - from) / span) * 3))
        if (bucketIndex !== bucket) {
          started = false
          continue
        }
        const index = (start + i) % capacity
        const prev = (start + i - 1) % capacity
        if (!started) {
          ctx.moveTo(plane.trailX[prev] ?? 0, plane.trailY[prev] ?? 0)
          started = true
        }
        ctx.lineTo(plane.trailX[index] ?? 0, plane.trailY[index] ?? 0)
      }
      const ratio = (bucket + 1) / 3
      ctx.globalAlpha = ratio * alphaScale * fade
      ctx.lineWidth = ratio * 9 * widthScale
      ctx.stroke()
    }
    ctx.restore()
  }

  /**
   * 双股渐变火焰（jet / rocket）：取最近 58% 尾迹点，沿机身法线 ±spread 偏移画两条
   * 平行渐变描边（3 桶：旧→新 越来越亮/粗），总共 6 次 stroke。
   */
  private drawFlameStrands(
    ctx: CanvasRenderingContext2D,
    plane: FlightPlane,
    palette: readonly string[],
    fade: number,
    spread: number,
  ): void {
    const length = plane.trailLen
    if (length < 5) {
      return
    }
    const capacity = TRAIL_MAX
    const start = (plane.trailHead - length + capacity * 2) % capacity
    const from = Math.floor(length * 0.42)
    const span = length - from
    if (span < 3) {
      return
    }
    // 法线方向按当前机头方向取一次（避免逐段 hypot/三角运算）
    const perpX = -Math.sin(plane.angle) * spread
    const perpY = Math.cos(plane.angle) * spread
    ctx.save()
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    // 2 个渐变桶 × 2 股 = 每架 4 次 stroke（火焰短，桶少也看不出断层）
    for (let bucket = 0; bucket < 2; bucket += 1) {
      ctx.strokeStyle = palette[bucket === 0 ? 0 : palette.length - 1] ?? '#fde047'
      ctx.globalAlpha = (0.45 + bucket * 0.2) * fade
      ctx.lineWidth = 3 + bucket * 2.4
      for (let strand = -1; strand <= 1; strand += 2) {
        const offsetX = perpX * strand
        const offsetY = perpY * strand
        ctx.beginPath()
        let started = false
        for (let i = from + 1; i < length; i += 1) {
          const bucketIndex = Math.min(1, Math.floor(((i - from) / span) * 2))
          if (bucketIndex !== bucket) {
            started = false
            continue
          }
          const index = (start + i) % capacity
          const prev = (start + i - 1) % capacity
          const x = (plane.trailX[index] ?? 0) + offsetX
          const y = (plane.trailY[index] ?? 0) + offsetY
          if (!started) {
            ctx.moveTo((plane.trailX[prev] ?? 0) + offsetX, (plane.trailY[prev] ?? 0) + offsetY)
            started = true
          }
          ctx.lineTo(x, y)
        }
        if (started) {
          ctx.stroke()
        }
      }
    }
    ctx.restore()
  }

  /**
   * 彩虹雨云命中反馈（v2）：机身旁旋转彩虹光环 + 机身椭圆裁剪的彩虹斜纹；
   * 6s 内颜色循环 / 呼吸闪烁，纯绘制叠加，不修改画作 sprite 数据。
   */
  private drawRainbowFlash(ctx: CanvasRenderingContext2D, plane: FlightPlane, fade: number): void {
    const remain = plane.rainbowUntil - this.now
    if (remain <= 0) {
      return
    }
    const elapsed = RAINBOW_FLASH_MS - remain
    const inAlpha = Math.min(1, elapsed / 220)
    const outAlpha = Math.min(1, remain / 650)
    if (inAlpha <= 0.01 || outAlpha <= 0.01) {
      return
    }
    const t = this.now / 1000
    const pulse = 0.72 + 0.28 * Math.sin(t * 12 + plane.wavePhase)
    const alpha = fade * inAlpha * outAlpha * pulse
    if (alpha <= 0.01) {
      return
    }
    const colorIndex = Math.floor(t * 8)
    const radius = 46 + plane.size * 0.18
    ctx.save()
    ctx.translate(plane.x, plane.y)
    // 1) 旋转彩虹光环（6 段圆弧，颜色循环）
    ctx.globalAlpha = Math.min(1, alpha)
    ctx.lineCap = 'round'
    ctx.lineWidth = 5
    for (let i = 0; i < 6; i += 1) {
      ctx.strokeStyle = RAINBOW_COLORS[(colorIndex + i) % RAINBOW_COLORS.length] ?? '#fb7185'
      const arcStart = t * 2.2 + i * (Math.PI / 3)
      ctx.beginPath()
      ctx.arc(0, 0, radius + (i % 2) * 6, arcStart, arcStart + 0.42)
      ctx.stroke()
    }
    // 2) 机身彩虹斜纹（裁剪到椭圆，轻叠不挡画作）
    ctx.beginPath()
    ctx.ellipse(0, 0, plane.size * 0.46, plane.size * 0.24, plane.angle * 0.4, 0, Math.PI * 2)
    ctx.clip()
    ctx.globalAlpha = Math.min(0.6, alpha * 0.42)
    ctx.lineWidth = 13
    for (let i = 0; i < 5; i += 1) {
      ctx.strokeStyle = RAINBOW_COLORS[(colorIndex + i) % RAINBOW_COLORS.length] ?? '#fb7185'
      const offset = -plane.size * 0.5 + i * (plane.size * 0.24)
      const sway = Math.sin(t * 3 + i) * 6
      ctx.beginPath()
      ctx.moveTo(-plane.size * 0.6, offset + sway)
      ctx.lineTo(plane.size * 0.6, offset + sway - 16)
      ctx.stroke()
    }
    ctx.restore()
  }

  /** 当前应绘制的主题（期间内做颜色插值，400ms 后回到纯主题）。 */
  private currentRenderTheme(): RenderTheme {
    const target = getSkyTheme(this.themeId)
    if (this.themeFrom === null || this.themeDurationMs <= 0) {
      return resolveRenderTheme(target)
    }
    const elapsed = this.timeNow() - this.themeStartedAt
    const progress = Math.min(1, elapsed / this.themeDurationMs)
    if (progress >= 1) {
      this.themeFrom = null
      return resolveRenderTheme(target)
    }
    return mixRenderTheme(this.themeFrom, target, progress)
  }

  // ==========================================================================
  // 飞机构建 / 尾迹 / 停机坪
  // ==========================================================================

  private createFlightPlane(meta: SkyPlane, entrance: 'pop' | 'launch'): FlightPlane {
    const width = this.width
    const height = this.height
    const index = this.planes.length
    const spread = Math.max(150, height - 260)
    const startY = 110 + (index % 4) * (spread / 4)
    const baseY = clamp(startY, 100, Math.max(100, height - 170))
    const style = this.resolveStyle(meta.flightStyle)
    const isRocketLaunch = entrance === 'launch' && style === 'rocket'
    const plane: FlightPlane = {
      meta,
      style,
      contrailColor: this.resolveContrail(meta),
      bank: 0,
      effectAccum: 0,
      rainbowUntil: 0,
      formationTargetId: null,
      formationTimer: 0,
      formationSide: 1,
      departing: false,
      departTimer: 0,
      departDuration: DEPARTURE_DURATION_MIN_S,
      departVx: 0,
      departVy: 0,
      departAlpha: 1,
      removed: false,
      x: entrance === 'launch' ? (isRocketLaunch ? ROCKET_LAUNCH_X : -90) : 100 + Math.random() * Math.max(200, width - 200),
      y: entrance === 'launch'
        ? (isRocketLaunch ? Math.max(160, height * 0.94) : Math.max(140, height * 0.85))
        : clamp(startY, 100, Math.max(100, height - 140)),
      vx: entrance === 'launch' ? (isRocketLaunch ? ROCKET_LAUNCH_VX : 260) : 75 + Math.random() * 55,
      vy: entrance === 'launch' ? (isRocketLaunch ? ROCKET_LAUNCH_VY : -160) : (Math.random() - 0.5) * 30,
      angle: entrance === 'launch' ? (isRocketLaunch ? ROCKET_LAUNCH_ANGLE : -0.5) : 0,
      baseY: isRocketLaunch
        ? clamp(height * ROCKET_LAUNCH_BASEY_RATIO + Math.random() * height * 0.08, 100, Math.max(100, height - 170))
        : baseY,
      waveAmp: (22 + Math.random() * 34) * STYLE_WAVE_AMP[style],
      waveFreq: (0.8 + Math.random() * 0.7) * STYLE_WAVE_FREQ[style],
      wavePhase: Math.random() * Math.PI * 2,
      size: PLANE_SIZE,
      loopTimer: 0,
      trailX: new Float32Array(TRAIL_MAX),
      trailY: new Float32Array(TRAIL_MAX),
      trailLen: 0,
      trailHead: 0,
      launchBoost: entrance === 'launch' ? (isRocketLaunch ? ROCKET_LAUNCH_BOOST_S : 1.2) : 0,
      launchAnnounced: entrance !== 'launch',
      launchedAt: this.timeNow(),
      lastTapAt: -TAP_COOLDOWN_MS * 2,
    }
    return plane
  }

  private resetForLaunch(plane: FlightPlane, meta: SkyPlane): void {
    const height = this.height
    this.applyMeta(plane, meta)
    const isRocket = plane.style === 'rocket'
    plane.x = isRocket ? ROCKET_LAUNCH_X : -90
    plane.y = isRocket ? Math.max(160, height * 0.94) : Math.max(140, height * 0.85)
    plane.vx = isRocket ? ROCKET_LAUNCH_VX : 260
    plane.vy = isRocket ? ROCKET_LAUNCH_VY : -160
    plane.angle = isRocket ? ROCKET_LAUNCH_ANGLE : -0.5
    plane.baseY = isRocket
      ? clamp(height * ROCKET_LAUNCH_BASEY_RATIO, 100, Math.max(100, height - 170))
      : clamp(plane.y, 110, Math.max(110, height - 190))
    plane.waveAmp = (22 + Math.random() * 34) * STYLE_WAVE_AMP[plane.style]
    plane.waveFreq = (0.8 + Math.random() * 0.7) * STYLE_WAVE_FREQ[plane.style]
    plane.launchBoost = isRocket ? ROCKET_LAUNCH_BOOST_S : 1.2
    plane.launchAnnounced = false
    plane.launchedAt = this.timeNow()
    plane.loopTimer = 0
    plane.trailLen = 0
    plane.trailHead = 0
    plane.bank = 0
    plane.effectAccum = 0
    plane.rainbowUntil = 0
    plane.formationTargetId = null
    plane.formationTimer = 0
    plane.departing = false
    plane.departTimer = 0
    plane.departAlpha = 1
    plane.removed = false
  }

  private spawnLaunchBurst(plane: FlightPlane): void {
    this.particles.spawnBurst(plane.x, plane.y, plane.meta.trailColor, 24)
  }

  /** 尾迹环形缓冲写入（运行期零分配）。 */
  private pushTrail(plane: FlightPlane, x: number, y: number): void {
    plane.trailX[plane.trailHead] = x
    plane.trailY[plane.trailHead] = y
    plane.trailHead = (plane.trailHead + 1) % TRAIL_MAX
    if (plane.trailLen < TRAIL_MAX) {
      plane.trailLen += 1
    }
  }

  /**
   * v2：优雅离场（超编最旧一架平滑飞出）——
   * 若同时离场不足 MAX_DEPARTING，则动画离场；否则退回既有「硬停机坪」保证上限。
   */
  private evictOldest(): void {
    let departing = 0
    for (const plane of this.planes) {
      if (plane.departing) {
        departing += 1
      }
    }
    if (departing < MAX_DEPARTING && this.beginDepartureOldestLive()) {
      return
    }
    this.parkOldestLive()
  }

  /**
   * 把「最旧（launchedAt 最小）」置停机坪（仅内存，不删数据；BR-04）。
   * 优先挑非离场飞机；全部在离场时退化为移除最早的一架（保证上限）。
   */
  private parkOldestLive(): boolean {
    let oldest: FlightPlane | null = null
    for (const plane of this.planes) {
      if (plane.departing || plane.removed) {
        continue
      }
      if (oldest === null || plane.launchedAt < oldest.launchedAt) {
        oldest = plane
      }
    }
    if (oldest === null) {
      for (const plane of this.planes) {
        if (oldest === null || plane.launchedAt < oldest.launchedAt) {
          oldest = plane
        }
      }
    }
    if (oldest === null) {
      return false
    }
    const parkedId = oldest.meta.id
    this.planes = this.planes.filter((plane) => plane !== oldest)
    this.parkedIds.add(parkedId)
    // 契约 BR-04：active=0（停机坪）。调用方对象随之更新，便于上层 reconciliation。
    oldest.meta.active = 0
    if (this.pilotPlaneId === parkedId) {
      this.pilotPlaneId = null
    }
    return true
  }

  /** 让最旧的非离场飞机开始平滑离场动画；没有则返回 false。 */
  private beginDepartureOldestLive(): boolean {
    let oldest: FlightPlane | null = null
    for (const plane of this.planes) {
      if (plane.departing || plane.removed) {
        continue
      }
      if (oldest === null || plane.launchedAt < oldest.launchedAt) {
        oldest = plane
      }
    }
    if (oldest === null) {
      return false
    }
    this.beginDeparture(oldest)
    return true
  }

  /** 当前「仍在正常飞行」的架数（不含正在播放离场动画的飞机）。 */
  private liveFlyingCount(): number {
    let count = 0
    for (const plane of this.planes) {
      if (!plane.departing && !plane.removed) {
        count += 1
      }
    }
    return count
  }

  /**
   * v2：全量对齐后的超编处理（/screen 用 maxFlying=8）：
   * 首次对齐可能一次下发很多架 —— 超出 MAX_DEPARTING 的部分走硬停机坪，
   * 只留最后 ≤3 架播放平滑离场动画，避免几十架同时飞出造成绘制尖峰。
   */
  private enforceFlyingCap(): void {
    const live = this.liveFlyingCount()
    const need = live - this.maxFlying
    if (need <= 0) {
      return
    }
    let hardPark = need - MAX_DEPARTING
    while (hardPark > 0) {
      if (!this.parkOldestLive()) {
        break
      }
      hardPark -= 1
    }
    let departures = Math.min(need, MAX_DEPARTING)
    while (departures > 0) {
      if (!this.beginDepartureOldestLive()) {
        break
      }
      departures -= 1
    }
  }

  // ==========================================================================
  // v2：飞行风格（速度 / 倾角 / 专属尾迹 / 入场）
  // ==========================================================================

  /** 运行期兜底：非法飞行风格一律按 jet（服务端脏数据不能白屏/静止）。 */
  private resolveStyle(value: FlightStyle): FlightStyle {
    switch (value) {
      case 'jet':
      case 'prop':
      case 'rocket':
      case 'balloon':
        return value
      default:
        return 'jet'
    }
  }

  /** 拉烟色：contrailColor 合法则优先，否则回退 trailColor（空串 = 未提取）。 */
  private resolveContrail(meta: SkyPlane): string {
    return isHexColor(meta.contrailColor) ? meta.contrailColor : meta.trailColor
  }

  /** 同步飞机元数据（运行态保留），并刷新风格相关缓存字段。 */
  private applyMeta(plane: FlightPlane, meta: SkyPlane): void {
    plane.meta = meta
    plane.style = this.resolveStyle(meta.flightStyle)
    plane.contrailColor = this.resolveContrail(meta)
  }

  /** v2：风格专属粒子（累加器节流；降载由粒子池自身兜底）。 */
  private emitStyleParticles(plane: FlightPlane, dt: number, tailX: number, tailY: number): void {
    const interval = STYLE_PARTICLE_INTERVAL[plane.style]
    if (interval <= 0) {
      return
    }
    plane.effectAccum += dt
    if (plane.effectAccum < interval) {
      return
    }
    plane.effectAccum = 0
    const quality = this.particles.qualityLevel
    if (quality >= 2) {
      return
    }
    // 池预算：密集机群时装饰粒子让位给尾迹 / 互动反馈，避免粒子绘制成为帧瓶颈
    if (this.particles.activeCount >= STYLE_PARTICLE_BUDGET) {
      return
    }
    switch (plane.style) {
      case 'jet': {
        // 火焰本体由尾迹描边承担，这里偶尔飘一点余烬
        if (quality === 0) {
          this.particles.spawnSpark(
            tailX + randomBetween(-6, 6),
            tailY + randomBetween(-6, 6),
            JET_EMBER_COLOR,
            randomBetween(1.6, 2.8),
          )
        }
        break
      }
      case 'prop': {
        this.particles.spawnBubble(
          tailX + randomBetween(-10, 10),
          tailY + randomBetween(-8, 8),
          PROP_BUBBLE_COLOR,
          randomBetween(3, 5.5),
        )
        break
      }
      case 'rocket': {
        const color = ROCKET_SPARK_COLORS[Math.floor(Math.random() * ROCKET_SPARK_COLORS.length)] ?? '#fde047'
        this.particles.spawnSpark(
          tailX + randomBetween(-8, 8),
          tailY + randomBetween(-8, 8),
          color,
          randomBetween(2.2, 4),
        )
        break
      }
      case 'balloon': {
        const color = BALLOON_DOT_COLORS[Math.floor(Math.random() * BALLOON_DOT_COLORS.length)] ?? '#fb7185'
        this.particles.spawnDot(
          plane.x + randomBetween(-28, 28),
          plane.y + randomBetween(-20, 20),
          color,
          randomBetween(2.4, 4.2),
        )
        break
      }
    }
  }

  // ==========================================================================
  // v2：兄弟同屏互动（空中问好 / 编队伴飞 / 优雅离场）
  // ==========================================================================

  /** 空中问好：任意两架中心距 <120px 且不在 15s 冷却 → 中点爆发爱心/彩虹烟花。 */
  private stepSiblingInteractions(): void {
    const planes = this.planes
    if (planes.length < 2) {
      return
    }
    const now = this.now
    for (let i = 0; i < planes.length; i += 1) {
      const a = planes[i]
      if (a === undefined || a.departing || a.removed) {
        continue
      }
      for (let j = i + 1; j < planes.length; j += 1) {
        const b = planes[j]
        if (b === undefined || b.departing || b.removed) {
          continue
        }
        const dx = a.x - b.x
        const dy = a.y - b.y
        if (dx * dx + dy * dy > GREETING_DISTANCE_SQ) {
          continue
        }
        if (this.pairCooldown.isCooling(a.meta.id, b.meta.id, now)) {
          continue
        }
        this.pairCooldown.mark(a.meta.id, b.meta.id, now, GREETING_COOLDOWN_MS)
        // 全局节流：30 架密集出屏时同帧可能有大量近距离机对，烟花按 ~4 簇/s 上限放
        if (now - this.lastGreetingBurstAt < GREETING_BURST_MIN_GAP_MS) {
          continue
        }
        this.lastGreetingBurstAt = now
        this.spawnGreetingBurst((a.x + b.x) * 0.5, (a.y + b.y) * 0.5)
      }
    }
  }

  /** 空中问好的爆发：彩虹烟花 + 一簇爱心（都走粒子池，自然受上限约束）。 */
  private spawnGreetingBurst(x: number, y: number): void {
    if (this.particles.activeCount >= GREETING_PARTICLE_BUDGET) {
      return
    }
    const burstColor = GREETING_COLORS[Math.floor(Math.random() * GREETING_COLORS.length)] ?? '#fb7185'
    this.particles.spawnBurst(x, y, burstColor, GREETING_BURST_COUNT)
    for (let i = 0; i < GREETING_HEART_COUNT; i += 1) {
      const color = GREETING_COLORS[i % GREETING_COLORS.length] ?? '#fb7185'
      this.particles.spawnHeart(
        x + randomBetween(-18, 18),
        y + randomBetween(-12, 12),
        color,
        randomBetween(3.5, 6),
      )
    }
  }

  /** 点击飞机 → 最近的另一架到斜后方伴飞 8s（被点击机不存在/只剩一架时安全跳过）。 */
  private assignWingman(leader: FlightPlane): void {
    let nearest: FlightPlane | null = null
    let bestSq = Number.POSITIVE_INFINITY
    for (const plane of this.planes) {
      if (plane === leader || plane.departing || plane.removed) {
        continue
      }
      const dx = plane.x - leader.x
      const dy = plane.y - leader.y
      const sq = dx * dx + dy * dy
      if (sq < bestSq) {
        bestSq = sq
        nearest = plane
      }
    }
    if (nearest === null) {
      return
    }
    nearest.formationTargetId = leader.meta.id
    nearest.formationTimer = FORMATION_DURATION_S
    // 斜后方：相对 leader 在下方 → 走右后，在上方 → 走左后
    nearest.formationSide = nearest.y <= leader.y ? -1 : 1
  }

  /**
   * 编队伴飞推进（返回 true = 本帧已接管该机运动）。
   * 平滑靠拢到 leader 斜后方站位；leader 消失 / 离场 / 距离过大（回卷）时安全解除。
   */
  private stepFormation(plane: FlightPlane, dt: number): boolean {
    plane.formationTimer = Math.max(0, plane.formationTimer - dt)
    const leaderId = plane.formationTargetId
    if (leaderId === null) {
      return false
    }
    const leader = this.findPlane(leaderId)
    if (leader === null || leader.departing || leader.removed || plane.formationTimer <= 0) {
      this.endFormation(plane)
      return false
    }
    const back = FORMATION_BACK_PX
    const side = FORMATION_SIDE_PX * plane.formationSide
    // leader 正在筋斗时用水平基准站位（否则跟随旋转的机头会出现「追着转」的抖动）
    const leaderAngle = leader.loopTimer > 0 ? 0 : leader.angle
    const cos = Math.cos(leaderAngle)
    const sin = Math.sin(leaderAngle)
    const slotX = leader.x - cos * back - sin * side
    const slotY = leader.y - sin * back + cos * side
    const dx = slotX - plane.x
    const dy = slotY - plane.y
    // leader 刚从右侧回卷到左侧：解除伴飞，让本机自然恢复巡航追赶
    if (Math.abs(dx) > this.width * FORMATION_RELEASE_RATIO || Math.abs(dy) > this.height) {
      this.endFormation(plane)
      return false
    }
    const desiredVx = clamp(dx * 3.4, -320, 320)
    const desiredVy = clamp(dy * 3.4, -320, 320)
    plane.vx += (desiredVx - plane.vx) * Math.min(1, dt * 5)
    plane.vy += (desiredVy - plane.vy) * Math.min(1, dt * 5)
    plane.x += plane.vx * dt
    plane.y += plane.vy * dt
    plane.angle = Math.atan2(plane.vy, plane.vx)
    const targetBank = clamp(plane.vy / 180, -1, 1) * STYLE_BANK_GAIN[plane.style]
    plane.bank += (targetBank - plane.bank) * Math.min(1, dt * 5)
    return true
  }

  /** 结束伴飞：清状态并把浮动中轴落回当前高度（自然恢复巡航，不瞬移）。 */
  private endFormation(plane: FlightPlane): void {
    plane.formationTargetId = null
    plane.formationTimer = 0
    if (plane.removed) {
      return
    }
    plane.baseY = clamp(plane.y, 100, Math.max(100, this.height - 170))
    plane.wavePhase = Math.random() * Math.PI * 2
  }

  /** 开始离场动画：朝画布外加速 + 淡出（不改物理常量，不影响其他飞机）。 */
  private beginDeparture(plane: FlightPlane): void {
    if (plane.departing || plane.removed) {
      return
    }
    plane.departing = true
    plane.departTimer = 0
    plane.departDuration = randomBetween(DEPARTURE_DURATION_MIN_S, DEPARTURE_DURATION_MAX_S)
    plane.departVx = Math.max(plane.vx, 120)
    // 朝最近的上/下边缘飞出（视觉上「向上/向下飞出画布」）
    plane.departVy = plane.y < this.height * 0.52 ? -170 : 170
    plane.departAlpha = 1
    plane.formationTimer = 0
    plane.formationTargetId = null
    plane.loopTimer = 0
    if (this.pilotPlaneId === plane.meta.id) {
      this.pilotPlaneId = null
    }
  }

  /** 离场动画推进：加速到 DEPARTURE_MAX_SPEED，同时线性淡出。 */
  private stepDeparture(plane: FlightPlane, dt: number): void {
    plane.departTimer += dt
    const progress = Math.min(1, plane.departTimer / plane.departDuration)
    plane.departVx += (DEPARTURE_MAX_SPEED - plane.departVx) * Math.min(1, dt * 3)
    const targetVy = plane.departVy === 0 ? 0 : (plane.departVy > 0 ? 1 : -1) * 230
    plane.departVy += (targetVy - plane.departVy) * Math.min(1, dt * 2)
    plane.x += plane.departVx * dt
    plane.y += plane.departVy * dt
    const targetAngle = Math.atan2(plane.departVy, plane.departVx)
    plane.angle += (targetAngle - plane.angle) * Math.min(1, dt * 4)
    plane.departAlpha = progress < 0.28 ? 1 : Math.max(0, 1 - (progress - 0.28) / 0.72)
    const tailX = plane.x - Math.cos(plane.angle) * 38
    const tailY = plane.y - Math.sin(plane.angle) * 38
    this.pushTrail(plane, tailX, tailY)
    if (progress >= 1) {
      this.finishDeparture(plane)
    }
  }

  /** 离场动画结束：清出数组 + 置停机坪（BR-04 语义与硬剔除保持一致）。 */
  private finishDeparture(plane: FlightPlane): void {
    if (plane.removed) {
      return
    }
    plane.removed = true
    plane.departAlpha = 0
    this.parkedIds.add(plane.meta.id)
    plane.meta.active = 0
    if (this.pilotPlaneId === plane.meta.id) {
      this.pilotPlaneId = null
    }
    this.removedDirty = true
  }

  private findPlane(planeId: string): FlightPlane | null {
    for (const plane of this.planes) {
      if (plane.meta.id === planeId) {
        return plane
      }
    }
    return null
  }

  // ==========================================================================
  // 视口
  // ==========================================================================

  private applySize(force: boolean): void {
    const ctx = this.ctx
    if (ctx === null) {
      return
    }
    const rect = this.canvas.getBoundingClientRect()
    const cssWidth = Math.max(1, Math.round(rect.width))
    const cssHeight = Math.max(1, Math.round(rect.height))
    if (cssWidth < 2 || cssHeight < 2) {
      return
    }
    const dprCap = this.degradeLevel >= 3 ? Math.min(this.dprMax, DEGRADED_DPR) : this.dprMax
    const rawDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
    const dpr = Math.min(Math.max(rawDpr, 1), dprCap)
    const pixelWidth = Math.floor(cssWidth * dpr)
    const pixelHeight = Math.floor(cssHeight * dpr)
    if (
      !force &&
      this.width === cssWidth &&
      this.height === cssHeight &&
      this.canvas.width === pixelWidth &&
      this.canvas.height === pixelHeight
    ) {
      return
    }
    this.width = cssWidth
    this.height = cssHeight
    this.canvas.width = pixelWidth
    this.canvas.height = pixelHeight
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    this.renderer.setViewport(cssWidth, cssHeight)
    this.collectibles.resize(cssWidth, cssHeight)
    // v2：天气对象随视口钳制（彩虹云 / NPC 不因 resize 飞出可视区）
    this.weather.setViewport(cssWidth, cssHeight)
  }

  private timeNow(): number {
    return typeof performance !== 'undefined' ? performance.now() : Date.now()
  }

  // ==========================================================================
  // 键盘
  // ==========================================================================

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (this.paused || !PILOT_KEYS.has(event.code) || isEditableTarget(event.target)) {
      return
    }
    if (this.mode !== 'pilot') {
      return
    }
    this.pressedKeys.add(event.code)
    // 方向键在驾驶模式下阻止页面滚动
    event.preventDefault()
  }

  private readonly handleKeyUp = (event: KeyboardEvent): void => {
    this.pressedKeys.delete(event.code)
  }

  // ==========================================================================
  // 事件派发
  // ==========================================================================

  private emit<K extends keyof SkyEngineEventMap>(event: K, payload: SkyEngineEventMap[K]): void {
    const set = this.listeners[event]
    for (const callback of set) {
      try {
        callback(payload)
      } catch (error) {
        // 单个订阅者抛错不得中断引擎帧循环
        console.warn('[SkyEngine] 事件订阅者抛错（已隔离）', event, error)
      }
    }
  }
}

/** 筋斗烟 / 爆发粒子的 5 色童趣调色板（模块常量，避免每帧分配）。 */
const LOOP_COLORS: readonly string[] = ['#fde047', '#fb7185', '#38bdf8', '#a78bfa', '#fb923c']

/** 筋斗烟的随机彩色。 */
function randomLoopColor(): string {
  return LOOP_COLORS[Math.floor(Math.random() * LOOP_COLORS.length)] ?? '#fde047'
}
