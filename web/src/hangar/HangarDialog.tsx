/**
 * HangarDialog —— 数字机库弹窗（CONTRACT §A.1 `web/src/hangar/HangarDialog.tsx`；UI.md §2.5）
 *
 * 形态（UI.md §2.5 / 图 5）：
 *   - 手机 <768：底部抽屉（`Modal variant="sheet"` → `rounded-t-[28px]` + 顶部拖拽把手）；
 *   - 平板/桌面：居中弹窗，`max-height: 85vh`，内部滚动（Modal 自带 scroll lock / 焦点陷阱）；
 *   - 标题区：`Warehouse` 图标 + 数字机库（Modal 标题，28→22px 见交付说明）+ 副标题
 *     「共 N 架 · 已同步 / 待同步 N / 同步中…」+ `SyncBadge`；
 *   - 分段器「机库 / 回收站」（`role="tablist"`，切换只换列表不关弹窗）；
 *   - 卡片网格 2 列（手机）/ 3 列（≥768，AC-13）；
 *   - 底部快捷条：主按钮「画一架新飞机」；删除二次确认条 / 驾驶中拦截条替换快捷条。
 *
 * 纯展示：**不**读写 IndexedDB、不 fetch、不调 sync —— 数据与同步状态全部由壳层经 props 注入，
 * 所有副作用（召回/起飞、驾驶、下载 PNG、删除、恢复、手动同步）都只触发回调。
 *
 * props 权威 = CONTRACT §B.13 `HangarDialogProps`（逐字实现）；数据/防重复点击等 5 个
 * 附加 props 为可选，缺省行为与契约一致（见 `HangarDialogProps` 注释）。
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Plane, SyncSnapshot } from '../types';
import {
  AlertTriangle,
  BigButton,
  Brush,
  cx,
  EmptyState,
  Modal,
  PackageOpen,
  RefreshCw,
  Warehouse,
} from '../ui';
import { HangarCard, formatPlaneDate } from './HangarCard';
import { HangarGrid } from './HangarGrid';
import { SyncBadge, describeSync } from './SyncBadge';
import { TrashView } from './TrashView';

export type HangarTab = 'hangar' | 'trash';

export interface HangarDialogProps {
  open: boolean;
  profileId: string;
  profileName: string;
  /** 当前档案的全部飞机（含已删除；组件内部按 deletedAt 分流） */
  planes: readonly Plane[];
  /** 回收站列表（可选；缺省从 planes 中筛 deletedAt !== null） */
  trashPlanes?: readonly Plane[];
  tab: HangarTab;
  /** 同步引擎快照（唯一事实源在 SyncEngine，壳层注入） */
  syncSnapshot: SyncSnapshot;
  onTabChange(tab: HangarTab): void;
  onClose(): void;
  /** 主操作：飞行中 → 召回，停机坪 → 起飞（由壳层按 plane.isActive 分流） */
  onRecallOrLaunch(planeId: string): void;
  onPilot(planeId: string): void;
  onDownload(planeId: string): void;
  onDelete(planeId: string): void;
  onRestore(planeId: string): void;
  /** 点击 SyncBadge / 错误条「再试一次」→ 手动 flush（FR-54 第 ④ 触发点） */
  onRetrySync(): void;
  /** 契约保留位：逐条 outbox 重试（T11 无逐条入口，本轮未使用） */
  onRetryOp?(seq: number): void;
  /** 正在驾驶的飞机 id（驾驶中不允许删除，C-52） */
  pilotPlaneId: string | null;

  /* ---- 附加可选 props（契约未定义；纯展示层需要） ------------------------- */
  /** 空态主按钮：去画一架新飞机（缺省不渲染该按钮） */
  onCreate?(): void;
  /** 缩略图地址解析（壳层可把 blob: 预解析后传入；缺省用 plane.spriteUrl） */
  thumbUrlFor?(plane: Plane): string | null;
  /** 首屏拉取中 → 6 张骨架卡 */
  loading?: boolean;
  /** 正在删除的飞机 id（防重复点击） */
  deletingPlaneId?: string | null;
  /** 正在下载 PNG 的飞机 id（防重复点击） */
  downloadingPlaneId?: string | null;
  /** 拉取失败文案（面板内 danger 条 + C-61「再试一次」） */
  error?: string | null;
}

