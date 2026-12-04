/**
 * BrushSizePicker —— 3 档笔触选择（UI.md §3.9）
 *
 * props 来源：CONTRACT.md §B.13 未定义该组件（UI.md §3.0 将它列为 ToolDock 内部子组件），
 *   故按 UI.md §3.9 规格推导：三档 thin/medium/thick = 实际笔宽 6 / 14 / 26（SPEC FR-17），
 *   按钮内预览圆点直径 8 / 14 / 22；按钮 44×44、选中态 = 白底 + 2px accent 环 + soft 阴影。
 * 无障碍：容器 role="radiogroup" aria-label="笔触粗细"；按钮 role="radio" aria-checked；
 *   ←/→/↑/↓ 切换、Home/End 跳首尾（roving tabindex，与 §3.8 ColorSwatch 键盘模型一致）。
 * 文案：细笔 / 中笔 / 粗笔（§3.9），可由 ariaLabel 整体覆盖。
 */
import { useRef } from 'react';
import type * as React from 'react';
import { cx } from './cx';

/** 笔触档位 */
export type BrushSize = 'thin' | 'medium' | 'thick';

export interface BrushSizePickerProps {
  value: BrushSize;
  onChange(v: BrushSize): void;
  disabled?: boolean;
  className?: string;
  /** 默认「笔触粗细」 */
  ariaLabel?: string;
}

/** 三档规格（UI.md §3.9；笔宽逐字取 SPEC FR-17） */
const OPTIONS: readonly {
  value: BrushSize;
  label: string;
  width: number;
  dot: number;
}[] = [
  { value: 'thin', label: '细笔', width: 6, dot: 8 },
  { value: 'medium', label: '中笔', width: 14, dot: 14 },
  { value: 'thick', label: '粗笔', width: 26, dot: 22 },
] as const;

export function BrushSizePicker({
  value,
  onChange,
  disabled = false,
  className,
  ariaLabel = '笔触粗细',
}: BrushSizePickerProps) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeIndex = OPTIONS.findIndex((option) => option.value === value);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const count = OPTIONS.length;
    const current = activeIndex >= 0 ? activeIndex : 0;
    let next = current;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowUp':
        next = (current - 1 + count) % count;
        break;
      case 'ArrowRight':
      case 'ArrowDown':
        next = (current + 1) % count;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = count - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const option = OPTIONS[next];
    if (!option) return;
    onChange(option.value);
    buttonRefs.current[next]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
      className={cx(
        'inline-flex items-center gap-1 rounded-full bg-[#f1f5f9] p-1 select-none',
        className,
      )}
    >
      {OPTIONS.map((option, index) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            ref={(node) => {
              buttonRefs.current[index] = node;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={`${option.label}（笔宽 ${option.width}）`}
            disabled={disabled}
            tabIndex={selected || (activeIndex < 0 && index === 0) ? 0 : -1}
            onClick={() => onChange(option.value)}
            className={cx(
              'grid size-11 place-items-center rounded-full select-none touch-manipulation',
              // 切换即时、背景 240ms 过渡（§3.9「交互」）
              'transition-[transform,background-color,box-shadow] duration-[240ms] ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
              'active:scale-95 disabled:opacity-45 disabled:cursor-not-allowed disabled:active:scale-100',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
              selected
                ? 'bg-[color:var(--paper)] shadow-[var(--shadow-soft)] ring-2 ring-[color:var(--accent)]'
                : 'hover:bg-[rgba(255,255,255,.7)]',
            )}
          >
            {/* 圆点直观预览笔触大小，语义由按钮 aria-label 承担 */}
            <span
              aria-hidden="true"
              style={{ width: option.dot, height: option.dot }}
              className="rounded-full bg-[color:var(--ink)]"
            />
          </button>
        );
      })}
    </div>
  );
}

export default BrushSizePicker;
