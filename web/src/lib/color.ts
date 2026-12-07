/**
 * web/src/lib/color.ts —— 画作主色调提取（v2 · 文档 §4.2「主色调自动提取与拉烟联动」）
 *
 * 边界：只碰 DOM 内建（HTMLCanvasElement / ImageData），不 import React、不 fetch、
 * 不读写存储；纯函数、无共享可变模块状态，可脱离 UI 单测（Node 24 直接跑 TS 自检）。
 *
 * 算法（一遍扫描，桶统计用 TypedArray）：
 *   1. 取像素源：canvas → getImageData（长边 > maxEdge 时先降采样）；ImageData 直接读，
 *      超过 maxEdge 时按步长抽样，保证单次统计的像素量有上限。
 *   2. 跳过 alpha ≤ 阈值（默认 16）的透明 / 羽化边缘像素。
 *   3. 过滤灰 / 白 / 黑：RGB 极差 < minChroma(24) 或 HSL 饱和度 < 0.18，亮度 L 落在
 *      [0.12, 0.92] 之外的一律不计（避免白纸底、黑描边把主色拉灰）。
 *   4. 按色相分 24 桶（每桶 15°）统计像素数，取众数桶；桶内以 alpha 作权重对 RGB
 *      加权平均（半透明边缘权重低，主体色更纯）。
 *   5. 输出小写 `#RRGGBB`；空图 / 全灰白黑 / 无 canvas 能力时回退 #38bdf8。
 *
 * 性能：512×512 = 262144 像素只做一遍 for 循环，颜色字符串只在最后拼一次，
 * 无逐像素字符串 / 数组分配。
 */

/* ========================================================================== */
/* 常量                                                                       */
/* ========================================================================== */

/** 提取失败时的兜底拉烟色（= day 主题拉烟色，与 LaunchFlow TRAIL_COLORS.day 一致）。 */
export const CONTRAIL_FALLBACK_COLOR = '#38bdf8'

/** 合法 `#RRGGBB`（大小写均可）。 */
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/

/* ========================================================================== */
/* 类型                                                                       */
/* ========================================================================== */

export interface DominantColorOptions {
  /** 判定「有墨水」的 alpha 阈值：alpha > 该值才参与统计（默认 16） */
  alphaThreshold?: number
  /** 色相桶数量（默认 24 → 每桶 15°；允许 6..60） */
  hueBuckets?: number
  /** HSL 饱和度下限（默认 0.18；低于视为灰） */
  minSaturation?: number
  /** RGB 通道极差下限（默认 24；与饱和度双保险过滤近灰像素） */
  minChroma?: number
  /** HSL 亮度下限（默认 0.12；低于视为黑） */
  minLightness?: number
  /** HSL 亮度上限（默认 0.92；高于视为白） */
  maxLightness?: number
  /** 长边上限（默认 512；超出时先降采样/抽样，保证一遍扫描成本可控） */
  maxEdge?: number
}

export interface DominantColorResult {
  /** 合法小写 `#RRGGBB`；未提取到主色时 = CONTRAIL_FALLBACK_COLOR */
  color: string
  /** 是否走了回退色（空图 / 全灰白黑 / 读不到像素） */
  fallback: boolean
  /** 参与扫描且 alpha 达标的像素数（超过 maxEdge 时为抽样值） */
  opaquePixels: number
  /** 通过饱和度 / 亮度过滤的彩色像素数 */
  coloredPixels: number
  /** 众数色相桶下标（0..hueBuckets-1）；未命中 = -1 */
  bucket: number
}

/** 归一化后的像素源（canvas / ImageData 统一成这三个字段）。 */
interface PixelSource {
  width: number
  height: number
  data: Uint8ClampedArray
}

/* ========================================================================== */
/* 小工具                                                                     */
/* ========================================================================== */

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)))
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value))
}

/** 是否合法 `#RRGGBB`（供 UI 侧校验调色板用）。 */
export function isValidHexColor(value: string): boolean {
  return typeof value === 'string' && HEX_COLOR_RE.test(value)
}

