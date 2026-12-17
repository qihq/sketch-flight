/**
 * art/samplePlanes.ts —— 示例飞机矢量插画（v2.1.1）
 *
 * 背景：
 * - 3 架本地示例飞机（BR-15：红蜻蜓号 / 彩虹火箭号 / 薄荷鲸鱼艇）没有上传素材
 *   （`spriteUrl === null`）。此前机库用通用占位 SVG、天空用橙色涂鸦兜底，
 *   形状含糊、不对称，飞起来像「反着飞」，也不好看。
 * - 这里为每架示例机画一张**机头朝右**（与校准「机头 →」及引擎 `rotate(atan2(vy,vx))`
 *   约定一致）的绘本风插画：同一条鱼（纯内联 SVG 字符串 → data URL，无网络请求、无资产依赖），
 *   机库卡片（`SamplePlaneSprite`）与天空精灵（`useSkySprites`）共用。
 *
 * 约定：
 * - viewBox `0 0 180 120`（3:2），显式给出 width/height，使 `HTMLImageElement.naturalWidth`
 *   在 data URL 下也可用；透明背景，四周留 6~8px 安全边距，旋转时不出血。
 * - 机头 / 机鼻一律在右侧（+x），尾翼 / 尾焰在左侧。
 * - 示例机与飞行风格一一对应：prop → 红蜻蜓号；rocket → 彩虹火箭号；balloon → 薄荷鲸鱼艇。
 */

import type { FlightStyle } from '../types'

/** 内联 SVG 字符串 → `data:` URL（供 <img> 与天空精灵共用；encodeURIComponent 保证 # 等字符安全）。 */
export function svgToDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

/* ==========================================================================
 * 1) 红蜻蜓号 —— prop（红色双翼螺旋桨机 + 蜻蜓大复眼）
 * ========================================================================== */

