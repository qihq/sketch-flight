/**
 * engine/skyEngine.ts —— 天空引擎（T07；CONTRACT §B.12 逐字契约）
 *
 * 纪律：
 * 1. **不得 import React**（契约硬约束）：本文件只依赖 `../types` 的纯类型 + engine 内部子模块。
 * 2. 引擎自持 rAF 与内部状态，React 只通过 `engineRef` + 事件回调通信（CONTRACT §B.15）。
 * 3. 60fps / 内存：对象池（粒子、云）、DPR 上限 2、尾迹 26 点/架（环形缓冲，零分配）、
 *    同屏飞行 ≤30 架（超出把最旧置停机坪）、`dt` 钳制 0.05。
 * 4. 飞行物理与常量逐字移植 `sketch_flight_mvp.html` 的 `updateAndDrawSky`（946–1320 行）。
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

import type { PilotInput, SkyMode, SkyThemeId, SoundKind } from '../types'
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

export { SKY_THEMES, SKY_THEME_ORDER, getSkyTheme, nextThemeId } from './renderer'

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
/** 驾驶时参与键盘监听/阻止默认行为的键。 */
const PILOT_KEYS: ReadonlySet<string> = new Set(Object.keys(KEY_DIRECTIONS))

/** 空输入集合（避免每帧 new Set）。 */
const EMPTY_KEYS: ReadonlySet<string> = new Set<string>()

/** 主题交叉过渡默认时长（契约：400ms）。 */
const DEFAULT_THEME_FADE_MS = 400

/** 降载后 DPR 上限（SPEC 降级顺序：DPR 至 1.5）。 */
const DEGRADED_DPR = 1.5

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
    this.particles.clear()
    this.collectibles.reset()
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
        existing.meta = plane
      } else {
        this.planes.push(this.createFlightPlane(plane, 'pop'))
      }
    }
    if (this.pilotPlaneId !== null && this.findPlane(this.pilotPlaneId) === null) {
      this.pilotPlaneId = null
    }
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
      existing.meta = plane
      return
    }
    if (this.planes.length >= this.maxFlying) {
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
    if (this.planes.length >= this.maxFlying) {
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
    this.collectibles.update(this.now)
    this.stepPilotCollision()
    this.particles.update(dt)
  }

  private stepPlane(plane: FlightPlane, dt: number, t: number): void {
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
    const targetVx = plane.launchBoost > 0 ? 220 : 85 + plane.waveFreq * 28
    plane.vx += (targetVx - plane.vx) * Math.min(1, dt * 2.5)
    const targetY = plane.baseY + Math.sin(t * plane.waveFreq + plane.wavePhase) * plane.waveAmp
    plane.vy = (targetY - plane.y) * 2.2
    plane.x += plane.vx * dt
    plane.y += plane.vy * dt
    plane.angle = Math.atan2(plane.vy, plane.vx)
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
    this.emit('planeTap', { planeId: target.meta.id })
  }

  /** 读取键盘合成方向（归一化）；无方向返回 null。 */
  private readKeyboardDirection(): readonly [number, number] | null {
    let dx = 0
    let dy = 0
    for (const [code, direction] of Object.entries(KEY_DIRECTIONS)) {
      if (!this.isDown(code)) {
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
    this.renderer.drawCloudLayer(ctx, theme, 0) // 远景云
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
    this.drawTrail(ctx, plane)
    const isPilot = this.mode === 'pilot' && plane.meta.id === this.pilotPlaneId
    ctx.save()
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
    ctx.rotate(plane.angle)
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
  }

  /**
   * 尾迹：26 点环形缓冲；按 5 个渐变桶各 stroke 一次（≈每架 5 次绘制调用，
   * 视觉上保留 MVP 的「越靠机身越粗越实」感觉，但比逐段描边省 5 倍 CPU）。
   */
  private drawTrail(ctx: CanvasRenderingContext2D, plane: FlightPlane): void {
    const length = plane.trailLen
    if (length < 3) {
      return
    }
    const capacity = TRAIL_MAX
    const start = (plane.trailHead - length + capacity * 2) % capacity
    const xAt = (i: number): number => plane.trailX[(start + i) % capacity]
    const yAt = (i: number): number => plane.trailY[(start + i) % capacity]
    ctx.save()
    ctx.strokeStyle = plane.meta.trailColor
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    for (let bucket = 0; bucket < 5; bucket += 1) {
      ctx.beginPath()
      let started = false
      for (let i = 1; i < length; i += 1) {
        const bucketIndex = Math.min(4, Math.floor((i / length) * 5))
        if (bucketIndex !== bucket) {
          started = false
          continue
        }
        if (!started) {
          ctx.moveTo(xAt(i - 1), yAt(i - 1))
          started = true
        }
        ctx.lineTo(xAt(i), yAt(i))
      }
      const ratio = (bucket + 1) / 5
      ctx.globalAlpha = ratio * 0.5
      ctx.lineWidth = ratio * 9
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
    const plane: FlightPlane = {
      meta,
      x: entrance === 'launch' ? -90 : 100 + Math.random() * Math.max(200, width - 200),
      y: entrance === 'launch' ? Math.max(140, height * 0.85) : clamp(startY, 100, Math.max(100, height - 140)),
      vx: entrance === 'launch' ? 260 : 75 + Math.random() * 55,
      vy: entrance === 'launch' ? -160 : (Math.random() - 0.5) * 30,
      angle: entrance === 'launch' ? -0.5 : 0,
      baseY,
      waveAmp: 22 + Math.random() * 34,
      waveFreq: 0.8 + Math.random() * 0.7,
      wavePhase: Math.random() * Math.PI * 2,
      size: PLANE_SIZE,
      loopTimer: 0,
      trailX: new Float32Array(TRAIL_MAX),
      trailY: new Float32Array(TRAIL_MAX),
      trailLen: 0,
      trailHead: 0,
      launchBoost: entrance === 'launch' ? 1.2 : 0,
      launchAnnounced: entrance !== 'launch',
      launchedAt: this.timeNow(),
      lastTapAt: -TAP_COOLDOWN_MS * 2,
    }
    return plane
  }

  private resetForLaunch(plane: FlightPlane, meta: SkyPlane): void {
    const height = this.height
    plane.meta = meta
    plane.x = -90
    plane.y = Math.max(140, height * 0.85)
    plane.vx = 260
    plane.vy = -160
    plane.angle = -0.5
    plane.baseY = clamp(plane.y, 110, Math.max(110, height - 190))
    plane.launchBoost = 1.2
    plane.launchAnnounced = false
    plane.launchedAt = this.timeNow()
    plane.loopTimer = 0
    plane.trailLen = 0
    plane.trailHead = 0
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

  /** BR-04：飞行数达上限时把「最旧（launchedAt 最小）」置停机坪（仅内存，不删数据）。 */
  private evictOldest(): void {
    let oldest: FlightPlane | null = null
    for (const plane of this.planes) {
      if (oldest === null || plane.launchedAt < oldest.launchedAt) {
        oldest = plane
      }
    }
    if (oldest === null) {
      return
    }
    const parkedId = oldest.meta.id
    this.planes = this.planes.filter((plane) => plane !== oldest)
    this.parkedIds.add(parkedId)
    // 契约 BR-04：active=0（停机坪）。调用方对象随之更新，便于上层 reconciliation。
    oldest.meta.active = 0
    if (this.pilotPlaneId === parkedId) {
      this.pilotPlaneId = null
    }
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