/** RGB 0..255 → 小写 `#RRGGBB`（越界自动钳制）。 */
export function rgbToHex(r: number, g: number, b: number): string {
  const packed =
    (clampInt(r, 0, 255) << 16) | (clampInt(g, 0, 255) << 8) | clampInt(b, 0, 255)
  return `#${packed.toString(16).padStart(6, '0')}`
}

/* ========================================================================== */
/* 像素源读取                                                                 */
/* ========================================================================== */

/** canvas → getImageData（长边 > maxEdge 先平滑降采样；读不到像素返回 null）。 */
function readCanvasPixels(canvas: HTMLCanvasElement, maxEdge: number): PixelSource | null {
  const width = Math.max(0, Math.round(canvas.width))
  const height = Math.max(0, Math.round(canvas.height))
  if (width < 1 || height < 1) return null

  const scale = Math.min(1, maxEdge / Math.max(width, height))
  const outW = Math.max(1, Math.round(width * scale))
  const outH = Math.max(1, Math.round(height * scale))
  let target = canvas
  if (outW !== width || outH !== height) {
    if (typeof document === 'undefined') return null
    target = document.createElement('canvas')
    target.width = outW
    target.height = outH
  }

  const ctx = target.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  if (target !== canvas) {
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(canvas, 0, 0, width, height, 0, 0, outW, outH)
  }
  try {
    const imageData = ctx.getImageData(0, 0, outW, outH)
    return { width: outW, height: outH, data: imageData.data }
  } catch {
    // 跨域污染画布等异常：交给调用方回退
    return null
  }
}

/** 统一像素源：ImageData 直接读；canvas 走 readCanvasPixels；都不是 → null。 */
function readPixels(input: HTMLCanvasElement | ImageData, maxEdge: number): PixelSource | null {
  const maybeImageData = input as Partial<ImageData>
  if (
    maybeImageData !== null &&
    typeof maybeImageData === 'object' &&
    maybeImageData.data instanceof Uint8ClampedArray &&
    typeof maybeImageData.width === 'number' &&
    typeof maybeImageData.height === 'number'
  ) {
    const width = Math.max(0, Math.floor(maybeImageData.width))
    const height = Math.max(0, Math.floor(maybeImageData.height))
    if (width < 1 || height < 1) return null
    return { width, height, data: maybeImageData.data }
  }

  const maybeCanvas = input as HTMLCanvasElement
  if (maybeCanvas !== null && typeof maybeCanvas === 'object') {
    if (typeof maybeCanvas.getContext !== 'function') return null
    return readCanvasPixels(maybeCanvas, maxEdge)
  }
  return null
}

/* ========================================================================== */
/* 主色统计                                                                   */
/* ========================================================================== */

function fallbackResult(opaquePixels = 0, coloredPixels = 0): DominantColorResult {
  return {
    color: CONTRAIL_FALLBACK_COLOR,
    fallback: true,
    opaquePixels,
    coloredPixels,
    bucket: -1,
  }
}

/**
 * 提取主色调并返回诊断信息（`extractDominantColor` 的带统计版本；自检脚本用它验证过滤逻辑）。
 *
 * 输入为 canvas 或 ImageData；任何异常情况（空图 / 全透明 / 全灰白黑 / 读不到像素）
 * 都返回 `fallback: true` + 兜底色，**不抛错**。
 */
