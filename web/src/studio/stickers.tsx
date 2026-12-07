/**
 * web/src/studio/stickers.tsx —— 趣味贴纸 / 印章素材库（v2 Step 1.4 · 文档 §2.4）
 *
 * 10 枚内置矢量印章（不依赖任何外部图片 / 字体 / 网络）：
 *   飞机部件：尖机翼、双翼、尾翼、驾驶舱玻璃、圆形舷窗、螺旋桨、尾喷火焰
 *   装饰元素：五角星、闪电、爱心
 *
 * 单一几何来源：每枚印章 = 一组 viewBox 100×100 的 SVG path（`d` + 填充/描边 + 可选旋转）。
 * - 贴纸选择条预览：`StickerArt` 直接把这些 path 渲染成内联 SVG（清晰、零额外绘制成本）；
 * - 盖章 / 预览：`drawSticker` 用 `new Path2D(d)` 在 Canvas2D 上画同一份几何 → 所见即所得。
 * 配色：印章自带童趣配色（红 / 黄 / 蓝 / 绿 / 橙 / 紫 / 粉），比强制用当前画笔色更易辨认；
 *   每枚约 3~6 个 path，绘制成本可忽略（只在拖动时重绘 Layer2 预览）。
 */

/* ========================================================================== */
/* 类型                                                                       */
/* ========================================================================== */

/** 10 枚内置印章 ID。 */
export type StickerId =
  | 'wing'
  | 'biplaneWings'
  | 'tail'
  | 'canopy'
  | 'porthole'
  | 'propeller'
  | 'flame'
  | 'star'
  | 'lightning'
  | 'heart'

/** 一条印章几何（viewBox 100×100）。 */
export interface StickerPath {
  /** SVG path data（Canvas2D 用 new Path2D 复用同一字符串）。 */
  d: string
  /** 填充色；不填 = 只描边。 */
  fill?: string
  /** 描边色。 */
  stroke?: string
  /** 描边宽度（viewBox 单位）。 */
  strokeWidth?: number
  /** 绕 (50,50) 旋转角度（螺旋桨叶片复用同一路径）。 */
  rotate?: number
}

/** 一枚印章的元数据 + 几何。 */
export interface StickerDef {
  id: StickerId
  /** 选择条 / 无障碍标签（≤4 字，儿童可读）。 */
  label: string
  /** 给大一点孩子看的说明。 */
  hint: string
  paths: readonly StickerPath[]
}

/** 印章的「一眼可读」描边（深蓝灰，卡通感）。 */
const OUTLINE = '#0f172a'
/** 通用圆角 line cap / line join 在 Canvas 与 SVG 两端保持一致。 */
const ROUND = { strokeLinecap: 'round', strokeLinejoin: 'round' } as const

/* ========================================================================== */
/* 内置贴纸定义（10 枚）                                                       */
/* ========================================================================== */

/** 可直接复用的 SVG 圆形 path（viewBox 单位）。 */
function circlePath(cx: number, cy: number, r: number): string {
  return `M${cx} ${cy - r} A${r} ${r} 0 1 0 ${cx} ${cy + r} A${r} ${r} 0 1 0 ${cx} ${cy - r} Z`
}

/** 螺旋桨叶片：从轮毂向左上伸出，rotate 0 / 120 / 240 组成三叶桨。 */
const PROPELLER_BLADE: StickerPath = {
  d: 'M48 44 C36 32 22 16 12 10 C28 12 46 24 54 40 Z',
  fill: '#334155',
  stroke: '#0f172a',
  strokeWidth: 2,
}

