/**
 * web/src/lib/image.ts —— 画室图像纯函数库（T08 · CONTRACT §B.10 逐字签名）
 *
 * 边界：只碰 DOM 内建（canvas / ImageData / Blob / ImageBitmap / File），
 * 不 fetch、不写 IndexedDB、不 import React。所有函数无共享可变模块状态。
 *
 * 算法来源（逐字对齐）：
 * - `floodCutout`：CONTRACT §B.10 算法 6 步 + MVP `sketch_flight_mvp.html` 的
 *   `renderImportedPhotoWithCutout@1517` / `isPaperPixel@1538`。
 * - `trimTransparent` / `downscaleToMax`：MVP `extractTrimmedPlaneCanvas@1585`
 *   （alpha > 18、pad 12、长边 512、不放大）。
 */

/* ========================================================================== */
/* 常量（UI / 校准 / 上传共用；值取自 CONTRACT §B.10 / SPEC BR-03 / A5）        */
/* ========================================================================== */

/** 裁边时判定「有墨水」的 alpha 阈值（MVP 值 18）。 */
export const TRIM_ALPHA_THRESHOLD = 18
/** 裁边四周保留的透明 padding（MVP 值 12px）。 */
export const TRIM_PAD = 12
/** 精灵长边上限（SPEC FR-20 / BR-03）。 */
export const SPRITE_MAX_EDGE = 512
/** 超过硬上限时二次降采样的长边。 */
export const SPRITE_RETRY_EDGE = 384
/** 精灵软目标（80KB）。 */
export const SPRITE_TARGET_BYTES = 80 * 1024
/** 精灵硬上限（128KB，A5）。 */
export const SPRITE_HARD_MAX_BYTES = 128 * 1024
/** 去底强度下限 / 上限 / 默认值（SPEC FR-14）。 */
export const CUTOUT_THRESHOLD_MIN = 15
export const CUTOUT_THRESHOLD_MAX = 95
export const CUTOUT_THRESHOLD_DEFAULT = 42
/** 照片导入落库的长边上限（ORIGINAL ≤ 2048，B.10 `loadImageFile`）。 */
export const PHOTO_MAX_EDGE = 2048
/** 白纸去底实时预览的工作分辨率（FR-14：1024px 内预览，单次重算 ≤300ms）。 */
export const PHOTO_PREVIEW_MAX_EDGE = 1024
/** 白纸去底「完成」时使用的高清分析分辨率（≤1400 再 BFS）。 */
export const PHOTO_CUTOUT_MAX_EDGE = 1400
/** 去底守卫：透明占比 <5%（没抠到背景）或 >95%（把主体也抠了）视为失败。 */
export const CUTOUT_FALLBACK_LOW = 0.05
export const CUTOUT_FALLBACK_HIGH = 0.95

/* ========================================================================== */
/* 契约类型                                                                   */
/* ========================================================================== */

export interface BBox {
  x: number
  y: number
  width: number
  height: number
}

export interface TrimResult {
  canvas: HTMLCanvasElement
  bbox: BBox
}

export interface SpriteBuildResult {
  blob: Blob
  canvas: HTMLCanvasElement
  width: number
  height: number
  bytes: number
  /** bytes ≤ targetBytes（默认 80KB）。 */
  soft_ok: boolean
}

export interface CutoutBackground {
  r: number
  g: number
  b: number
}

/** `floodCutout` 的带诊断版本（契约 §B.10 允许的 result 结构扩展）。 */
export interface CutoutResult {
  imageData: ImageData
  /** true = 守卫触发，返回的是原图（没抠到 / 抠过头）。 */
  fallback: boolean
  /** BFS 后透明像素占比 0..1。 */
  transparentRatio: number
  /** 边缘采样得到的中位背景色。 */
  background: CutoutBackground
}

export interface CutoutCanvasResult {
  canvas: HTMLCanvasElement
  fallback: boolean
  transparentRatio: number
}

/* ========================================================================== */
/* 内部工具                                                                   */
/* ========================================================================== */

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width))
  canvas.height = Math.max(1, Math.round(height))
  return canvas
}

