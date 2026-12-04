/**
 * web/src/studio/ToolDock.tsx —— 底部工具坞（T08 · CONTRACT §B.13 `ToolDockProps`）
 *
 * 内容（UI.md §2.3 / §3.8–3.10 / FR-17）：
 *   10 色蜡笔色盘｜3 档笔粗（细 6 / 中 14 / 粗 26）｜橡皮（琥珀激活态）｜撤销（≥20 步）｜清空（warn 色）。
 * 换行：可用宽 ≥520 单行 10 色；手机强制 5×2（`w-[272px]`，272 = 5×48 + 4×8）。
 * 二次确认不在这里做：清空按钮只抛 `onClear()`，由 StudioOverlay 弹 Modal（C-26/C-27）。
 * 纯展示：状态与回调全部来自 props（StudioState 由 StudioOverlay 持有）。
 */
import type * as React from 'react'
import { BrushSizePicker, ColorSwatch, Eraser, Trash2, Undo2, cx } from '../ui'
import type { BrushSize as UiBrushSize } from '../ui'
import type { BrushSize, StudioState, StudioTool } from '../types'

export interface ToolDockProps {
  state: StudioState
  onColor(color: string): void
  onSize(size: 6 | 14 | 26): void
  onTool(tool: StudioTool): void
  onUndo(): void
  onClear(): void
  canUndo: boolean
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

/** 橡皮开关（UI.md §3.10：琥珀激活态 + aria-pressed 双通道；桌面带文字）。 */
function EraserToggle({ active, onClick }: { active: boolean; onClick(): void }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      aria-label={active ? '橡皮擦，已开启' : '橡皮擦，已关闭'}
      onClick={onClick}
      className={cx(
        'inline-flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-full border px-3 select-none touch-manipulation',
        'text-[16px] font-bold transition-[background-color,color,transform] duration-150 motion-reduce:transition-none active:scale-95',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
        active
          ? 'border-[color:var(--amber-line)] bg-[color:var(--amber-bg)] text-[color:var(--amber-fg)]'
          : 'border-[color:var(--paper-dot)] bg-[color:var(--paper)] text-[color:var(--ink-soft)]',
      )}
    >
      <Eraser size={18} />
      <span>橡皮</span>
    </button>
  )
}

/** 坞内 44×44 图标按钮（撤销 / 清空；清空用 warn 语义色，IconButton 无 tone 参数）。 */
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

export function ToolDock({ state, onColor, onSize, onTool, onUndo, onClear, canUndo }: ToolDockProps) {
  return (
    <footer
      aria-label="画室工具坞"
      style={{ paddingBottom: 'max(12px, var(--safe-bottom))' }}
      className="relative z-20 border-t border-[color:var(--paper-dot)] bg-[color:var(--glass-bg-strong)] px-4 pt-2 shadow-[0_-4px_20px_rgba(15,23,42,0.06)] md:h-[88px] md:pt-0"
    >
      <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 md:h-full md:flex-nowrap md:justify-between">
        {/* 左：10 色色盘（手机强制 5+5 两行，永不横向滚动） */}
        <div className="w-[272px] max-w-full md:w-auto">
          <ColorSwatch value={state.color} onChange={onColor} disabled={false} />
        </div>

        {/* 右：笔粗 / 橡皮 / 撤销 / 清空 */}
        <div className="flex items-center gap-2 md:gap-3">
          <BrushSizePicker
            value={SIZE_TO_UI[state.brushSize]}
            onChange={(value) => onSize(UI_TO_SIZE[value])}
          />

          <EraserToggle
            active={state.tool === 'eraser'}
            onClick={() => onTool(state.tool === 'eraser' ? 'pen' : 'eraser')}
          />

          <DockIconButton label={canUndo ? '撤销最后一笔' : '没有可撤销的笔画'} onClick={onUndo} disabled={!canUndo}>
            <Undo2 size={20} />
          </DockIconButton>

          <DockIconButton label="清空整张画纸" onClick={onClear} tone="warn">
            <Trash2 size={20} />
          </DockIconButton>
        </div>
      </div>
    </footer>
  )
}

export default ToolDock
