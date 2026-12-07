/**
 * web/src/studio/floodFill.ts —— 油漆桶填色：非递归扫描线泛洪 + 1px 防白边扩张（v2 · 文档 §2.3）
 *
 * 纯逻辑模块：不碰 DOM，可由 `web/scripts/floodfill-selfcheck.mjs` 在 Node 里直接 import 自检。
 *
 * 算法：
 * 1. 以点击像素的 RGBA 作为目标色，`tolerance`（默认 32）逐通道比较，圈出 4-连通区域。
 *    - 点击**透明区域**时目标 alpha = 0，把 alpha ≤ tolerance 的像素视作同色
 *      （既能填满透明背景，也不会把抗锯齿边吃进主体）；
 * 2. 非递归扫描线（span）填色：栈里只存种子像素下标，每个种子向左右扩成整条 span，
 *    再向上下两行投递新种子 —— 画布再大也不会递归爆栈；
 * 3. 防白边：主体填完后把新区域边界向外扩张 `expand` 圈（默认 1px），
 *    **只覆盖半透明抗锯齿边缘像素**（0 < alpha < 255），并按该像素 alpha 把填充色合成到边缘上
 *    （`newRGB = fill * a + old * (1 - a)`，结果 alpha 置 255），消除蜡笔边 / 抗锯齿产生的白缝；
 * 4. 点击处颜色与目标色完全相同时返回 `status='same-color'`，调用方不产生撤销记录。
 *
 * 返回两份数据：
 * - `data`：填色后的整层 RGBA 拷贝（不修改入参，便于单测断言像素）；
 * - `mask`：只有本次填色覆盖到的像素（含扩张边缘）带颜色，其余 alpha=0；
 *   画板按「填充分辨率 mask → 缩放到设备分辨率」贴回 Layer1，避免整层降采样重绘导致已有笔迹发糊。
 */

/* ========================================================================== */
/* 常量 / 类型                                                                */
/* ========================================================================== */

/** 颜色容差（v2 文档 §2.3 指定 32）。 */
export const DEFAULT_TOLERANCE = 32
/** 边界向外扩张的默认像素数（防白边）。 */
export const DEFAULT_EXPAND = 1
/** 扩张圈数上限：再多就会明显「吃」掉细笔迹。 */
export const MAX_EXPAND = 8

export interface RGBA {
  r: number
  g: number
  b: number
  a: number
}

/** 待填色的像素面（纯数据，天然可单测）。 */
export interface FillSurface {
  data: Uint8ClampedArray
  width: number
  height: number
}

export interface FloodFillOptions {
  /** 逐通道容差（0..255），默认 32。 */
  tolerance?: number
  /** 边界向外扩张圈数（0 = 关闭防白边），默认 1。 */
  expand?: number
}

export type FloodFillStatus = 'filled' | 'same-color' | 'out-of-bounds' | 'invalid'

export interface FloodFillResult {
  status: FloodFillStatus
  /** 填色后的 RGBA 拷贝；未填色时 = 入参拷贝。 */
  data: Uint8ClampedArray
  /** 本次覆盖层（尺寸同 surface，默认全透明）。 */
  mask: Uint8ClampedArray
  /** 主体填充像素数（不含扩张边缘）。 */
  filledPixels: number
  /** 扩张覆盖的半透明边缘像素数。 */
  edgePixels: number
  changed: boolean
}

/* ========================================================================== */
/* 颜色工具                                                                   */
/* ========================================================================== */

function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(255, Math.max(0, Math.round(value)))
}

/** 归一化任意 RGBA 输入（非数字/越界夹紧）。 */
export function normalizeRGBA(color: RGBA): RGBA {
  return {
    r: clampByte(color.r),
    g: clampByte(color.g),
    b: clampByte(color.b),
    a: clampByte(color.a),
  }
}

/**
 * `#rgb` / `#rrggbb` / `#rrggbbaa` → RGBA；解析失败兜底白色（画室色盘恒为 6 位 hex）。
 * alpha 参数只在 hex 不带 alpha 时生效。
 */