function get2d(
  canvas: HTMLCanvasElement,
  settings?: CanvasRenderingContext2DSettings,
): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d', settings)
  if (!ctx) throw new Error('CANVAS_2D_UNAVAILABLE')
  return ctx
}

function sourceSize(src: HTMLCanvasElement | HTMLImageElement): { width: number; height: number } {
  if (src instanceof HTMLCanvasElement) {
    return { width: src.width, height: src.height }
  }
  const width = src.naturalWidth || src.width
  const height = src.naturalHeight || src.height
  return { width, height }
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

/** 把任意阈值收拢到 [15,95]；非有限值回落到默认 42。 */
export function clampCutoutThreshold(threshold: number): number {
  if (!Number.isFinite(threshold)) return CUTOUT_THRESHOLD_DEFAULT
  const rounded = Math.round(threshold)
  return Math.min(CUTOUT_THRESHOLD_MAX, Math.max(CUTOUT_THRESHOLD_MIN, rounded))
}

/* ========================================================================== */
/* B.10.1 裁透明边                                                            */
/* ========================================================================== */

/**
 * 扫描 Alpha，裁掉透明边并留 pad（默认 12px），返回新 canvas 与墨水包围盒。
 * 全透明 → 抛 Error('EMPTY_CANVAS')。
 *
 * bbox 是「墨水像素」的包围盒（不含 pad，坐标为源图设备像素）；
 * 返回的 canvas 尺寸 = bbox + 两侧 pad（并钳制在源图内）。
 */
export function trimTransparent(
  src: HTMLCanvasElement | HTMLImageElement,
  opts: { alphaThreshold?: number; pad?: number } = {},
): TrimResult {
  const alphaThreshold = opts.alphaThreshold ?? TRIM_ALPHA_THRESHOLD
  const pad = Math.max(0, Math.round(opts.pad ?? TRIM_PAD))
  const { width: w, height: h } = sourceSize(src)
  if (w < 1 || h < 1) throw new Error('EMPTY_CANVAS')

  const full = createCanvas(w, h)
  const fullCtx = get2d(full, { willReadFrequently: true })
  fullCtx.imageSmoothingEnabled = false
  fullCtx.drawImage(src, 0, 0)
  const data = fullCtx.getImageData(0, 0, w, h).data

  let minX = w
  let minY = h
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < h; y += 1) {
    const row = y * w
    for (let x = 0; x < w; x += 1) {
      if (data[(row + x) * 4 + 3] > alphaThreshold) {
        if (x < minX) minX = x
        if (y < minY) minY = y
        if (x > maxX) maxX = x
        if (y > maxY) maxY = y
      }
    }
  }
  if (maxX < minX || maxY < minY) throw new Error('EMPTY_CANVAS')

  const bbox: BBox = { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }
  const cropX = Math.max(0, minX - pad)
  const cropY = Math.max(0, minY - pad)
  const cropW = Math.min(w, maxX + pad + 1) - cropX
  const cropH = Math.min(h, maxY + pad + 1) - cropY

  const out = createCanvas(cropW, cropH)
  get2d(out).drawImage(full, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH)
  return { canvas: out, bbox }
}

/* ========================================================================== */
/* B.10.2 等比缩放（不放大）                                                  */
/* ========================================================================== */

/** 等比缩到长边 ≤ maxEdge（默认 512）；不放大（scale ≤ 1）。总是返回新 canvas。 */
export function downscaleToMax(canvas: HTMLCanvasElement, maxEdge: number = SPRITE_MAX_EDGE): HTMLCanvasElement {
  const w = Math.max(1, canvas.width)
  const h = Math.max(1, canvas.height)
  const edge = Math.max(1, maxEdge)
  const scale = Math.min(edge / w, edge / h, 1)
  const outW = Math.max(1, Math.round(w * scale))
  const outH = Math.max(1, Math.round(h * scale))
  const out = createCanvas(outW, outH)
  const ctx = get2d(out)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(canvas, 0, 0, w, h, 0, 0, outW, outH)
  return out
}

