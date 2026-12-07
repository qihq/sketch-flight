/**
 * web/src/studio/guideTemplates.tsx —— 多模板临摹线稿素材库（v2 Step 1.4 · 文档 §2.5）
 *
 * 6 套内置轻量 SVG 线稿（手写 path，不依赖网络图片 / 外部字体）：
 *   blank 空白 · jet 经典喷气机 · biplane 复古双翼机 · rocket 太空火箭 ·
 *   helicopter 直升机 · balloon 热气球
 *
 * 视觉契约（延续 v1 GuideOverlay）：
 * - 画布 viewBox 240×150，`preserveAspectRatio="xMidYMid meet"`，铺满整张画纸；
 * - 主体线稿 = `#0284c7` 虚线（dash 12 10，线宽 3，圆头圆角），整体不透明度由用户选择；
 * - 橙色 `#f97316` 实线 accent（机头方向 / 螺旋桨 / 尾焰 / 热气球火苗）作方向提示，
 *   accent 不透明度 = min(1, 临摹不透明度 × 2.4)，25% 档也有方向感、50% 档基本实色。
 *
 * 渲染位置：GuideOverlay 仍是**盖在 3 层 canvas 之上的 DOM SVG（Layer3）**，
 * `pointer-events-none`，天然不进 `getCanvas()` 导出（AC-06）。
 */
import type { GuideTemplateId } from '../types'

/* ========================================================================== */
/* 类型                                                                       */
/* ========================================================================== */

export interface GuideTemplate {
  id: GuideTemplateId
  /** 选择条标签（2~4 字）。 */
  label: string
  /** 无障碍/提示文案。 */
  hint: string
  /** 主体虚线 path（`d`），默认蓝色虚线。 */
  ink: readonly string[]
  /** 小细节实线 path（舷窗 / 座舱 / 螺母等；虚线小圆会糊成括号，这里用细实线）。 */
  detail?: readonly string[]
  /** 橙色实线提示 path（可选）。 */
  accent?: readonly string[]
}

/** 圆点 path（viewBox 单位；用于舷窗 / 螺栓等小装饰）。 */
function dotPath(cx: number, cy: number, r: number): string {
  return `M${cx} ${cy - r} A${r} ${r} 0 1 0 ${cx} ${cy + r} A${r} ${r} 0 1 0 ${cx} ${cy - r} Z`
}

/* ========================================================================== */
/* 6 套模板                                                                   */
/* ========================================================================== */

export const GUIDE_TEMPLATES: readonly GuideTemplate[] = [
  {
    id: 'blank',
    label: '空白',
    hint: '空白画纸，自由发挥',
    ink: [],
  },
  {
    // 经典喷气机：沿用 v1 GuideOverlay 的机身形（朝右机头），保证老用户视觉连续
    id: 'jet',
    label: '喷气机',
    hint: '照着虚线画一架经典喷气机',
    ink: [
      // 机身
      'M28 82 C40 66 70 58 112 58 L168 63 C184 65 196 72 202 80 C196 88 184 95 168 97 L112 102 C70 102 40 96 28 82 Z',
      // 主翼
      'M84 94 C92 108 104 120 122 128 C104 126 86 120 72 112 Z',
      // 尾翼
      'M44 68 C34 54 28 42 28 32 C44 36 58 46 66 58',
    ],
    detail: [dotPath(150, 80, 6), dotPath(128, 80, 6)],
    accent: ['M208 80 L232 80', 'M222 70 L232 80 L222 90'],
  },
  {
    // 复古双翼机：上下两层机翼（分离清楚）+ 短支柱 + 开放座舱 + 机头螺旋桨
    id: 'biplane',
    label: '双翼机',
    hint: '上下两层机翼的复古小飞机',
    ink: [
      // 机身（朝右机头）
      'M28 84 C40 72 66 64 100 64 L148 66 C168 68 180 74 187 84 C180 94 168 100 148 102 L100 104 C66 104 40 96 28 84 Z',
      // 上层机翼（机身上方，留出空隙）
      'M66 36 L182 36 C188 36 190 42 186 46 L70 48 C64 48 62 38 66 36 Z',
      // 下层机翼（机身下方）
      'M66 112 L182 112 C188 112 190 118 186 122 L70 124 C64 124 62 114 66 112 Z',
      // 支柱：只画机身外的上下两小段，避免乱线穿过机身
      'M92 48 L92 64',
      'M92 104 L92 112',
      'M158 46 L158 64',
      'M158 102 L158 112',
      // 垂直尾翼
      'M40 76 C30 64 26 52 28 42 C40 48 52 60 58 72',
    ],
    detail: [
      // 开放座舱：飞行员脑袋 + 小风挡 + 机头螺母
      dotPath(104, 58, 6),
      'M112 62 C117 57 124 57 129 62',
      dotPath(182, 84, 3),
    ],
    accent: ['M196 66 C206 76 206 92 196 102', dotPath(196, 84, 3.5)],
  },
  {
    // 太空火箭：竖直机身 + 圆窗 + 尾翼 + 火焰
    id: 'rocket',
    label: '火箭',
    hint: '竖起来冲天的太空火箭',
    ink: [
      // 机身
      'M120 16 C132 32 138 54 138 76 L138 104 L102 104 L102 76 C102 54 108 32 120 16 Z',
      // 圆窗
      dotPath(120, 58, 10),
      dotPath(120, 58, 4.5),
      // 左右尾翼
      'M102 82 C88 90 82 104 82 118 C92 112 100 108 102 102 Z',
      'M138 82 C152 90 158 104 158 118 C148 112 140 108 138 102 Z',
      // 喷口
      'M104 104 L136 104',
      // 小星星装饰
      dotPath(64, 48, 2.5),
      dotPath(178, 66, 3),
      dotPath(150, 26, 2),
    ],
    accent: [
      'M106 108 C112 124 118 130 120 140 C122 130 128 124 134 108',
      'M114 108 C117 118 119 122 120 128 C121 122 123 118 126 108',
    ],
  },
  {
    // 直升机：机身 + 尾梁 + 尾桨 + 主旋翼 + 起落架
    id: 'helicopter',
    label: '直升机',
    hint: '头顶大风车的直升机',
    ink: [
      // 机身
      'M54 88 C64 74 86 66 110 66 C134 66 152 72 164 84 C168 88 168 94 162 97 L146 101 L98 103 C76 103 60 97 54 88 Z',
      // 驾驶舱玻璃
      'M136 74 C146 78 152 84 154 90',
      // 尾梁
      'M56 88 L22 80',
      // 垂直尾翼
      'M22 80 C20 70 20 62 24 56 C30 62 34 70 34 78',
      // 尾桨
      dotPath(14, 60, 5),
      'M8 60 L20 60',
      'M14 54 L14 66',
      // 主旋翼：桅杆 + 大桨叶
      'M118 66 L118 46',
      'M60 46 L180 46',
      'M86 52 L106 42',
      // 起落架
      'M94 104 L94 118',
      'M150 100 L150 118',
      'M78 118 L166 118',
    ],
    accent: [dotPath(118, 46, 3.5), 'M104 56 L104 46', 'M132 56 L132 46'],
  },
  {
    // 热气球：球体 + 分瓣线 + 吊篮 + 绳索 + 火苗
    id: 'balloon',
    label: '热气球',
    hint: '慢慢飘的热气球',
    ink: [
      // 球体
      'M120 20 C152 20 174 44 174 72 C174 96 152 112 136 122 L104 122 C88 112 66 96 66 72 C66 44 88 20 120 20 Z',
      // 分瓣线
      'M120 20 C112 48 110 92 116 122',
      'M120 20 C128 48 130 92 124 122',
      'M93 28 C84 58 84 100 98 120',
      'M147 28 C156 58 156 100 142 120',
      // 吊篮
      'M104 128 L136 128 L132 144 L108 144 Z',
      // 绳索
      'M103 122 L108 128',
      'M137 122 L132 128',
    ],
    accent: ['M120 108 C124 113 124 118 120 121 C116 118 116 113 120 108 Z'],
  },
]

