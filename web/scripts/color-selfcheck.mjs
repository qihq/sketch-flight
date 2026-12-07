#!/usr/bin/env node
/**
 * web/scripts/color-selfcheck.mjs —— 主色调提取自检（v2 · 文档 §4.2）
 *
 * 直接 import 真实的 `web/src/lib/color.ts`（Node 24 原生 TS type stripping，import 时带 .ts 后缀），
 * 用参数化 ImageData 夹具覆盖：纯单体色 / 灰度回退 / 半透明边缘忽略 / 小图空图保护 /
 * 众数桶取胜 / 灰度与极端亮度过滤 / alpha 加权平均 / 自定义阈值 / 性能。
 *
 * 运行：`node web/scripts/color-selfcheck.mjs`（在仓库根或 web/ 下均可）
 * 退出码：全部通过 0，有失败 1。
 */

import {
  CONTRAIL_FALLBACK_COLOR,
  analyzeDominantColor,
  extractDominantColor,
  isValidHexColor,
  rgbToHex,
} from '../src/lib/color.ts'

/* -------------------------------------------------------------------------- */
/* 夹具                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * 构造 ImageData 形状的夹具（Node 无 DOM canvas；color.ts 按结构读取 .width/.height/.data）。
 * @param {number} width
 * @param {number} height
 * @param {(x:number,y:number)=>[number,number,number,number]} paint 返回 [r,g,b,a]
 */
function makeImage(width, height, paint) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4
      const [r, g, b, a] = paint(x, y)
      data[i] = r
      data[i + 1] = g
      data[i + 2] = b
      data[i + 3] = a
    }
  }
  return { width, height, data }
}

/** 整图填同一个颜色。 */
function solid(width, height, [r, g, b, a]) {
  return makeImage(width, height, () => [r, g, b, a])
}

/** 透明图（alpha=0）。 */
function emptyTransparent(width, height) {
  return solid(width, height, [0, 0, 0, 0])
}

/* -------------------------------------------------------------------------- */
/* 断言                                                                       */
/* -------------------------------------------------------------------------- */

const results = []

/** 运行一项自检；抛错即失败。返回值作为展示用的补充信息。 */
function test(name, run) {
  try {
    const detail = run()
    results.push({ name, ok: true, detail: detail ?? '' })
  } catch (error) {
    results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) })
  }
}

function expectEqual(actual, expected, hint = '') {
  if (actual !== expected) {
    throw new Error(`期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}${hint ? `；${hint}` : ''}`)
  }
  return `${actual}`
}

function expectTrue(condition, hint) {
  if (!condition) throw new Error(hint)
}

/* -------------------------------------------------------------------------- */
/* 用例                                                                       */
/* -------------------------------------------------------------------------- */

/* 1. 纯色主色：单体色必须原样返回（不能被平均成别的颜色） */
test('纯红图 64×64 → #ff0000', () => {
  expectEqual(extractDominantColor(solid(64, 64, [255, 0, 0, 255])), '#ff0000')
})

test('纯绿小图 2×2 → #00ff00（小图可用）', () => {
  expectEqual(extractDominantColor(solid(2, 2, [0, 255, 0, 255])), '#00ff00')
})

test('1×1 紫色 → #a855f7', () => {
  expectEqual(extractDominantColor(solid(1, 1, [168, 85, 247, 255])), '#a855f7')
})

/* 2. 灰度 / 白 / 黑：全部过滤后回退 #38bdf8 */
test('白灰黑混合图 → 回退 #38bdf8', () => {
  const gray = makeImage(64, 64, (x, y) => {
    const shade = (x * 4 + y) % 256
    return [shade, shade, shade, 255]
  })
  const mixed = makeImage(32, 32, (x, y) => {
    const palette = [
      [255, 255, 255, 255],
      [0, 0, 0, 255],
      [128, 128, 128, 255],
      [226, 232, 240, 255], // 近灰的浅蓝灰：极差 14 < 24，同样过滤
    ]
    return palette[(x + y) % palette.length]
  })
  expectEqual(extractDominantColor(gray), CONTRAIL_FALLBACK_COLOR)
  const result = analyzeDominantColor(mixed)
  expectEqual(result.color, CONTRAIL_FALLBACK_COLOR)
  expectEqual(result.fallback, true)
  return `回退色 = ${CONTRAIL_FALLBACK_COLOR}`
})

