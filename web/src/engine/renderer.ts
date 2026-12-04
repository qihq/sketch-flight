/**
 * engine/renderer.ts —— 天空共享绘制原语（T07；CONTRACT §B.12）
 *
 * 职责（只在 skyEngine 内部使用，UI 层不得直接 import）：
 * - 天空渐变（带单条缓存，避免每帧重建 CanvasGradient）
 * - 云朵精灵离屏缓存（按 cloudColor 缓存，绘制时只 drawImage + 变换）
 * - 星辰 / 极光带 / 日 / 月
 * - 双层绘本波浪山丘
 * - 主题常量与 400ms 主题交叉过渡的颜色插值
 *
 * 主题常量说明（重要）：
 *   权威定义本应在 `web/src/lib/themes.ts`（CONTRACT §A.1 归 T07），但本轮 T07 的写作用域
 *   不含 `web/src/lib/**`（lead 派工硬约束），故**主题常量内联在本文件**，
 *   并在 `skyEngine.ts` 里以 `SKY_THEMES / SKY_THEME_ORDER / nextThemeId` 对外出口。
 *   → 待主题模块统一（lib/themes.ts 落地）后，把本文件顶部 SKY_THEMES 挪过去即可，其余代码不变。
 *
 * 取值来源：SPEC §天空主题清单（逐字）+ UI.md §1.1 + sketch_flight_mvp.html `SKY_THEMES`。
 * 渲染层序见 skyEngine.render()，本文件只提供「层内」原语。
 */

import type { SkyTheme, SkyThemeId } from '../types'

// ============================================================================
// 主题常量（四套，顺序 day → sunset → aurora → night）
// ============================================================================

/** 主题切换顺序（SPEC §天空主题清单：晴朗 → 晚霞 → 极光 → 星空）。 */
export const SKY_THEME_ORDER: readonly SkyThemeId[] = ['day', 'sunset', 'aurora', 'night']

/** 四套天空主题（逐字对齐 SPEC §天空主题清单；cloudColor 为 rgba 原样字符串）。 */
export const SKY_THEMES: Record<SkyThemeId, SkyTheme> = {
  day: {
    id: 'day',
    name: '晴空',
    icon: '☀️',
    skyTop: '#0284c7',
    skyMid: '#38bdf8',
    skyBot: '#bae6fd',
    cloudColor: 'rgba(255, 255, 255, 0.92)',
    hillBack: '#7dd3fc',
    hillFront: '#34d399',
    celestial: 'sun',
    stars: false,
    aurora: false,
  },
  sunset: {
    id: 'sunset',
    name: '晚霞',
    icon: '🌅',
    skyTop: '#4c1d95',
    skyMid: '#f43f5e',
    skyBot: '#fde047',
    cloudColor: 'rgba(255, 237, 213, 0.85)',
    hillBack: '#9d174d',
    hillFront: '#581c87',
    celestial: 'sunset',
    stars: true,
    aurora: false,
  },
  aurora: {
    id: 'aurora',
    name: '极光',
    icon: '🌌',
    skyTop: '#020617',
    skyMid: '#0f172a',
    skyBot: '#134e4a',
    cloudColor: 'rgba(148, 163, 184, 0.28)',
    hillBack: '#1e293b',
    hillFront: '#0f172a',
    celestial: 'moon',
    stars: true,
    aurora: true,
  },
  night: {
    id: 'night',
    name: '星空',
    icon: '🌙',
    skyTop: '#0f172a',
    skyMid: '#1e1b4b',
    skyBot: '#312e81',
    cloudColor: 'rgba(199, 210, 254, 0.25)',
    hillBack: '#1e1b4b',
    hillFront: '#0f172a',
    celestial: 'moon',
    stars: true,
    aurora: false,
  },
}

/** 取主题（非法 id 兜底 day，保证引擎永不因脏数据白屏）。 */
export function getSkyTheme(id: SkyThemeId): SkyTheme {
  return SKY_THEMES[id] ?? SKY_THEMES.day
}