const TEMPLATE_MAP: ReadonlyMap<GuideTemplateId, GuideTemplate> = new Map(
  GUIDE_TEMPLATES.map((template) => [template.id, template]),
)

/** 按 ID 取模板（未知 ID 回退喷气机，保证旧草稿/坏状态也有线稿可看）。 */
export function getGuideTemplate(id: GuideTemplateId): GuideTemplate {
  return TEMPLATE_MAP.get(id) ?? GUIDE_TEMPLATES[1]
}

/* ========================================================================== */
/* 渲染（GuideOverlay / 选择条缩略图共用）                                     */
/* ========================================================================== */

export interface GuideTemplatePathsProps {
  templateId: GuideTemplateId
  /** 主体虚线整组不透明度。 */
  inkOpacity: number
  /** 橙色 accent 整组不透明度。 */
  accentOpacity: number
  /** 主线条宽（缩略图需要更粗才看得清），默认 3。 */
  strokeWidth?: number
}

/** 输出 240×150 坐标系下的一组 `<g>`，放在调用方的 `<svg>` 里。 */
export function GuideTemplatePaths({
  templateId,
  inkOpacity,
  accentOpacity,
  strokeWidth = 3,
}: GuideTemplatePathsProps) {
  const template = getGuideTemplate(templateId)
  if (template.ink.length === 0 && !template.accent && !template.detail) return null
  return (
    <>
      {template.ink.length > 0 ? (
        <g
          fill="none"
          stroke="#0284c7"
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeDasharray="12 10"
          opacity={inkOpacity}
        >
          {template.ink.map((d, index) => (
            <path key={index} d={d} />
          ))}
        </g>
      ) : null}
      {template.detail && template.detail.length > 0 ? (
        <g
          fill="none"
          stroke="#0369a1"
          strokeWidth={Math.max(2, strokeWidth * 0.8)}
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity={inkOpacity}
        >
          {template.detail.map((d, index) => (
            <path key={index} d={d} />
          ))}
        </g>
      ) : null}
      {template.accent && template.accent.length > 0 ? (
        <g
          fill="none"
          stroke="#f97316"
          strokeWidth={strokeWidth * 1.15}
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity={accentOpacity}
        >
          {template.accent.map((d, index) => (
            <path key={index} d={d} />
          ))}
        </g>
      ) : null}
    </>
  )
}

export interface GuideTemplateThumbProps {
  templateId: GuideTemplateId
  /** SVG 显示边长（正方形，240×150 画布会等比内缩）。 */
  size?: number
}

/** 选择条缩略图：与画纸同一份 path，线条加粗到缩略尺寸下可辨认。 */
export function GuideTemplateThumb({ templateId, size = 44 }: GuideTemplateThumbProps) {
  if (templateId === 'blank') {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox="0 0 240 150"
        aria-hidden="true"
        focusable="false"
      >
        <rect
          x="22"
          y="20"
          width="196"
          height="110"
          rx="16"
          fill="none"
          stroke="#94a3b8"
          strokeWidth={7}
          strokeDasharray="14 12"
          opacity={0.65}
        />
      </svg>
    )
  }
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 240 150"
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
      focusable="false"
    >
      <GuideTemplatePaths
        templateId={templateId}
        inkOpacity={1}
        accentOpacity={1}
        strokeWidth={7}
      />
    </svg>
  )
}

export default GUIDE_TEMPLATES
