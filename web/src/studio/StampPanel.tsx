/**
 * web/src/studio/StampPanel.tsx —— 贴纸调整控制条（v2 Step 1.4 · 文档 §2.4）
 *
 * 时机：点选一枚贴纸后，贴纸出现在画纸中央（Layer2 预览）；本控制条在舞台底部浮出，
 *   提供「大小 / 角度」两个滑杆 +「盖章确认」「取消」两个按钮（热区均 ≥44px）。
 * 位置：绝对定位在舞台底部居中（不改变画纸尺寸 / 不触发画板 resize），
 *   拖贴纸时手指主要活动在画纸中部，不会被本浮条挡住。
 * 语义：确认 = 光栅化合并进 Layer1 并压入撤销快照（DrawingBoard.commitStamp）；
 *       取消 = 清空 Layer2 预览（DrawingBoard.cancelStamp）。状态由 StudioOverlay 持有。
 */
import { Slider } from '../ui'
import { StickerArt, type StickerId } from './stickers'

export interface StampPanelProps {
  stickerId: StickerId
  /** 缩放倍率 0.5 ~ 2（滑杆用 50 ~ 200 百分比展示）。 */
  scale: number
  /** 旋转角度 -180 ~ 180（度）。 */
  rotation: number
  onScale(scale: number): void
  onRotation(rotation: number): void
  onConfirm(): void
  onCancel(): void
}

/** 底部紧凑主按钮（h-11 = 44px 热区；不用 BigButton 的 120px 最小宽，避免小屏换行过多）。 */
function MiniButton({
  label,
  onClick,
  tone,
}: {
  label: string
  onClick(): void
  tone: 'success' | 'secondary'
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={[
        'inline-flex h-11 shrink-0 items-center justify-center rounded-full px-3.5 text-[15px] font-bold',
        'select-none touch-manipulation transition-transform duration-150 motion-reduce:transition-none active:scale-95',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
        tone === 'success'
          ? 'bg-[image:linear-gradient(90deg,var(--success-from),var(--success-to))] text-white shadow-[0_6px_16px_rgba(4,120,87,0.24)]'
          : 'bg-[#f1f5f9] text-[color:var(--ink)]',
      ].join(' ')}
    >
      {label}
    </button>
  )
}

export function StampPanel({
  stickerId,
  scale,
  rotation,
  onScale,
  onRotation,
  onConfirm,
  onCancel,
}: StampPanelProps) {
  return (
    <section
      role="region"
      aria-label="贴纸调整"
      data-testid="studio-stamp-panel"
      className="glass-pill pointer-events-auto absolute bottom-2 left-1/2 z-30 flex w-[min(720px,calc(100%_-_16px))] -translate-x-1/2 flex-wrap items-center justify-center gap-x-2 gap-y-1 px-2 py-1.5"
    >
      <span className="hidden items-center gap-1 pr-1 sm:inline-flex" aria-hidden="true">
        <StickerArt stickerId={stickerId} size={26} />
        <span className="text-[13px] font-bold text-[color:var(--ink-soft)]">贴纸</span>
      </span>

      <div className="w-[142px] max-w-[42%] shrink-0">
        <Slider
          label="大小"
          value={Math.round(scale * 100)}
          min={50}
          max={200}
          step={5}
          unit="%"
          onChange={(value) => onScale(value / 100)}
        />
      </div>

      <div className="w-[142px] max-w-[42%] shrink-0">
        <Slider
          label="角度"
          value={Math.round(rotation)}
          min={-180}
          max={180}
          step={5}
          unit="°"
          onChange={onRotation}
        />
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <MiniButton label="盖章确认" tone="success" onClick={onConfirm} />
        <MiniButton label="取消" tone="secondary" onClick={onCancel} />
      </div>
    </section>
  )
}

export default StampPanel