export const STICKERS: readonly StickerDef[] = [
  {
    id: 'wing',
    label: '尖机翼',
    hint: '后掠的尖尖机翼',
    paths: [
      { d: 'M8 58 C34 44 62 34 92 26 L90 46 C64 58 38 72 20 86 Z', fill: '#ef4444', stroke: OUTLINE, strokeWidth: 3 },
      { d: 'M18 62 C42 50 66 40 84 34', stroke: '#fff7ed', strokeWidth: 4 },
      { d: circlePath(46, 62, 2.6), fill: '#fecaca' },
      { d: circlePath(66, 50, 2.6), fill: '#fecaca' },
    ],
  },
  {
    id: 'biplaneWings',
    label: '双翼',
    hint: '上下两层的老式双翼',
    paths: [
      { d: 'M14 32 C40 24 60 24 88 30 L88 42 C60 35 40 36 14 44 Z', fill: '#3b82f6', stroke: '#1e3a8a', strokeWidth: 3 },
      { d: 'M14 58 C40 50 60 50 88 56 L88 68 C60 61 40 62 14 70 Z', fill: '#ef4444', stroke: '#7f1d1d', strokeWidth: 3 },
      { d: 'M32 42 L32 58', stroke: '#334155', strokeWidth: 5 },
      { d: 'M68 39 L68 55', stroke: '#334155', strokeWidth: 5 },
      { d: 'M20 34 C44 28 62 28 82 32', stroke: '#dbeafe', strokeWidth: 4 },
    ],
  },
  {
    id: 'tail',
    label: '尾翼',
    hint: '竖起来的飞机尾翼',
    paths: [
      { d: 'M34 16 C54 22 66 44 70 76 L42 76 C34 54 30 34 34 16 Z', fill: '#8b5cf6', stroke: '#4c1d95', strokeWidth: 3 },
      { d: 'M40 68 L8 78 L24 90 L46 80 Z', fill: '#c4b5fd', stroke: '#4c1d95', strokeWidth: 3 },
      { d: 'M41 30 C50 38 56 50 58 64', stroke: '#ede9fe', strokeWidth: 4 },
    ],
  },
  {
    id: 'canopy',
    label: '驾驶舱',
    hint: '亮晶晶的驾驶舱玻璃',
    paths: [
      { d: 'M14 76 C18 46 36 24 62 18 C82 22 90 38 90 54 C76 48 62 48 48 54 C32 60 22 68 14 76 Z', fill: '#7dd3fc', stroke: '#0369a1', strokeWidth: 3 },
      { d: 'M30 64 C36 46 48 32 62 26', stroke: '#e0f2fe', strokeWidth: 6 },
      { d: 'M22 74 C38 66 52 60 66 58', stroke: '#0ea5e9', strokeWidth: 3 },
    ],
  },
  {
    id: 'porthole',
    label: '舷窗',
    hint: '圆圆的飞机舷窗',
    paths: [
      { d: circlePath(50, 50, 38), fill: '#475569', stroke: '#1e293b', strokeWidth: 3 },
      { d: circlePath(50, 50, 28), fill: '#bae6fd', stroke: '#f8fafc', strokeWidth: 4 },
      { d: circlePath(41, 41, 7), fill: '#e0f2fe' },
      { d: circlePath(50, 16, 2.6), fill: '#e2e8f0' },
      { d: circlePath(50, 84, 2.6), fill: '#e2e8f0' },
      { d: circlePath(16, 50, 2.6), fill: '#e2e8f0' },
      { d: circlePath(84, 50, 2.6), fill: '#e2e8f0' },
    ],
  },
  {
    id: 'propeller',
    label: '螺旋桨',
    hint: '呼呼转的三叶桨',
    paths: [
      { ...PROPELLER_BLADE, rotate: 0 },
      { ...PROPELLER_BLADE, rotate: 120 },
      { ...PROPELLER_BLADE, rotate: 240 },
      { d: circlePath(50, 50, 9), fill: '#f59e0b', stroke: '#92400e', strokeWidth: 3 },
    ],
  },
  {
    id: 'flame',
    label: '尾焰',
    hint: '轰隆隆的喷气火焰',
    paths: [
      { d: 'M50 6 C72 30 78 52 70 70 C64 84 56 90 50 94 C44 90 36 84 30 70 C22 52 28 30 50 6 Z', fill: '#f97316', stroke: '#c2410c', strokeWidth: 3 },
      { d: 'M50 30 C62 46 64 58 60 70 C56 80 53 84 50 86 C47 84 44 80 40 70 C36 58 38 46 50 30 Z', fill: '#facc15' },
      { d: 'M50 54 C54 62 54 70 50 76 C46 70 46 62 50 54 Z', fill: '#fff7ed' },
    ],
  },
  {
    id: 'star',
    label: '五角星',
    hint: '亮闪闪的小星星',
    paths: [
      {
        d: 'M50 10 L60 36.2 L88 37.6 L66.2 55.3 L73.5 82.4 L50 67 L26.5 82.4 L33.8 55.3 L12 37.6 L40 36.2 Z',
        fill: '#facc15',
        stroke: '#b45309',
        strokeWidth: 3,
      },
    ],
  },
  {
    id: 'lightning',
    label: '闪电',
    hint: '啪的一下闪电',
    paths: [
      { d: 'M60 6 L24 52 L44 52 L34 94 L78 42 L56 42 Z', fill: '#facc15', stroke: '#b45309', strokeWidth: 3 },
    ],
  },
  {
    id: 'heart',
    label: '爱心',
    hint: '暖暖的小爱心',
    paths: [
      { d: 'M50 88 C16 64 8 46 16 30 C24 16 42 18 50 32 C58 18 76 16 84 30 C92 46 84 64 50 88 Z', fill: '#fb7185', stroke: '#9f1239', strokeWidth: 3 },
      { d: 'M30 32 C26 40 27 48 32 54', stroke: '#ffe4e6', strokeWidth: 5 },
    ],
  },
]

