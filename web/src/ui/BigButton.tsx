/**
 * BigButton —— 主按钮（UI.md §3.2：五变体 × 五状态）
 *
 * props 权威：
 *   - `PrimaryButtonProps` 逐字照 CONTRACT.md §B.13；
 *   - `BigButtonProps` = 契约 props 的超集（契约 3 变体 + UI.md 的 secondary/ghost、
 *     尺寸 md/lg/xl、shape rounded/pill），全部可选，因此 `PrimaryButtonProps` 值可直接传给 BigButton。
 */
import type * as React from 'react';
import { cx } from './cx';
import { Loader2 } from './icons';

export interface PrimaryButtonProps {
  children: React.ReactNode;
  onClick(): void;
  disabled?: boolean;
  loading?: boolean;
  variant?: 'primary' | 'success' | 'danger';
  fullWidth?: boolean;
  icon?: React.ReactNode;
  ariaLabel?: string;
}

/** 由 UI.md §3.2 推导：在契约 3 变体基础上补 secondary / ghost */
export type ButtonVariant = 'primary' | 'success' | 'danger' | 'secondary' | 'ghost';
/** 由 UI.md §3.2 推导：md=48 / lg=56 / xl=60 */
export type ButtonSize = 'md' | 'lg' | 'xl';

export interface BigButtonProps extends Omit<PrimaryButtonProps, 'variant'> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** 坞内主按钮用 pill 形态（UI.md §3.2） */
  shape?: 'rounded' | 'pill';
  className?: string;
  type?: 'button' | 'submit';
}

const VARIANT_CLASS: Record<ButtonVariant, string> = {
  primary:
    'text-[color:var(--ink)] bg-[color:var(--signal)] border border-[color:var(--ink)] shadow-[var(--cut)] hover:bg-[var(--signal-hi)] active:shadow-none',
  success:
    'text-white bg-[color:var(--success-from)] border border-[color:var(--ink)] shadow-[var(--cut)] hover:brightness-[1.04]',
  danger:
    'bg-[color:var(--danger-bg)] text-[color:var(--danger-fg)] border border-[color:var(--danger-line)]',
  secondary:
    'bg-white text-[color:var(--ink)] border border-[color:var(--ink)] shadow-[var(--cut-sm)] hover:bg-[color:var(--paper)]',
  ghost:
    'bg-transparent text-[color:var(--ink-soft)] hover:bg-[rgba(11,27,43,0.06)]',
};

const SIZE_CLASS: Record<ButtonSize, string> = {
  md: 'h-12 px-6 text-[18px] leading-6',
  lg: 'h-14 px-6 text-[20px] leading-[26px] font-extrabold',
  xl: 'h-[60px] px-6 text-[20px] leading-[26px] font-extrabold',
};

export function BigButton({
  children,
  onClick,
  disabled = false,
  loading = false,
  variant = 'primary',
  fullWidth = false,
  icon,
  ariaLabel,
  size = 'md',
  shape = 'rounded',
  className,
  type = 'button',
}: BigButtonProps) {
  const isDisabled = disabled || loading;
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={isDisabled}
      aria-label={ariaLabel}
      aria-busy={loading || undefined}
      aria-disabled={isDisabled || undefined}
      className={cx(
        'inline-flex min-w-[120px] items-center justify-center gap-2 font-bold select-none touch-manipulation',
        'transition-transform duration-150 ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
        'active:scale-95',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
        'disabled:opacity-45 disabled:cursor-not-allowed disabled:active:scale-100',
        shape === 'pill' ? 'rounded-full' : 'rounded-[14px]',
        SIZE_CLASS[size],
        VARIANT_CLASS[variant],
        fullWidth && 'w-full',
        className,
      )}
    >
      {loading ? (
        <Loader2 size={20} className="animate-spin motion-reduce:animate-none" />
      ) : icon ? (
        <span aria-hidden="true" className="inline-flex shrink-0 items-center">
          {icon}
        </span>
      ) : null}
      <span className="truncate">{children}</span>
    </button>
  );
}

/** CONTRACT §B.13 的契约名（别名，便于按契约 import） */
export function PrimaryButton(props: PrimaryButtonProps) {
  return <BigButton {...props} />;
}

export default BigButton;
