/**
 * TrashView —— 回收站视图（CONTRACT §A.1 `web/src/hangar/TrashView.tsx`；SPEC AC-14）
 *
 * 契约口径（AC-14 / UI.md §2.5）：
 *   - 只展示**软删除**的飞机（`deletedAt !== null`），卡片降饱和 + 「已删除」角标；
 *   - 唯一操作是「恢复」（同 id 回主列表）；**不提供物理删除入口**；
 *   - 空态文案 C-50「回收站是空的」。
 *
 * 纯展示：恢复动作交给 `onRestore(planeId)`，本组件不读写 db。
 */
import type { Plane } from '../types';
import { EmptyState, Trash2 } from '../ui';
import { HangarCard, formatPlaneDate } from './HangarCard';
import { HangarGrid } from './HangarGrid';

/** 卡片契约要求 4 个必填回调；回收站模式不渲染这些按钮，统一传空实现。 */
const noop = (): void => undefined;

export interface TrashViewProps {
  /** 已删除的飞机（按 deletedAt 倒序由壳层负责排序） */
  planes: readonly Plane[];
  onRestore(planeId: string): void;
  /** 缩略图地址解析（缺省直接用 `plane.spriteUrl`） */
  thumbUrlFor?(plane: Plane): string | null;
  /** 正在恢复的飞机 id → 该卡按钮 loading / 禁用，防重复点击 */
  restoringPlaneId?: string | null;
  loading?: boolean;
}

export function TrashView({
  planes,
  onRestore,
  thumbUrlFor,
  restoringPlaneId = null,
  loading = false,
}: TrashViewProps) {
  const thumbFor = thumbUrlFor ?? ((plane: Plane): string | null => plane.spriteUrl);

  return (
    <HangarGrid
      planes={planes}
      ariaLabel="回收站"
      loading={loading}
      emptyState={
        <EmptyState
          icon={<Trash2 size={28} aria-hidden="true" />}
          title="回收站是空的"
          desc="删除的飞机会先放在这里，随时可以找回。"
        />
      }
      renderCard={(plane) => (
        <HangarCard
          plane={plane}
          thumbUrl={thumbFor(plane)}
          createdAtLabel={formatPlaneDate(plane.createdAt)}
          piloting={false}
          mode="trash"
          deleting={restoringPlaneId === plane.id}
          onRecallOrLaunch={noop}
          onPilot={noop}
          onDownload={noop}
          onDelete={noop}
          onRestore={() => onRestore(plane.id)}
        />
      )}
    />
  );
}

export default TrashView;
