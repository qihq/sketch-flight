/**
 * Pill —— 毛玻璃胶囊容器（UI.md §3.1）
 *
 * props 权威：CONTRACT.md §B.13 `GlassPillProps`（逐字照抄）。
 * 额外可选 props（非必填，不破坏契约）：tone / size / height 均来自 UI.md §3.1 规格，
 * 只影响外观；容器本身不响应点击（交互由内部的 <button> 承担）。
 */
import type * as React from 'react';
import { cx } from './cx';

export interface GlassPillProps {
  children: React.ReactNode;
  className?: string;
  as?: 'div' | 'section';
}

/** 由 UI.md §3.1 推导：tone=glass/tint/dark/paper；tint 仅装饰、禁文字 */
export type PillTone = 'glass' | 'tint' | 'dark' | 'paper';
/** 由 UI.md §3.1 推导：dense 4/8，normal 8/16 padding */
export type PillSize = 'dense' | 'normal';

export interface PillProps extends GlassPillProps {
  tone?: PillTone;
  size?: PillSize;
  /** 由 UI.md §3.1 推导：高度三档 40 / 52 / 56 */
  height?: 40 | 52 | 56;
}

const TONE_CLASS: Record<PillTone, string> = {
  glass:
    'bg-[color:var(--glass-bg)] border border-[color:var(--glass-border)] backdrop-blur-[var(--glass-blur)] shadow-[var(--glass-shadow)]',
  tint: 'bg-[color:var(--glass-tint)] border border-[color:var(--glass-border)] backdrop-blur-[var(--glass-blur)]',
  dark: 'bg-[color:var(--hint-bg)] text-white backdrop-blur-[8px]',
  paper:
    'bg-[color:var(--paper)] border border-[color:var(--paper-line,#f1f5f9)] shadow-[0_4px_12px_rgba(15,23,42,0.06)]',
};

const SIZE_CLASS: Record<PillSize, string> = {
  dense: 'px-2 py-1',
  normal: 'px-4 py-2',
};

const HEIGHT_CLASS: Record<40 | 52 | 56, string> = {
  40: 'h-10',
  52: 'h-[52px]',
  56: 'h-14',
};

export function Pill({
  children,
  className,
  as = 'div',
  tone = 'glass',
  size = 'normal',
  height = 52,
}: PillProps) {
  const cls = cx(
    'inline-flex items-center justify-center rounded-full select-none',
    'transition-transform duration-150 ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
    TONE_CLASS[tone],
    SIZE_CLASS[size],
    HEIGHT_CLASS[height],
    className,
  );

  if (as === 'section') {
    return <section className={cls}>{children}</section>;
  }
  return <div className={cls}>{children}</div>;
}

export default Pill;
