/**
 * web/scripts/floodfill-selfcheck.mjs —— 油漆桶填色自检（v2 · Step 1.3）
 *
 * 运行（Node ≥ 22.18 / 24 默认开启 TypeScript type stripping）：
 *   cd web && node scripts/floodfill-selfcheck.mjs
 *
 * 覆盖：空画布填充、封闭矩形内填充、透明区域填充、1px 边界扩张、容差、越界坐标、同色跳过、非法尺寸。
 * 退出码 0 = 全部通过；1 = 有失败用例。
 */
import {
  floodFill,
  hexToRgba,
  normalizeRGBA,
  DEFAULT_TOLERANCE,
} from '../src/studio/floodFill.ts'

let passed = 0
/** @type {string[]} */
const failures = []

/**
 * @param {string} name
 * @param {boolean} condition
 * @param {string} [detail]
 */
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ✓ ${name}`)
  } else {
    failures.push(detail ? `${name}（${detail}）` : name)
    console.error(`  ✗ ${name}${detail ? `（${detail}）` : ''}`)
  }
}

/**
 * @param {number} width
 * @param {number} height
 * @param {[number, number, number, number]} [rgba]
 * @returns {{ data: Uint8ClampedArray, width: number, height: number }}
 */
function makeSurface(width, height, rgba = [0, 0, 0, 0]) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = rgba[0]
    data[i * 4 + 1] = rgba[1]
    data[i * 4 + 2] = rgba[2]
    data[i * 4 + 3] = rgba[3]
  }
  return { data, width, height }
}

/**
 * @param {{ data: Uint8ClampedArray, width: number, height: number }} surface
 * @param {number} x
 * @param {number} y
 * @param {[number, number, number, number]} rgba
 */
function setPixel(surface, x, y, rgba) {
  const offset = (y * surface.width + x) * 4
  surface.data[offset] = rgba[0]
  surface.data[offset + 1] = rgba[1]
  surface.data[offset + 2] = rgba[2]
  surface.data[offset + 3] = rgba[3]
}

/**
 * @param {Uint8ClampedArray} data
 * @param {number} width
 * @param {number} x
 * @param {number} y
 * @returns {[number, number, number, number]}
 */
function getPixel(data, width, x, y) {
  const offset = (y * width + x) * 4
  return [data[offset], data[offset + 1], data[offset + 2], data[offset + 3]]
}

const RED = hexToRgba('#ef4444')
const BLACK = { r: 0, g: 0, b: 0, a: 255 }

/* ---------------------------------------------------------------------- */
console.log('\n[1] 空画布：点击任意透明像素 → 整层填满所选颜色')
{
  const surface = makeSurface(10, 10)
  const result = floodFill(surface, 5, 5, RED)
  check('status = filled', result.status === 'filled', result.status)
  check('filledPixels = 100', result.filledPixels === 100, String(result.filledPixels))
  check('changed = true', result.changed === true)
  check(
    '所有像素 = 填色（alpha 255）',
    Array.from({ length: 100 }).every((_, i) => {
      const p = getPixel(result.data, 10, i % 10, Math.floor(i / 10))
      return p[0] === RED.r && p[1] === RED.g && p[2] === RED.b && p[3] === 255
    }),
  )
  check('mask 覆盖整层', result.mask[3] === 255 && result.mask[(99) * 4 + 3] === 255)
  check('入参未被修改', surface.data[3] === 0)
}

/* ---------------------------------------------------------------------- */
console.log('\n[2] 封闭矩形：只填内部，黑边与外部透明不受影响')
{
  const surface = makeSurface(12, 12)
  // 2..9 的黑框（不透明）
  for (let i = 2; i <= 9; i += 1) {
    setPixel(surface, i, 2, [0, 0, 0, 255])
    setPixel(surface, i, 9, [0, 0, 0, 255])
    setPixel(surface, 2, i, [0, 0, 0, 255])
    setPixel(surface, 9, i, [0, 0, 0, 255])
  }
  const result = floodFill(surface, 5, 5, RED)
  check('status = filled', result.status === 'filled', result.status)
  check('内部像素 = 填色', getPixel(result.data, 12, 5, 5)[0] === RED.r)
  check('内部全部填满 36 px', result.filledPixels === 36, String(result.filledPixels))
  check('黑框像素未变', getPixel(result.data, 12, 2, 5).join(',') === '0,0,0,255')
  check('外部透明未变', getPixel(result.data, 12, 0, 0)[3] === 0)
  check('不产生扩张边缘（邻接不透明/透明）', result.edgePixels === 0, String(result.edgePixels))
}

/* ---------------------------------------------------------------------- */
console.log('\n[3] 防白边：边界向外扩 1px，只覆盖半透明抗锯齿像素')
{
  const surface = makeSurface(8, 8)
  // x = 4、5 两列半透明黑（alpha 128）当作抗锯齿边缘
  for (let y = 0; y < 8; y += 1) {
    setPixel(surface, 4, y, [0, 0, 0, 128])
    setPixel(surface, 5, y, [0, 0, 0, 128])
  }
  const result = floodFill(surface, 1, 1, RED)
  check('status = filled', result.status === 'filled', result.status)
  check('左侧主体 4×8 = 32 px', result.filledPixels === 32, String(result.filledPixels))
  check('扩张边缘只有第一圈 8 px', result.edgePixels === 8, String(result.edgePixels))
  const edge = getPixel(result.data, 8, 4, 3)
  // 合成：红(239,68,68)×0.502 + 黑×0.498 ≈ (120,34,34)，alpha 变 255
  check(
    `边缘被合成（rgb=${edge.slice(0, 3).join(',')}, alpha=${edge[3]}）`,
    Math.abs(edge[0] - Math.round(RED.r * (128 / 255))) <= 2 &&
      Math.abs(edge[1] - Math.round(RED.g * (128 / 255))) <= 2 &&
      Math.abs(edge[2] - Math.round(RED.b * (128 / 255))) <= 2 &&
      edge[3] === 255,
  )
  check('mask 边缘带颜色且不透明', getPixel(result.mask, 8, 4, 3)[3] === 255)
  check('第二圈半透明像素不受影响（仍是 alpha 128）', getPixel(result.data, 8, 5, 3)[3] === 128)
  check('右侧透明未填', getPixel(result.data, 8, 7, 3)[3] === 0)
}

/* ---------------------------------------------------------------------- */
console.log('\n[4] 容差：±32 内同色视为同一区域，超出则阻断')
{
  const within = makeSurface(8, 8, [200, 200, 200, 255])
  for (let y = 0; y < 8; y += 1) setPixel(within, 4, y, [220, 220, 220, 255]) // 差 20
  const merged = floodFill(within, 1, 1, RED)
  check(
    '差 20 ≤ tolerance 32 → 并入同一区域',
    merged.status === 'filled' && merged.filledPixels === 64,
    `${merged.status}/${merged.filledPixels}`,
  )

  const beyond = makeSurface(8, 8, [200, 200, 200, 255])
  for (let y = 0; y < 8; y += 1) setPixel(beyond, 4, y, [240, 240, 240, 255]) // 差 40
  const blocked = floodFill(beyond, 1, 1, RED)
  check(
    '差 40 > tolerance 32 → 被阻断',
    blocked.status === 'filled' && blocked.filledPixels === 32,
    `${blocked.status}/${blocked.filledPixels}`,
  )
  check('默认容差 = 32', DEFAULT_TOLERANCE === 32)
}

/* ---------------------------------------------------------------------- */
console.log('\n[5] 越界坐标保护')
{
  const surface = makeSurface(6, 6)
  for (const [x, y] of [
    [-1, 0],
    [0, -1],
    [6, 0],
    [0, 6],
    [Number.NaN, 1],
    [1, Number.POSITIVE_INFINITY],
  ]) {
    const result = floodFill(surface, x, y, RED)
    check(`(${x}, ${y}) → out-of-bounds`, result.status === 'out-of-bounds', result.status)
  }
}

/* ---------------------------------------------------------------------- */
console.log('\n[6] 点击处已是同色 → 跳过，不产生撤销记录')
{
  const surface = makeSurface(4, 4, [RED.r, RED.g, RED.b, 255])
  const result = floodFill(surface, 2, 2, { ...RED, a: 255 })
  check('status = same-color', result.status === 'same-color', result.status)
  check('changed = false', result.changed === false)
  check('mask 全透明', result.mask.every((value) => value === 0))
  check('filledPixels = 0', result.filledPixels === 0)
}

/* ---------------------------------------------------------------------- */
console.log('\n[7] 非法尺寸（data 与 width×height 不符）')
{
  const broken = { data: new Uint8ClampedArray(10), width: 4, height: 4 }
  const result = floodFill(broken, 1, 1, RED)
  check('status = invalid', result.status === 'invalid', result.status)
  check('changed = false', result.changed === false)
}

/* ---------------------------------------------------------------------- */
console.log('\n[8] 颜色工具')
{
  check('#ef4444 解析正确', JSON.stringify(hexToRgba('#ef4444')) === JSON.stringify({ r: 239, g: 68, b: 68, a: 255 }))
  check('#f00 短写解析正确', JSON.stringify(hexToRgba('#f00')) === JSON.stringify({ r: 255, g: 0, b: 0, a: 255 }))
  check('解析失败兜底白色', hexToRgba('not-a-color').r === 255)
  check('RGBA 越界夹紧', normalizeRGBA({ r: 999, g: -5, b: 12.6, a: 300 }).b === 13)
}

/* ---------------------------------------------------------------------- */
const total = passed + failures.length
console.log(`\n结果：${passed}/${total} 通过`)
if (failures.length > 0) {
  console.error('失败用例：')
  for (const failure of failures) console.error(` - ${failure}`)
  process.exitCode = 1
} else {
  console.log('floodFill 自检全部通过 ✅')
}
