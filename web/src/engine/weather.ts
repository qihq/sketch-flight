/**
 * engine/weather.ts —— 无惩罚动态天气事件调度器（v2 · 文档 §4.3 / Step 3.3）
 *
 * 事件规则（不扣分、不坠机、不参与 pilot 碰撞，纯氛围表现）：
 * 1. 调度：空闲 35~60s 随机触发一次；事件播完再排下一轮（同一时刻只有一个事件）。
 * 2. 三类事件：
 *    - rainbow-cloud（彩虹雨云）：一朵发光彩虹云横穿画布，飞机进入云团椭圆范围 → 回调
 *      `onRainbowHit(planeId)`（引擎据此给该机 6s 彩虹闪光，只在绘制层叠加，不改 sprite 数据）；
 *    - friendly-npc（友好热气球 / 飞鸟）：背景慢速飘过；任意飞机靠近 <160px → 头顶弹出爱心/笑脸
 *      气泡 2.6s（同一次互动后 10s 冷却，避免每帧刷屏）；
 *    - meteor-shower（流星雨）：仅 aurora / night 主题触发，持续 20s，斜向流星划过；
 *      驾驶模式下生成速率 ×2（星星/流星刷新率翻倍）。
 * 3. 主题联动：切到非 aurora/night 时，正在进行的流星雨立即停用（不残留、不泄漏）。
 *
 * 实现纪律（长挂客厅大屏 /screen 不泄漏）：
 * - 所有对象池固定长度：流星 24 槽（Float 字段的对象数组，运行期只改字段、不增删）；
 *   彩虹云 / NPC 各 1 组复用字段；不建数组、不建 Map、不按帧拼颜色字符串；
 * - 离屏精灵（彩虹云 / 热气球 / 飞鸟）首次绘制时建一次并缓存，dispose() 释放；
 * - 事件结束只清状态字段，下一轮复用同一组对象。
 */

import type { SkyMode, SkyThemeId } from '../types'
import type { ParticleSystem } from './particles'

// ============================================================================
// 对外类型
// ============================================================================

/** 动态天气事件种类。 */
export type WeatherEventKind = 'rainbow-cloud' | 'friendly-npc' | 'meteor-shower'

/** 友好 NPC 种类（热气球 / 飞鸟）。 */
export type WeatherNpcKind = 'balloon' | 'bird'

/**
 * 天气调度可读取的飞机视图。
 * 引擎的 `FlightPlane` 结构化兼容本接口（x / y / meta.id），无需每帧构造适配对象。
 */
export interface WeatherPlaneView {
  x: number
  y: number
  meta: { id: string }
}

/** 天气调度只读调试快照（`SkyEngine.getWeatherDebug()` 返回；仅供验证/排障）。 */
export interface WeatherDebug {
  event: WeatherEventKind | null
  phase: 'idle' | 'active'
  /** 当前事件剩余毫秒（无固定时长的事件返回 0） */
  eventRemainingMs: number
  /** 距离下一次事件的毫秒数（事件进行中返回 0） */
  nextEventInMs: number
  theme: SkyThemeId
  mode: SkyMode
  rainbowCloud: { visible: boolean; x: number; y: number } | null
  npc: { kind: WeatherNpcKind; greeting: boolean; x: number; y: number } | null
  /** 当前存活流星数 */
  meteorCount: number
  /** 流星生成速率倍率（驾驶模式 = 2） */
  meteorRateMultiplier: number
}

export interface WeatherSystemOptions {
  /** 彩虹云命中回调（引擎只做「记录闪光截止时间」，不在这里改绘制数据） */
  onRainbowHit?: (planeId: string) => void
}

// ============================================================================
// 常量（事件时长 / 距离 / 池容量）
// ============================================================================