/* ========================================================================== */
/* B.10.3 PNG 导出 / 字节数                                                   */
/* ========================================================================== */

/** canvas → PNG Blob（toBlob 回调 Promise 化；失败 reject）。 */
export function exportPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    if (typeof canvas.toBlob !== 'function') {
      reject(new Error('PNG_ENCODE_UNSUPPORTED'))
      return
    }
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('PNG_ENCODE_FAILED'))
    }, 'image/png')
  })
}

/** 契约别名（二选一实现）。 */
export const encodePng: typeof exportPng = exportPng

/** Blob 字节数（同步）。 */
export function measureBytes(blob: Blob): number {
  return blob.size
}

/* ========================================================================== */
/* B.10.4 发射前精灵生产：裁边 → 512 → PNG → 超硬上限再降采样                  */
/* ========================================================================== */

/**
 * 发射前精灵生产：裁剪 → 缩 512 → PNG → 若 >target 自动降采样一次 → 返回元数据。
 * - soft_ok = bytes ≤ targetBytes(80KB)
 * - bytes > hardMaxBytes(128KB) 时再降采样到 384px；仍超限抛 Error('SPRITE_TOO_LARGE')
 * - 长边为 0 / 全透明 → 抛 Error('EMPTY_CANVAS')（由调用方转中文 toast）
 */
export function buildSprite(
  canvas: HTMLCanvasElement,
  opts: { maxEdge?: number; targetBytes?: number; hardMaxBytes?: number } = {},
): Promise<SpriteBuildResult> {
  const maxEdge = opts.maxEdge ?? SPRITE_MAX_EDGE
  const targetBytes = opts.targetBytes ?? SPRITE_TARGET_BYTES
  const hardMaxBytes = opts.hardMaxBytes ?? SPRITE_HARD_MAX_BYTES

  const trimmed = trimTransparent(canvas)
  return (async () => {
    let spriteCanvas = downscaleToMax(trimmed.canvas, maxEdge)
    let blob = await exportPng(spriteCanvas)
    if (measureBytes(blob) > hardMaxBytes) {
      spriteCanvas = downscaleToMax(trimmed.canvas, SPRITE_RETRY_EDGE)
      blob = await exportPng(spriteCanvas)
      if (measureBytes(blob) > hardMaxBytes) throw new Error('SPRITE_TOO_LARGE')
    }
    const bytes = measureBytes(blob)
    return {
      blob,
      canvas: spriteCanvas,
      width: spriteCanvas.width,
      height: spriteCanvas.height,
      bytes,
      soft_ok: bytes <= targetBytes,
    }
  })()
}

/* ========================================================================== */
/* B.10.5 白纸去底（BFS 泛洪，逐字算法）                                      */
/* ========================================================================== */

/** 透明像素占比（0..1）。 */
export function transparentRatio(imageData: ImageData): number {
  const total = imageData.width * imageData.height
  if (total <= 0) return 1
  const data = imageData.data
  let transparent = 0
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] === 0) transparent += 1
  }
  return transparent / total
}

/**
 * 守卫判定：透明占比 <5%（没抠到背景）或 >95%（把主体也抠了）→ true。
 * 与 `floodCutout` 的 fallback 守卫同源，供调用方对任意 ImageData 复核。
 */
export function isCutoutSuspicious(imageData: ImageData): boolean {
  const ratio = transparentRatio(imageData)
  return ratio < CUTOUT_FALLBACK_LOW || ratio > CUTOUT_FALLBACK_HIGH
}

/**
 * 边缘采样背景色（算法第 1 步）：
 * 四边向内 8px 条带、每边等距 8 个采样点，每点取 3×3 均值；再加四角 24×24 区域。
 * 取 RGB 中位数；剔除与中位数距离 > 60 的离群点后重算一次。
 */
