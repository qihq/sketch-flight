/**
 * icons.tsx — T15 内联 SVG 图标集（A6 兜底方案的最终选择：全量自绘）
 *
 * 为什么不用 lucide-react：
 *   lucide-react@1.86.0 虽然带 `dist/lucide-react.d.ts`，但 UI.md §3.20 / §C 要求的部分
 *   图标名在该版本中**不存在**（实测 `Trash2` / `FlipHorizontal` / `Loader2` / `AlertTriangle`
 *   均无 `declare const`），直接 import 会让 `npx tsc --noEmit` 报错；A6 明令「不要装 @types/*」。
 *   → 按 A6 兜底：全部手绘 24×24 线性图标，导出与 UI.md 完全同名的组件，零依赖、无版本漂移。
 *
 * 统一视觉契约（与 lucide 线性风格对齐）：
 *   24×24 viewBox / fill=none / stroke=currentColor / strokeWidth=2 / round cap+join /
 *   默认 24px（可传 size 覆盖）/ aria-hidden=true（纯装饰，语义由外层 aria-label 承担）。
 */
import type { ReactNode, SVGProps } from 'react';

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'children'> {
  /** 图标边长，默认 24（UI.md 里 18/20 场景由调用方传） */
  size?: number;
}

interface BaseIconProps extends IconProps {
  children: ReactNode;
}

function Svg({ size = 24, children, ...rest }: BaseIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={true}
      focusable={false}
      {...rest}
    >
      {children}
    </svg>
  );
}

/* ---------------- 天空 / 主题 ---------------- */

export function Plane(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2Z" />
    </Svg>
  );
}

export function Rocket(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09Z" />
      <path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2Z" />
      <path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0" />
      <path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5" />
    </Svg>
  );
}

export function Sun(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
    </Svg>
  );
}

export function Moon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
    </Svg>
  );
}

export function Sparkles(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z" />
      <path d="M5 3v4M19 17v4M3 5h4M17 19h4" />
    </Svg>
  );
}

export function Star(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M11.53 2.53a.53.53 0 0 1 .95 0l2.4 4.86 5.36.78a.53.53 0 0 1 .3.9l-3.88 3.79.92 5.34a.53.53 0 0 1-.77.56L12 16.24l-4.8 2.52a.53.53 0 0 1-.77-.56l.92-5.34-3.88-3.79a.53.53 0 0 1 .3-.9l5.36-.78Z" />
    </Svg>
  );
}

export function Cloud(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
    </Svg>
  );
}

export function CloudOff(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m2 2 20 20" />
      <path d="M5.78 5.78A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.31-.19" />
      <path d="M21.53 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7 7 0 0 0 10 5.07" />
    </Svg>
  );
}

export function CloudUpload(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 13v8" />
      <path d="M4 14.9A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.24" />
      <path d="m8 17 4-4 4 4" />
    </Svg>
  );
}

/* ---------------- 画室 / 工具 ---------------- */

export function Brush(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m14.6 3.4 6 6a2 2 0 0 1 0 2.83L17.6 15.2a2 2 0 0 1-2.83 0l-6-6a2 2 0 0 1 0-2.83L11.8 3.4a2 2 0 0 1 2.8 0Z" />
      <path d="M8.77 8.77 3 14.54a2 2 0 0 0 0 2.83l3.63 3.63a2 2 0 0 0 2.83 0l5.77-5.77" />
      <path d="M6.5 17.5 5 21l3.5-1.5" />
    </Svg>
  );
}

export function Eraser(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m7 21-4.3-4.3a1.98 1.98 0 0 1 0-2.8l9.6-9.6a1.98 1.98 0 0 1 2.8 0l5.6 5.6a1.98 1.98 0 0 1 0 2.8L13 21" />
      <path d="M22 21H7" />
      <path d="m5 11 9 9" />
    </Svg>
  );
}

export function Undo2(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M9 14 4 9l5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
    </Svg>
  );
}

export function Trash2(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 6h18" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M10 11v6M14 11v6" />
    </Svg>
  );
}

export function Camera(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3Z" />
      <circle cx="12" cy="13" r="3" />
    </Svg>
  );
}

export function Mic(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <path d="M12 19v3" />
    </Svg>
  );
}