/** 两次事件间隔（毫秒，文档 §4.3：35~60s）。 */
const EVENT_GAP_MIN_MS = 35_000
const EVENT_GAP_MAX_MS = 60_000
/** 彩虹雨云单次事件兜底最长时长（正常以云飘出画布为结束条件）。 */
const EVENT_MAX_MS = 45_000
/** 流星雨持续时间（文档：20s）。 */
const METEOR_DURATION_MS = 20_000
/** 流星生成间隔（秒）：正常 / 驾驶模式（翻倍刷新率）。 */
const METEOR_INTERVAL_S = 0.32
const METEOR_INTERVAL_PILOT_S = 0.16
/** 流星池容量（固定，零分配）。 */
const METEOR_POOL = 24
/** 彩虹雨云椭圆判定半径（CSS px）。 */
const CLOUD_RX = 150
const CLOUD_RY = 82
/** 友好 NPC 靠近判定距离（文档：<160px）。 */
const NPC_GREET_DIST_SQ = 160 * 160
/** NPC 气泡时长 / 冷却。 */
const NPC_GREET_MS = 2_600
const NPC_GREET_COOLDOWN_MS = 10_000
/** 仅这两个主题允许流星雨（文档：极光/星空专属）。 */
const METEOR_THEMES: ReadonlySet<SkyThemeId> = new Set<SkyThemeId>(['aurora', 'night'])

/** 流星配色（模块常量，避免每帧拼字符串）。 */
const METEOR_CORE_COLOR = '#fef9c3'
const METEOR_GLOW_COLOR = 'rgba(199, 210, 254, 0.55)'
/** 彩虹云降雨小雨点颜色。 */
const RAIN_COLOR = '#bae6fd'
/** 爱心气泡配色。 */
const HEART_COLORS: readonly string[] = ['#fb7185', '#f472b6', '#fde047', '#38bdf8', '#a78bfa']
/** 彩虹云 / 气泡的调色板。 */
const RAINBOW_COLORS: readonly string[] = ['#fb7185', '#fdba74', '#fde047', '#86efac', '#38bdf8', '#c084fc']

/** 单个流星槽（固定对象池，运行期只改字段）。 */
interface MeteorSlot {
  active: boolean
  x: number
  y: number
  vx: number
  vy: number
  /** 拖尾长度（px） */
  len: number
  /** 剩余寿命（秒；用于淡出与出屏回收） */
  life: number
}

function randomBetween(min: number, max: number): number {
  return min + Math.random() * (max - min)
}

/** 圆角矩形路径（气泡底；兼容没有 ctx.roundRect 的旧 Safari）。 */
function traceRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width * 0.5, height * 0.5)
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + width - r, y)
  ctx.arcTo(x + width, y, x + width, y + r, r)
  ctx.lineTo(x + width, y + height - r)
  ctx.arcTo(x + width, y + height, x + width - r, y + height, r)
  ctx.lineTo(x + r, y + height)
  ctx.arcTo(x, y + height, x, y + height - r, r)
  ctx.lineTo(x, y + r)
  ctx.arcTo(x, y, x + r, y, r)
  ctx.closePath()
}

/** 爱心路径（与 particles.ts 同比例；本模块不 import 其私有 helper）。 */
function traceHeart(ctx: CanvasRenderingContext2D, radius: number): void {
  ctx.beginPath()
  ctx.moveTo(0, radius * 0.72)
  ctx.bezierCurveTo(-radius * 1.34, -radius * 0.16, -radius * 0.6, -radius * 1.12, 0, -radius * 0.36)
  ctx.bezierCurveTo(radius * 0.6, -radius * 1.12, radius * 1.34, -radius * 0.16, 0, radius * 0.72)
  ctx.closePath()
}

// ============================================================================
// WeatherSystem
// ============================================================================

export class WeatherSystem {
  private readonly onRainbowHit: ((planeId: string) => void) | undefined

  // ---- 环境 ----
  private theme: SkyThemeId = 'day'
  private mode: SkyMode = 'cruise'
  private width = 0
  private height = 0
  private quality: 0 | 1 | 2 | 3 = 0
  private nowMs = 0

  // ---- 调度状态机 ----
  private phase: 'idle' | 'active' = 'idle'
  private eventKind: WeatherEventKind | null = null
  private lastKind: WeatherEventKind | null = null
  private eventStartedAt = 0
  /** 固定时长事件的结束时间（0 = 以对象离场为结束条件） */
  private eventEndsAt = 0
  private nextEventAt = 0
  private scheduled = false

  // ---- 彩虹雨云（单朵复用） ----
  private cloudVisible = false
  private cloudX = 0
  private cloudY = 0
  private cloudVx = 1
  private cloudBob = 0
  private rainAccum = 0

  // ---- 友好 NPC（单个复用） ----
  private npcVisible = false
  private npcKind: WeatherNpcKind = 'balloon'
  private npcX = 0
  private npcY = 0
  private npcVx = 1
  private npcBob = 0
  private npcGreetUntil = 0
  private npcCooldownUntil = 0