function sampleBackgroundColor(imageData: ImageData): CutoutBackground {
  const { width: w, height: h, data } = imageData
  const samples: CutoutBackground[] = []

  const pushMean3x3 = (cx: number, cy: number): void => {
    let r = 0
    let g = 0
    let b = 0
    let n = 0
    for (let dy = -1; dy <= 1; dy += 1) {
      const y = Math.min(h - 1, Math.max(0, cy + dy))
      for (let dx = -1; dx <= 1; dx += 1) {
        const x = Math.min(w - 1, Math.max(0, cx + dx))
        const i = (y * w + x) * 4
        r += data[i]
        g += data[i + 1]
        b += data[i + 2]
        n += 1
      }
    }
    if (n > 0) samples.push({ r: r / n, g: g / n, b: b / n })
  }

  // 四边条带：向内 8px 深度中点
  const depth = Math.min(4, Math.max(0, Math.min(w, h) - 1))
  for (let i = 0; i < 8; i += 1) {
    const t = (i + 0.5) / 8
    const x = Math.min(w - 1, Math.max(0, Math.round(t * (w - 1))))
    const y = Math.min(h - 1, Math.max(0, Math.round(t * (h - 1))))
    pushMean3x3(x, depth)
    pushMean3x3(x, h - 1 - depth)
    pushMean3x3(depth, y)
    pushMean3x3(w - 1 - depth, y)
  }

  // 四角 24×24 区域
  const rect = 24
  const corners: ReadonlyArray<readonly [number, number]> = [
    [0, 0],
    [w - rect, 0],
    [0, h - rect],
    [w - rect, h - rect],
  ]
  for (const [ox, oy] of corners) {
    const x0 = Math.min(w - 1, Math.max(0, ox))
    const y0 = Math.min(h - 1, Math.max(0, oy))
    const x1 = Math.min(w, x0 + rect)
    const y1 = Math.min(h, y0 + rect)
    let r = 0
    let g = 0
    let b = 0
    let n = 0
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const i = (y * w + x) * 4
        r += data[i]
        g += data[i + 1]
        b += data[i + 2]
        n += 1
      }
    }
    if (n > 0) samples.push({ r: r / n, g: g / n, b: b / n })
  }

  if (samples.length === 0) return { r: 255, g: 255, b: 255 }

  const medianColor = (list: readonly CutoutBackground[]): CutoutBackground => ({
    r: median(list.map((s) => s.r)),
    g: median(list.map((s) => s.g)),
    b: median(list.map((s) => s.b)),
  })
  let bg = medianColor(samples)
  const kept = samples.filter(
    (s) => Math.hypot(s.r - bg.r, s.g - bg.g, s.b - bg.b) <= 60,
  )
  // 离群点剔除后仍需保留足够样本，否则沿用第一次中位数
  if (kept.length >= Math.max(4, samples.length >> 2)) bg = medianColor(kept)
  return bg
}

/**
 * 白纸去底（BFS 泛洪）。返回新 ImageData，不修改入参。threshold ∈ [15,95]。
 *
 * 逐字实现 CONTRACT §B.10 六步：
 * 1. 边缘采样中位背景色（诊断用，同时供 `background` 返回）。
 * 2. isPaper：luma > 255-1.45t 且 sat < 0.95t；alpha=0 直接视为 paper。
 * 3. 种子 = 四条边上所有 isPaper 像素（4-连通 BFS，确定性）。
 * 4. 出队 paper 像素 alpha=0，四邻域未访问入队。
 * 5. 羽化：alpha 3×3 均值模糊一次 → 向内侵蚀 1px（alpha>0 且 4 邻域 alpha=0 → ×0.5）。
 * 6. 守卫：透明占比 <5% 或 >95% → 返回原 ImageData（fallback=true）。
 */
