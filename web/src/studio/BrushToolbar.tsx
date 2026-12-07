/**
 * web/src/studio/BrushToolbar.tsx —— 笔刷 / 橡皮 / 油漆桶 / 贴纸工具条（v2 Step 1.2 / 1.3 / 1.4）
 *
 * 内容：4 种儿童笔刷（蜡笔 / 马克笔 / 彩虹笔 / 星尘笔）+ 橡皮 + 油漆桶 + 贴纸印章。
 * 热区：每个按钮 48×48（≥44px，UI.md §4.1 舒适热区）；手机只显示图标，≥sm 显示文字。
 * 纯展示：状态与回调全部来自 props（StudioState 由 StudioOverlay 持有）。
 */
import type * as React from 'react'
import { cx } from '../ui'
import type { BrushKind, StudioState } from '../types'
import {
  CrayonIcon,
  EraserIcon,
  MarkerIcon,
  PaintBucketIcon,
  RainbowIcon,
  SparkleIcon,
  StickerIcon,
} from './studioIcons'

export interface BrushToolbarProps {
  brushKind: BrushKind
  tool: StudioState['tool']
  onBrush(kind: BrushKind): void
  onEraser(): void
  onFill(): void
  /** v2 Step 1.4：贴纸 / 印章工具。 */
  onSticker(): void
}

interface ToolButtonProps {
  active: boolean
  label: string
  hint: string
  onClick(): void
  tone?: 'accent' | 'amber'
  children: React.ReactNode
}

/** 工具按钮：44px+ 热区、aria-pressed 双通道、按下缩放反馈。 */
function ToolButton({
  active,
  label,
  hint,
  onClick,
  tone = 'accent',
  children,
}: ToolButtonProps) {
  return (
    <button
      type="button"
      aria-pressed={active}
      aria-label={`${label}：${hint}`}
      title={`${label}：${hint}`}
      onClick={onClick}
      className={cx(
        'inline-flex h-12 min-w-12 shrink-0 items-center justify-center gap-1.5 rounded-full border px-2.5',
        'text-[13px] font-bold select-none touch-manipulation',
        'transition-[background-color,color,transform,box-shadow] duration-150 motion-reduce:transition-none',
        'active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
        active
          ? tone === 'amber'
            ? 'border-[color:var(--amber-line)] bg-[color:var(--amber-bg)] text-[color:var(--amber-fg)] shadow-[var(--shadow-soft)]'
            : 'border-[#7dd3fc] bg-[color:var(--accent-bg)] text-[color:var(--accent)] shadow-[var(--shadow-soft)]'
          : 'border-[color:var(--paper-dot)] bg-[color:var(--paper)] text-[color:var(--ink-soft)]',
      )}
    >
      <span aria-hidden="true" className="inline-flex shrink-0 items-center">
        {children}
      </span>
      <span className="hidden sm:inline">{label}</span>
    </button>
  )
}

const BRUSH_OPTIONS: readonly {
  kind: BrushKind
  label: string
  hint: string
  icon: React.ReactNode
}[] = [
  { kind: 'crayon', label: '蜡笔', hint: '颗粒感，默认笔刷', icon: <CrayonIcon size={20} /> },
  { kind: 'marker', label: '马克笔', hint: '半透明叠色', icon: <MarkerIcon size={20} /> },
  { kind: 'rainbow', label: '彩虹笔', hint: '一路画出彩虹色', icon: <RainbowIcon size={20} /> },
  { kind: 'sparkle', label: '星尘笔', hint: '撒一串小星星', icon: <SparkleIcon size={20} /> },
]

export function BrushToolbar({ brushKind, tool, onBrush, onEraser, onFill, onSticker }: BrushToolbarProps) {
  return (
    <div
      role="toolbar"
      aria-label="画笔工具"
      className="flex w-full max-w-full shrink-0 items-center gap-1.5 overflow-x-auto overscroll-x-contain px-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:w-auto sm:overflow-visible sm:px-0"
    >
      {BRUSH_OPTIONS.map((option) => (
        <ToolButton
          key={option.kind}
          active={tool === 'pen' && brushKind === option.kind}
          label={option.label}
          hint={option.hint}
          onClick={() => onBrush(option.kind)}
        >
          {option.icon}
        </ToolButton>
      ))}
      <span aria-hidden="true" className="mx-0.5 h-7 w-px bg-[color:var(--paper-dot)]" />
      <ToolButton
        active={tool === 'eraser'}
        label="橡皮"
        hint="擦掉画错的地方"
        tone="amber"
        onClick={onEraser}
      >
        <EraserIcon size={20} />
      </ToolButton>
      <ToolButton
        active={tool === 'fill'}
        label="油漆桶"
        hint="点一下给封闭区域填色"
        tone="amber"
        onClick={onFill}
      >
        <PaintBucketIcon size={20} />
      </ToolButton>
      <ToolButton
        active={tool === 'stamp'}
        label="贴纸"
        hint="盖一枚飞机部件或小装饰"
        tone="amber"
        onClick={onSticker}
      >
        <StickerIcon size={20} />
      </ToolButton>
    </div>
  )
}

export default BrushToolbar