export function analyzeDominantColor(
  input: HTMLCanvasElement | ImageData,
  opts: DominantColorOptions = {},
): DominantColorResult {
  let minLightness = clampUnit(finiteOr(opts.minLightness, 0.12))
  let maxLightness = clampUnit(finiteOr(opts.maxLightness, 0.92))
  if (minLightness > maxLightness) {
    const swap = minLightness
    minLightness = maxLightness
    maxLightness = swap
  }
  const alphaThreshold = clampInt(finiteOr(opts.alphaThreshold, 16), 0, 255)
  const hueBuckets = clampInt(finiteOr(opts.hueBuckets, 24), 6, 60)
  const minSaturation = clampUnit(finiteOr(opts.minSaturation, 0.18))
  const minChroma = clampInt(finiteOr(opts.minChroma, 24), 0, 255)
  const maxEdge = clampInt(finiteOr(opts.maxEdge, 512), 16, 4096)

  const pixels = readPixels(input, maxEdge)
  if (pixels === null) return fallbackResult()

  const { width, height, data } = pixels
  const totalPixels = width * height
  if (totalPixels < 1 || data.length < 4) return fallbackResult()

  // 单次统计的像素量上限：输入大于 maxEdge 时按步长抽样（仍是一遍扫描）
  const stride = Math.max(1, Math.ceil(Math.max(width, height) / maxEdge))
  const maxByteOffset = data.length - 3

  const buckets = new Uint32Array(hueBuckets)
  const weights = new Float64Array(hueBuckets)
  const sumR = new Float64Array(hueBuckets)
  const sumG = new Float64Array(hueBuckets)
  const sumB = new Float64Array(hueBuckets)
  /** 色相 → 桶下标的乘数（避免逐像素除法）。 */
  const hueScale = hueBuckets / 360

  let opaquePixels = 0
  let coloredPixels = 0

  for (let y = 0; y < height; y += stride) {
    const rowOffset = y * width
    for (let x = 0; x < width; x += stride) {
      const i = (rowOffset + x) * 4
      if (i >= maxByteOffset) continue
      const alpha = data[i + 3]
      if (alpha <= alphaThreshold) continue
      opaquePixels += 1

      const r = data[i]
      const g = data[i + 1]
      const b = data[i + 2]

      // RGB 极差（chroma）与 HSL 亮度 / 饱和度：先做最便宜的极差过滤
      const maxC = r > g ? (r > b ? r : b) : g > b ? g : b
      const minC = r < g ? (r < b ? r : b) : g < b ? g : b
      const chroma = maxC - minC
      if (chroma < minChroma) continue
      const lightness = (maxC + minC) / 510
      if (lightness < minLightness || lightness > maxLightness) continue
      const denom = 255 - Math.abs(maxC + minC - 255)
      const saturation = denom > 0 ? chroma / denom : 0
      if (saturation < minSaturation) continue

      // 色相 0..360
      let hue: number
      if (maxC === r) hue = ((g - b) / chroma) * 60
      else if (maxC === g) hue = ((b - r) / chroma) * 60 + 120
      else hue = ((r - g) / chroma) * 60 + 240
      if (hue < 0) hue += 360

      let bucket = Math.floor(hue * hueScale)
      if (bucket >= hueBuckets) bucket = hueBuckets - 1

      // alpha 加权：羽化边缘（半透明）对均色影响更小
      const weight = alpha
      buckets[bucket] += 1
      weights[bucket] += weight
      sumR[bucket] += r * weight
      sumG[bucket] += g * weight
      sumB[bucket] += b * weight
      coloredPixels += 1
    }
  }

  // 众数桶（并列取下标小的桶，保证确定性）
  let bestBucket = -1
  let bestCount = 0
  for (let bucket = 0; bucket < hueBuckets; bucket += 1) {
    if (buckets[bucket] > bestCount) {
      bestCount = buckets[bucket]
      bestBucket = bucket
    }
  }

  if (bestBucket < 0 || bestCount === 0) {
    return fallbackResult(opaquePixels, coloredPixels)
  }

  const weight = weights[bestBucket]
  if (weight <= 0) return fallbackResult(opaquePixels, coloredPixels)

  const color = rgbToHex(
    sumR[bestBucket] / weight,
    sumG[bestBucket] / weight,
    sumB[bestBucket] / weight,
  )
  return { color, fallback: false, opaquePixels, coloredPixels, bucket: bestBucket }
}

/**
 * 从画作（已导出 / 已裁剪的透明 PNG canvas，长边通常 ≤512）提取拉烟主色。
 *
 * @param canvas 画布或已读出的 ImageData
 * @returns 合法小写 `#RRGGBB`；全透明 / 全灰白黑 / 读不到像素时回退 `#38bdf8`
 */
export function extractDominantColor(
  canvas: HTMLCanvasElement | ImageData,
  opts: DominantColorOptions = {},
): string {
  return analyzeDominantColor(canvas, opts).color
}

export default extractDominantColor