export function cutoutWithStats(imageData: ImageData, threshold: number = CUTOUT_THRESHOLD_DEFAULT): CutoutResult {
  const t = clampCutoutThreshold(threshold)
  const w = imageData.width
  const h = imageData.height
  const total = w * h
  if (total <= 0) {
    return {
      imageData: new ImageData(1, 1),
      fallback: true,
      transparentRatio: 0,
      background: { r: 255, g: 255, b: 255 },
    }
  }

  const src = imageData.data
  const out = new ImageData(new Uint8ClampedArray(src), w, h)
  const d = out.data
  const background = sampleBackgroundColor(imageData)

  const lumaCut = 255 - 1.45 * t
  const satCut = 0.95 * t

  // 预计算 paper 掩码 + 四邻域常量
  const paper = new Uint8Array(total)
  for (let p = 0; p < total; p += 1) {
    const i = p * 4
    if (src[i + 3] === 0) {
      paper[p] = 1
      continue
    }
    const r = src[i]
    const g = src[i + 1]
    const b = src[i + 2]
    const luma = 0.299 * r + 0.587 * g + 0.114 * b
    const maxC = Math.max(r, g, b)
    const minC = Math.min(r, g, b)
    if (luma > lumaCut && maxC - minC < satCut) paper[p] = 1
  }

  // BFS：visited 在入队时置位，保证每像素最多入队一次（Int32Array 容量 = w*h）
  const visited = new Uint8Array(total)
  let queue = new Int32Array(Math.max(16, Math.min(total, 1 << 22)))
  let head = 0
  let tail = 0
  const enqueue = (p: number): void => {
    if (visited[p]) return
    visited[p] = 1
    if (tail === queue.length) {
      const grown = new Int32Array(Math.max(16, queue.length * 2))
      grown.set(queue)
      queue = grown
    }
    queue[tail] = p
    tail += 1
  }

  for (let x = 0; x < w; x += 1) {
    if (paper[x]) enqueue(x)
    if (paper[(h - 1) * w + x]) enqueue((h - 1) * w + x)
  }
  for (let y = 1; y < h - 1; y += 1) {
    if (paper[y * w]) enqueue(y * w)
    if (paper[y * w + w - 1]) enqueue(y * w + w - 1)
  }

  let transparent = 0
  while (head < tail) {
    const p = queue[head]
    head += 1
    if (!paper[p]) continue
    d[p * 4 + 3] = 0
    const x = p % w
    const y = (p - x) / w
    if (x > 0) enqueue(p - 1)
    if (x < w - 1) enqueue(p + 1)
    if (y > 0) enqueue(p - w)
    if (y < h - 1) enqueue(p + w)
  }
  // 透明占比按 BFS 后的最终 alpha 统计（含入参本来就 alpha=0 的像素）
  for (let p = 0; p < total; p += 1) {
    if (d[p * 4 + 3] === 0) transparent += 1
  }

  const ratio = transparent / total
  if (ratio < CUTOUT_FALLBACK_LOW || ratio > CUTOUT_FALLBACK_HIGH) {
    return {
      imageData: new ImageData(new Uint8ClampedArray(src), w, h),
      fallback: true,
      transparentRatio: ratio,
      background,
    }
  }

  // ---- 羽化 1：alpha 3×3 均值模糊 ----
  const blurred = new Float32Array(total)
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let sum = 0
      let n = 0
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = Math.min(h - 1, Math.max(0, y + dy))
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = Math.min(w - 1, Math.max(0, x + dx))
          sum += d[(ny * w + nx) * 4 + 3]
          n += 1
        }
      }
      blurred[y * w + x] = sum / n
    }
  }

  // ---- 羽化 2：沿 alpha 边界向内侵蚀 1px（边界外按不透明处理，避免主体贴边发灰） ----
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const p = y * w + x
      const a = blurred[p]
      if (a <= 0) continue
      const left = x > 0 ? blurred[p - 1] : 255
      const right = x < w - 1 ? blurred[p + 1] : 255
      const up = y > 0 ? blurred[p - w] : 255
      const down = y < h - 1 ? blurred[p + w] : 255
      if (left === 0 || right === 0 || up === 0 || down === 0) {
        d[p * 4 + 3] = Math.round(a * 0.5)
      } else {
        d[p * 4 + 3] = Math.round(a)
      }
    }
  }

  return { imageData: out, fallback: false, transparentRatio: ratio, background }
}