export function hexToRgba(hex: string, alpha: number = 255): RGBA {
  const text = hex.trim().replace(/^#/, '')
  const expand = (char: string): number => Number.parseInt(char + char, 16)
  if (/^[0-9a-fA-F]{3}$/.test(text)) {
    return {
      r: expand(text[0]),
      g: expand(text[1]),
      b: expand(text[2]),
      a: clampByte(alpha),
    }
  }
  if (/^[0-9a-fA-F]{6}$/.test(text) || /^[0-9a-fA-F]{8}$/.test(text)) {
    return {
      r: Number.parseInt(text.slice(0, 2), 16),
      g: Number.parseInt(text.slice(2, 4), 16),
      b: Number.parseInt(text.slice(4, 6), 16),
      a: text.length === 8 ? Number.parseInt(text.slice(6, 8), 16) : clampByte(alpha),
    }
  }
  return { r: 255, g: 255, b: 255, a: clampByte(alpha) }
}

function clampTolerance(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_TOLERANCE
  return Math.min(255, Math.max(0, Math.round(value)))
}

/* ========================================================================== */
/* 扫描线泛洪                                                                 */
/* ========================================================================== */

function emptyResult(
  status: FloodFillStatus,
  data: Uint8ClampedArray,
  mask: Uint8ClampedArray,
): FloodFillResult {
  return { status, data, mask, filledPixels: 0, edgePixels: 0, changed: false }
}

/**
 * 非递归扫描线泛洪填色。
 *
 * @param surface 像素面（`data` 不会被修改）
 * @param startX  点击 x（像素坐标，可为小数 → 向下取整）
 * @param startY  点击 y
 * @param fillColor 填充色（通常 alpha=255）
 */
export function floodFill(
  surface: FillSurface,
  startX: number,
  startY: number,
  fillColor: RGBA,
  options: FloodFillOptions = {},
): FloodFillResult {
  const source = surface.data
  const width = Math.trunc(surface.width)
  const height = Math.trunc(surface.height)
  const invalid = (): FloodFillResult => {
    const copy = new Uint8ClampedArray(source)
    return emptyResult('invalid', copy, new Uint8ClampedArray(copy.length))
  }
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    source.length !== width * height * 4
  ) {
    return invalid()
  }

  const out = new Uint8ClampedArray(source)
  const mask = new Uint8ClampedArray(width * height * 4)
  const tolerance = clampTolerance(options.tolerance)
  const fill = normalizeRGBA(fillColor)

  if (!Number.isFinite(startX) || !Number.isFinite(startY)) {
    return emptyResult('out-of-bounds', out, mask)
  }
  const seedX = Math.floor(startX)
  const seedY = Math.floor(startY)
  if (seedX < 0 || seedX >= width || seedY < 0 || seedY >= height) {
    return emptyResult('out-of-bounds', out, mask)
  }

  const seedOffset = (seedY * width + seedX) * 4
  const target: RGBA = {
    r: source[seedOffset],
    g: source[seedOffset + 1],
    b: source[seedOffset + 2],
    a: source[seedOffset + 3],
  }

  // 点击处已经是目标色：直接跳过，不产生撤销记录
  if (
    target.r === fill.r &&
    target.g === fill.g &&
    target.b === fill.b &&
    target.a === fill.a
  ) {
    return emptyResult('same-color', out, mask)
  }

  /**
   * 与目标色是否足够接近。
   * 目标透明时只比 alpha（透明像素的 RGB 是垃圾值，不能参与比较）。
   */
  const matchesTarget = (index: number): boolean => {
    const offset = index * 4
    const alpha = source[offset + 3]
    if (target.a === 0) return alpha <= tolerance
    if (Math.abs(alpha - target.a) > tolerance) return false
    return (
      Math.abs(source[offset] - target.r) <= tolerance &&
      Math.abs(source[offset + 1] - target.g) <= tolerance &&
      Math.abs(source[offset + 2] - target.b) <= tolerance
    )
  }

  // ---- 扫描线主体：visited 同时标记「已填」；栈只存种子下标（Int32 动态扩容） ----
  const visited = new Uint8Array(width * height)
  let stack = new Int32Array(Math.max(64, width * 2))
  let stackTop = 0
  const pushSeed = (index: number): void => {
    if (stackTop === stack.length) {
      const grown = new Int32Array(stack.length * 2)
      grown.set(stack)
      stack = grown
    }
    stack[stackTop] = index
    stackTop += 1
  }

  let filledPixels = 0
  pushSeed(seedY * width + seedX)
  while (stackTop > 0) {
    stackTop -= 1
    const seed = stack[stackTop]
    if (visited[seed]) continue
    const row = (seed - (seed % width)) / width
    const rowBase = row * width
    let rowMin = seed % width
    let rowMax = rowMin

    // 向左 / 向右扩成整条 span
    while (rowMin > 0) {
      const next = rowBase + rowMin - 1
      if (visited[next] || !matchesTarget(next)) break
      rowMin -= 1
    }
    while (rowMax < width - 1) {
      const next = rowBase + rowMax + 1
      if (visited[next] || !matchesTarget(next)) break
      rowMax += 1
    }

    // 填满本行 span（同时写 mask）
    for (let x = rowMin; x <= rowMax; x += 1) {
      const index = rowBase + x
      visited[index] = 1
      const offset = index * 4
      out[offset] = fill.r
      out[offset + 1] = fill.g
      out[offset + 2] = fill.b
      out[offset + 3] = fill.a
      mask[offset] = fill.r
      mask[offset + 1] = fill.g
      mask[offset + 2] = fill.b
      mask[offset + 3] = fill.a
    }
    filledPixels += rowMax - rowMin + 1

    // 向上一行 / 下一行投递新种子：只投递每段连续匹配的首像素
    for (const neighborRow of [row - 1, row + 1]) {
      if (neighborRow < 0 || neighborRow >= height) continue
      const neighborBase = neighborRow * width
      let inRun = false
      for (let x = rowMin - 1; x <= rowMax + 1; x += 1) {
        if (x < 0 || x >= width) {
          inRun = false
          continue
        }
        const index = neighborBase + x
        const matched = !visited[index] && matchesTarget(index)
        if (matched) {
          if (!inRun) pushSeed(index)
          inRun = true
        } else {
          inRun = false
        }
      }
    }
  }

  if (filledPixels === 0) {
    // 理论上不会发生（种子必命中目标色），保险起见按「无变化」返回
    return emptyResult('same-color', out, mask)
  }

  // ---- 防白边：区域边界向外扩 expand 圈，只吃半透明抗锯齿边缘像素 ----
  const expand = Math.max(
    0,
    Math.min(MAX_EXPAND, Math.trunc(options.expand ?? DEFAULT_EXPAND)),
  )
  let edgePixels = 0
  if (expand > 0) {
    const ring: number[] = []
    for (let round = 0; round < expand; round += 1) {
      ring.length = 0
      for (let y = 0; y < height; y += 1) {
        const rowBase = y * width
        for (let x = 0; x < width; x += 1) {
          const index = rowBase + x
          if (visited[index]) continue
          const offset = index * 4
          const alpha = source[offset + 3]
          // 只覆盖半透明像素：全透明不算边缘，不透明是别的笔迹主体
          if (alpha <= 0 || alpha >= 255) continue
          const nearFilled =
            (x > 0 && visited[index - 1] === 1) ||
            (x < width - 1 && visited[index + 1] === 1) ||
            (y > 0 && visited[index - width] === 1) ||
            (y < height - 1 && visited[index + width] === 1)
          if (!nearFilled) continue
          ring.push(index)
        }
      }
      if (ring.length === 0) break
      const ratioBase = 1 / 255
      for (const index of ring) {
        const offset = index * 4
        const alpha = source[offset + 3]
        const ratio = alpha * ratioBase
        // 把填充色按该像素 alpha 合成到边缘上（填充色在下、原色在上）
        const r = Math.round(fill.r * ratio + source[offset] * (1 - ratio))
        const g = Math.round(fill.g * ratio + source[offset + 1] * (1 - ratio))
        const b = Math.round(fill.b * ratio + source[offset + 2] * (1 - ratio))
        out[offset] = r
        out[offset + 1] = g
        out[offset + 2] = b
        out[offset + 3] = 255
        mask[offset] = r
        mask[offset + 1] = g
        mask[offset + 2] = b
        mask[offset + 3] = 255
        // 标记为已触达：下一圈只会从这一圈继续向外扩
        visited[index] = 1
      }
      edgePixels += ring.length
    }
  }

  return {
    status: 'filled',
    data: out,
    mask,
    filledPixels,
    edgePixels,
    changed: true,
  }
}
