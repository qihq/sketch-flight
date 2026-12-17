/**
 * HangarDialog —— 数字机库（V1 甲板 · 纸飞机工坊）
 *
 * 形态：全屏工作台（Modal variant="deck"，保留焦点陷阱 / ESC / 滚动锁 / 焦点还原）。
 *   - 左侧导航轨：天空 / 画室 / 机库（当前）；
 *   - 顶栏：标题 + 同步状态 + 同步徽章 + 「画一架」；
 *   - 内容区：标题与统计 + 机库 / 回收站分段器 + 状态筛选（全部 / 飞行中 / 停机坪）+ 密集网格；
 *   - 底部快捷条：默认「画一架新飞机 / 关闭」，删除二次确认条与驾驶中拦截条替换快捷条。
 *
 * 纯展示：不读写 IndexedDB、不 fetch、不调 sync —— 数据与同步状态全部由壳层经 props 注入，
 * 所有副作用（召回/起飞、驾驶、下载 PNG、删除、恢复、手动同步）都只触发回调。
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Plane, SyncSnapshot } from '../types';
import {
  AlertTriangle,
  BigButton,
  Brush,
  EmptyState,
  Modal,
  PackageOpen,
  Plane as PlaneGlyph,
  Plus,
  RefreshCw,
  Warehouse,
  X,
  cx,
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

/** 机库状态筛选（V1 甲板新增的浏览维度，纯本地 UI 状态）。 */
type StatusFilter = 'all' | 'flying' | 'parked';

