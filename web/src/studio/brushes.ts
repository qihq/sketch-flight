/**
 * web/src/studio/brushes.ts —— 儿童笔刷增量渲染器（v2 · 文档 §2.2）
 *
 * 为什么是「增量」：iPad 上每次 pointermove 都可能带多个 coalesced 采样点，
 * 若每帧重建整条 perfect-freehand 路径 + Path2D，长笔画会明显掉帧。
 * 这里所有笔刷都只绘制「上次之后新增的线段」，单帧工作量与新增点数成正比：
 *
 * - `crayon`（蜡笔，默认）：对 2~3 点小窗口调用 perfect-freehand 生成压感多边形，
 *   用**模块级缓存**的 64×64 噪声 Pattern 填充 → 颗粒感且叠加处不发灰（Pattern 锚在画布坐标系，
 *   相邻段完全对齐；噪声纹理只在首次使用时生成一次，禁止每帧重算）。
 * - `marker`（马克笔）：以**不透明**圆头线段画在预览层，抬笔时整层按 `globalAlpha = 0.45`
 *   合并进 Layer1（预览层用 CSS opacity 0.45 展示）→ 叠色与真正的 45% 半透明一致，
 *   不会因为线段接头重叠而二次加深。
 * - `rainbow`（彩虹笔）：按累计里程推进 HSL 色相 `hsl((dist * 0.5) % 360, 90%, 55%)`，
 *   逐段着色，段间圆头衔接自然。
 * - `sparkle`（星尘笔）：沿笔迹每 18~26px 随机偏移画 4/5 角小星星，大小/角度轻微随机；
 *   RNG 使用固定种子 → 同一笔在重绘、缩放屏后星星位置不跳动。
 * - `eraser`（橡皮）：`destination-out` 圆头线段，直接画在 Layer1（预览层表达不了「擦除」），
 *   抬笔后统一压快照。
 *
 * 压力：Apple Pencil 用真实压力；手指/触控用相邻采样点间距模拟。
 * （perfect-freehand 自带的 `simulatePressure` 依赖整条路径，增量渲染只能逐段算，
 * 因此写点时就把压力换算成显式数值，`simulatePressure` 一律传 false。）
 */
import { getStroke } from 'perfect-freehand'
import type { BrushKind } from '../types'

/** 笔刷或橡皮。 */
export type StrokeTool = BrushKind | 'eraser'

/** 一笔的绘制参数（绘制期间不变）。 */
export interface BrushStyle {
  kind: StrokeTool
  /** #RRGGBB（rainbow 会忽略它按里程换色） */
  color: string
  /** 笔粗（CSS px，对应 BrushSize 6 / 14 / 26） */
  size: number
  /** true = 手指/触控：压力由点间距模拟 */
  simulatePressure: boolean
  /** 随机种子（星尘笔用，0..1；缺省 0.5） */
  seed?: number
}

/** 增量笔迹渲染器：每帧把最新点列交给 `append`，内部只画新增段。 */
export interface StrokePainter {
  /** 用最新点列增量绘制（points = 扁平 [x,y,pressure, ...]，CSS px 坐标系）。 */
  append(points: readonly number[]): void
  /** 抬笔：补齐剩余线段（当前实现等价于再 append 一次）。 */
  finish(points: readonly number[]): void
}

/* ========================================================================== */
/* 常量                                                                       */
/* ========================================================================== */

/** 橡皮宽度倍率（与原实现一致：笔宽 ×1.8）。 */
const ERASER_WIDTH_FACTOR = 1.8
/** 噪声 Pattern 的预生成尺寸（v2 文档 §2.2：64×64）。 */
const NOISE_TILE = 64
/** 噪声 Pattern 颜色缓存上限（色盘 10 色 + 余量；超出整批丢弃重来，避免内存泄漏）。 */
const NOISE_CACHE_LIMIT = 48
/** 星尘笔星星间距范围（CSS px，文档 §2.2：18~26）。 */
const SPARKLE_MIN_GAP = 18
const SPARKLE_MAX_GAP = 26

/* ========================================================================== */
/* 基础工具                                                                   */
/* ========================================================================== */

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** FNV-1a → 0..1 的确定性种子（草稿恢复时星尘笔位置可复现）。 */
export function strokeSeed(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0) / 0x100000000
}