/** 底部条状态机：默认快捷条 → 删除确认条 / 驾驶中拦截条 → 关闭后回到快捷条。 */
type BottomHint = { kind: 'confirm'; plane: Plane } | { kind: 'blocked'; plane: Plane } | null;

export function HangarDialog({
  open,
  profileId,
  profileName,
  planes,
  trashPlanes,
  tab,
  syncSnapshot,
  onTabChange,
  onClose,
  onRecallOrLaunch,
  onPilot,
  onDownload,
  onDelete,
  onRestore,
  onRetrySync,
  pilotPlaneId,
  onCreate,
  thumbUrlFor,
  loading = false,
  deletingPlaneId = null,
  downloadingPlaneId = null,
  error = null,
}: HangarDialogProps) {
  const uid = useId();
  const descId = `${uid}-delete-desc`;
  const confirmTitleId = `${uid}-confirm-title`;

  const [hint, setHint] = useState<BottomHint>(null);
  /** 默认焦点放在「取消」（危险操作不把焦点落在删除上，UI.md §3.12） */
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  /* 关闭 / 切档案 / 切页签时清空底部条，避免残留待确认的删除 */
  useEffect(() => {
    if (!open) setHint(null);
  }, [open]);
  useEffect(() => {
    setHint(null);
  }, [tab, profileId]);
  useEffect(() => {
    if (hint) cancelRef.current?.focus();
  }, [hint]);

  const activePlanes = useMemo(
    () => planes.filter((plane) => plane.deletedAt === null),
    [planes],
  );
  const deletedPlanes = useMemo(
    () => trashPlanes ?? planes.filter((plane) => plane.deletedAt !== null),
    [planes, trashPlanes],
  );

  const syncView = describeSync(syncSnapshot);
  const thumbFor = thumbUrlFor ?? ((plane: Plane): string | null => plane.spriteUrl);
  const hangarCount = activePlanes.length;

  const handleDeleteRequest = (plane: Plane): void => {
    if (pilotPlaneId === plane.id) {
      setHint({ kind: 'blocked', plane });
      return;
    }
    setHint({ kind: 'confirm', plane });
  };

  const confirmDelete = (): void => {
    if (hint?.kind !== 'confirm') return;
    onDelete(hint.plane.id);
    setHint(null);
  };

  const tabItems: readonly { id: HangarTab; label: string; count: number }[] = [
    { id: 'hangar', label: '机库', count: hangarCount },
    { id: 'trash', label: '回收站', count: deletedPlanes.length },
  ];

  const footer =
    hint?.kind === 'confirm' ? (
      <div
        role="group"
        aria-labelledby={confirmTitleId}
        aria-describedby={descId}
        className="flex flex-col gap-2"
      >
        <p
          id={confirmTitleId}
          className="text-[16px] leading-6 font-bold text-[color:var(--ink)]"
        >
          删除「{hint.plane.name}」？
        </p>
        <p id={descId} className="text-[14px] leading-5 text-[color:var(--ink-soft)]">
          删除后会进回收站，随时可以恢复。
        </p>
        <div className="flex gap-2">
          <button
            ref={cancelRef}
            type="button"
            onClick={() => setHint(null)}
            className={cx(
              'min-h-12 min-w-11 flex-1 rounded-[14px] px-3 text-[16px] font-bold select-none touch-manipulation',
              'border border-[color:var(--paper-line,#e2e8f0)] bg-[color:var(--paper)] text-[color:var(--ink)]',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
            )}
          >
            取消
          </button>
          <button
            type="button"
            onClick={confirmDelete}
            disabled={deletingPlaneId === hint.plane.id}
            className={cx(
              'inline-flex min-h-12 min-w-11 flex-1 items-center justify-center gap-2 rounded-[14px] px-3',
              'border border-[color:var(--danger-line)] bg-[color:var(--danger-bg)] text-[16px] font-extrabold',
              'text-[color:var(--danger-fg)] select-none touch-manipulation disabled:opacity-60',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
            )}
          >
            {deletingPlaneId === hint.plane.id ? (
              <RefreshCw size={18} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
            ) : null}
            {deletingPlaneId === hint.plane.id ? '删除中…' : '删除'}
          </button>
        </div>
      </div>
    ) : hint?.kind === 'blocked' ? (
      <div role="alert" className="flex flex-col gap-2">
        <p className="flex items-start gap-2 text-[14px] leading-5 font-medium text-[color:var(--amber-fg)]">
          <AlertTriangle size={18} aria-hidden="true" className="mt-0.5 shrink-0" />
          这架飞机正在驾驶中，请先切换或退出驾驶。
        </p>
        <button
          ref={cancelRef}
          type="button"
          onClick={() => setHint(null)}
          className={cx(
            'min-h-11 w-full rounded-[14px] px-3 text-[16px] font-bold select-none touch-manipulation',
            'bg-[color:var(--amber-bg)] text-[color:var(--amber-fg)]',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
          )}
        >
          知道了
        </button>
      </div>
    ) : (
      <div className="flex items-center gap-2">
        {onCreate ? (
          <BigButton
            variant="primary"
            size="md"
            fullWidth
            onClick={onCreate}
            icon={<Brush size={20} aria-hidden="true" />}
          >
            画一架新飞机
          </BigButton>
        ) : (
          <BigButton variant="secondary" size="md" fullWidth onClick={onClose}>
            关闭
          </BigButton>
        )}
      </div>
    );

  return (
    <Modal
      open={open}
      onClose={onClose}
      variant="sheet"
      maxHeightVh={85}
      title="数字机库"
      closeLabel="关闭机库"
      ariaLabel={`数字机库 · ${profileName}`}
      className={cx(
        // 手机全宽底部抽屉 → 平板 720 → 桌面 880（覆盖 Modal 默认 max-w-[560px]）
        '!max-w-none sm:!max-w-[720px] xl:!max-w-[880px]',
        // 手机拖拽把手（Modal 自研壳无 slot，用 ::before 画 40×4 圆角条）
        "before:mt-2 before:mb-1 before:h-1 before:w-10 before:shrink-0 before:self-center before:rounded-full before:bg-[rgba(15,23,42,0.18)] before:content-[''] sm:before:hidden",
      )}
    >
      {/* ---------- 错误条（拉取失败 C-61「再试一次」） ---------- */}
      {error ? (
        <div
          role="alert"
          className="mb-3 flex items-center gap-2 rounded-[14px] border border-[color:var(--danger-line)] bg-[color:var(--danger-bg)] px-3 py-2"
        >
          <AlertTriangle size={18} aria-hidden="true" className="shrink-0 text-[color:var(--danger-fg)]" />
          <p className="min-w-0 flex-1 text-[14px] leading-5 text-[color:var(--danger-fg)]">{error}</p>
          <button
            type="button"
            onClick={onRetrySync}
            className="min-h-11 shrink-0 rounded-full px-3 text-[14px] font-bold text-[color:var(--danger-fg)] underline select-none touch-manipulation"
          >
            再试一次
          </button>
        </div>
      ) : null}

      {/* ---------- 标题区副行：图标 + 共 N 架 · 同步状态 + 徽章 ---------- */}
      <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
        <span
          aria-hidden="true"
          className="grid size-9 shrink-0 place-items-center rounded-[12px] bg-[color:var(--accent-bg)] text-[color:var(--accent)]"
        >
          <Warehouse size={20} />
        </span>
        <p className="min-w-0 flex-1 text-[14px] leading-5 font-medium text-[color:var(--ink-soft)]">
          {profileName ? `${profileName} · ` : ''}
          <span className="tabular-nums">共 {hangarCount} 架</span>
          {' · '}
          {syncView.subtitle}
        </p>
        <SyncBadge snapshot={syncSnapshot} onClick={onRetrySync} />
      </div>

      {/* ---------- 分段器：机库 / 回收站（C-56） ---------- */}
      <div
        role="tablist"
        aria-label="机库视图"
        className="mb-3 flex h-12 shrink-0 gap-1 rounded-full bg-[rgba(15,23,42,0.06)] p-1"
      >
        {tabItems.map((item) => {
          const selected = tab === item.id;
          return (
            <button
              key={item.id}
              id={`${uid}-tab-${item.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`${uid}-panel-${item.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => onTabChange(item.id)}
              className={cx(
                'min-h-11 flex-1 rounded-full px-3 text-[16px] font-bold select-none touch-manipulation',
                'transition-[background-color,box-shadow,color] duration-150 motion-reduce:transition-none',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
                selected
                  ? 'bg-white text-[color:var(--ink)] shadow-[var(--shadow-soft)]'
                  : 'text-[color:var(--ink-soft)]',
              )}
            >
              {item.label}
              <span className="ml-1 text-[14px] font-bold tabular-nums">{item.count}</span>
            </button>
          );
        })}
      </div>

      {/* ---------- 机库 tabpanel ---------- */}
      <div
        role="tabpanel"
        id={`${uid}-panel-hangar`}
        aria-labelledby={`${uid}-tab-hangar`}
        hidden={tab !== 'hangar'}
      >
        <HangarGrid
          planes={activePlanes}
          ariaLabel="机库作品"
          loading={loading}
          emptyState={
            <EmptyState
              icon={<PackageOpen size={28} aria-hidden="true" />}
              title="机库里还没有飞机，快去画一架吧！"
              desc={onCreate ? '画好的飞机会自动出现在这里。' : undefined}
              action={onCreate ? { label: '画一架新飞机', onClick: onCreate } : undefined}
            />
          }
          renderCard={(plane) => (
            <HangarCard
              plane={plane}
              thumbUrl={thumbFor(plane)}
              createdAtLabel={formatPlaneDate(plane.createdAt)}
              piloting={pilotPlaneId === plane.id}
              deleting={deletingPlaneId === plane.id}
              downloading={downloadingPlaneId === plane.id}
              onRecallOrLaunch={() => onRecallOrLaunch(plane.id)}
              onPilot={() => onPilot(plane.id)}
              onDownload={() => onDownload(plane.id)}
              onDelete={() => handleDeleteRequest(plane)}
            />
          )}
        />
      </div>

      {/* ---------- 回收站 tabpanel ---------- */}
      <div
        role="tabpanel"
        id={`${uid}-panel-trash`}
        aria-labelledby={`${uid}-tab-trash`}
        hidden={tab !== 'trash'}
      >
        <TrashView
          planes={deletedPlanes}
          loading={loading}
          thumbUrlFor={thumbUrlFor}
          restoringPlaneId={deletingPlaneId}
          onRestore={(planeId) => onRestore(planeId)}
        />
      </div>

      {/* ---------- 底部快捷条 / 确认条（sticky 贴面板底） ---------- */}
      <div
        className={cx(
          'sticky bottom-0 z-10 -mx-6 -mb-6 mt-4 border-t border-[rgba(15,23,42,0.08)]',
          'bg-[color:var(--glass-bg-strong)] px-6 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))]',
          'backdrop-blur-[var(--glass-blur)]',
        )}
      >
        {footer}
      </div>
    </Modal>
  );
}

export default HangarDialog;