export const SAMPLE_PROP_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="120" viewBox="0 0 180 120">
  <defs>
    <linearGradient id="sfPropBody" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ff8f7d"/>
      <stop offset="0.5" stop-color="#f43f5e"/>
      <stop offset="1" stop-color="#b91c3c"/>
    </linearGradient>
    <linearGradient id="sfPropWingTop" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffb3a3"/>
      <stop offset="1" stop-color="#fb7185"/>
    </linearGradient>
    <linearGradient id="sfPropWingLow" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#f43f5e"/>
      <stop offset="1" stop-color="#9f1239"/>
    </linearGradient>
  </defs>

  <!-- 尾翼（垂直安定面） -->
  <path d="M40 62 C42 48 48 34 58 24 C62 20 70 22 70 29 L68 56 Z" fill="#be123c" stroke="#7f1d1d" stroke-width="2.2" stroke-linejoin="round"/>
  <path d="M54 44 C56 37 60 30 63 27 L67 29 L63 46 Z" fill="#ffe4d6" opacity="0.9"/>

  <!-- 上翼（蜻蜓前翅般上扬） -->
  <path d="M80 48 C98 36 124 28 146 32 C152 33 153 40 147 43 C124 44 102 50 86 60 Z" fill="url(#sfPropWingTop)" stroke="#9f1239" stroke-width="2.2" stroke-linejoin="round"/>
  <!-- 翼上高光 -->
  <path d="M92 44 C108 37 126 33 142 33 C128 37 110 41 96 48 Z" fill="#ffffff" opacity="0.5"/>
  <!-- 翼间支柱 -->
  <line x1="96" y1="43" x2="96" y2="52" stroke="#ffe4d6" stroke-width="3" stroke-linecap="round"/>
  <line x1="128" y1="36" x2="128" y2="50" stroke="#ffe4d6" stroke-width="3" stroke-linecap="round"/>

  <!-- 机身 -->
  <path d="M36 64 C36 54 50 48 68 46 C90 43 114 44 130 48 C144 51 154 57 158 64 C154 71 144 77 130 80 C114 84 90 85 68 82 C50 80 36 74 36 64 Z" fill="url(#sfPropBody)" stroke="#881337" stroke-width="2.2" stroke-linejoin="round"/>
  <!-- 机身奶油色腰线 -->
  <path d="M102 47 C106 58 106 72 101 84 L109 84 C114 72 114 58 110 46 Z" fill="#fff1e6" opacity="0.92"/>
  <!-- 机腹反光 -->
  <path d="M60 77 C82 82 108 82 128 77 C112 85 78 85 60 77 Z" fill="#ffffff" opacity="0.28"/>

  <!-- 蜻蜓大复眼（机头两侧）→ 白眼球 + 深色瞳孔 + 高光 -->
  <ellipse cx="117" cy="57" rx="8.6" ry="9.6" fill="#ffffff" stroke="#0b1b2b" stroke-width="2"/>
  <circle cx="120" cy="58" r="4.2" fill="#0b1b2b"/>
  <circle cx="118.4" cy="56" r="1.5" fill="#ffffff"/>
  <ellipse cx="135" cy="56.5" rx="7.6" ry="8.6" fill="#ffffff" stroke="#0b1b2b" stroke-width="2"/>
  <circle cx="138" cy="57.5" r="3.7" fill="#0b1b2b"/>
  <circle cx="136.6" cy="55.7" r="1.3" fill="#ffffff"/>
  <!-- 腮红 -->
  <circle cx="106" cy="67" r="3" fill="#fecdd3" opacity="0.85"/>

  <!-- 下翼（近侧，后掠） -->
  <path d="M72 77 C94 83 118 87 142 87 C148 87 148 94 142 95 C116 97 92 93 72 87 Z" fill="url(#sfPropWingLow)" stroke="#881337" stroke-width="2.2" stroke-linejoin="round"/>
  <path d="M82 82 C100 86 120 89 138 89 C120 91 100 89 82 85 Z" fill="#ffffff" opacity="0.25"/>

  <!-- 螺旋桨：桨盘虚影 + 两片桨叶 + 金色整流罩 -->
  <ellipse cx="165" cy="64" rx="3.4" ry="21" fill="#ffe9b8" opacity="0.5"/>
  <path d="M165 64 L162.5 44 C162.2 41 167.8 41 167.5 44 Z" fill="#fde68a" stroke="#92400e" stroke-width="1.6" stroke-linejoin="round"/>
  <path d="M165 64 L162.5 84 C162.2 87 167.8 87 167.5 84 Z" fill="#fde68a" stroke="#92400e" stroke-width="1.6" stroke-linejoin="round"/>
  <path d="M155 64 C160 59.5 166 59 172 64 C166 69 160 68.5 155 64 Z" fill="#ffd166" stroke="#92400e" stroke-width="1.8" stroke-linejoin="round"/>

  <!-- 小星光 -->
  <path d="M150 22 L152 27 L157 29 L152 31 L150 36 L148 31 L143 29 L148 27 Z" fill="#ffe08a"/>
  <circle cx="26" cy="44" r="2.2" fill="#ffd1c9"/>