  // ---- 流星雨（固定池） ----
  private readonly meteors: MeteorSlot[] = []
  private meteorCursor = 0
  private meteorAlive = 0
  private meteorAccum = 0

  // ---- 离屏精灵（首次绘制建一次；dispose 释放） ----
  private rainbowSprite: HTMLCanvasElement | null = null
  private balloonSprite: HTMLCanvasElement | null = null
  private birdSprite: HTMLCanvasElement | null = null

  constructor(opts?: WeatherSystemOptions) {
    this.onRainbowHit = opts?.onRainbowHit
    for (let i = 0; i < METEOR_POOL; i += 1) {
      this.meteors.push({ active: false, x: 0, y: 0, vx: 0, vy: 0, len: 0, life: 0 })
    }
  }

  // ==========================================================================
  // 环境输入（引擎在 setTheme / setMode / applySize / applyQuality 时调用）
  // ==========================================================================

  /** 切主题：若流星雨不再合法则立刻停用（不扣分、不影响飞行）。 */
  setTheme(id: SkyThemeId): void {
    this.theme = id
    if (this.eventKind === 'meteor-shower' && !METEOR_THEMES.has(id)) {
      this.endEvent(this.nowMs)
    }
  }

  /** 切模式：驾驶模式下流星生成速率翻倍（下个事件/当前事件即时生效）。 */
  setMode(mode: SkyMode): void {
    this.mode = mode
  }

  setViewport(width: number, height: number): void {
    this.width = Math.max(1, Math.floor(width))
    this.height = Math.max(1, Math.floor(height))
    if (this.cloudVisible) {
      this.cloudY = Math.min(Math.max(40, this.cloudY), Math.max(40, this.height * 0.5))
    }
    if (this.npcVisible) {
      this.npcY = Math.min(Math.max(40, this.npcY), Math.max(40, this.height * 0.6))
    }
  }

  /** 降载级别：2 起流星生成减半、雨点关闭（视觉兜底）。 */
  setQuality(level: 0 | 1 | 2 | 3): void {
    this.quality = level
  }

  // ==========================================================================
  // 每帧推进
  // ==========================================================================

  /**
   * 推进天气（由引擎在飞机更新之后调用）。
   * @param dt 秒（引擎已钳制 0.05）
   * @param nowMs rAF 时间戳（ms，与引擎同源）
   * @param planes 当前飞机（结构化只读视图，不修改）
   * @param particles 引擎粒子池（气泡 / 爱心 / 雨点全部走对象池）
   */
  update(
    dt: number,
    nowMs: number,
    planes: readonly WeatherPlaneView[],
    particles: ParticleSystem,
  ): void {
    this.nowMs = nowMs
    const step = dt > 0.05 ? 0.05 : dt
    if (this.width < 2 || this.height < 2) {
      return
    }
    if (!this.scheduled) {
      this.scheduled = true
      this.scheduleNext(nowMs)
    }
    if (this.phase === 'idle') {
      if (nowMs >= this.nextEventAt) {
        this.startEvent(nowMs)
      }
    } else {
      this.stepActiveEvent(step, nowMs, planes, particles)
    }
    // 流星即使事件结束也继续飞完（自然淡出，不突兀消失）
    this.stepMeteors(step)
  }

  // ==========================================================================
  // 绘制（引擎在固定图层插入：流星在天空层之上；云/NPC 在远景云之后）
  // ==========================================================================

  /** 天空层：流星雨（画在星辰/日月之后、云层之前）。 */
  drawSky(ctx: CanvasRenderingContext2D): void {
    if (this.meteorAlive === 0) {
      return
    }
    ctx.save()
    ctx.lineCap = 'round'
    for (const meteor of this.meteors) {
      if (!meteor.active) {
        continue
      }
      const speed = Math.hypot(meteor.vx, meteor.vy) || 1
      const tailX = (meteor.vx / speed) * meteor.len
      const tailY = (meteor.vy / speed) * meteor.len
      const fade = meteor.life > 0.6 ? 1 : Math.max(0, meteor.life / 0.6)
      // 外圈柔光
      ctx.globalAlpha = 0.3 * fade
      ctx.strokeStyle = METEOR_GLOW_COLOR
      ctx.lineWidth = 3.6
      ctx.beginPath()
      ctx.moveTo(meteor.x, meteor.y)
      ctx.lineTo(meteor.x - tailX, meteor.y - tailY)
      ctx.stroke()
      // 亮核
      ctx.globalAlpha = 0.95 * fade
      ctx.strokeStyle = METEOR_CORE_COLOR
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.moveTo(meteor.x, meteor.y)
      ctx.lineTo(meteor.x - tailX * 0.82, meteor.y - tailY * 0.82)
      ctx.stroke()
    }
    ctx.restore()
  }

