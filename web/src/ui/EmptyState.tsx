/**
 * EmptyState —— 空态（UI.md §3.18）
 *
 * props 权威：CONTRACT.md §B.13 `EmptyStateProps { title; description?; action?: React.ReactNode }`。
 * 本实现同时接受任务书给的两个等价写法（均非必填，不破坏契约）：
 *   - 说明：`desc`（任务书）与 `description`（契约）择一，`desc` 优先；
 *   - 主按钮：`{ label, onClick }`（任务书）或任意 ReactNode（契约）；
 *     判定见 isActionButton（ReactElement 无 label/onClick 顶层字段，不会误判）。
 * 无障碍：根 role="status"；图标容器 aria-hidden；标题/描述用真实文本（§3.18）。
 * 变体（机库空 / 回收站空 / 天空 0 架 / 离线首次 / 无搜索结果）由调用方传 icon 决定。
 */
import type * as React from 'react';
import { BigButton } from './BigButton';
import { cx } from './cx';
import { PackageOpen } from './icons';

/** 主按钮形态（任务书 props） */
export interface EmptyStateAction {
  label: string;
  onClick(): void;
}

export interface EmptyStateProps {
  icon?: React.ReactNode;
  title: string;
  /** 说明文案（任务书 props 名） */
  desc?: string;
  /** CONTRACT §B.13 契约名，与 desc 等价（desc 优先） */
  description?: string;
  /** 主按钮：兼容 { label, onClick } 与任意 ReactNode 两种形态 */
  action?: EmptyStateAction | React.ReactNode;
  className?: string;
}

/** 判定 action 是否为 { label, onClick } 形态 */
function isActionButton(action: EmptyStateProps['action']): action is EmptyStateAction {
  return typeof action === 'object' && action !== null && 'label' in action && 'onClick' in action;
}

export function EmptyState({
  icon,
  title,
  desc,
  description,
  action,
  className,
}: EmptyStateProps) {
  const text = desc ?? description;

  return (
    <div
      role="status"
      className={cx(
        'flex w-full flex-col items-center justify-center px-6 py-12 text-center select-none',
        className,
      )}
    >
      {/* 图标容器：桌面 64 / 手机 56（§3.18），图标本身 aria-hidden */}
      <span
        aria-hidden="true"
        className="grid size-14 place-items-center rounded-full bg-[rgba(255,255,255,.56)] text-[color:var(--ink-soft)] sm:size-16"
      >
        {icon ?? <PackageOpen size={28} />}
      </span>

      <p className="mt-4 max-w-[320px] text-[22px] leading-[30px] font-bold text-[color:var(--ink)]">
        {title}
      </p>
      {text ? (
        <p className="mt-1 max-w-[320px] text-[16px] leading-6 text-[color:var(--ink-soft)]">
          {text}
        </p>
      ) : null}

      {action ? (
        <div className="mt-6">
          {isActionButton(action) ? (
            <BigButton onClick={action.onClick}>{action.label}</BigButton>
          ) : (
            action
          )}
        </div>
      ) : null}
    </div>
  );
}

export default EmptyState;
