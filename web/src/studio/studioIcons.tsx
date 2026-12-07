/**
 * web/src/studio/studioIcons.tsx —— 画室本地内联 SVG 图标（v2 Step 1.2 / 1.3）
 *
 * 纪律：**不修改 / 不强依赖** `web/src/ui/icons.tsx`（其他任务在并行维护图标集），
 * 画室新增的「4 种笔刷 / 油漆桶 / 重做」图标全部在本文件内联绘制，零新增依赖。
 * 视觉契约与 ui/icons 保持一致：24×24 viewBox / fill=none / stroke=currentColor /
 * strokeWidth=2 / round cap+join / 默认 24px / aria-hidden（语义由外层按钮的 aria-label 承担）。
 */
import type * as React from 'react'

export interface StudioIconProps {
  /** 图标边长，默认 24。 */
  size?: number
  className?: string
}

function Svg({
  size = 24,
  className,
  children,
}: StudioIconProps & { children: React.ReactNode }) {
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
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      {children}
    </svg>
  )
}

/** 蜡笔（默认笔刷）。 */
export function CrayonIcon(props: StudioIconProps) {
  return (
    <Svg {...props}>
      <path d="M15.6 3.4 20.6 8.4 9.2 19.8H4.2v-5L15.6 3.4Z" />
      <path d="m13 6 5 5" />
      <path d="M4.2 14.8h5" />
    </Svg>
  )
}

/** 马克笔。 */
export function MarkerIcon(props: StudioIconProps) {
  return (
    <Svg {...props}>
      <path d="M4.5 19.5h3.2l11-11a2.2 2.2 0 0 0 0-3.1l-.1-.1a2.2 2.2 0 0 0-3.1 0l-11 11v3.2Z" />
      <path d="m12.5 6.5 5 5" />
      <path d="M6.8 17.2h0" />
    </Svg>
  )
}

/** 彩虹笔（三道弧）。 */
export function RainbowIcon(props: StudioIconProps) {
  return (
    <Svg {...props}>
      <path d="M2.5 20a9.5 9.5 0 0 1 19 0" />
      <path d="M6.5 20a5.5 5.5 0 0 1 11 0" />
      <path d="M10.4 20a1.6 1.6 0 0 1 3.2 0" />
    </Svg>
  )
}

/** 星尘笔（四角星）。 */
export function SparkleIcon(props: StudioIconProps) {
  return (
    <Svg {...props}>
      <path d="M12 2.5 14.3 9.2 21 11.5 14.3 13.8 12 20.5 9.7 13.8 3 11.5 9.7 9.2Z" />
      <path d="M18.5 3v3.5M16.75 4.75h3.5" />
    </Svg>
  )
}

/** 油漆桶。 */
export function PaintBucketIcon(props: StudioIconProps) {
  return (
    <Svg {...props}>
      <path d="m4.6 11.2 6.9-6.9 7.8 7.8-6.9 6.9a2.4 2.4 0 0 1-3.4 0l-4.4-4.4a2.4 2.4 0 0 1 0-3.4Z" />
      <path d="m8 8-3.2-3.2" />
      <path d="M19.4 14.8c1.2 1.9 2.1 3.1 2.1 4.1a2.1 2.1 0 1 1-4.2 0c0-1 .9-2.2 2.1-4.1Z" />
    </Svg>
  )
}

/** 橡皮擦。 */
export function EraserIcon(props: StudioIconProps) {
  return (
    <Svg {...props}>
      <path d="m7 21-4.3-4.3a2 2 0 0 1 0-2.8l9.6-9.6a2 2 0 0 1 2.8 0l5.6 5.6a2 2 0 0 1 0 2.8L13 21" />
      <path d="M22 21H7" />
      <path d="m5 11 9 9" />
    </Svg>
  )
}

/** 重做（与 ui/icons 的 Undo2 镜像）。 */
export function RedoIcon(props: StudioIconProps) {
  return (
    <Svg {...props}>
      <path d="m15 14 5-5-5-5" />
      <path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
    </Svg>
  )
}

/** 贴纸 / 印章（v2 Step 1.4）：圆角贴纸 + 中间一颗小星星。 */
export function StickerIcon(props: StudioIconProps) {
  return (
    <Svg {...props}>
      <path d="M4 9a5 5 0 0 1 5-5h10a1 1 0 0 1 1 1v10a5 5 0 0 1-5 5H5a1 1 0 0 1-1-1V9Z" />
      <path d="M20 15a5 5 0 0 0-5 5" />
      <path d="m12 8.6 1.15 2.55 2.75.3-2.07 1.86.57 2.72-2.4-1.4-2.4 1.4.57-2.72-2.07-1.86 2.75-.3L12 8.6Z" />
    </Svg>
  )
}

/** 还原笔（v2 Step 2.1 去底修补）：画笔 + 加号（从原始裁剪图补回像素）。 */
export function RestoreBrushIcon(props: StudioIconProps) {
  return (
    <Svg {...props}>
      <path d="m3.8 20.2 3.4-.6 10.6-10.6a2.2 2.2 0 0 0 0-3.1l-1.7-1.7a2.2 2.2 0 0 0-3.1 0L2.4 14.8l-.6 3.4Z" />
      <path d="m12.6 5.2 4.2 4.2" />
      <path d="M18.5 15.2v5M16 17.7h5" />
    </Svg>
  )
}

/** 自动提亮色彩（v2 Step 2.1）：太阳 + 小光线。 */
export function BrightenIcon(props: StudioIconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.5v2.4M12 19.1v2.4M2.5 12h2.4M19.1 12h2.4" />
      <path d="m5.2 5.2 1.7 1.7M17.1 17.1l1.7 1.7M18.8 5.2l-1.7 1.7M6.9 17.1l-1.7 1.7" />
    </Svg>
  )
}
