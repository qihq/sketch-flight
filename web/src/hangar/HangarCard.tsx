/**
 * HangarCard —— 机库 / 回收站作品卡（CONTRACT §A.1 `web/src/hangar/HangarCard.tsx`；UI.md §3.13）
 *
 * 契约 props：§B.13 `HangarCardProps` 逐字实现；另加 3 个**可选**附加 props
 *   （`mode` / `deleting` / `downloading`）用于回收站视图与防重复点击，不影响契约调用方。
 *
 * 纯展示：不读 IndexedDB、不发请求。下载 PNG / 召回 / 驾驶 / 删除 / 恢复全部通过回调。
 *
 * 视觉（UI.md §3.13）：
 *   - 卡片 bg `--paper`、边 1px `--paper-line`、圆角 24、padding 12、`--shadow-soft`；
 *   - 缩略图 4:3、圆角 14、棋盘格底 + 内 padding 8、`<img loading="lazy">`；
 *   - 右上角状态角标（飞行中绿 #059669 白字 / 停机坪 #e2e8f0 + ink-soft / 已删除 danger）；
 *   - 名称单行 truncate、日期 `YYYY-MM-DD HH:mm`；
 *   - 操作条 4 键：召回↔起飞（主）/ 驾驶 / 下载 PNG / 删除；卡宽 <220 时 2×2，否则单行；
 *   - 所有可点元素命中盒 ≥44×44（FR-06）。
 *
 * 无障碍：根 `role="listitem"`；缩略图 `alt="{名字} 的机库缩略图"`；状态角标
 *   `aria-label="状态：飞行中"`；操作按钮 aria-label 含飞机名。
 */
import { useEffect, useRef, useState } from 'react';
import type * as React from 'react';
import type { LocalPlane } from '../types';
import {
  cx,
  Download,
  Plane as PlaneGlyph,
  RefreshCw,
  Rocket,
  RotateCcw,
  Trash2,
  Undo2,
} from '../ui';
import { SamplePlaneSprite } from './SamplePlaneSprite';

/* ---------------------------------------------------------------------------
 * 常量 / 工具
 * ------------------------------------------------------------------------- */

/** 卡片操作条按钮的配色档位。 */
type ActionTone = 'primary' | 'secondary' | 'amber' | 'danger';

const ACTION_TONE: Record<ActionTone, string> = {
  primary:
    'bg-[image:linear-gradient(90deg,var(--brand-soft-from),var(--brand-soft-via))] text-white shadow-[0_4px_12px_rgba(190,18,60,0.18)]',
  secondary: 'bg-[rgba(15,23,42,0.07)] text-[color:var(--ink)]',
  amber: 'bg-[color:var(--amber-bg)] text-[color:var(--amber-fg)]',
  danger:
    'bg-[color:var(--danger-bg)] text-[color:var(--danger-fg)] border border-[color:var(--danger-line)]',
};

/** 状态角标配色（UI.md §3.13：飞行中 #059669 白字 / 停机坪 #e2e8f0 + ink-soft）。 */
const STATUS_CLASS = {
  flying: 'bg-[#059669] text-white',
  parked: 'bg-[#e2e8f0] text-[color:var(--ink-soft)]',
  deleted: 'bg-[color:var(--danger-bg)] text-[color:var(--danger-fg)]',
} as const;

/** 棋盘格底（与 MVP `.checkerboard` 同配方：四段 45° 渐变 + 16px 错位）。 */
const CHECKER_STYLE: React.CSSProperties = {
  backgroundColor: 'var(--checker-bg, #f8fafc)',
  backgroundImage:
    'linear-gradient(45deg, var(--checker-fg, #e2e8f0) 25%, transparent 25%),' +
    ' linear-gradient(-45deg, var(--checker-fg, #e2e8f0) 25%, transparent 25%),' +
    ' linear-gradient(45deg, transparent 75%, var(--checker-fg, #e2e8f0) 75%),' +
    ' linear-gradient(-45deg, transparent 75%, var(--checker-fg, #e2e8f0) 75%)',
  backgroundSize: 'var(--checker-size, 16px) var(--checker-size, 16px)',
  backgroundPosition:
    '0 0, 0 calc(var(--checker-size, 16px) / 2), calc(var(--checker-size, 16px) / 2) calc(var(--checker-size, 16px) / -2), calc(var(--checker-size, 16px) / -2) 0',
};

const pad2 = (n: number): string => String(n).padStart(2, '0');

/**
 * 日期显示 `YYYY-MM-DD HH:mm`（UI.md §3.13 / FR-30）。
 * 解析失败（脏数据）时退化为 `—`，绝不抛错。
 */
