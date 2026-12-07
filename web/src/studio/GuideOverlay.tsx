/**
 * web/src/studio/GuideOverlay.tsx —— 临摹参考层（T08 · SPEC FR-12 / UI.md §2.3；v2 Layer3）
 *
 * 视觉：可选 6 套卡通飞机线稿模板（v2 · 文档 §2.5），主体为 `#0284c7` 虚线（dash 12 10）
 *   + 橙色机头方向提示；整层不透明度支持 0% / 25% / 50% 三档（`state.guideOpacity`）。
 * 渲染：绝对定位 SVG，作为**Layer3 叠在 3 张 canvas 之上**（v2 · 文档 §2.1 图层表顺序）；
 *   `pointer-events-none` 不拦笔，不透明度由 SVG 自身 opacity 控制。
 * 导出：导出只取 Layer0+Layer1 合成的 canvas（DrawingBoard.getCanvas()），本 SVG 天然不进导出（AC-06）。
 * 可见性：`visible=false`（顶栏「临摹线」关）、`template='blank'` 或 `opacity<=0` 时不渲染任何内容。
 */
import type { GuideTemplateId } from '../types'
import { cx } from '../ui'
import { GuideTemplatePaths } from './guideTemplates'

export interface GuideOverlayProps {
  visible: boolean
  /** 当前临摹模板（默认喷气机，兼容 v1 单一临摹线）。 */
  template?: GuideTemplateId
  /** 临摹线不透明度（0 / 0.25 / 0.5 三档；0 = 看不见）。 */
  opacity?: number
  className?: string
}

/** accent（橙色方向线）相对主体的不透明度：25% 档也能看清方向，50% 档基本实色。 */
function accentOpacityFor(inkOpacity: number): number {
  return Math.min(1, inkOpacity * 2.4)
}

export function GuideOverlay({
  visible,
  template = 'jet',
  opacity = 0.25,
  className,
}: GuideOverlayProps) {
  const safeOpacity = Number.isFinite(opacity) ? Math.min(1, Math.max(0, opacity)) : 0
  if (!visible || template === 'blank' || safeOpacity <= 0) return null
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      data-testid="studio-guide-overlay"
      data-guide-template={template}
      data-guide-opacity={safeOpacity}
      viewBox="0 0 240 150"
      preserveAspectRatio="xMidYMid meet"
      className={cx('pointer-events-none absolute inset-0 z-[4] h-full w-full', className)}
    >
      <GuideTemplatePaths
        templateId={template}
        inkOpacity={safeOpacity}
        accentOpacity={accentOpacityFor(safeOpacity)}
        strokeWidth={3}
      />
    </svg>
  )
}

export default GuideOverlay