const STATUS_FILTERS: readonly { id: StatusFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'flying', label: '飞行中' },
  { id: 'parked', label: '停机坪' },
];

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
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  /** 默认焦点放在「取消」（危险操作不把焦点落在删除上，UI.md §3.12） */
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  /* 关闭 / 切档案时清空底部条与筛选，避免残留待确认的删除 */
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
  const visiblePlanes = useMemo(() => {
    if (statusFilter === 'all') return activePlanes;
    return activePlanes.filter((plane) =>
      statusFilter === 'flying' ? plane.isActive : !plane.isActive,
    );
  }, [activePlanes, statusFilter]);

  const syncView = describeSync(syncSnapshot);
  const thumbFor = thumbUrlFor ?? ((plane: Plane): string | null => plane.spriteUrl);
  const hangarCount = activePlanes.length;
  const flyingCount = activePlanes.filter((plane) => plane.isActive).length;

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
        style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <p id={confirmTitleId} style={{ fontSize: 16, lineHeight: '24px', fontWeight: 700 }}>
            删除「{hint.plane.name}」？
          </p>
          <p id={descId} style={{ fontSize: 14, lineHeight: '20px', color: 'var(--ink-soft)' }}>
            删除后会进回收站，随时可以恢复。
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            ref={cancelRef}
            type="button"
            onClick={() => setHint(null)}
            className="sf-btn sf-btn--ghost sf-hangar-foot-btn"
          >
            取消
          </button>
          <button
            type="button"
            onClick={confirmDelete}
            disabled={deletingPlaneId === hint.plane.id}
            className="sf-btn sf-hangar-foot-btn"
            style={{
              background: 'var(--danger-bg)',
              borderColor: 'var(--danger-line)',
              color: 'var(--danger-fg)',
            }}
          >
            {deletingPlaneId === hint.plane.id ? '删除中…' : '删除'}
          </button>
        </div>
      </div>
    ) : hint?.kind === 'blocked' ? (
      <div role="alert" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <p
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 8,
            fontSize: 14,
            lineHeight: '20px',
            fontWeight: 600,
            color: 'var(--amber-fg)',
          }}
        >
          <AlertTriangle size={18} aria-hidden="true" style={{ flex: 'none', marginTop: 2 }} />
          这架飞机正在驾驶中，请先切换或退出驾驶。
        </p>
        <button
          ref={cancelRef}
          type="button"
          onClick={() => setHint(null)}
          className="sf-btn sf-hangar-foot-btn"
          style={{ background: 'var(--amber-bg)', borderColor: 'transparent', color: 'var(--amber-fg)' }}
        >
          知道了
        </button>
      </div>
    ) : (
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flex: 1 }}>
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

  const emptyState =
    statusFilter === 'all' ? (
      <EmptyState
        icon={<PackageOpen size={28} aria-hidden="true" />}
        title="机库里还没有飞机，快去画一架吧！"
        desc={onCreate ? '画好的飞机会自动出现在这里。' : undefined}
        action={onCreate ? { label: '画一架新飞机', onClick: onCreate } : undefined}
      />
    ) : (
      <EmptyState
        icon={<PackageOpen size={28} aria-hidden="true" />}
        title={statusFilter === 'flying' ? '现在没有飞机在飞' : '停机坪空空的'}
        desc="切到「全部」看看所有作品。"
      />
    );

  return (
    <Modal
      open={open}
      onClose={onClose}
      variant="deck"
      ariaLabel={`数字机库 · ${profileName}`}
      closeLabel="关闭机库"
      className="sf-hangar-modal"
    >
      <div className="sf-hangar">
        {/* ---------- 左侧导航轨 ---------- */}
        <aside className="sf-rail sf-hangar-rail" aria-label="机库导航">
          <span className="sf-rail-brand" aria-hidden="true">
            <Warehouse size={20} />
          </span>
          <button type="button" className="sf-rail-btn" onClick={onClose}>
            <PlaneGlyph size={20} />
            <span>天空</span>
          </button>
          {onCreate ? (
            <button type="button" className="sf-rail-btn" onClick={onCreate}>
              <Brush size={20} />
              <span>画室</span>
            </button>
          ) : null}
          <button type="button" className="sf-rail-btn" aria-current="page">
            <Warehouse size={20} />
            <span>机库</span>
          </button>
        </aside>

        <div className="sf-hangar-main">
          {/* ---------- 顶栏 ---------- */}
          <header className="sf-hangar-top">
            <button
              type="button"
              className="sf-iconbtn sf-only-sm"
              aria-label="关闭机库"
              onClick={onClose}
            >
              <X size={18} />
            </button>
            <div className="sf-studio-title">
              <b>数字机库</b>
              <small>{profileName} 的作品 · 存在家里的 NAS 上</small>
            </div>
            <span className="sf-spacer" />
            <button
              type="button"
              className="sf-chip sf-top-extra"
              onClick={onRetrySync}
              aria-label="立即同步机库"
            >
              <RefreshCw size={16} aria-hidden="true" />
              <span>{syncView.subtitle}</span>
            </button>
            <SyncBadge snapshot={syncSnapshot} onClick={onRetrySync} />
            {onCreate ? (
              <button type="button" className="sf-btn sf-btn--primary" onClick={onCreate}>
                <Plus size={18} aria-hidden="true" />
                <span>画一架</span>
              </button>
            ) : null}
          </header>

          <div className="sf-hangar-scroll">
            <div className="sf-hangar-head">
              <div>
                <p className="sf-eyebrow">HANGAR · {String(hangarCount).padStart(2, '0')} PLANES</p>
                <h1 className="sf-hangar-title">「每一架都是他画的。」</h1>
              </div>
              <div className="sf-hangar-stats" aria-hidden="true">
                <span>
                  <b>{hangarCount}</b>
                  <small>架飞机</small>
                </span>
                <span>
                  <b>{flyingCount}</b>
                  <small>架在飞</small>
                </span>
                <span>
                  <b>{deletedPlanes.length}</b>
                  <small>回收站</small>
                </span>
              </div>
            </div>
            <p className="sf-hangar-lede">
              点「起飞」它会飞进客厅大屏，「驾驶」可以自己开；删掉的会先进回收站，随时能找回来。
            </p>

            {/* ---------- 错误条（拉取失败 C-61「再试一次」） ---------- */}
            {error ? (
              <div role="alert" className="sf-alert">
                <AlertTriangle size={18} aria-hidden="true" style={{ flex: 'none', color: 'var(--danger-fg)' }} />
                <p>{error}</p>
                <button type="button" onClick={onRetrySync}>
                  再试一次
                </button>
              </div>
            ) : null}

            {/* ---------- 分段器（机库 / 回收站）+ 状态筛选 ---------- */}
            <div className="sf-hangar-filters">
              <div className="sf-tabs" role="tablist" aria-label="机库视图">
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
                      className="sf-tab"
                    >
                      {item.label}
                      <span className="sf-num" aria-hidden="true">
                        {item.count}
                      </span>
                    </button>
                  );
                })}
              </div>

              {tab === 'hangar' ? (
                <div role="group" aria-label="按状态筛选" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {STATUS_FILTERS.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="sf-chip"
                      aria-pressed={statusFilter === item.id}
                      onClick={() => setStatusFilter(item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              ) : null}

              <span className="sf-spacer" />
              <span style={{ fontSize: 12, color: 'var(--mute)' }}>
                {tab === 'hangar' ? '按最近起飞排序' : '删除的飞机会先放在这里'}
              </span>
            </div>

            {/* ---------- 机库 tabpanel ---------- */}
            <div
              role="tabpanel"
              id={`${uid}-panel-hangar`}
              aria-labelledby={`${uid}-tab-hangar`}
              hidden={tab !== 'hangar'}
            >
              <HangarGrid
                planes={visiblePlanes}
                ariaLabel="机库作品"
                loading={loading}
                emptyState={emptyState}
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
          </div>

          {/* ---------- 底部快捷条 / 确认条 ---------- */}
          <footer className={cx('sf-hangar-foot')}>{footer}</footer>
        </div>
      </div>
    </Modal>
  );
}

export default HangarDialog;