  /** 背景层：彩虹雨云 + 友好 NPC（画在远景云之后、山丘之前）。 */
  drawBackground(ctx: CanvasRenderingContext2D): void {
    const t = this.nowMs / 1000
    if (this.cloudVisible) {
      this.drawRainbowCloud(ctx, t)
    }
    if (this.npcVisible) {
      this.drawNpc(ctx, t)
    }
  }

  // ==========================================================================
  // 调试快照（只读；不推进、不分配运行时对象以外的东西）
  // ==========================================================================

  debug(nowMs: number): WeatherDebug {
    return {
      event: this.eventKind,
      phase: this.phase,
      eventRemainingMs: this.eventEndsAt > 0 ? Math.max(0, this.eventEndsAt - nowMs) : 0,
      nextEventInMs: this.phase === 'idle' ? Math.max(0, this.nextEventAt - nowMs) : 0,
      theme: this.theme,
      mode: this.mode,
      rainbowCloud: this.cloudVisible
        ? { visible: true, x: Math.round(this.cloudX), y: Math.round(this.cloudY) }
        : null,
      npc: this.npcVisible
        ? {
            kind: this.npcKind,
            greeting: nowMs < this.npcGreetUntil,
            x: Math.round(this.npcX),
            y: Math.round(this.npcY),
          }
        : null,
      meteorCount: this.meteorAlive,
      meteorRateMultiplier: this.mode === 'pilot' ? 2 : 1,
    }
  }

  /** 清空事件状态与流星池（保留离屏精灵缓存；destroy 用 reset，卸载用 dispose）。 */
  reset(): void {
    this.phase = 'idle'
    this.eventKind = null
    this.lastKind = null
    this.eventStartedAt = 0
    this.eventEndsAt = 0
    this.nextEventAt = 0
    this.scheduled = false
    this.cloudVisible = false
    this.npcVisible = false
    this.npcGreetUntil = 0
    this.npcCooldownUntil = 0
    this.meteorAccum = 0
    this.rainAccum = 0
    for (const meteor of this.meteors) {
      meteor.active = false
    }
    this.meteorAlive = 0
    this.meteorCursor = 0
  }

  /** 释放离屏精灵与池（引擎 destroy 时调用）。 */
  dispose(): void {
    this.reset()
    this.rainbowSprite = null
    this.balloonSprite = null
    this.birdSprite = null
  }

  // ==========================================================================
  // 调度
  // ==========================================================================

  private scheduleNext(nowMs: number): void {
    this.nextEventAt = nowMs + randomBetween(EVENT_GAP_MIN_MS, EVENT_GAP_MAX_MS)
  }

  private startEvent(nowMs: number): void {
    const kind = this.pickKind()
    this.phase = 'active'
    this.eventKind = kind
    this.eventStartedAt = nowMs
    this.eventEndsAt = 0
    if (kind === 'rainbow-cloud') {
      this.startRainbowCloud()
    } else if (kind === 'friendly-npc') {
      this.startNpc()
    } else {
      this.eventEndsAt = nowMs + METEOR_DURATION_MS
      this.meteorAccum = 0
    }
  }

  /** 选事件：流星雨只在 aurora/night；尽量避免与上一次重复（种类够用时）。 */
  private pickKind(): WeatherEventKind {
    const canMeteor = METEOR_THEMES.has(this.theme)
    let kind: WeatherEventKind
    if (!canMeteor) {
      kind = Math.random() < 0.5 ? 'rainbow-cloud' : 'friendly-npc'
    } else {
      const roll = Math.random()
      kind = roll < 0.34 ? 'meteor-shower' : roll < 0.67 ? 'rainbow-cloud' : 'friendly-npc'
    }
    if (kind === this.lastKind) {
      kind = kind === 'rainbow-cloud' ? 'friendly-npc' : 'rainbow-cloud'
    }
    return kind
  }

