/**
 * web/src/studio/CutoutPanel.tsx —— 白纸去底微调浮条（T08 · CONTRACT §B.13 `CutoutPanelProps`）
 *
 * 入口：照片导入后出现在画纸顶部（FR-14 / UI.md §2.3）：
 *   玻璃底、宽 min(560px, calc(100% - 32px))、绝对定位 top 12、水平居中；
 *   内容 = Slider（15–95，默认 42，实时预览）+「完成去底」按钮 +「取消」。
 * 纯展示：阈值状态在 StudioOverlay；重算节流 60ms 也在 StudioOverlay（本组件只报值）。
 */
import { BigButton, IconButton, Loader2, Slider, X } from '../ui'

export interface CutoutPanelProps {
  threshold: number
  onThreshold(v: number): void
  onConfirm(): void
  onCancel(): void
  /** 正在重算预览（滑杆拖动中）：显示 spinner 并禁用「完成去底」。 */
  recalcing: boolean
}

export function CutoutPanel({ threshold, onThreshold, onConfirm, onCancel, recalcing }: CutoutPanelProps) {
  return (
    <section
      role="region"
      aria-label="白纸去底微调"
      aria-busy={recalcing || undefined}
      className="glass-pill pointer-events-auto absolute left-1/2 top-3 z-30 flex w-[min(560px,calc(100%_-_32px))] -translate-x-1/2 flex-wrap items-center justify-center gap-x-3 gap-y-1 px-3 py-2 sm:flex-nowrap"
    >
      <div className="w-[190px] max-w-full shrink-0">
        <Slider
          value={threshold}
          onChange={onThreshold}
          min={15}
          max={95}
          step={1}
          label="白纸去底强度"
          disabled={false}
        />
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <BigButton
          variant="primary"
          size="md"
          disabled={recalcing}
          ariaLabel="完成去底，把照片画进画纸"
          icon={recalcing ? <Loader2 size={20} className="animate-spin motion-reduce:animate-none" /> : undefined}
          onClick={onConfirm}
        >
          完成去底
        </BigButton>
        <IconButton ariaLabel="取消，不导入这张照片" onClick={onCancel}>
          <X size={20} />
        </IconButton>
      </div>
    </section>
  )
}

export default CutoutPanel