/** 契约签名：白纸去底（BFS 泛洪）。返回新 ImageData，不修改入参。 */
export function floodCutout(imageData: ImageData, threshold: number): ImageData {
  return cutoutWithStats(imageData, threshold).imageData
}

/**
 * canvas 版去底：内部 getImageData → cutoutWithStats → putImageData。
 * 供画室「实时预览 / 完成去底」复用；输入 canvas 不被修改。
 */
export function cutoutCanvas(
  source: HTMLCanvasElement,
  threshold: number = CUTOUT_THRESHOLD_DEFAULT,
): CutoutCanvasResult {
  const w = Math.max(1, source.width)
  const h = Math.max(1, source.height)
  const canvas = createCanvas(w, h)
  const ctx = get2d(canvas, { willReadFrequently: true })
  ctx.drawImage(source, 0, 0)
  const result = cutoutWithStats(ctx.getImageData(0, 0, w, h), threshold)
  if (!result.fallback) ctx.putImageData(result.imageData, 0, 0)
  return { canvas, fallback: result.fallback, transparentRatio: result.transparentRatio }
}

/* ========================================================================== */
/* B.10.8 去底观感增强（v2 · 文档 模块二：色彩提亮 + 1px 柔边）               */
/* ========================================================================== */

/** 自动提亮参数（默认值 = 文档 模块二：饱和度 +15%、对比度 +10%）。 */
export interface BrightenOptions {
  /** 饱和度增益（0.15 = +15%）。 */
  saturation?: number
  /** 对比度增益（0.10 = +10%）。 */
  contrast?: number
}

/**
 * 自动提亮色彩：只处理**非透明像素**（alpha = 0 原样跳过，避免透明区颜色外溢）。
 *
 * 算法（每像素，顺序 = 先饱和后对比，围绕中灰 128 拉伸）：
 *   luma = 0.299R + 0.587G + 0.114B
 *   C1   = luma + (C - luma) × (1 + saturation)
 *   C2   = (C1 - 128) × (1 + contrast) + 128
 * 纯函数：输入 canvas 不被修改，返回同尺寸新 canvas（alpha 不变）。
 */
export function brightenCutout(
  source: HTMLCanvasElement,
  options: BrightenOptions = {},
): HTMLCanvasElement {
  const w = Math.max(1, source.width)
  const h = Math.max(1, source.height)
  const saturation = Number.isFinite(options.saturation) ? (options.saturation as number) : 0.15
  const contrast = Number.isFinite(options.contrast) ? (options.contrast as number) : 0.1
  const satFactor = 1 + saturation
  const contrastFactor = 1 + contrast

  const out = createCanvas(w, h)
  const outCtx = get2d(out, { willReadFrequently: true })
  outCtx.drawImage(source, 0, 0)
  const image = outCtx.getImageData(0, 0, w, h)
  const data = image.data
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue // 透明像素跳过：保持完全透明，不产生彩色噪点
    const r = data[i]
    const g = data[i + 1]
    const b = data[i + 2]
    const luma = 0.299 * r + 0.587 * g + 0.114 * b
    data[i] = clamp255((luma + (r - luma) * satFactor - 128) * contrastFactor + 128)
    data[i + 1] = clamp255((luma + (g - luma) * satFactor - 128) * contrastFactor + 128)
    data[i + 2] = clamp255((luma + (b - luma) * satFactor - 128) * contrastFactor + 128)
  }
  outCtx.putImageData(image, 0, 0)
  return out
}

/** 柔边参数（默认 0.35：轻度，不把主体磨掉一圈）。 */
export interface SoftenEdgeOptions {
  /** 邻域 alpha 的混合权重 0..1；0 = 不变，1 = 完全取邻域均值。 */
  strength?: number
}