  private endEvent(nowMs: number): void {
    const ended = this.eventKind
    this.phase = 'idle'
    this.eventKind = null
    this.lastKind = ended
    this.eventEndsAt = 0
    this.cloudVisible = false
    this.npcVisible = false
    this.npcGreetUntil = 0
    this.npcCooldownUntil = 0
    this.meteorAccum = 0
    this.scheduleNext(nowMs)
  }

  private startRainbowCloud(): void {
    const fromLeft = Math.random() < 0.5
    this.cloudVisible = true
    this.cloudX = fromLeft ? -180 : this.width + 180
    this.cloudY = this.height * (0.16 + Math.random() * 0.18)
    this.cloudVx = (fromLeft ? 1 : -1) * (24 + Math.random() * 16)
    this.cloudBob = Math.random() * Math.PI * 2
    this.rainAccum = 0
  }

  private startNpc(): void {
    const fromLeft = Math.random() < 0.5
    this.npcVisible = true
    this.npcKind = Math.random() < 0.6 ? 'balloon' : 'bird'
    this.npcX = fromLeft ? -120 : this.width + 120
    this.npcY = this.height * (0.2 + Math.random() * 0.2)
    this.npcVx = (fromLeft ? 1 : -1) * (16 + Math.random() * 12)
    this.npcBob = Math.random() * Math.PI * 2
    this.npcGreetUntil = 0
    this.npcCooldownUntil = 0
  }

  // ==========================================================================
  // 事件推进
  // ==========================================================================

  private stepActiveEvent(
    step: number,
    nowMs: number,
    planes: readonly WeatherPlaneView[],
    particles: ParticleSystem,
  ): void {
    if (this.eventKind === 'rainbow-cloud') {
      this.stepRainbowCloud(step, nowMs, planes, particles)
    } else if (this.eventKind === 'friendly-npc') {
      this.stepNpc(step, nowMs, planes, particles)
    } else if (this.eventKind === 'meteor-shower') {
      this.stepMeteorShower(step, nowMs)
    }
  }

  /** 彩虹雨云：缓慢横穿 + 云下小雨点 + 飞机进入椭圆范围回调彩虹闪光。 */
  private stepRainbowCloud(
    step: number,
    nowMs: number,
    planes: readonly WeatherPlaneView[],
    particles: ParticleSystem,
  ): void {
    this.cloudX += this.cloudVx * step
    this.cloudBob += step
    if (this.quality < 2) {
      this.rainAccum += step
      const rainInterval = this.quality >= 1 ? 0.3 : 0.16
      while (this.rainAccum >= rainInterval) {
        this.rainAccum -= rainInterval
        particles.spawnSpark(
          this.cloudX + randomBetween(-86, 86),
          this.cloudY + 30 + randomBetween(0, 44),
          RAIN_COLOR,
          randomBetween(1.6, 2.8),
        )
      }
    }
    for (const plane of planes) {
      const dx = (plane.x - this.cloudX) / CLOUD_RX
      const dy = (plane.y - this.cloudY) / CLOUD_RY
      if (dx * dx + dy * dy <= 1) {
        this.onRainbowHit?.(plane.meta.id)
      }
    }
    const out = this.cloudVx > 0 ? this.cloudX > this.width + 220 : this.cloudX < -220
    if (out || nowMs - this.eventStartedAt > EVENT_MAX_MS) {
      this.endEvent(nowMs)
    }
  }

  /** 友好 NPC：慢速飘过；飞机靠近 → 弹出爱心/笑脸气泡（有冷却，不刷屏）。 */
  private stepNpc(
    step: number,
    nowMs: number,
    planes: readonly WeatherPlaneView[],
    particles: ParticleSystem,
  ): void {
    this.npcX += this.npcVx * step
    this.npcBob += step
    if (nowMs >= this.npcCooldownUntil) {
      let near = false
      for (const plane of planes) {
        const dx = plane.x - this.npcX
        const dy = plane.y - this.npcY
        if (dx * dx + dy * dy <= NPC_GREET_DIST_SQ) {
          near = true
          break
        }
      }
      if (near) {
        this.npcGreetUntil = nowMs + NPC_GREET_MS
        this.npcCooldownUntil = nowMs + NPC_GREET_MS + NPC_GREET_COOLDOWN_MS
        this.spawnNpcHearts(particles)
      }
    }
    const out = this.npcVx > 0 ? this.npcX > this.width + 160 : this.npcX < -160
    if (out || nowMs - this.eventStartedAt > EVENT_MAX_MS) {
      this.endEvent(nowMs)
    }
  }