/** 下一个主题（循环 day → sunset → aurora → night → day，AC-04）。 */
export function nextThemeId(id: SkyThemeId): SkyThemeId {
  const index = SKY_THEME_ORDER.indexOf(id)
  const next = SKY_THEME_ORDER[(index + 1) % SKY_THEME_ORDER.length]
  return next ?? 'day'
}

// ============================================================================
// 颜色：解析 / 插值（主题 400ms 交叉过渡用）
// ============================================================================

interface RGBA {
  r: number
  g: number
  b: number
  a: number
}

/** 解析 `#rgb` / `#rrggbb` / `rgb()` / `rgba()`；非法值回落白色（不抛错）。 */
function parseColor(input: string): RGBA {
  const value = input.trim()
  if (value.startsWith('#')) {
    let hex = value.slice(1)
    if (hex.length === 3) {
      hex = hex
        .split('')
        .map((ch) => ch + ch)
        .join('')
    }
    const num = Number.parseInt(hex, 16)
    if (!Number.isFinite(num)) {
      return { r: 255, g: 255, b: 255, a: 1 }
    }
    return { r: (num >> 16) & 0xff, g: (num >> 8) & 0xff, b: num & 0xff, a: 1 }
  }
  const match = /rgba?\(([^)]+)\)/i.exec(value)
  if (match !== null) {
    const parts = (match[1] ?? '').split(',').map((part) => Number.parseFloat(part.trim()))
    const r = Number.isFinite(parts[0]) ? parts[0] : 255
    const g = Number.isFinite(parts[1]) ? parts[1] : 255
    const b = Number.isFinite(parts[2]) ? parts[2] : 255
    const a = Number.isFinite(parts[3]) ? parts[3] : 1
    return { r, g, b, a }
  }
  return { r: 255, g: 255, b: 255, a: 1 }
}

/** RGBA → `rgba(r, g, b, a)`（canvas 一律可吃）。 */
function colorString(c: RGBA): string {
  const r = Math.round(c.r)
  const g = Math.round(c.g)
  const b = Math.round(c.b)
  const a = Math.round(Math.min(1, Math.max(0, c.a)) * 1000) / 1000
  return `rgba(${r}, ${g}, ${b}, ${a})`
}

/** 线性插值两个颜色字符串（t=0 取 a，t=1 取 b）。 */
function mixColor(from: string, to: string, t: number): string {
  const a = parseColor(from)
  const b = parseColor(to)
  const k = Math.min(1, Math.max(0, t))
  return colorString({
    r: a.r + (b.r - a.r) * k,
    g: a.g + (b.g - a.g) * k,
    b: a.b + (b.b - a.b) * k,
    a: a.a + (b.a - a.a) * k,
  })
}

// ============================================================================
// 渲染主题（把 SkyTheme 的布尔值展开成可插值的 alpha）
// ============================================================================

/** 一帧实际使用的渲染主题（颜色已解析为字符串；星辰/极光用 0..1 alpha 平滑过渡）。 */
export interface RenderTheme {
  skyTop: string
  skyMid: string
  skyBot: string
  cloudColor: string
  hillBack: string
  hillFront: string
  /** 星辰可见度 0..1（sunset/night ≈1，day=0） */
  starAlpha: number
  /** 极光可见度 0..1（仅 aurora ≈1） */
  auroraAlpha: number
  celestial: 'sun' | 'sunset' | 'moon'
}

/** 单一主题 → 渲染主题。 */
export function resolveRenderTheme(theme: SkyTheme): RenderTheme {
  return {
    skyTop: theme.skyTop,
    skyMid: theme.skyMid,
    skyBot: theme.skyBot,
    cloudColor: theme.cloudColor,
    hillBack: theme.hillBack,
    hillFront: theme.hillFront,
    starAlpha: theme.stars ? 1 : 0,
    auroraAlpha: theme.aurora ? 1 : 0,
    celestial: theme.celestial,
  }
}

