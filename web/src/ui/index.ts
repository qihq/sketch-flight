/**
 * web/src/ui/index.ts —— UI 组件库唯一出口（CONTRACT §A.1 / A11：组件库落 web/src/ui/）
 *
 * 使用方一律 `import { BigButton, Pill, ... } from '../ui'`；跨模块禁止深路径 import 具体组件文件。
 * 内容 = 同事 fe-ui 已落盘的 11 个文件（9 组件 + cx + icons）+ 本次补齐的 7 个组件。
 * Wave B 照本清单 import；任何新增组件必须同步在此登记（否则视为未交付）。
 *
 * 图标纪律：一律从本出口 / `./icons` 取（A6 兜底：全量内联 SVG，禁止 import lucide-react）。
 */

/* ---------- 工具 ---------- */
export { cx } from './cx';
export type { ClassValue } from './cx';

/* ---------- 基础组件（fe-ui 已落盘） ---------- */
export { BigButton, PrimaryButton } from './BigButton';
export type { BigButtonProps, PrimaryButtonProps, ButtonVariant, ButtonSize } from './BigButton';

export { ColorSwatch, CRAYON_COLORS, CRAYON_LABELS } from './ColorSwatch';
export type { ColorSwatchProps, CrayonColor } from './ColorSwatch';

export { HintPill } from './HintPill';
export type { HintPillProps } from './HintPill';

export { IconButton } from './IconButton';
export type { IconButtonProps, ExtendedIconButtonProps } from './IconButton';

export { Modal } from './Modal';
export type { ModalProps, ExtendedModalProps } from './Modal';

export { ModeSwitch } from './ModeSwitch';
export type { ModeSwitchProps, ExtendedModeSwitchProps } from './ModeSwitch';

export { Pill } from './Pill';
export type { PillProps, GlassPillProps, PillTone, PillSize } from './Pill';

export { ScoreBadge } from './ScoreBadge';
export type { ScoreBadgeProps } from './ScoreBadge';

export { Toast, ToastHost, pushToast, dismissToast, useToast } from './Toast';
export type {
  ToastProps,
  ToastKind,
  ToastTone,
  ToastItem,
  ToastPosition,
  ToastHostProps,
} from './Toast';

/* ---------- 图标（A6 兜底：全量内联 SVG 图标 + IconProps / uiIcons / UiIconName） ---------- */
export * from './icons';

/* ---------- 本次补齐（fe-ui2，7 个新组件） ---------- */
export { BrushSizePicker } from './BrushSizePicker';
export type { BrushSizePickerProps, BrushSize } from './BrushSizePicker';

export { Slider } from './Slider';
export type { SliderProps } from './Slider';

export { EmptyState } from './EmptyState';
export type { EmptyStateProps, EmptyStateAction } from './EmptyState';

export { OfflineBadge } from './OfflineBadge';
export type { OfflineBadgeProps, OfflineBadgeState } from './OfflineBadge';

export { ToggleSwitch } from './ToggleSwitch';
export type { ToggleSwitchProps } from './ToggleSwitch';

export { ProgressRing } from './ProgressRing';
export type { ProgressRingProps } from './ProgressRing';

export { Skeleton } from './Skeleton';
export type { SkeletonProps, SkeletonRounded } from './Skeleton';