/* 3. 半透明边缘忽略：alpha ≤ 16 的边缘色不参与统计 */
test('半透明边缘忽略（alpha=8 的蓝边不抢红色主色）', () => {
  const image = makeImage(64, 64, (x, y) => {
    if (x < 20 && y < 20) return [255, 0, 0, 255] // 400 个不透明红像素
    return [0, 0, 255, 8] // 其余全是 alpha=8 的半透明边（应被忽略）
  })
  const result = analyzeDominantColor(image)
  expectEqual(result.color, '#ff0000')
  expectEqual(result.opaquePixels, 400)
  expectEqual(result.coloredPixels, 400)
  return 'opaquePixels=400'
})

test('alpha 阈值边界：alpha=16 排除、alpha=17 计入', () => {
  const image = makeImage(4, 1, (x) => [255, 0, 0, x < 2 ? 16 : 17])
  const result = analyzeDominantColor(image)
  expectEqual(result.color, '#ff0000')
  expectEqual(result.opaquePixels, 2)
  return 'opaquePixels=2（阈值严格大于）'
})

/* 4. 空图 / 损坏数据保护：不抛错、回退 */
test('空图 0×0 → 回退且不抛错', () => {
  expectEqual(extractDominantColor({ width: 0, height: 0, data: new Uint8ClampedArray(0) }), CONTRAIL_FALLBACK_COLOR)
})

test('尺寸与数据不符（data 长度 0）→ 回退且不越界', () => {
  expectEqual(extractDominantColor({ width: 64, height: 64, data: new Uint8ClampedArray(0) }), CONTRAIL_FALLBACK_COLOR)
})

test('全透明 64×64 → 回退', () => {
  const result = analyzeDominantColor(emptyTransparent(64, 64))
  expectEqual(result.color, CONTRAIL_FALLBACK_COLOR)
  expectEqual(result.fallback, true)
  expectEqual(result.opaquePixels, 0)
  return 'fallback=true, opaquePixels=0'
})

test('null / undefined 输入 → 回退且不抛错', () => {
  // 运行时防御（TS 签名不接受，但调用方可能从可选 art 透传 null）
  expectEqual(extractDominantColor(undefined), CONTRAIL_FALLBACK_COLOR)
  expectEqual(extractDominantColor(null), CONTRAIL_FALLBACK_COLOR)
})

/* 5. 取众数色相桶，而非全局平均（红蓝各半不应该变紫） */
test('60% 蓝 + 40% 红 → 取蓝（众数桶，不是均色紫）', () => {
  const image = makeImage(64, 64, (_x, y) => (y < 38 ? [37, 99, 235, 255] : [239, 68, 68, 255]))
  const result = analyzeDominantColor(image)
  expectEqual(result.color, '#2563eb')
  expectTrue(result.color !== '#8b2fb3', '不应把红蓝平均成紫色')
  return `桶 #${result.bucket}`
})

/* 6. 饱和度 / 亮度过滤：灰底、白底、黑边都不抢主色 */
test('浅灰底 + 橙色块 → 取橙 #f97316', () => {
  const image = makeImage(64, 64, (x, y) =>
    x < 10 && y < 10 ? [249, 115, 22, 255] : [241, 245, 249, 255],
  )
  expectEqual(extractDominantColor(image), '#f97316')
})

test('白底 + 黑色描边 + 红色块 → 取红 #dc2626', () => {
  const image = makeImage(64, 64, (x, y) => {
    if (x < 10 && y < 10) return [220, 38, 38, 255]
    if (x < 20) return [0, 0, 0, 255]
    return [255, 255, 255, 255]
  })
  expectEqual(extractDominantColor(image), '#dc2626')
})