export function Volume2(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M11 4.7a.7.7 0 0 0-1.2-.5L6.4 7.6a1.4 1.4 0 0 1-1 .4H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.4a1.4 1.4 0 0 1 1 .4l3.4 3.4a.7.7 0 0 0 1.2-.5Z" />
      <path d="M16 9a5 5 0 0 1 0 6" />
      <path d="M19.4 5.6a9 9 0 0 1 0 12.8" />
    </Svg>
  );
}

export function VolumeX(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M11 4.7a.7.7 0 0 0-1.2-.5L6.4 7.6a1.4 1.4 0 0 1-1 .4H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.4a1.4 1.4 0 0 1 1 .4l3.4 3.4a.7.7 0 0 0 1.2-.5Z" />
      <path d="m16 9 6 6M22 9l-6 6" />
    </Svg>
  );
}

export function FlipHorizontal(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3" />
      <path d="M16 3h3a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-3" />
      <path d="M12 2v2M12 8v2M12 14v2M12 20v2" />
    </Svg>
  );
}

export function RotateCcw(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
    </Svg>
  );
}

export function RotateCw(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M21 12a9 9 0 1 1-9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
    </Svg>
  );
}

/* ---------------- 机库 / 同步 ---------------- */

export function Warehouse(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M22 8.35V20a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8.35A2 2 0 0 1 3.26 6.5l8-3.2a2 2 0 0 1 1.48 0l8 3.2A2 2 0 0 1 22 8.35Z" />
      <path d="M6 18h12V10H6Z" />
      <path d="M6 13h12" />
    </Svg>
  );
}

export function Download(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 15V3" />
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <path d="m7 10 5 5 5-5" />
    </Svg>
  );
}

export function RefreshCw(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
      <path d="M8 16H3v5" />
    </Svg>
  );
}

export function Loader2(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 3a9 9 0 1 0 9 9" />
    </Svg>
  );
}

export function WifiOff(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 20h.01" />
      <path d="M8.5 16.43a5 5 0 0 1 7 0" />
      <path d="M5 12.86a10 10 0 0 1 5.17-2.69" />
      <path d="M19 12.86a10 10 0 0 0-2.01-1.52" />
      <path d="M2 8.82a15 15 0 0 1 4.18-2.64" />
      <path d="M22 8.82a15 15 0 0 0-11.29-3.65" />
      <path d="m2 2 20 20" />
    </Svg>
  );
}

/* ---------------- 通用控件 ---------------- */

export function X(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M18 6 6 18M6 6l12 12" />
    </Svg>
  );
}

export function Check(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M20 6 9 17l-5-5" />
    </Svg>
  );
}

export function AlertTriangle(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </Svg>
  );
}

export function Info(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </Svg>
  );
}

export function Minus(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M5 12h14" />
    </Svg>
  );
}

export function Plus(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  );
}

export function PackageOpen(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m16 16 2 2 4-4" />
      <path d="M21 10V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l1-.5" />
      <path d="m3.3 7 8.7 5 8.7-5" />
      <path d="M12 22V12" />
    </Svg>
  );
}

export function ImageOff(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m2 2 20 20" />
      <path d="M10.41 10.41a2 2 0 1 1-2.83-2.83" />
      <path d="M13.5 13.5 6 21" />
      <path d="M18 12l3-3" />
      <path d="M3.59 3.59A2 2 0 0 0 3 5v14a2 2 0 0 0 2 2h14a2 2 0 0 0 1.41-.59" />
      <path d="M21 15V6a2 2 0 0 0-2-2H9.5" />
    </Svg>
  );
}

/** 常用图标聚合（Wave B 需要按名字动态取图标时可用，避免各处再写映射表） */
export const uiIcons = {
  Plane,
  Rocket,
  Sun,
  Moon,
  Sparkles,
  Star,
  Cloud,
  CloudOff,
  CloudUpload,
  Brush,
  Eraser,
  Undo2,
  Trash2,
  Camera,
  Mic,
  Volume2,
  VolumeX,
  FlipHorizontal,
  RotateCcw,
  RotateCw,
  Warehouse,
  Download,
  RefreshCw,
  Loader2,
  WifiOff,
  X,
  Check,
  AlertTriangle,
  Info,
  Minus,
  Plus,
  PackageOpen,
  ImageOff,
} as const;

export type UiIconName = keyof typeof uiIcons;
