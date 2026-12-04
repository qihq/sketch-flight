/**
 * HangarGrid —— 机库 / 回收站网格布局（CONTRACT §A.1 `web/src/hangar/HangarGrid.tsx`）
 *
 * 职责单一：只负责**布局 + 列表语义 + 列数 + 空态/加载态**，不关心卡片长什么样，
 * 由调用方用 `renderCard` 注入（机库与回收站共用同一网格，避免两套列规则漂移）。
 *
 * 响应式（UI.md §2.5 / AC-13 机判）：
 *   手机 <768   2 列，gap 12
 *   平板/桌面 ≥768 3 列，gap 16（AC-13 要求 ≥768 为 3 列，桌面也保持 3 列）
 *
 * 无障碍：`role="list"` + `aria-label`；每个卡片**自身**必须是 `role="listitem"`
 *   （`HangarCard` 已满足），本组件用 `<Fragment key>` 包裹而不额外套 listitem，避免嵌套。
 */
import { Fragment } from 'react';
import type * as React from 'react';
import type { Plane } from '../types';
import { cx, Skeleton } from '../ui';

export interface HangarGridProps {
  planes: readonly Plane[];
  /** 网格的无障碍名称，如「机库作品」「回收站」 */
  ariaLabel: string;
  /** 渲染单卡；返回根元素需自带 `role="listitem"` */
  renderCard(plane: Plane): React.ReactNode;
  /** 无数据时展示的空态节点（`EmptyState`） */
  emptyState: React.ReactNode;
  /** 首屏 / 拉取中：渲染 6 张骨架卡（UI.md §2.5「网格 skeleton 卡（6 个）」） */
  loading?: boolean;
  skeletonCount?: number;
  className?: string;
}

export function HangarGrid({
  planes,
  ariaLabel,
  renderCard,
  emptyState,
  loading = false,
  skeletonCount = 6,
  className,
}: HangarGridProps) {
  if (loading) {
    return (
      <div
        role="status"
        aria-live="polite"
        aria-label={`正在加载${ariaLabel}`}
        className={cx('grid grid-cols-2 gap-3 md:grid-cols-3 md:gap-4', className)}
      >
        {Array.from({ length: Math.max(1, skeletonCount) }, (_, index) => (
          <Skeleton key={index} rounded="card" className="h-[210px]" />
        ))}
      </div>
    );
  }

  if (planes.length === 0) {
    return <>{emptyState}</>;
  }

  return (
    <div
      role="list"
      aria-label={ariaLabel}
      className={cx('grid grid-cols-2 gap-3 md:grid-cols-3 md:gap-4', className)}
    >
      {planes.map((plane) => (
        <Fragment key={plane.id}>{renderCard(plane)}</Fragment>
      ))}
    </div>
  );
}

export default HangarGrid;