export function formatPlaneDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}`;
}

/* ---------------------------------------------------------------------------
 * 操作条按钮（卡内复用；命中盒 ≥44）
 * ------------------------------------------------------------------------- */

interface ActionButtonProps {
  label: string;
  ariaLabel: string;
  tone: ActionTone;
  onClick(): void;
  icon?: React.ReactNode;
  loading?: boolean;
  disabled?: boolean;
  className?: string;
}

function ActionButton({
  label,
  ariaLabel,
  tone,
  onClick,
  icon,
  loading = false,
  disabled = false,
  className,
}: ActionButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={ariaLabel}
      aria-busy={loading || undefined}
      disabled={disabled || loading}
      className={cx(
        // 图标 + 2 字短标签：不截断（P3 修复「驾…/下…/删…」），热区仍 ≥44×44
        'inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-[14px] px-1',
        'leading-4 font-bold whitespace-nowrap select-none touch-manipulation',
        'transition-transform duration-150 ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
        'hover:brightness-105 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50',
        '[&>svg]:shrink-0',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
        ACTION_TONE[tone],
        className,
      )}
    >
      {loading ? (
        <RefreshCw size={16} className="shrink-0 animate-spin motion-reduce:animate-none" />
      ) : (
        (icon ?? null)
      )}
      <span className="whitespace-nowrap">{label}</span>
    </button>
  );
}

/* ---------------------------------------------------------------------------
 * 卡片
 * ------------------------------------------------------------------------- */

export interface HangarCardProps {
  plane: LocalPlane;
  /** 缩略图地址（`blob:` 或 `/media/...`）；null → 占位图标 */
  thumbUrl: string | null;
  /** 已格式化的创建时间（`formatPlaneDate`），由调用方传入以保持纯展示 */
  createdAtLabel: string;
  /** 这架飞机正在被驾驶（驾驶中删除由上层拦截 C-52） */
  piloting: boolean;
  onRecallOrLaunch(): void;
  onPilot(): void;
  onDownload(): void;
  onDelete(): void;
  /** 回收站卡片用（提供后渲染「恢复」） */
  onRestore?(): void;

  /* ---- 附加可选 props（契约未定义；缺省行为与契约一致） ---- */
  /** 视图模式：hangar（默认）/ trash（降饱和 + 已删除角标 + 仅恢复） */
  mode?: 'hangar' | 'trash';
  /** 该卡对应的删除/恢复请求进行中 → 全部按钮禁用，防重复点击 */
  deleting?: boolean;
  /** 下载 PNG 进行中（UI.md：loading 200ms） */
  downloading?: boolean;
}

export function HangarCard({
  plane,
  thumbUrl,
  createdAtLabel,
  piloting,
  onRecallOrLaunch,
  onPilot,
  onDownload,
  onDelete,
  onRestore,
  mode = 'hangar',
  deleting = false,
  downloading = false,
}: HangarCardProps) {
  const cardRef = useRef<HTMLElement | null>(null);
  /** 卡宽 <220px → 操作条 2×2（UI.md §2.5 / §3.13），用 ResizeObserver 实测而非猜断点 */
  const [compact, setCompact] = useState(false);

  useEffect(() => {
    const el = cardRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      if (width > 0) setCompact(width < 220);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const isTrash = mode === 'trash' || plane.deletedAt !== null;
  const status = isTrash ? 'deleted' : plane.isActive ? 'flying' : 'parked';
  const statusLabel = isTrash ? '已删除' : plane.isActive ? '飞行中' : '停机坪';
  const busy = deleting || downloading;

  const launchLabel = plane.isActive ? '召回' : '起飞';

  return (
    <article
      ref={cardRef as React.RefObject<HTMLElement>}
      role="listitem"
      aria-label={`${plane.name}，${statusLabel}`}
      className={cx(
        'flex h-full flex-col gap-2 rounded-[24px] border p-3',
        'border-[color:var(--paper-line,#e2e8f0)] bg-[color:var(--paper)] shadow-[var(--shadow-soft)]',
        isTrash && 'opacity-95 saturate-50',
      )}
    >
      {/* ---------- 缩略图区：棋盘底 + <img> + 状态角标 ---------- */}
      <div
        className="relative aspect-[4/3] w-full overflow-hidden rounded-[14px] p-2"
        style={CHECKER_STYLE}
      >
        {/* ---------- 缩略图区：棋盘底 + 缩略图/示例 SVG + 状态角标 ---------- */}
        {plane.isSample || !thumbUrl ? (
          // 示例飞机（isSample / 无 sprite）→ 内联 SVG 小飞机，替代裂图与灰图标
          <SamplePlaneSprite />
        ) : (
          <img
            src={thumbUrl}
            alt={`${plane.name} 的机库缩略图`}
            loading="lazy"
            decoding="async"
            draggable={false}
            className={cx('mx-auto h-full w-full object-contain', isTrash && 'opacity-70')}
          />
        )}

        {/* 右上状态角标（高 24、字 13~14/800、圆角 pill、右上 8px） */}
        <span
          role="img"
          aria-label={`状态：${statusLabel}`}
          className={cx(
            'absolute top-2 right-2 inline-flex h-6 items-center rounded-full px-2',
            'text-[13px] leading-none font-extrabold tracking-wide',
            STATUS_CLASS[status],
          )}
        >
          <span aria-hidden="true">{statusLabel}</span>
        </span>

        {/* 示例飞机角标（仅本地示例 isSample=true） */}
        {plane.isSample ? (
          <span className="absolute top-2 left-2 inline-flex h-6 items-center rounded-full bg-[rgba(255,255,255,0.9)] px-2 text-[12px] leading-none font-bold text-[color:var(--ink-soft)]">
            示例
          </span>
        ) : null}
      </div>

      {/* ---------- 名称 / 日期 / 逐架同步点 ---------- */}
      <div className="flex min-w-0 items-center gap-1.5">
        <h3
          title={plane.name}
          className={cx(
            'min-w-0 flex-1 truncate font-bold text-[color:var(--ink)]',
            compact ? 'text-[16px] leading-[22px]' : 'text-[18px] leading-6',
          )}
        >
          {plane.name}
        </h3>
        {plane.syncState === 'pending' || plane.syncState === 'pending_delete' ? (
          <span
            role="img"
            aria-label={plane.syncState === 'pending_delete' ? '待同步删除' : '待同步'}
            title={plane.syncState === 'pending_delete' ? '待同步删除' : '待同步'}
            className={cx(
              'size-2 shrink-0 rounded-full',
              plane.syncState === 'pending_delete'
                ? 'bg-[color:var(--danger-fg)]'
                : 'bg-[color:var(--amber-fg)]',
            )}
          />
        ) : null}
      </div>
      <time
        dateTime={plane.createdAt}
        className="text-[12px] leading-4 font-medium tabular-nums text-[color:var(--ink-faint)]"
      >
        {createdAtLabel}
      </time>

      {/* ---------- 操作条 ---------- */}
      {isTrash ? (
        <div className="mt-auto">
          <ActionButton
            label="恢复"
            ariaLabel={`恢复 ${plane.name}`}
            tone="primary"
            icon={<RotateCcw size={16} aria-hidden="true" />}
            loading={deleting}
            onClick={() => {
              if (onRestore) onRestore();
            }}
            className="w-full text-[15px]"
          />
        </div>
      ) : (
        <div className="mt-auto flex flex-wrap gap-1.5">
          <ActionButton
            label={launchLabel}
            ariaLabel={`${launchLabel} ${plane.name}`}
            tone={plane.isActive ? 'secondary' : 'primary'}
            icon={
              plane.isActive ? (
                <Undo2 size={16} aria-hidden="true" />
              ) : (
                <Rocket size={16} aria-hidden="true" />
              )
            }
            disabled={busy}
            onClick={onRecallOrLaunch}
            className={cx(
              'grow-[1.4] text-[13px]',
              compact && 'basis-[calc(50%_-_0.1875rem)]',
            )}
          />
          <ActionButton
            label="驾驶"
            ariaLabel={`驾驶 ${plane.name}`}
            tone="amber"
            icon={<PlaneGlyph size={16} aria-hidden="true" />}
            disabled={busy}
            onClick={onPilot}
            className={cx('grow text-[13px]', compact && 'basis-[calc(50%_-_0.1875rem)]')}
          />
          <ActionButton
            label="下载"
            ariaLabel={`下载 ${plane.name} 的 PNG`}
            tone="secondary"
            icon={<Download size={16} aria-hidden="true" />}
            loading={downloading}
            disabled={busy}
            onClick={onDownload}
            className={cx('grow text-[13px]', compact && 'basis-[calc(50%_-_0.1875rem)]')}
          />
          <ActionButton
            label="删除"
            ariaLabel={
              piloting ? `删除 ${plane.name}（驾驶中，将提示先退出驾驶）` : `删除 ${plane.name}`
            }
            tone="danger"
            icon={<Trash2 size={16} aria-hidden="true" />}
            loading={deleting}
            disabled={busy}
            onClick={onDelete}
            className={cx('grow text-[13px]', compact && 'basis-[calc(50%_-_0.1875rem)]')}
          />
          {piloting ? (
            <p className="basis-full text-[12px] leading-4 text-[color:var(--ink-faint)]">
              驾驶中，先退出驾驶才能删除
            </p>
          ) : null}
        </div>
      )}
    </article>
  );
}

export default HangarCard;