/** 两套主题按 t（0..1）交叉过渡。 */
export function mixRenderTheme(from: SkyTheme, to: SkyTheme, t: number): RenderTheme {
  const a = resolveRenderTheme(from)
  const b = resolveRenderTheme(to)
  const k = Math.min(1, Math.max(0, t))
  return {
    skyTop: mixColor(a.skyTop, b.skyTop, k),
    skyMid: mixColor(a.skyMid, b.skyMid, k),
    skyBot: mixColor(a.skyBot, b.skyBot, k),
    cloudColor: mixColor(a.cloudColor, b.cloudColor, k),
    hillBack: mixColor(a.hillBack, b.hillBack, k),
    hillFront: mixColor(a.hillFront, b.hillFront, k),
    starAlpha: a.starAlpha + (b.starAlpha - a.starAlpha) * k,
    auroraAlpha: a.auroraAlpha + (b.auroraAlpha - a.auroraAlpha) * k,
    celestial: k < 0.5 ? a.celestial : b.celestial,
  }
}

// ============================================================================
// 云 / 星辰数据（固定池，运行期不新增对象）
// ============================================================================

/** 一朵云（层 0=远 / 1=中 / 2=前景）。 */
export interface SceneCloud {
  x: number
  y: number
  scale: number
  speed: number
  layer: 0 | 1 | 2
}

interface SceneStar {
  /** 0..1 归一化 x（随视口自适应） */
  x: number
  /** 0..1 归一化 y（只占上方 72%） */
  y: number
  r: number
  phase: number
}

const CLOUD_COUNT = 12
const STAR_COUNT = 75

/** 云层单层最大绘制数量（降载时逐级减半）。 */
function layerLimit(layer: 0 | 1 | 2, quality: 0 | 1 | 2 | 3): number {
  const all = CLOUD_COUNT / 3
  if (layer === 2) {
    // 前景云最先砍（FR-08 降载顺序：粒子 → 前景云 → 云层数）
    return quality >= 1 ? 0 : all
  }
  if (layer === 1) {
    if (quality >= 2) return 0
    if (quality >= 1) return Math.ceil(all / 2)
    return all
  }
  // 远景云最后砍（保留天空层次感）
  if (quality >= 3) return Math.ceil(all / 2)
  return all
}

function rand(min: number, max: number): number {
  return min + Math.random() * (max - min)
}

/**
 * 天空场景渲染器（离屏缓存 + 固定对象池）。
 *
 * 使用方：SkyEngine 单例持有。**不要**在别处 new，也不要每帧 new。
 */
export class SkyRenderer {
  private width = 0
  private height = 0
  private clouds: SceneCloud[] = []
  private stars: SceneStar[] = []
  private quality: 0 | 1 | 2 | 3 = 0

  /** 单条渐变缓存（key 变化才重建；crossfade 期间 key 每帧变，也只重建 1 条） */
  private gradient: CanvasGradient | null = null
  private gradientKey = ''

  /** 云朵精灵缓存：color → 离屏 canvas（量小，超上限整体重建） */
  private cloudSprites = new Map<string, HTMLCanvasElement>()

  /** 视口变化（父容器 resize / DPR 变化）。 */
  setViewport(width: number, height: number): void {
    const w = Math.max(1, width)
    const h = Math.max(1, height)
    if (w === this.width && h === this.height) {
      return
    }
    this.width = w
    this.height = h
    this.gradient = null
    this.gradientKey = ''
    this.ensureSeed()
  }

  /** 降载级别（0 正常 / 1 减前景云 / 2 减中景云 / 3 再减远景云）。 */
  setQuality(level: 0 | 1 | 2 | 3): void {
    this.quality = level
  }

  /** 每帧推进云朵（视差漂移 + 回绕；不新增对象）。 */
  update(dt: number): void {
    const step = Math.min(Math.max(dt, 0), 0.05)
    for (const cloud of this.clouds) {
      cloud.x -= cloud.speed * step
      if (cloud.x < -180) {
        cloud.x = this.width + 120
        cloud.y = 60 + Math.random() * (this.height * 0.58)
      }
    }
  }