  /** 流星雨：按间隔从池里取槽位生成流星；驾驶模式间隔减半（刷新率翻倍）。 */
  private stepMeteorShower(step: number, nowMs: number): void {
    const baseInterval = this.mode === 'pilot' ? METEOR_INTERVAL_PILOT_S : METEOR_INTERVAL_S
    const interval = this.quality >= 2 ? baseInterval * 2 : baseInterval
    this.meteorAccum += step
    // dt 已钳制 0.05，单帧最多补 1 颗（避免卡顿后爆发）
    if (this.meteorAccum >= interval) {
      this.meteorAccum -= interval
      this.spawnMeteor()
    }
    if (nowMs >= this.eventEndsAt) {
      this.endEvent(nowMs)
    }
  }

  /** 流星推进（事件结束后仍继续飞完）。 */
  private stepMeteors(step: number): void {
    if (this.meteorAlive === 0) {
      return
    }
    for (const meteor of this.meteors) {
      if (!meteor.active) {
        continue
      }
      meteor.x += meteor.vx * step
      meteor.y += meteor.vy * step
      meteor.life -= step
      if (
        meteor.life <= 0 ||
        meteor.x < -300 ||
        meteor.x > this.width + 300 ||
        meteor.y > this.height + 220
      ) {
        meteor.active = false
        this.meteorAlive -= 1
      }
    }
  }

  private spawnMeteor(): void {
    const meteor = this.meteors[this.meteorCursor]
    if (meteor === undefined) {
      return
    }
    this.meteorCursor = (this.meteorCursor + 1) % this.meteors.length
    if (!meteor.active) {
      this.meteorAlive += 1
    }
    meteor.active = true
    meteor.x = this.width * (0.1 + Math.random() * 1.05)
    meteor.y = -40 - Math.random() * this.height * 0.16
    const speed = 260 + Math.random() * 220
    meteor.vx = -speed * (0.72 + Math.random() * 0.2)
    meteor.vy = speed * (0.6 + Math.random() * 0.2)
    meteor.len = 64 + Math.random() * 120
    meteor.life = 2.6 + Math.random() * 1.2
  }

  /** NPC 靠近时爆发一簇爱心（与空中问好共用粒子池，自然受池上限约束）。 */
  private spawnNpcHearts(particles: ParticleSystem): void {
    particles.spawnBurst(this.npcX, this.npcY - 18, HEART_COLORS[0] ?? '#fb7185', 10)
    for (let i = 0; i < 7; i += 1) {
      const color = HEART_COLORS[i % HEART_COLORS.length] ?? '#fb7185'
      particles.spawnHeart(
        this.npcX + randomBetween(-24, 24),
        this.npcY - 26 + randomBetween(-10, 10),
        color,
        randomBetween(3.5, 6),
      )
    }
  }

  // ==========================================================================
  // 绘制实现
  // ==========================================================================

  private drawRainbowCloud(ctx: CanvasRenderingContext2D, t: number): void {
    this.ensureSprites()
    const sprite = this.rainbowSprite
    if (sprite === null) {
      return
    }
    const bob = Math.sin(this.cloudBob * 1.2) * 9
    const pulse = 0.82 + 0.18 * Math.sin(t * 1.7 + this.cloudBob)
    ctx.save()
    ctx.globalAlpha = pulse
    // 精灵 320×240：云体中心约在 (160,176)，绘制时以云体中心对齐 (cloudX, cloudY)
    ctx.drawImage(sprite, this.cloudX - 160, this.cloudY - 176 + bob)
    ctx.restore()
  }

