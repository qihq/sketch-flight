/**
 * Skeleton —— 骨架屏占位（机库网格加载 ≤300ms 用，UI.md §2.5 / §E-1260「网格 skeleton 卡（6 个）」）
 *
 * props 来源：CONTRACT.md §B.13 未定义，按任务书 props 实现；尺寸由调用方 className 传
 *   （如 `h-[180px]`、`h-4 w-2/3`），圆角三档固定：pill=全圆 / card=24 / chip=14。
 * 无障碍：纯装饰 aria-hidden=true（不参与读屏，加载语义由外层 role="status" 承担）。
 * 动效：内置 animate-pulse，reduced-motion 关闭。
 */
import { cx } from './cx';

export type SkeletonRounded = 'pill' | 'card' | 'chip';

export interface SkeletonProps {
  className?: string;
  rounded?: SkeletonRounded;
}

const ROUNDED_CLASS: Record<SkeletonRounded, string> = {
  pill: 'rounded-full',
  card: 'rounded-[var(--r-card)]',
  chip: 'rounded-[var(--r-chip)]',
};

export function Skeleton({ className, rounded = 'chip' }: SkeletonProps) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        'block w-full min-h-4 bg-[rgba(15,23,42,0.06)]',
        'animate-pulse motion-reduce:animate-none',
        ROUNDED_CLASS[rounded],
        className,
      )}
    />
  );
}

export default Skeleton;