/**
 * 透明 / 不透明交界处的 1px 轻度 alpha 柔化（避免锯齿白边，且不过度膨胀）。
 *
 * 做法：以原始 alpha 做一次 3×3 均值，只在「像素自身或邻域含透明」时按
 * `a' = a × (1 - strength) + avg × strength` 混合，并且：
 * - 完全透明像素永远保持 0（不向外扩张轮廓）；
 * - 任何原本 a > 0 的像素至少保留 1（不把细线/单像素边缘磨没）；
 * - 图像最外一圈像素保持原 alpha，避免整张图边框被无谓柔化。
 * 纯函数：输入 canvas 不被修改，返回同尺寸新 canvas（只改 alpha，颜色不变）。
 */
export function softenEdgeAlpha(
  source: HTMLCanvasElement,
  options: SoftenEdgeOptions = {},
): HTMLCanvasElement {
  const w = Math.max(1, source.width)
  const h = Math.max(1, source.height)
  const strength = Math.min(
    1,
    Math.max(0, Number.isFinite(options.strength) ? (options.strength as number) : 0.35),
  )
  const out = createCanvas(w, h)
  const outCtx = get2d(out, { willReadFrequently: true })
  outCtx.drawImage(source, 0, 0)
  const image = outCtx.getImageData(0, 0, w, h)
  const data = image.data
  const total = w * h
  // 先存一份原始 alpha：邻域统计必须用「源」值，不能边改边读
  const alphas = new Float32Array(total)
  for (let p = 0; p < total; p += 1) alphas[p] = data[p * 4 + 3]

  for (let y = 1; y < h - 1; y += 1) {
    const row = y * w
    for (let x = 1; x < w - 1; x += 1) {
      const p = row + x
      const a = alphas[p]
      if (a <= 0) continue // 透明像素不扩张
      // 3×3 邻域（内部像素无需边界钳制，外圈像素保持原 alpha 不动）
      let sum = alphas[p - w - 1] + alphas[p - w] + alphas[p - w + 1]
      sum += alphas[p - 1] + a + alphas[p + 1]
      sum += alphas[p + w - 1] + alphas[p + w] + alphas[p + w + 1]
      const hasTransparentNeighbor =
        alphas[p - w - 1] === 0 ||
        alphas[p - w] === 0 ||
        alphas[p - w + 1] === 0 ||
        alphas[p - 1] === 0 ||
        alphas[p + 1] === 0 ||
        alphas[p + w - 1] === 0 ||
        alphas[p + w] === 0 ||
        alphas[p + w + 1] === 0
      // 内部纯不透明像素（自身 255 且邻域无透明）：保持不变，保护大块实心区域
      if (a >= 255 && !hasTransparentNeighbor) continue
      if (a < 255 && !hasTransparentNeighbor) continue // 羽化带内部本身就是平滑的
      const average = sum / 9
      const blended = a * (1 - strength) + average * strength
      data[p * 4 + 3] = Math.max(1, Math.round(blended))
    }
  }
  outCtx.putImageData(image, 0, 0)
  return out
}

/** 0..255 取整夹取（提亮用，避免 Uint8ClampedArray 隐式舍入带来的平台差异）。 */
function clamp255(value: number): number {
  return Math.min(255, Math.max(0, Math.round(value)))
}

/* ========================================================================== */
/* B.10.6 旋转 / 镜像 / 校准合成                                              */
/* ========================================================================== */

/** 旋转 90°（顺时针 cw / 逆时针 ccw）；canvas 尺寸交换。 */
export function rotate90(canvas: HTMLCanvasElement, dir: 'cw' | 'ccw'): HTMLCanvasElement {
  const w = Math.max(1, canvas.width)
  const h = Math.max(1, canvas.height)
  const out = createCanvas(h, w)
  const ctx = get2d(out)
  ctx.save()
  if (dir === 'cw') {
    ctx.translate(h, 0)
    ctx.rotate(Math.PI / 2)
  } else {
    ctx.translate(0, w)
    ctx.rotate(-Math.PI / 2)
  }
  ctx.drawImage(canvas, 0, 0)
  ctx.restore()
  return out
}