const STICKER_MAP: ReadonlyMap<StickerId, StickerDef> = new Map(
  STICKERS.map((sticker) => [sticker.id, sticker]),
)

/** 按 ID 取印章定义（ID 类型收窄，保证不会 undefined）。 */
export function getSticker(id: StickerId): StickerDef {
  const found = STICKER_MAP.get(id)
  if (!found) throw new Error(`STICKER_NOT_FOUND:${id}`)
  return found
}

/* ========================================================================== */
/* Canvas2D 绘制（预览 / 盖章共用，同一份 Path2D 缓存）                        */
/* ========================================================================== */

const pathCache = new Map<string, Path2D>()

/** path 字符串 → 缓存的 Path2D（印章几何是模块级常量，缓存永不失效）。 */
function getPath2D(d: string): Path2D {
  const cached = pathCache.get(d)
  if (cached) return cached
  const path = new Path2D(d)
  pathCache.set(d, path)
  return path
}

export interface DrawStickerOptions {
  /** 印章中心 x（目标上下文坐标系，CSS px）。 */
  x: number
  /** 印章中心 y。 */
  y: number
  /** 印章外接正方形边长（CSS px）。 */
  size: number
  /** 旋转角度（度，绕印章中心）。 */
  rotation?: number
}

/**
 * 在 2D 上下文上画一枚印章（坐标系 = 调用方当前 transform 的 CSS px）。
 * 调用方负责 save/restore 之外的一切（缩放、位置、旋转都在本函数内部完成）。
 */
export function drawSticker(
  context: CanvasRenderingContext2D,
  id: StickerId,
  options: DrawStickerOptions,
): void {
  const sticker = getSticker(id)
  const { x, y, size } = options
  const rotation = options.rotation ?? 0
  const scale = Math.max(1, size) / 100
  context.save()
  context.translate(x, y)
  if (rotation !== 0) context.rotate((rotation * Math.PI) / 180)
  context.scale(scale, scale)
  context.lineCap = 'round'
  context.lineJoin = 'round'
  for (const pathDef of sticker.paths) {
    context.save()
    if (pathDef.rotate) {
      context.translate(50, 50)
      context.rotate((pathDef.rotate * Math.PI) / 180)
      context.translate(-50, -50)
    }
    const path = getPath2D(pathDef.d)
    if (pathDef.fill) {
      context.fillStyle = pathDef.fill
      context.fill(path)
    }
    const strokeWidth = pathDef.strokeWidth ?? 0
    if (pathDef.stroke && strokeWidth > 0) {
      context.strokeStyle = pathDef.stroke
      context.lineWidth = strokeWidth
      context.stroke(path)
    }
    context.restore()
  }
  context.restore()
}

/* ========================================================================== */
/* 内联 SVG 预览（选择条 / 调整条用；与 Canvas 同一份几何）                    */
/* ========================================================================== */

export interface StickerArtProps {
  stickerId: StickerId
  /** 预览边长（px），默认 34。 */
  size?: number
  className?: string
}

/** 印章的 SVG 预览（viewBox 100×100，随容器缩放，永不糊）。 */
export function StickerArt({ stickerId, size = 34, className }: StickerArtProps) {
  const sticker = getSticker(stickerId)
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 100 100"
      aria-hidden="true"
      focusable="false"
      className={className}
      {...ROUND}
    >
      {sticker.paths.map((path, index) => (
        <path
          key={index}
          d={path.d}
          fill={path.fill ?? 'none'}
          stroke={path.stroke ?? 'none'}
          strokeWidth={path.strokeWidth ?? 0}
          strokeLinecap="round"
          strokeLinejoin="round"
          transform={path.rotate ? `rotate(${path.rotate} 50 50)` : undefined}
        />
      ))}
    </svg>
  )
}

export default STICKERS
