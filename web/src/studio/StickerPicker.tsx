/**
 * web/src/studio/StickerPicker.tsx —— 贴纸 / 印章选择条（v2 Step 1.4 · 文档 §2.4）
 *
 * 入口：底部工具坞「贴纸」按钮（StudioTool='stamp'）→ 未盖章时在画纸舞台底部浮出本选择条。
 * 位置：绝对定位在舞台（stage）底部居中，不改变画纸尺寸、不触发画板 resize；
 *   贴纸工具下画纸不产生笔迹，因此短暂覆盖底部一小条不影响作画。
 * 内容：10 枚内置印章按钮（48×48，热区 ≥44px，窄屏横向滚动）+ 提示 + 关闭（切回画笔）。
 * 纯展示：状态与回调由 StudioOverlay 持有。
 */
import { IconButton, X } from '../ui'
import { STICKERS, StickerArt, type StickerId } from './stickers'

export interface StickerPickerProps {
  onPick(id: StickerId): void
  /** 关闭选择条并退出贴纸工具（切回画笔，避免「点了没反应」）。 */
  onClose(): void
  /** 当前是否正在被使用（选中态视觉），一般传最近一次选过的印章。 */
  recentId?: StickerId | null
}

export function StickerPicker({ onPick, onClose, recentId = null }: StickerPickerProps) {
  return (
    <section
      role="region"
      aria-label="贴纸印章选择"
      data-testid="studio-sticker-bar"
      className="glass-pill pointer-events-auto absolute bottom-2 left-1/2 z-30 flex w-[min(720px,calc(100%_-_16px))] -translate-x-1/2 flex-col gap-1 px-2 py-1.5"
    >
      <div className="flex items-center gap-1.5 px-1">
        <span className="text-[13px] leading-4 font-bold text-[color:var(--ink-soft)]">
          贴纸印章 · 点一枚开始
        </span>
        <div className="ml-auto">
          <IconButton ariaLabel="收起贴纸，回到画笔" onClick={onClose}>
            <X size={18} />
          </IconButton>
        </div>
      </div>

      <div
        role="group"
        aria-label="内置贴纸"
        className="flex snap-x snap-proximity items-center gap-1.5 overflow-x-auto overscroll-x-contain px-0.5 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {STICKERS.map((sticker) => (
          <button
            key={sticker.id}
            type="button"
            aria-label={`贴纸：${sticker.label}`}
            title={sticker.hint}
            data-testid={`studio-sticker-${sticker.id}`}
            onClick={() => onPick(sticker.id)}
            className={[
              'inline-grid size-12 shrink-0 snap-start place-items-center rounded-2xl border',
              'select-none touch-manipulation transition-transform duration-150 motion-reduce:transition-none',
              'active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
              recentId === sticker.id
                ? 'border-[#7dd3fc] bg-[color:var(--accent-bg)] shadow-[var(--shadow-soft)]'
                : 'border-[color:var(--paper-dot)] bg-[color:var(--paper)]',
            ].join(' ')}
          >
            <StickerArt stickerId={sticker.id} size={32} />
          </button>
        ))}
      </div>
    </section>
  )
}

export default StickerPicker