</svg>`

/* ==========================================================================
 * 2) 彩虹火箭号 —— rocket（白色雪茄身 + 六色彩虹环带 + 红星窗 + 尾焰）
 * ========================================================================== */

export const SAMPLE_ROCKET_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="120" viewBox="0 0 180 120">
  <defs>
    <linearGradient id="sfRkBody" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffffff"/>
      <stop offset="0.55" stop-color="#eef2ff"/>
      <stop offset="1" stop-color="#c7d2fe"/>
    </linearGradient>
    <linearGradient id="sfRkNose" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ff8a6b"/>
      <stop offset="1" stop-color="#e11d48"/>
    </linearGradient>
    <linearGradient id="sfRkFlame" x1="1" y1="0" x2="0" y2="0">
      <stop offset="0" stop-color="#fde047"/>
      <stop offset="0.55" stop-color="#fb923c"/>
      <stop offset="1" stop-color="#f97316" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="sfRkFin" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ff7448"/>
      <stop offset="1" stop-color="#e11d48"/>
    </linearGradient>
    <clipPath id="sfRkClip">
      <path d="M44 46 L126 46 C146 46 161 56 172 64 C161 72 146 82 126 82 L44 82 C38 82 36 78 36 64 C36 50 38 46 44 46 Z"/>
    </clipPath>
  </defs>

  <!-- 尾焰（从喷口向左拖出） -->
  <path d="M40 55 C28 54 20 58 6 64 C20 70 28 74 40 73 C45 69 45 59 40 55 Z" fill="url(#sfRkFlame)"/>
  <path d="M40 60 C32 60 25 62 16 64 C25 66 32 68 40 68 C43 66 43 62 40 60 Z" fill="#fef08a" opacity="0.9"/>

  <!-- 上下尾翼（在机身后方） -->
  <path d="M54 48 L36 20 C34 16 40 13 45 16 L78 45 Z" fill="url(#sfRkFin)" stroke="#9f1239" stroke-width="2.2" stroke-linejoin="round"/>
  <path d="M54 80 L36 108 C34 112 40 115 45 112 L78 83 Z" fill="url(#sfRkFin)" stroke="#9f1239" stroke-width="2.2" stroke-linejoin="round"/>
  <path d="M63 44 L51 25" stroke="#ffd1c9" stroke-width="2.2" stroke-linecap="round" opacity="0.8"/>

  <!-- 喷口 -->
  <path d="M36 54 L46 51 L46 77 L36 74 Z" fill="#64748b" stroke="#334155" stroke-width="2" stroke-linejoin="round"/>

  <!-- 火箭机身 -->
  <path d="M44 46 L126 46 C146 46 161 56 172 64 C161 72 146 82 126 82 L44 82 C38 82 36 78 36 64 C36 50 38 46 44 46 Z" fill="url(#sfRkBody)" stroke="#0b1b2b" stroke-width="2.2" stroke-linejoin="round"/>

  <!-- 六色彩虹环带 + 红色鼻锥（裁切在机身内） -->
  <g clip-path="url(#sfRkClip)">
    <rect x="60" y="42" width="8" height="44" fill="#ef4444"/>
    <rect x="68" y="42" width="8" height="44" fill="#f97316"/>
    <rect x="76" y="42" width="8" height="44" fill="#facc15"/>
    <rect x="84" y="42" width="8" height="44" fill="#22c55e"/>
    <rect x="92" y="42" width="8" height="44" fill="#3b82f6"/>
    <rect x="100" y="42" width="8" height="44" fill="#8b5cf6"/>
    <rect x="50" y="42" width="10" height="44" fill="#e2e8f0"/>
    <path d="M143 42 L178 58 L178 70 L143 86 Z" fill="url(#sfRkNose)"/>
    <!-- 顶部高光 -->
    <path d="M46 50 L126 50 C140 50 152 55 163 61 C150 58 138 56 126 56 L46 56 Z" fill="#ffffff" opacity="0.55"/>
  </g>

  <!-- 舷窗 -->
  <circle cx="124" cy="64" r="10.5" fill="#fbbf24" stroke="#92400e" stroke-width="2.2"/>
  <circle cx="124" cy="64" r="6.8" fill="#7dd3fc" stroke="#0c4a6e" stroke-width="1.8"/>
  <path d="M120.5 61.5 C122 59.8 125 59.4 127 60.6 C124.6 61 122.6 62 121.4 63.8 Z" fill="#ffffff" opacity="0.9"/>

  <!-- 星光点缀 -->
  <path d="M150 28 L152.4 33.6 L158 36 L152.4 38.4 L150 44 L147.6 38.4 L142 36 L147.6 33.6 Z" fill="#ffe08a"/>
  <path d="M30 40 L31.6 43.6 L35.2 45.2 L31.6 46.8 L30 50.4 L28.4 46.8 L24.8 45.2 L28.4 43.6 Z" fill="#ffe08a" opacity="0.9"/>
  <circle cx="166" cy="30" r="2.2" fill="#ffd1c9"/>
  <circle cx="20" cy="90" r="2" fill="#c7d2fe"/>
</svg>`

