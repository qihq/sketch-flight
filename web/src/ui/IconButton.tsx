/**
 * IconButton —— 纯图标按钮（UI.md §3.0 / §4.1；CONTRACT §B.13 热区硬约束）
 *
 * props 权威：CONTRACT.md §B.13 `IconButtonProps`（逐字照抄）。
 * 命中盒由 minHitPx 决定（44 默认 / 48 高频），视觉可小于命中盒但本实现直接用命中盒做尺寸，
 * 保证「渲染后命中盒 ≥44×44」的机判条件（FR-06）。
 */
import type * as React from 'react';
import { cx } from './cx';

export interface IconButtonProps {
  children: React.ReactNode;
  onClick(): void;
  ariaLabel: string;
  active?: boolean;
  disabled?: boolean;
}

export interface ExtendedIconButtonProps extends IconButtonProps {
  /** 由 UI.md §4.1 推导：--hit-comfort = 48 用于高频/低龄操作 */
  minHitPx?: 44 | 48;
  className?: string;
}

export function IconButton({
  children,
  onClick,
  ariaLabel,
  active = false,
  disabled = false,
  minHitPx = 44,
  className,
}: ExtendedIconButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={ariaLabel}
      aria-pressed={active || undefined}
      disabled={disabled}
      className={cx(
        'inline-grid place-items-center rounded-full select-none touch-manipulation shrink-0',
        'transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
        'active:scale-95',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
        'disabled:opacity-45 disabled:cursor-not-allowed disabled:active:scale-100',
        active
          ? 'bg-[color:var(--accent-bg)] text-[color:var(--accent)]'
          : 'bg-transparent text-[color:var(--ink-soft)] hover:bg-[rgba(15,23,42,0.06)]',
        minHitPx === 48 ? 'size-12' : 'size-11',
        className,
      )}
    >
      {children}
    </button>
  );
}

export default IconButton;
