/**
 * OfflineBadge —— 网络 / 队列状态徽章（UI.md §3.19；CONTRACT 文件名 `hangar/SyncBadge.tsx`）
 *
 * props 由任务书给定，五态映射 UI.md §3.19：online / syncing / offline / pending / error（= failed）。
 * 说明：CONTRACT §B.13 的 `SyncBadgeProps { snapshot: SyncSnapshot; onClick }` 以数据快照为入参，
 *   由 T11 在 `hangar/SyncBadge.tsx` 做适配；本组件保持纯展示（不推导同步引擎状态），
 *   因此不直接采用 snapshot —— 这是与契约的已知差异，已写入交付说明。
 * 视觉：完整 pill 高 32（命中高 44）；图标 18；数字 tabular-nums；syncing 时不可点。
 * 无障碍：根 role="status" aria-live="polite"；可点击时有 aria-label 说明下一步。
 * 文案：§E C-62「已连接 / 离线可用 / 待同步 {N} / 重试」、C-55「同步中…」。
 */
import { cx } from './cx';
import { AlertTriangle, CloudOff, RefreshCw } from './icons';

export type OfflineBadgeState = 'online' | 'syncing' | 'offline' | 'pending' | 'error';

export interface OfflineBadgeProps {
  state: OfflineBadgeState;
  /** 待同步作品数（pending / error 时展示） */
  pendingCount?: number;
  onClick?(): void;
  className?: string;
}

/** 五种状态的配色：边框 + 底色 + 文字（颜色不是唯一通道，配文案与图标） */
const TONE_CLASS: Record<OfflineBadgeState, string> = {
  online:
    'border-[color:var(--paper-line,#e2e8f0)] bg-[color:var(--paper)] text-[color:var(--ink-soft)]',
  syncing: 'border-[#7dd3fc] bg-[color:var(--accent-bg)] text-[color:var(--accent)]',
  offline:
    'border-[color:var(--paper-line,#e2e8f0)] bg-[rgba(255,255,255,.6)] text-[color:var(--ink-faint)]',
  pending:
    'border-[color:var(--amber-line)] bg-[color:var(--amber-bg)] text-[color:var(--amber-fg)]',
  error:
    'border-[color:var(--danger-line)] bg-[color:var(--danger-bg)] text-[color:var(--danger-fg)]',
};

export function OfflineBadge({
  state,
  pendingCount = 0,
  onClick,
  className,
}: OfflineBadgeProps) {
  const count = Math.max(0, Math.trunc(pendingCount));
  const syncing = state === 'syncing';
  const interactive = typeof onClick === 'function' && !syncing;

  // 可见文案（§E C-62 / C-55）
  const label =
    state === 'online'
      ? '已连接'
      : state === 'syncing'
        ? '同步中…'
        : state === 'offline'
          ? '离线可用'
          : state === 'pending'
            ? `待同步 ${count}`
            : count > 0
              ? `待同步 ${count} · 重试`
              : '同步失败 · 重试';

  // 读屏文案：说明数量与点击后果
  const ariaLabel =
    state === 'online'
      ? '已连接'
      : state === 'syncing'
        ? '同步中…'
        : state === 'offline'
          ? '离线可用'
          : state === 'pending'
            ? `待同步 ${count} 架作品，点击立即同步`
            : `同步失败${count > 0 ? `，待同步 ${count} 架作品` : ''}，点击重试`;

  const icon =
    state === 'online' ? (
      <span aria-hidden="true" className="size-2.5 shrink-0 rounded-full bg-[color:var(--ok)]" />
    ) : state === 'syncing' ? (
      <RefreshCw size={18} className="animate-spin motion-reduce:animate-none" />
    ) : state === 'offline' ? (
      <CloudOff size={18} />
    ) : state === 'pending' ? (
      <span
        aria-hidden="true"
        className="size-2.5 shrink-0 rounded-full bg-[color:var(--amber-fg)]"
      />
    ) : (
      <AlertTriangle size={18} />
    );

  const content = (
    <span
      className={cx(
        'inline-flex h-8 items-center gap-1.5 rounded-full border px-3',
        TONE_CLASS[state],
      )}
    >
      {icon}
      <span className="whitespace-nowrap text-[14px] leading-5 font-medium tabular-nums">
        {label}
      </span>
    </span>
  );

  const rootClass = cx(
    'inline-flex min-h-11 items-center rounded-full select-none touch-manipulation',
    'transition-transform duration-150 ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
    interactive && 'active:scale-95 cursor-pointer',
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
    className,
  );

  if (interactive) {
    return (
      <button
        type="button"
        role="status"
        aria-live="polite"
        aria-label={ariaLabel}
        onClick={onClick}
        className={rootClass}
      >
        {content}
      </button>
    );
  }

  return (
    <div role="status" aria-live="polite" aria-label={ariaLabel} className={rootClass}>
      {content}
    </div>
  );
}

export default OfflineBadge;