/* ==========================================================================
 * 3) 薄荷鲸鱼艇 —— balloon（薄荷绿鲸鱼飞艇 + 小吊篮）
 * ========================================================================== */

export const SAMPLE_BALLOON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="120" viewBox="0 0 180 120">
  <defs>
    <linearGradient id="sfWhaleBody" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#8ff0c8"/>
      <stop offset="0.5" stop-color="#34d399"/>
      <stop offset="1" stop-color="#0d9488"/>
    </linearGradient>
    <linearGradient id="sfWhaleBelly" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#f0fdf9"/>
      <stop offset="1" stop-color="#a7f3d0"/>
    </linearGradient>
    <clipPath id="sfWhaleClip">
      <path d="M24 56 C24 36 50 25 86 25 C124 25 152 35 161 52 C164 58 164 63 162 68 C156 80 126 87 86 87 C50 87 24 76 24 56 Z"/>
    </clipPath>
  </defs>

  <!-- 尾巴（鲸尾两叶，朝左） -->
  <path d="M32 56 C22 50 10 42 5 33 C14 36 26 44 38 52 Z" fill="#0d9488" stroke="#065f46" stroke-width="2.2" stroke-linejoin="round"/>
  <path d="M32 60 C22 66 12 74 8 83 C17 80 28 72 38 64 Z" fill="#0d9488" stroke="#065f46" stroke-width="2.2" stroke-linejoin="round"/>

  <!-- 背鳍 -->
  <path d="M58 31 C62 20 74 15 84 18 C75 22 69 28 65 35 Z" fill="#0d9488" stroke="#065f46" stroke-width="2" stroke-linejoin="round"/>

  <!-- 鲸身 -->
  <path d="M24 56 C24 36 50 25 86 25 C124 25 152 35 161 52 C164 58 164 63 162 68 C156 80 126 87 86 87 C50 87 24 76 24 56 Z" fill="url(#sfWhaleBody)" stroke="#065f46" stroke-width="2.2" stroke-linejoin="round"/>

  <!-- 浅色肚皮（裁切在鲸身内） -->
  <g clip-path="url(#sfWhaleClip)">
    <ellipse cx="96" cy="84" rx="66" ry="24" fill="url(#sfWhaleBelly)"/>
    <path d="M40 46 C56 34 82 29 108 30 C86 33 62 39 46 52 Z" fill="#ffffff" opacity="0.45"/>
  </g>

  <!-- 侧鳍 -->
  <path d="M84 77 C96 72 112 76 121 88 C108 92 92 88 82 82 Z" fill="#0d9488" stroke="#065f46" stroke-width="2.2" stroke-linejoin="round"/>

  <!-- 眼睛 / 腮红 / 微笑 -->
  <circle cx="131" cy="51" r="4.8" fill="#0b1b2b"/>
  <circle cx="132.6" cy="49.2" r="1.6" fill="#ffffff"/>
  <circle cx="122" cy="62" r="3.8" fill="#fda4af" opacity="0.85"/>
  <path d="M139 64 C144 70 152 69 157 62" fill="none" stroke="#065f46" stroke-width="2.6" stroke-linecap="round"/>

  <!-- 喷水孔小水花 -->
  <path d="M104 25 C102 18 98 13 93 11" fill="none" stroke="#38bdf8" stroke-width="3" stroke-linecap="round"/>
  <circle cx="90" cy="9" r="2.4" fill="#7dd3fc"/>
  <circle cx="99" cy="6" r="2" fill="#bae6fd"/>
  <circle cx="109" cy="10" r="2.2" fill="#7dd3fc"/>

  <!-- 吊篮（细绳 + 藤篮） -->
  <line x1="80" y1="83" x2="80" y2="98" stroke="#92400e" stroke-width="1.8"/>
  <line x1="114" y1="83" x2="114" y2="98" stroke="#92400e" stroke-width="1.8"/>
  <rect x="74" y="98" width="46" height="15" rx="4.5" fill="#fbbf24" stroke="#92400e" stroke-width="2.2"/>
  <path d="M86 100 L86 111 M98 100 L98 111 M110 100 L110 111" stroke="#d97706" stroke-width="1.6" opacity="0.8"/>
  <rect x="74" y="98" width="46" height="4.5" rx="2.2" fill="#fde68a" opacity="0.85"/>
