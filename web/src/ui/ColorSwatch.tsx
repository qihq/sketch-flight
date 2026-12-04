/**
 * ColorSwatch —— 10 色蜡笔圆点（UI.md §3.8）
 *
 * props 由 UI.md §3.8 推导（CONTRACT §B.13 无该组件：UI.md §3.0 规定它是 ToolDock 内部子组件，
 * 但 T15 任务要求独立文件，故按 §3.8 规格定义 props 并在此集中维护 10 色常量）。
 * 颜色逐字取 SPEC FR-18 / UI.md §3.8；选中态 = scale(1.18) + 白环 3px + 深色外环 6px。
 * 无障碍：外层 role="radiogroup"，每个 role="radio" aria-checked + 中文色名；←/→/Home/End roving。
 */
import { useRef } from 'react';
import type * as React from 'react';
import { cx } from './cx';

/** 10 色（叙述顺序即色盘顺序，逐字取 SPEC FR-18） */
export const CRAYON_COLORS = [
  '#ef4444',
  '#f97316',
  '#facc15',
  '#22c55e',
  '#0ea5e9',
  '#4f46e5',
  '#a855f7',
  '#ec4899',
  '#92400e',
  '#334155',
] as const;

export type CrayonColor = (typeof CRAYON_COLORS)[number];

/** 中文色名（UI.md §3.8 aria-label 顺序） */
export const CRAYON_LABELS = [
  '红色',
  '橙色',
  '黄色',
  '绿色',
  '天蓝色',
  '靛蓝色',
  '紫色',
  '粉色',
  '棕色',
  '深炭灰色',
] as const;

export interface ColorSwatchProps {
  /** 当前颜色（hex） */
  value: string;
  onChange(color: string): void;
  colors?: readonly string[];
  labels?: readonly string[];
  disabled?: boolean;
  className?: string;
  /** 默认「选择画笔颜色」 */
  ariaLabel?: string;
}

export function ColorSwatch({
  value,
  onChange,
  colors = CRAYON_COLORS,
  labels = CRAYON_LABELS,
  disabled = false,
  className,
  ariaLabel = '选择画笔颜色',
}: ColorSwatchProps) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeIndex = colors.indexOf(value);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const count = colors.length;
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
    const color = colors[next];
    if (!color) return;
    onChange(color);
    buttonRefs.current[next]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
      className={cx('flex flex-wrap items-center gap-2', className)}
    >
      {colors.map((color, index) => {
        const selected = color === value;
        const label = labels[index] ?? `颜色 ${index + 1}`;
        return (
          <button
            key={color}
            ref={(node) => {
              buttonRefs.current[index] = node;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={label}
            disabled={disabled}
            tabIndex={selected || (activeIndex < 0 && index === 0) ? 0 : -1}
            onClick={() => onChange(color)}
            className={cx(
              'group relative grid size-12 place-items-center rounded-full select-none touch-manipulation',
              'transition-transform duration-150 ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
              'active:scale-95 disabled:opacity-45 disabled:cursor-not-allowed',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
            )}
          >
            <span
              aria-hidden="true"
              style={{ backgroundColor: color }}
              className={cx(
                'size-11 rounded-full',
                'transition-transform duration-150 ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
                !disabled && !selected && 'hover:scale-105',
                selected
                  ? 'scale-[1.18] shadow-[0_0_0_3px_#fff,0_0_0_6px_#0f172a]'
                  : 'shadow-[inset_0_0_0_1px_rgba(15,23,42,0.08)]',
              )}
            />
            {/* 桌面 hover 浮出 14px 中文色名（移动端不显示，避免 hover 粘滞） */}
            <span
              aria-hidden="true"
              className={cx(
                'pointer-events-none absolute -top-7 left-1/2 hidden -translate-x-1/2 whitespace-nowrap',
                'rounded-full bg-[rgba(15,23,42,0.85)] px-2 py-0.5 text-[14px] leading-5 font-medium text-white',
                'opacity-0 transition-opacity duration-150 group-hover:opacity-100 sm:block motion-reduce:transition-none',
              )}
            >
              {label}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export default ColorSwatch;
