/**
 * SamplePlaneSprite —— 示例飞机缩略图占位（P3 视觉修复）
 *
 * 背景：BR-15 播种的 3 架示例飞机 `spriteUrl === null`（示例素材只在本机内存/无资产），
 * 机库卡片此前落到 `<img>` 裂图 / `ImageOff` 灰图标，棋盘格里很丑。
 *
 * 实现：**纯内联 SVG**（无网络请求、无资产依赖、不写 IndexedDB），俯视小飞机，
 * 机身 + 主翼 + 尾翼 + 驾驶舱窗；配色跟随主题 CSS 变量（`--brand-from` / `--brand-to`），
 * 兜底 #f97316 / #ec4899，与品牌渐变一致。
 *
 * 无障碍：整图 `aria-hidden`（卡片名称已由 `<h3>` 提供，装饰图不重复朗读）。
 */
import type * as React from 'react';

/** 品牌色（CSS 变量 + 十六进制兜底；写在 style 上以兼容旧 Safari）。 */
const BRAND_FROM = 'var(--brand-from, #f97316)';
const BRAND_TO = 'var(--brand-to, #ec4899)';

export function SamplePlaneSprite(): React.ReactElement {
  return (
    <div className="grid h-full w-full place-items-center" aria-hidden="true">
      <svg
        viewBox="0 0 64 64"
        role="presentation"
        focusable="false"
        className="h-[76%] w-auto max-w-full drop-shadow-[0_3px_6px_rgba(15,23,42,0.18)]"
      >
        {/* 尾翼（水平安定面，靠机尾） */}
        <path
          d="M32 46 L21 56 L21 60 L32 55.5 L43 60 L43 56 Z"
          style={{ fill: BRAND_TO, opacity: 0.9 }}
        />
        {/* 主翼（后掠翼） */}
        <path d="M32 21 L5 41 L5 48.5 L25 42.5 L32 39.5 L39 42.5 L59 48.5 L59 41 Z" style={{ fill: BRAND_TO }} />
        {/* 翼尖点缀 */}
        <circle cx="8.5" cy="44.8" r="1.5" fill="#ffffff" opacity="0.8" />
        <circle cx="55.5" cy="44.8" r="1.5" fill="#ffffff" opacity="0.8" />
        {/* 机身 */}
        <path
          d="M32 4 C35.6 10.5 37.6 19 37.6 28 C37.6 42 35 54 32 60 C29 54 26.4 42 26.4 28 C26.4 19 28.4 10.5 32 4 Z"
          style={{ fill: BRAND_FROM }}
        />
        {/* 机身高光 */}
        <path
          d="M32 7 C34.4 12 35.6 19 35.6 26 C33.8 24 32.8 20.5 32 17 C31.2 20.5 30.2 24 28.4 26 C28.4 19 29.6 12 32 7 Z"
          fill="#ffffff"
          opacity="0.4"
        />
        {/* 驾驶舱窗 */}
        <ellipse cx="32" cy="18.5" rx="3.2" ry="4.6" fill="#ffffff" opacity="0.92" />
        <ellipse cx="32" cy="18.5" rx="1.6" ry="2.6" fill="#38bdf8" opacity="0.85" />
      </svg>
    </div>
  );
}

export default SamplePlaneSprite;