/** 按任意角度旋转并自动扩边（不裁切）。 */
function rotateBy(canvas: HTMLCanvasElement, degrees: number): HTMLCanvasElement {
  const w = Math.max(1, canvas.width)
  const h = Math.max(1, canvas.height)
  const rad = (degrees * Math.PI) / 180
  const cos = Math.abs(Math.cos(rad))
  const sin = Math.abs(Math.sin(rad))
  const newW = Math.max(1, Math.ceil(w * cos + h * sin))
  const newH = Math.max(1, Math.ceil(w * sin + h * cos))
  const out = createCanvas(newW, newH)
  const ctx = get2d(out)
  ctx.translate(newW / 2, newH / 2)
  ctx.rotate(rad)
  ctx.drawImage(canvas, -w / 2, -h / 2)
  return out
}

/** 旋转 45°（用于校准；canvas 自动扩边不裁切）。 */
export function rotate45(canvas: HTMLCanvasElement, dir: 'cw' | 'ccw'): HTMLCanvasElement {
  return rotateBy(canvas, dir === 'cw' ? 45 : -45)
}

/** 水平翻转。 */
export function flipH(canvas: HTMLCanvasElement): HTMLCanvasElement {
  const w = Math.max(1, canvas.width)
  const h = Math.max(1, canvas.height)
  const out = createCanvas(w, h)
  const ctx = get2d(out)
  ctx.translate(w, 0)
  ctx.scale(-1, 1)
  ctx.drawImage(canvas, 0, 0)
  return out
}

/**
 * 应用校准状态：rotation45 ∈ 0..7（×45°）+ flipH；
 * 最后统一 downscaleToMax(maxEdge 默认 512) 并保留透明边裁切（优先裁掉透明边）。
 */
export function composeCalibration(
  src: HTMLCanvasElement,
  state: { rotation45: number; flipH: boolean; maxEdge?: number },
): HTMLCanvasElement {
  const steps = ((Math.round(state.rotation45) % 8) + 8) % 8
  let out = src
  if (steps === 2) out = rotate90(out, 'cw')
  else if (steps === 6) out = rotate90(out, 'ccw')
  else if (steps !== 0) out = rotateBy(out, steps * 45)
  if (state.flipH) out = flipH(out)

  let trimmed = out
  try {
    trimmed = trimTransparent(out).canvas
  } catch (err) {
    // 全透明 / 空画布：保留旋转结果，交给调用方决定是否报错
    if (!(err instanceof Error) || err.message !== 'EMPTY_CANVAS') throw err
  }
  return downscaleToMax(trimmed, state.maxEdge ?? SPRITE_MAX_EDGE)
}

/* ========================================================================== */
/* B.10.7 照片加载                                                            */
/* ========================================================================== */

function loadImageElement(file: File): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      resolve(img)
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('IMAGE_DECODE_FAILED'))
    }
    img.src = url
  })
}

/**
 * File/Blob（照片）→ canvas：处理 EXIF 方向、长边 ≤ maxEdge（默认 2048，
 * 分析/预览用可传 1024 或 1400）；不放大。
 */
export async function loadImageFile(
  file: File,
  opts: { maxEdge?: number } = {},
): Promise<HTMLCanvasElement> {
  const maxEdge = Math.max(1, opts.maxEdge ?? PHOTO_MAX_EDGE)
  let bitmap: ImageBitmap | null = null
  let image: HTMLImageElement | null = null
  try {
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
    } else {
      image = await loadImageElement(file)
    }
  } catch (err) {
    if (bitmap === null && image === null) {
      image = await loadImageElement(file)
    } else {
      throw err
    }
  }

  const width = bitmap ? bitmap.width : image ? image.naturalWidth || image.width : 0
  const height = bitmap ? bitmap.height : image ? image.naturalHeight || image.height : 0
  if (width < 1 || height < 1) {
    if (bitmap) bitmap.close()
    throw new Error('IMAGE_DECODE_FAILED')
  }

  const scale = Math.min(1, maxEdge / Math.max(width, height))
  const out = createCanvas(width * scale, height * scale)
  const ctx = get2d(out)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bitmap ?? (image as HTMLImageElement), 0, 0, out.width, out.height)
  if (bitmap) bitmap.close()
  return out
}