  private drawNpc(ctx: CanvasRenderingContext2D, t: number): void {
    this.ensureSprites()
    const bob = Math.sin(this.npcBob * 1.1 + t * 0.6) * (this.npcKind === 'bird' ? 8 : 5)
    ctx.save()
    ctx.translate(this.npcX, this.npcY + bob)
    if (this.npcKind === 'balloon' && this.balloonSprite !== null) {
      ctx.drawImage(this.balloonSprite, -48, -60)
    } else if (this.birdSprite !== null) {
      // 飞鸟朝行进方向；向左飞时水平翻转
      if (this.npcVx < 0) {
        ctx.scale(-1, 1)
      }
      ctx.drawImage(this.birdSprite, -48, -30)
    }
    // 气泡（2.6s，弹出/淡出）
    const remain = this.npcGreetUntil - this.nowMs
    if (remain > 0) {
      this.drawNpcBubble(ctx, remain)
    }
    ctx.restore()
  }

  /** 爱心/笑脸气泡：白底圆角框 + 小尾巴；top-left 相对 NPC 中心。 */
  private drawNpcBubble(ctx: CanvasRenderingContext2D, remainMs: number): void {
    const total = NPC_GREET_MS
    const progress = Math.min(1, (total - remainMs) / 260)
    const pop = 0.6 + 0.4 * progress
    const fade = Math.min(1, remainMs / 220)
    ctx.save()
    ctx.globalAlpha = fade
    ctx.translate(0, -78 * pop)
    ctx.scale(pop, pop)
    ctx.fillStyle = 'rgba(255, 255, 255, 0.95)'
    ctx.strokeStyle = '#fb7185'
    ctx.lineWidth = 2.5
    traceRoundRect(ctx, -46, -30, 92, 56, 16)
    ctx.fill()
    ctx.stroke()
    // 小尾巴
    ctx.fillStyle = 'rgba(255, 255, 255, 0.95)'
    ctx.beginPath()
    ctx.moveTo(-8, 25)
    ctx.lineTo(0, 38)
    ctx.lineTo(8, 25)
    ctx.closePath()
    ctx.fill()
    if (this.npcKind === 'balloon') {
      // 三颗爱心
      for (let i = 0; i < 3; i += 1) {
        ctx.save()
        ctx.translate(-24 + i * 24, -4 + Math.sin(this.nowMs / 220 + i) * 3)
        ctx.fillStyle = HEART_COLORS[i % HEART_COLORS.length] ?? '#fb7185'
        traceHeart(ctx, 8)
        ctx.fill()
        ctx.restore()
      }
    } else {
      // 笑脸
      ctx.fillStyle = '#fde047'
      ctx.strokeStyle = '#f59e0b'
      ctx.lineWidth = 2
      ctx.beginPath()
      ctx.arc(0, -4, 15, 0, Math.PI * 2)
      ctx.fill()
      ctx.stroke()
      ctx.fillStyle = '#92400e'
      ctx.beginPath()
      ctx.arc(-5.5, -8, 2.1, 0, Math.PI * 2)
      ctx.arc(5.5, -8, 2.1, 0, Math.PI * 2)
      ctx.fill()
      ctx.strokeStyle = '#92400e'
      ctx.lineWidth = 2
      ctx.beginPath()
      ctx.arc(0, -3, 7.5, 0.15 * Math.PI, 0.85 * Math.PI)
      ctx.stroke()
    }
    ctx.restore()
  }

  // ==========================================================================
  // 离屏精灵（一次性构建；内容与主题无关，跨主题复用）
  // ==========================================================================

  private ensureSprites(): void {
    if (typeof document === 'undefined') {
      return
    }
    if (this.rainbowSprite === null) {
      this.rainbowSprite = this.buildRainbowSprite()
    }
    if (this.balloonSprite === null) {
      this.balloonSprite = this.buildBalloonSprite()
    }
    if (this.birdSprite === null) {
      this.birdSprite = this.buildBirdSprite()
    }
  }