/* 7. 桶内 alpha 加权平均：权重低的半透明色被稀释 */
test('桶内 alpha 加权平均 → #ff0d00', () => {
  // 同色相桶（0~15°）：#ff0000（h=0，alpha 255×10） + #ff2200（h≈8，alpha 32×50）
  const image = makeImage(60, 1, (x) =>
    x < 10 ? [255, 0, 0, 255] : [255, 34, 0, 32],
  )
  // 加权 g = 34 × (1600 / 4150) ≈ 13.1 → 13 (0x0d)；简单平均会是 17
  expectEqual(extractDominantColor(image), '#ff0d00', 'alpha 权重生效')
})

/* 8. 自定义参数：阈值放宽 / 收窄都按预期 */
test('alphaThreshold=200 → 半透明的红块被排除后回退', () => {
  const image = solid(16, 16, [255, 0, 0, 128])
  expectEqual(extractDominantColor(image, { alphaThreshold: 200 }), CONTRAIL_FALLBACK_COLOR)
  expectEqual(extractDominantColor(image, { alphaThreshold: 100 }), '#ff0000')
})

test('hueBuckets=8 仍能取到纯色（桶可配置）', () => {
  expectEqual(extractDominantColor(solid(32, 32, [255, 255, 0, 255]), { hueBuckets: 8 }), '#ffff00')
})

/* 9. 输出协议：合法 #RRGGBB */
test('输出始终是合法小写 #RRGGBB', () => {
  const colors = [
    extractDominantColor(solid(8, 8, [1, 2, 3, 255])), // 极暗蓝黑 → 回退
    extractDominantColor(solid(8, 8, [250, 250, 250, 255])), // 近白 → 回退
    extractDominantColor(solid(8, 8, [18, 52, 86, 255])),
    extractDominantColor(solid(8, 8, [12, 200, 140, 255])),
  ]
  for (const color of colors) {
    expectTrue(isValidHexColor(color), `${color} 不是合法 #RRGGBB`)
    expectTrue(color === color.toLowerCase(), `${color} 不是小写`)
  }
  expectEqual(rgbToHex(300, -5, 999), '#ff00ff', '越界通道钳制')
  return colors.join(' / ')
})

/* 10. canvas 分支：能读到像素（Node 用结构兼容的假 canvas）；大图无 document 时安全回退 */
test('canvas 分支可读像素（假 canvas 16×16）', () => {
  const source = solid(16, 16, [255, 0, 0, 255])
  const fakeCanvas = {
    width: 16,
    height: 16,
    getContext: () => ({ getImageData: () => source }),
  }
  expectEqual(extractDominantColor(fakeCanvas), '#ff0000')
})

test('大 canvas 无 document 时安全回退（不抛错）', () => {
  const source = solid(1024, 8, [255, 0, 0, 255])
  const fakeCanvas = {
    width: 1024,
    height: 8,
    getContext: () => ({ getImageData: () => source }),
  }
  expectEqual(extractDominantColor(fakeCanvas), CONTRAIL_FALLBACK_COLOR)
})

/* 11. 性能：512×512 一遍扫描（只打印耗时；并行任务抢 CPU 时波动大，>1500ms 判失败） */
test('性能：512×512 彩色渐变 < 1500ms', () => {
  const image = makeImage(512, 512, (x, y) => [x % 256, y % 256, (x + y) % 256, 255])
  const started = performance.now()
  const color = extractDominantColor(image)
  const elapsed = performance.now() - started
  expectTrue(isValidHexColor(color), `输出 ${color} 不合法`)
  expectTrue(elapsed < 1500, `耗时 ${elapsed.toFixed(1)}ms ≥ 1500ms`)
  return `${color}，${elapsed.toFixed(1)}ms`
})

/* -------------------------------------------------------------------------- */
/* 报告                                                                       */
/* -------------------------------------------------------------------------- */

let passed = 0
console.log('\n主色调提取自检（web/src/lib/color.ts）')
console.log('─'.repeat(72))
for (const item of results) {
  if (item.ok) passed += 1
  const mark = item.ok ? '✓' : '✗'
  const detail = item.detail ? `  → ${item.detail}` : ''
  console.log(`${mark} ${item.name}${detail}`)
}
console.log('─'.repeat(72))
const total = results.length
const failed = total - passed
console.log(`共 ${total} 项：通过 ${passed}，失败 ${failed}`)

if (failed > 0) {
  process.exitCode = 1
}
