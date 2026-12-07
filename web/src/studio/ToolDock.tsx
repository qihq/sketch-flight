/**
 * web/src/studio/ToolDock.tsx —— 底部工具坞（T08 · CONTRACT §B.13 `ToolDockProps`；v2 扩展）
 *
 * 内容（UI.md §2.3 / §3.8–3.10 / FR-17 + v2 文档 §2.2 / §2.3 / §2.6）：
 *   第一行：4 种笔刷 + 橡皮 + 油漆桶（BrushToolbar）｜3 档笔粗（细 6 / 中 14 / 粗 26）
 *           ｜撤销（≥20 步）｜重做（v2）｜清空（warn 色）；
 *   第二行：10 色蜡笔色盘（手机强制 5×2 = `w-[272px]`，永不横向滚动）。
 * 热区：笔刷 / 油漆桶 / 橡皮 48px，撤销 / 重做 / 清空 48px，色盘 48px（均 ≥44px）。
 * 二次确认不在这里做：清空按钮只抛 `onClear()`，由 StudioOverlay 弹 Modal（C-26/C-27）。
 * 纯展示：状态与回调全部来自 props（StudioState 由 StudioOverlay 持有）。
 */
import type * as React from 'react'
import { BrushSizePicker, ColorSwatch, Trash2, Undo2, cx } from '../ui'
import type { BrushSize as UiBrushSize } from '../ui'
import type { BrushKind, BrushSize, StudioState, StudioTool } from '../types'
import { BrushToolbar } from './BrushToolbar'
import { RedoIcon } from './studioIcons'

export interface ToolDockProps {
  state: StudioState
  onColor(color: string): void
  onSize(size: BrushSize): void
  onTool(tool: StudioTool): void
  /** v2：切换笔刷种类（自动切回画笔工具）。 */
  onBrush(kind: BrushKind): void
  /** v2 Step 1.4：贴纸 / 印章工具。 */
  onSticker(): void
  onUndo(): void
  /** v2：重做。 */
  onRedo(): void
  onClear(): void
  canUndo: boolean
  canRedo: boolean
}

const SIZE_TO_UI: Record<BrushSize, UiBrushSize> = {
  6: 'thin',
  14: 'medium',
  26: 'thick',
}

const UI_TO_SIZE: Record<UiBrushSize, BrushSize> = {
  thin: 6,
  medium: 14,
  thick: 26,
}

/** 坞内 48×48 图标按钮（撤销 / 重做 / 清空；清空用 warn 语义色）。 */
function DockIconButton({
  label,
  onClick,
  disabled = false,
  tone = 'normal',
  children,
}: {
  label: string
  onClick(): void
  disabled?: boolean
  tone?: 'normal' | 'warn'
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={cx(
        'inline-grid size-12 shrink-0 place-items-center rounded-full select-none touch-manipulation',
        'transition-transform duration-150 ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
        'active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
        'disabled:opacity-45 disabled:cursor-not-allowed disabled:active:scale-100',
        tone === 'warn'
          ? 'bg-[color:var(--warn-bg)] text-[color:var(--warn-fg)]'
          : 'bg-transparent text-[color:var(--ink-soft)] hover:bg-[rgba(15,23,42,0.06)]',
      )}
    >
      {children}
    </button>
  )
}

export function ToolDock({
  state,
  onColor,
  onSize,
  onTool,
  onBrush,
  onSticker,
  onUndo,
  onRedo,
  onClear,
  canUndo,
  canRedo,
}: ToolDockProps) {
  return (
    <footer
      aria-label="画室工具坞"
      style={{ paddingBottom: 'max(12px, var(--safe-bottom))' }}
      className="relative z-20 border-t border-[color:var(--paper-dot)] bg-[color:var(--glass-bg-strong)] px-3 pt-2 shadow-[0_-4px_20px_rgba(15,23,42,0.06)]"
    >
      <div className="flex flex-col items-center gap-1.5">
        {/* 第一行：笔刷工具 + 笔粗 + 撤销/重做/清空 */}
        <div className="flex w-full flex-wrap items-center justify-center gap-x-3 gap-y-1.5">
          <BrushToolbar
            brushKind={state.brushKind}
            tool={state.tool}
            onBrush={onBrush}
            onEraser={() => onTool('eraser')}
            onFill={() => onTool('fill')}
            onSticker={onSticker}
          />

          <span aria-hidden="true" className="hidden h-7 w-px bg-[color:var(--paper-dot)] sm:block" />

          <BrushSizePicker
            value={SIZE_TO_UI[state.brushSize]}
            onChange={(value) => onSize(UI_TO_SIZE[value])}
          />

          <DockIconButton
            label={canUndo ? '撤销上一步' : '没有可撤销的操作'}
            onClick={onUndo}
            disabled={!canUndo}
          >
            <Undo2 size={20} />
          </DockIconButton>

          <DockIconButton
            label={canRedo ? '重做下一步' : '没有可重做的操作'}
            onClick={onRedo}
            disabled={!canRedo}
          >
            <RedoIcon size={20} />
          </DockIconButton>

          <DockIconButton label="清空整张画纸" onClick={onClear} tone="warn">
            <Trash2 size={20} />
          </DockIconButton>
        </div>

        {/* 第二行：10 色色盘（手机 5+5 两行，永不横向滚动） */}
        <div className="w-[272px] max-w-full sm:w-auto">
          <ColorSwatch value={state.color} onChange={onColor} disabled={false} />
        </div>
      </div>
    </footer>
  )
}

export default ToolDock