  /** 彩虹雨云：白色蓬松云 + 六色彩虹拱 + 柔和光晕（320×240，绘制原点 = 云体中心）。 */
  private buildRainbowSprite(): HTMLCanvasElement | null {
    const canvas = document.createElement('canvas')
    canvas.width = 320
    canvas.height = 240
    const ctx = canvas.getContext('2d')
    if (ctx === null) {
      return canvas
    }
    // 光晕：半径 100 完全落在画布内（drawImage 不会出现硬边矩形）
    const glow = ctx.createRadialGradient(160, 130, 14, 160, 130, 100)
    glow.addColorStop(0, 'rgba(255, 255, 255, 0.92)')
    glow.addColorStop(0.45, 'rgba(186, 230, 253, 0.4)')
    glow.addColorStop(1, 'rgba(186, 230, 253, 0)')
    ctx.fillStyle = glow
    ctx.fillRect(0, 0, 320, 240)
    // 彩虹拱（先画彩虹，再用云体遮住两条「插进云里」的端点）
    ctx.lineCap = 'round'
    for (let i = 0; i < RAINBOW_COLORS.length; i += 1) {
      ctx.strokeStyle = RAINBOW_COLORS[i] ?? '#fb7185'
      ctx.lineWidth = 9
      ctx.beginPath()
      ctx.arc(160, 172, 100 - i * 10, Math.PI * 1.03, Math.PI * 1.97)
      ctx.stroke()
    }
    // 蓬松云体（中心落在精灵原点附近，遮住彩虹弧两端）
    ctx.fillStyle = 'rgba(255, 255, 255, 0.94)'
    ctx.beginPath()
    ctx.arc(108, 184, 30, 0, Math.PI * 2)
    ctx.arc(140, 170, 38, 0, Math.PI * 2)
    ctx.arc(168, 176, 34, 0, Math.PI * 2)
    ctx.arc(200, 186, 26, 0, Math.PI * 2)
    ctx.arc(84, 198, 18, 0, Math.PI * 2)
    ctx.arc(224, 198, 16, 0, Math.PI * 2)
    ctx.fill()
    return canvas
  }

  /** 友好热气球（96×120）：红白条纹球体 + 吊篮。 */
  private buildBalloonSprite(): HTMLCanvasElement | null {
    const canvas = document.createElement('canvas')
    canvas.width = 96
    canvas.height = 120
    const ctx = canvas.getContext('2d')
    if (ctx === null) {
      return canvas
    }
    // 球体底色
    ctx.fillStyle = '#fb7185'
    ctx.beginPath()
    ctx.ellipse(48, 46, 34, 40, 0, 0, Math.PI * 2)
    ctx.fill()
    // 条纹（白）
    ctx.fillStyle = '#fef2f2'
    for (let i = -2; i <= 2; i += 1) {
      ctx.beginPath()
      ctx.ellipse(48 + i * 14, 46, 4.6, 38 - Math.abs(i) * 5, 0, 0, Math.PI * 2)
      ctx.fill()
    }
    // 球口 + 吊绳
    ctx.fillStyle = '#be123c'
    ctx.beginPath()
    ctx.ellipse(48, 84, 13, 5, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.strokeStyle = '#92400e'
    ctx.lineWidth = 1.6
    ctx.beginPath()
    ctx.moveTo(36, 84)
    ctx.lineTo(40, 99)
    ctx.moveTo(60, 84)
    ctx.lineTo(56, 99)
    ctx.stroke()
    // 吊篮
    ctx.fillStyle = '#b45309'
    traceRoundRect(ctx, 36, 98, 24, 16, 4)
    ctx.fill()
    ctx.strokeStyle = '#78350f'
    ctx.lineWidth = 1.4
    for (let i = 0; i < 2; i += 1) {
      ctx.beginPath()
      ctx.moveTo(36, 104 + i * 5)
      ctx.lineTo(60, 104 + i * 5)
      ctx.stroke()
    }
    return canvas
  }

  /** 友好飞鸟（96×60）：简化海鸥剪影 + 眼睛。 */
  private buildBirdSprite(): HTMLCanvasElement | null {
    const canvas = document.createElement('canvas')
    canvas.width = 96
    canvas.height = 60
    const ctx = canvas.getContext('2d')
    if (ctx === null) {
      return canvas
    }
    ctx.strokeStyle = '#0f172a'
    ctx.lineWidth = 3
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    // 双翼 + 身体
    ctx.beginPath()
    ctx.moveTo(18, 30)
    ctx.quadraticCurveTo(34, 8, 50, 28)
    ctx.quadraticCurveTo(66, 8, 82, 30)
    ctx.quadraticCurveTo(64, 22, 50, 38)
    ctx.quadraticCurveTo(36, 22, 18, 30)
    ctx.closePath()
    ctx.fillStyle = '#f8fafc'
    ctx.fill()
    ctx.stroke()
    // 眼睛
    ctx.fillStyle = '#0f172a'
    ctx.beginPath()
    ctx.arc(50, 30, 2.2, 0, Math.PI * 2)
    ctx.fill()
    return canvas
  }
}
