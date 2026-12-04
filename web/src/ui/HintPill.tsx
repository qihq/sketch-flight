/**
 * HintPill —— 情景提示条（UI.md §3.6）
 *
 * props 由 UI.md §3.6 推导（CONTRACT §B.13 的 SceneHintProps 属 sky 层语义组件，
 * HintPill 是它内部复用的纯展示壳；天空侧文案见 UI.md §E C-11 / C-12）。
 * 铁律：pointer-events:none（绝不拦截画布点击）；不加阴影（避免压住天空层次）。
 */
import type * as React from 'react';
import { cx } from './cx';

export interface HintPillProps {
  children: React.ReactNode;
  /** 由父级控制显示（切换时 240ms 交叉淡入） */
  visible?: boolean;
  className?: string;
}

export function HintPill({ children, visible = true, className }: HintPillProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={cx(
        'pointer-events-none inline-flex max-w-[min(680px,calc(100vw-32px))] items-center justify-center',
        'rounded-full px-[18px] py-2 text-center text-[16px] leading-6 font-medium text-white',
        'bg-[color:var(--hint-bg)] backdrop-blur-[8px]',
        'line-clamp-2 sm:line-clamp-1',
        'transition-opacity duration-[240ms] ease-out motion-reduce:transition-none',
        visible ? 'opacity-100' : 'opacity-0',
        className,
      )}
    >
      {children}
    </div>
  );
}

export default HintPill;