  // --------------------------------------------------------------------------
  // 层 1：天空渐变 + 星辰 + 极光 + 日/月（顺序冻结，FR-01）
  // --------------------------------------------------------------------------
  drawSky(ctx: CanvasRenderingContext2D, theme: RenderTheme, t: number): void {
    const key = `${theme.skyTop}|${theme.skyMid}|${theme.skyBot}|${this.width}x${this.height}`
    if (this.gradient === null || this.gradientKey !== key) {
      const gradient = ctx.createLinearGradient(0, 0, 0, this.height)
      gradient.addColorStop(0, theme.skyTop)
      gradient.addColorStop(0.58, theme.skyMid)
      gradient.addColorStop(1, theme.skyBot)
      this.gradient = gradient
      this.gradientKey = key
    }
    ctx.fillStyle = this.gradient
    ctx.fillRect(0, 0, this.width, this.height)

    if (theme.starAlpha > 0.01) {
      this.drawStars(ctx, theme.starAlpha, t)
    }
    if (theme.auroraAlpha > 0.01) {
      this.drawAurora(ctx, theme.auroraAlpha, t)
    }
    this.drawCelestial(ctx, theme)
  }

  private drawStars(ctx: CanvasRenderingContext2D, alpha: number, t: number): void {
    ctx.save()
    for (const star of this.stars) {
      const twinkle = 0.35 + 0.65 * Math.abs(Math.sin(t * 1.6 + star.phase))
      ctx.globalAlpha = twinkle * alpha
      ctx.fillStyle = '#ffffff'
      ctx.beginPath()
      ctx.arc(star.x * this.width, star.y * this.height, star.r, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.restore()
  }

  private drawAurora(ctx: CanvasRenderingContext2D, alpha: number, t: number): void {
    const w = this.width
    const h = this.height
    ctx.save()
    ctx.globalAlpha = 0.32 * alpha
    for (let band = 0; band < 2; band += 1) {
      const gradient = ctx.createLinearGradient(0, h * 0.1, w, h * 0.45)
      gradient.addColorStop(0, band === 0 ? '#2dd4bf' : '#818cf8')
      gradient.addColorStop(0.5, band === 0 ? '#34d399' : '#c084fc')
      gradient.addColorStop(1, '#38bdf8')
      ctx.fillStyle = gradient
      ctx.beginPath()
      ctx.moveTo(0, h * (0.28 + band * 0.08))
      for (let x = 0; x <= w; x += 40) {
        const y = h * (0.22 + band * 0.09) + Math.sin(x * 0.005 + t * 0.7 + band) * 34
        ctx.lineTo(x, y)
      }
      ctx.lineTo(w, 0)
      ctx.lineTo(0, 0)
      ctx.closePath()
      ctx.fill()
    }
    ctx.restore()
  }

  private drawCelestial(ctx: CanvasRenderingContext2D, theme: RenderTheme): void {
    const cx = this.width * 0.84
    const cy = theme.celestial === 'sunset' ? this.height * 0.52 : this.height * 0.18
    if (theme.celestial === 'sun' || theme.celestial === 'sunset') {
      const glow = ctx.createRadialGradient(cx, cy, 12, cx, cy, 90)
      glow.addColorStop(0, 'rgba(254, 240, 138, 0.95)')
      glow.addColorStop(0.4, 'rgba(253, 224, 71, 0.4)')
      glow.addColorStop(1, 'rgba(253, 224, 71, 0)')
      ctx.fillStyle = glow
      ctx.beginPath()
      ctx.arc(cx, cy, 90, 0, Math.PI * 2)
      ctx.fill()

      ctx.fillStyle = '#fef08a'
      ctx.beginPath()
      ctx.arc(cx, cy, 32, 0, Math.PI * 2)
      ctx.fill()
      return
    }
    // 弯月：用「主题天空色」挖掉一块，保证与渐变底色无缝
    ctx.fillStyle = '#fef9c3'
    ctx.beginPath()
    ctx.arc(cx, cy, 28, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = theme.skyTop
    ctx.beginPath()
    ctx.arc(cx + 10, cy - 6, 24, 0, Math.PI * 2)
    ctx.fill()
  }

  // --------------------------------------------------------------------------
  // 层 2：双层绘本波浪山丘
  // --------------------------------------------------------------------------
  drawHills(ctx: CanvasRenderingContext2D, theme: RenderTheme, t: number): void {
    const w = this.width
    const h = this.height
    ctx.fillStyle = theme.hillBack
    ctx.beginPath()
    ctx.moveTo(0, h)
    for (let x = 0; x <= w; x += 30) {
      const y = h - 95 - Math.sin(x * 0.004 + t * 0.12) * 26 - Math.cos(x * 0.009) * 14
      ctx.lineTo(x, y)
    }
    ctx.lineTo(w, h)
    ctx.closePath()
    ctx.fill()

    ctx.fillStyle = theme.hillFront
    ctx.beginPath()
    ctx.moveTo(0, h)
    for (let x = 0; x <= w; x += 30) {
      const y = h - 52 - Math.sin(x * 0.006 + t * 0.25 + 1.5) * 18
      ctx.lineTo(x, y)
    }
    ctx.lineTo(w, h)
    ctx.closePath()
    ctx.fill()
  }

  // --------------------------------------------------------------------------
  // 层 3：云（分三层独立调用，保证飞机尾迹插在中景与前景之间）
  // --------------------------------------------------------------------------
  drawCloudLayer(ctx: CanvasRenderingContext2D, theme: RenderTheme, layer: 0 | 1 | 2): void {
    const limit = layerLimit(layer, this.quality)
    if (limit <= 0) {
      return
    }
    const sprite = this.getCloudSprite(theme.cloudColor)
    let drawn = 0
    for (const cloud of this.clouds) {
      if (cloud.layer !== layer) {
        continue
      }
      if (drawn >= limit) {
        break
      }
      drawn += 1
      ctx.save()
      ctx.translate(cloud.x, cloud.y)
      ctx.scale(cloud.scale, cloud.scale)
      // 精灵绘制原点为云团中心（44, 48），见 getCloudSprite
      ctx.drawImage(sprite, -44, -48)
      ctx.restore()
    }
  }

  /** 云朵精灵：一次性把 5 个圆画进离屏 canvas，之后每帧只 drawImage。 */
  private getCloudSprite(color: string): HTMLCanvasElement {
    const cached = this.cloudSprites.get(color)
    if (cached !== undefined) {
      return cached
    }
    const canvas = document.createElement('canvas')
    canvas.width = 160
    canvas.height = 120
    const ctx = canvas.getContext('2d')
    if (ctx !== null) {
      ctx.translate(44, 48)
      ctx.fillStyle = color
      ctx.beginPath()
      ctx.arc(0, 0, 32, 0, Math.PI * 2)
      ctx.arc(28, -12, 36, 0, Math.PI * 2)
      ctx.arc(62, -4, 30, 0, Math.PI * 2)
      ctx.arc(82, 12, 22, 0, Math.PI * 2)
      ctx.arc(-22, 12, 22, 0, Math.PI * 2)
      ctx.fill()
    }
    // 缓存上限：crossfade 期间色值会连续变化，超限整体重建（旧引用立即失效，不膨胀）
    if (this.cloudSprites.size > 16) {
      this.cloudSprites.clear()
    }
    this.cloudSprites.set(color, canvas)
    return canvas
  }

  // --------------------------------------------------------------------------
  // 初始化 / 释放
  // --------------------------------------------------------------------------
  private ensureSeed(): void {
    if (this.stars.length === 0) {
      for (let i = 0; i < STAR_COUNT; i += 1) {
        this.stars.push({
          x: Math.random(),
          y: Math.random() * 0.72,
          r: 1 + Math.random() * 2.2,
          phase: Math.random() * Math.PI * 2,
        })
      }
    }
    if (this.clouds.length === 0) {
      for (let i = 0; i < CLOUD_COUNT; i += 1) {
        const layer = (i % 3) as 0 | 1 | 2
        this.clouds.push({
          x: rand(0, this.width),
          y: 60 + rand(0, this.height * 0.62),
          scale: 0.55 + layer * 0.35 + rand(0, 0.25),
          speed: 10 + layer * 14 + rand(0, 8),
          layer,
        })
      }
    }
  }

  /** 是否已有环境数据（首个视口到达时为 false）。 */
  get seeded(): boolean {
    return this.clouds.length > 0
  }

  /** 解绑：清空池与缓存（destroy 时调用）。 */
  dispose(): void {
    this.clouds = []
    this.stars = []
    this.cloudSprites.clear()
    this.gradient = null
    this.gradientKey = ''
    this.width = 0
    this.height = 0
    this.quality = 0
  }
}