/** mulberry32：轻量确定性随机数发生器。 */
function createRandom(seed: number): () => number {
  let state = Math.floor(clamp(seed, 0, 0.999999) * 0xffffffff) >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function pointCount(points: readonly number[]): number {
  return Math.floor(points.length / 3)
}

/**
 * 解析第 `index` 个点的压力：
 * - 笔：真实压力夹到 [0.05, 1]；
 * - 手指：用与上一点的距离模拟（距离越远越轻），映射到 [0.3, 0.88]。
 */
function resolvePressure(points: readonly number[], index: number, simulate: boolean): number {
  const base = index * 3
  if (!simulate) {
    const raw = points[base + 2] ?? 0.5
    return Number.isFinite(raw) ? clamp(raw, 0.05, 1) : 0.5
  }
  if (index <= 0) return 0.55
  const distance = Math.hypot(
    points[base] - points[base - 3],
    points[base + 1] - points[base - 2],
  )
  return clamp(0.88 - Math.min(1, distance / 26) * 0.58, 0.3, 0.88)
}

/** 取第 `index` 个点的 [x, y, pressure]（perfect-freehand 输入格式）。 */
function strokeInputPoint(
  points: readonly number[],
  index: number,
  simulate: boolean,
): [number, number, number] {
  const base = index * 3
  return [points[base], points[base + 1], resolvePressure(points, index, simulate)]
}

/** 笔宽随压力变化（马克笔 / 彩虹笔 / 橡皮）：0.55×~1.0× 笔粗。 */
function pressureWidth(size: number, pressure: number): number {
  return size * (0.55 + 0.45 * pressure)
}

/* ========================================================================== */
/* 蜡笔噪声 Pattern（模块级缓存：只生成一次）                                  */
/* ========================================================================== */

const noiseCanvasCache = new Map<string, HTMLCanvasElement>()

/**
 * 取指定颜色的 64×64 颗粒噪声贴图（首次生成后缓存，永不每帧重算）。
 * 做法：先铺纯色，再按像素做亮度扰动（0.84~1.04，少量深颗粒），alpha 恒 255
 * ⇒ 相邻蜡笔段以 Pattern 填充时完全对齐，不会因叠加重叠发灰。
 */
function getNoiseCanvas(color: string): HTMLCanvasElement {
  const cached = noiseCanvasCache.get(color)
  if (cached) return cached
  const canvas = document.createElement('canvas')
  canvas.width = NOISE_TILE
  canvas.height = NOISE_TILE
  const context = canvas.getContext('2d')
  if (!context) return canvas
  context.fillStyle = color
  context.fillRect(0, 0, NOISE_TILE, NOISE_TILE)
  const image = context.getImageData(0, 0, NOISE_TILE, NOISE_TILE)
  const data = image.data
  const random = createRandom(strokeSeed(color))
  for (let offset = 0; offset < data.length; offset += 4) {
    const roll = random()
    let factor = 0.84 + random() * 0.2
    if (roll < 0.09) factor *= 0.72 // 深颗粒
    else if (roll > 0.96) factor = 1.04 // 亮闪点
    data[offset] = Math.min(255, Math.round(data[offset] * factor))
    data[offset + 1] = Math.min(255, Math.round(data[offset + 1] * factor))
    data[offset + 2] = Math.min(255, Math.round(data[offset + 2] * factor))
  }
  context.putImageData(image, 0, 0)
  if (noiseCanvasCache.size >= NOISE_CACHE_LIMIT) noiseCanvasCache.clear()
  noiseCanvasCache.set(color, canvas)
  return canvas
}

/** 为指定 context 建一次 Pattern（每笔一次，不是每帧）。 */
function createCrayonPaint(context: CanvasRenderingContext2D, color: string): CanvasPattern | string {
  const pattern = context.createPattern(getNoiseCanvas(color), 'repeat')
  return pattern ?? color
}

/* ========================================================================== */
/* 星尘笔                                                                     */
/* ========================================================================== */

/**
 * 画一颗小星星：`points` = 4 / 5 角，内外半径比 0.42。
 * 角度以 `rotation` 起算，4 角星旋转 45° 时呈「十字闪光」。
 */
function drawStar(
  context: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  rotation: number,
  points: number,
): void {
  const inner = radius * 0.42
  context.beginPath()
  for (let i = 0; i < points * 2; i += 1) {
    const r = i % 2 === 0 ? radius : inner
    const angle = rotation + (Math.PI / points) * i
    const x = cx + Math.cos(angle) * r
    const y = cy + Math.sin(angle) * r
    if (i === 0) context.moveTo(x, y)
    else context.lineTo(x, y)
  }
  context.closePath()
  context.fill()
}

/* ========================================================================== */
/* 渲染器                                                                     */
/* ========================================================================== */

/**
 * 创建一笔的增量渲染器。
 *
 * @param context 目标 2D 上下文（已按 DPR 设好 transform，坐标系 = CSS px）
 * @param style   笔刷参数
 */
export function createStrokePainter(
  context: CanvasRenderingContext2D,
  style: BrushStyle,
): StrokePainter {
  const kind = style.kind
  const size = kind === 'eraser' ? style.size * ERASER_WIDTH_FACTOR : style.size
  const random = createRandom(style.seed ?? 0.5)
  const crayonPaint = kind === 'crayon' ? createCrayonPaint(context, style.color) : null

  /** 已绘制到的点索引（下一个待画段 = drawn）。 */
  let drawn = 0
  /** 累计里程：彩虹色相 / 星尘间距都靠它。 */
  let travel = 0
  /** 星尘：下一颗星星出现的里程。 */
  let nextStarAt = SPARKLE_MIN_GAP + random() * (SPARKLE_MAX_GAP - SPARKLE_MIN_GAP)

  const fillStyleFor = (): string | CanvasPattern =>
    kind === 'crayon' ? (crayonPaint ?? style.color) : style.color

  /** 单点落笔（第一个采样点）。 */
  const drawDot = (points: readonly number[], index: number): void => {
    const base = index * 3
    const x = points[base]
    const y = points[base + 1]
    const pressure = resolvePressure(points, index, style.simulatePressure)
    context.save()
    if (kind === 'eraser') {
      context.globalCompositeOperation = 'destination-out'
      context.fillStyle = '#000000'
      context.beginPath()
      context.arc(x, y, pressureWidth(size, pressure) / 2, 0, Math.PI * 2)
      context.fill()
    } else if (kind === 'sparkle') {
      context.fillStyle = style.color
      const radius = size * (0.3 + random() * 0.2)
      drawStar(context, x, y, radius, random() * Math.PI * 2, random() < 0.5 ? 4 : 5)
    } else if (kind === 'crayon') {
      const outline = getStroke([strokeInputPoint(points, index, style.simulatePressure)], {
        size,
        thinning: 0.55,
        smoothing: 0.5,
        streamline: 0.45,
        simulatePressure: false,
        start: { cap: true, taper: 0 },
        end: { cap: true, taper: 0 },
      })
      if (outline.length >= 3) {
        context.fillStyle = fillStyleFor()
        context.beginPath()
        const first = outline[0]
        context.moveTo(first[0], first[1])
        for (let i = 1; i < outline.length; i += 1) {
          const point = outline[i]
          context.lineTo(point[0], point[1])
        }
        context.closePath()
        context.fill()
      }
    } else {
      // marker / rainbow：圆头点
      context.fillStyle =
        kind === 'rainbow' ? `hsl(${(travel * 0.5) % 360}, 90%, 55%)` : style.color
      context.beginPath()
      context.arc(x, y, pressureWidth(size, pressure) / 2, 0, Math.PI * 2)
      context.fill()
    }
    context.restore()
  }

  /** 画第 index 个点与第 index-1 个点之间的线段。 */
  const drawSegment = (points: readonly number[], index: number): void => {
    const currentBase = index * 3
    const previousBase = currentBase - 3
    const x0 = points[previousBase]
    const y0 = points[previousBase + 1]
    const x1 = points[currentBase]
    const y1 = points[currentBase + 1]
    const dx = x1 - x0
    const dy = y1 - y0
    const segmentLength = Math.hypot(dx, dy)
    const pressure = resolvePressure(points, index, style.simulatePressure)

    context.save()
    if (kind === 'eraser') {
      context.globalCompositeOperation = 'destination-out'
      context.strokeStyle = '#000000'
      context.lineCap = 'round'
      context.lineJoin = 'round'
      context.lineWidth = pressureWidth(size, pressure)
      if (segmentLength < 0.05) {
        context.beginPath()
        context.arc(x1, y1, context.lineWidth / 2, 0, Math.PI * 2)
        context.fillStyle = '#000000'
        context.fill()
      } else {
        context.beginPath()
        context.moveTo(x0, y0)
        context.lineTo(x1, y1)
        context.stroke()
      }
      context.restore()
      return
    }

    if (kind === 'crayon') {
      // 2~3 点小窗口 → 压感多边形 → 颗粒 Pattern 填充（相邻段 Pattern 对齐，无缝）
      const from = Math.max(0, index - 2)
      const input: Array<[number, number, number]> = []
      for (let i = from; i <= index; i += 1) {
        input.push(strokeInputPoint(points, i, style.simulatePressure))
      }
      const outline = getStroke(input, {
        size,
        thinning: 0.55,
        smoothing: 0.5,
        streamline: 0.45,
        simulatePressure: false,
        start: { cap: true, taper: 0 },
        end: { cap: true, taper: 0 },
      })
      if (outline.length >= 3) {
        const first = outline[0]
        context.beginPath()
        context.moveTo(first[0], first[1])
        for (let i = 1; i < outline.length; i += 1) {
          const point = outline[i]
          context.lineTo(point[0], point[1])
        }
        context.closePath()
        context.fillStyle = fillStyleFor()
        context.fill()
      }
      context.restore()
      return
    }

    if (kind === 'sparkle') {
      // 沿里程每 18~26px 落一颗星（星星位置由种子随机决定）
      const previousTravel = travel
      travel += segmentLength
      while (nextStarAt <= travel && segmentLength > 0.0001) {
        const ratio = (nextStarAt - previousTravel) / segmentLength
        const starX = x0 + dx * ratio
        const starY = y0 + dy * ratio
        // 垂直于笔迹方向的随机偏移（±size*0.3），避免星星排成一条死板直线
        const normalX = -dy / segmentLength
        const normalY = dx / segmentLength
        const jitter = (random() - 0.5) * size * 0.6
        const along = (random() - 0.5) * 4
        const radius = size * (0.3 + random() * 0.2)
        context.fillStyle = style.color
        drawStar(
          context,
          starX + normalX * jitter + (dx / segmentLength) * along,
          starY + normalY * jitter + (dy / segmentLength) * along,
          radius,
          random() * Math.PI * 2,
          random() < 0.5 ? 4 : 5,
        )
        nextStarAt += SPARKLE_MIN_GAP + random() * (SPARKLE_MAX_GAP - SPARKLE_MIN_GAP)
      }
      context.restore()
      return
    }

    if (kind === 'rainbow') {
      const hue = (travel * 0.5) % 360
      travel += segmentLength
      context.strokeStyle = `hsl(${hue}, 90%, 55%)`
      context.lineCap = 'round'
      context.lineJoin = 'round'
      context.lineWidth = pressureWidth(size, pressure)
      context.beginPath()
      if (segmentLength < 0.05) {
        context.arc(x1, y1, context.lineWidth / 2, 0, Math.PI * 2)
        context.fillStyle = context.strokeStyle
        context.fill()
      } else {
        context.moveTo(x0, y0)
        context.lineTo(x1, y1)
        context.stroke()
      }
      context.restore()
      return
    }

    // marker：不透明圆头线段（抬笔时整层 × 0.45 压进 Layer1）
    context.strokeStyle = style.color
    context.lineCap = 'round'
    context.lineJoin = 'round'
    context.lineWidth = pressureWidth(size, pressure)
    context.beginPath()
    if (segmentLength < 0.05) {
      context.arc(x1, y1, context.lineWidth / 2, 0, Math.PI * 2)
      context.fillStyle = style.color
      context.fill()
    } else {
      context.moveTo(x0, y0)
      context.lineTo(x1, y1)
      context.stroke()
    }
    context.restore()
  }

  const append = (points: readonly number[]): void => {
    const count = pointCount(points)
    if (count <= drawn) return
    if (drawn === 0) {
      drawDot(points, 0)
      drawn = 1
    }
    for (let index = Math.max(1, drawn); index < count; index += 1) {
      drawSegment(points, index)
      drawn = index + 1
    }
  }

  return {
    append,
    finish(points: readonly number[]): void {
      append(points)
    },
  }
}
