/**
 * SyncBadge —— 同步状态徽章（CONTRACT §A.1 `web/src/hangar/SyncBadge.tsx`；props 权威 §B.13）
 *
 * 契约 props：`SyncBadgeProps { snapshot: SyncSnapshot; onClick(): void }`（逐字实现）。
 *
 * 实现策略：状态映射到 `ui/OfflineBadge`（IMPL-FEUI2 交付说明的适配建议：T11 只做
 *   SyncSnapshot → 五态的映射，视觉与文案复用已交付组件，避免两套同步徽章）。
 *
 * 状态语义（UI.md §3.19 / §5 C-62、C-55）：
 *   synced  → online  「已连接」（绿点）
 *   syncing → syncing 「同步中…」（RefreshCw 旋转、不可点）
 *   offline → offline 「离线可用」（CloudOff）
 *   有失败  → error   「待同步 N · 重试」/「同步失败 · 重试」（点击 = 手动 flush）
 *   有积压  → pending 「待同步 N」（点击 = 手动 flush）
 *
 * 纯展示：不订阅 SyncEngine、不调 flush；点击一律交给 `onClick`（壳层触发第 ④ 个
 *   flush 触发点 FR-54）。
 */
import type { SyncSnapshot } from '../types';
import { OfflineBadge } from '../ui';
import type { OfflineBadgeState } from '../ui';

export interface SyncBadgeProps {
  /** sync engine 的对外快照（唯一事实源是 SyncEngine） */
  snapshot: SyncSnapshot;
  /** 点击 → 手动 flush（pending / failed 态可点；syncing 内部自动禁用） */
  onClick(): void;
  /** 允许外部微调间距（视觉叠加用） */
  className?: string;
}

export interface SyncBadgeView {
  /** 映射到 OfflineBadge 的五态 */
  state: OfflineBadgeState;
  /** 徽章数字（pending 与 failed 取大者） */
  pendingCount: number;
  /** 机库副标题用纯文案（C-53 / C-54 / C-55 / C-62） */
  subtitle: string;
}

/** SyncSnapshot → 展示态（导出以便壳层/测试直接复用，避免 UI 内推导两份逻辑）。 */
export function describeSync(snapshot: SyncSnapshot): SyncBadgeView {
  const pending = Math.max(0, Math.trunc(snapshot.pending));
  const failed = Math.max(0, Math.trunc(snapshot.failed));
  const pendingCount = Math.max(pending, failed);

  if (snapshot.state === 'offline') {
    return { state: 'offline', pendingCount, subtitle: '离线可用' };
  }
  if (snapshot.state === 'syncing') {
    return { state: 'syncing', pendingCount, subtitle: '同步中…' };
  }
  if (snapshot.state === 'error' || failed > 0) {
    return {
      state: 'error',
      pendingCount,
      subtitle: pendingCount > 0 ? `待同步 ${pendingCount}` : '同步失败',
    };
  }
  if (pendingCount > 0) {
    return { state: 'pending', pendingCount, subtitle: `待同步 ${pendingCount}` };
  }
  return { state: 'online', pendingCount: 0, subtitle: '已同步' };
}

export function SyncBadge({ snapshot, onClick, className }: SyncBadgeProps) {
  const view = describeSync(snapshot);
  return (
    <OfflineBadge
      state={view.state}
      pendingCount={view.pendingCount}
      onClick={onClick}
      className={className}
    />
  );
}

export default SyncBadge;