</svg>`

/* ==========================================================================
 * 通用兜底（无素材、非示例的飞机）：橙色小喷气机，明显机头朝右
 * ========================================================================== */

export const FALLBACK_PLANE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="120" viewBox="0 0 180 120">
  <defs>
    <linearGradient id="sfFbBody" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ff9a6b"/>
      <stop offset="0.55" stop-color="#ff5a28"/>
      <stop offset="1" stop-color="#c2410c"/>
    </linearGradient>
    <linearGradient id="sfFbWing" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ff7a48"/>
      <stop offset="1" stop-color="#b33209"/>
    </linearGradient>
  </defs>
  <!-- 尾翼 -->
  <path d="M34 58 L48 26 C50 22 57 23 57 28 L56 54 Z" fill="#e04a1b" stroke="#7c2d12" stroke-width="2.2" stroke-linejoin="round"/>
  <!-- 上翼 -->
  <path d="M86 50 C100 38 122 32 140 35 C146 36 146 42 140 44 C122 45 104 50 90 58 Z" fill="#ff8f5e" stroke="#9a3412" stroke-width="2.2" stroke-linejoin="round"/>
  <!-- 机身 -->
  <path d="M28 64 C28 54 44 50 64 48 C88 46 112 46 132 51 C148 55 160 60 168 64 C160 68 148 73 132 77 C112 82 88 82 64 80 C44 78 28 74 28 64 Z" fill="url(#sfFbBody)" stroke="#9a3412" stroke-width="2.2" stroke-linejoin="round"/>
  <!-- 腰线 -->
  <path d="M120 49 C124 58 124 70 120 79 L127 78 C131 70 131 58 127 50 Z" fill="#fff1e6" opacity="0.9"/>
  <!-- 驾驶舱窗 -->
  <ellipse cx="143" cy="59" rx="9" ry="6" fill="#bfe9fb" stroke="#0b1b2b" stroke-width="2"/>
  <ellipse cx="140.5" cy="57.6" rx="3" ry="1.6" fill="#ffffff" opacity="0.9"/>
  <!-- 下翼 -->
  <path d="M78 78 C98 84 120 87 140 87 C146 87 146 93 140 94 C116 96 94 92 78 86 Z" fill="url(#sfFbWing)" stroke="#7c2d12" stroke-width="2.2" stroke-linejoin="round"/>
</svg>`

/** 示例机风格 → SVG 插画字符串（仅 prop / rocket / balloon 三架；jet 走通用兜底）。 */
const SAMPLE_SVG_BY_STYLE: Partial<Record<FlightStyle, string>> = {
  prop: SAMPLE_PROP_SVG,
  rocket: SAMPLE_ROCKET_SVG,
  balloon: SAMPLE_BALLOON_SVG,
}

const urlCache = new Map<string, string>()

function cachedUrl(key: string, svg: string): string {
  let url = urlCache.get(key)
  if (url === undefined) {
    url = svgToDataUrl(svg)
    urlCache.set(key, url)
  }
  return url
}

/** 示例机（isSample）按飞行风格取插画 data URL；未知/缺省风格返回 null（调用方回落通用兜底）。 */
export function sampleSpriteUrl(flightStyle: FlightStyle | null | undefined): string | null {
  if (!flightStyle) return null
  const svg = SAMPLE_SVG_BY_STYLE[flightStyle]
  return svg ? cachedUrl(`sample:${flightStyle}`, svg) : null
}

/** 通用兜底精灵（非示例且无 spriteUrl 的飞机）。 */
export function fallbackSpriteUrl(): string {
  return cachedUrl('fallback', FALLBACK_PLANE_SVG)
}
