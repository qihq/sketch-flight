/**
 * web/src/studio/GuideOverlay.tsx —— 临摹线（T08 · SPEC FR-12 / UI.md §2.3）
 *
 * 视觉：25% 透明卡通飞机虚线轮廓（`#0284c7`，dash 12 10）+ 向右的橙色机头提示箭头（`#f97316`）。
 * 渲染：绝对定位 SVG，垫在画布**底层**（画布透明，笔迹覆盖其上）。
 * 导出：导出只取 canvas（DrawingBoard 的主画布），本 SVG 天然不进导出（AC-06）。
 */
import { cx } from '../ui'

export interface GuideOverlayProps {
  visible: boolean
  className?: string
}

export function GuideOverlay({ visible, className }: GuideOverlayProps) {
  if (!visible) return null
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      data-testid="studio-guide-overlay"
      viewBox="0 0 240 150"
      preserveAspectRatio="xMidYMid meet"
      className={cx('pointer-events-none absolute inset-0 z-0 h-full w-full', className)}
    >
      <g
        fill="none"
        stroke="#0284c7"
        strokeWidth={3}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeDasharray="12 10"
        opacity={0.25}
      >
        {/* 机身（朝右机头） */}
        <path d="M28 82 C40 66 70 58 112 58 L168 63 C184 65 196 72 202 80 C196 88 184 95 168 97 L112 102 C70 102 40 96 28 82 Z" />
        {/* 主翼 */}
        <path d="M84 94 C92 108 104 120 122 128 C104 126 86 120 72 112 Z" />
        {/* 尾翼 */}
        <path d="M44 68 C34 54 28 42 28 32 C44 36 58 46 66 58" />
        {/* 舷窗 */}
        <circle cx="150" cy="80" r="6" />
        <circle cx="128" cy="80" r="6" />
      </g>
      {/* 橙色机头箭头：向右 */}
      <g stroke="#f97316" strokeWidth={4} strokeLinecap="round" strokeLinejoin="round" fill="none" opacity={0.9}>
        <path d="M208 80 L232 80" />
        <path d="M222 70 L232 80 L222 90" />
      </g>
    </svg>
  )
}

export default GuideOverlay
