/**
 * art/samplePlanes.ts —— 示例飞机插画资源（v2.1.2）
 *
 * v2.1.1 的手绘 SVG 被指出「红蜻蜓号翅膀是反的」且不够可爱；v2.1.2 改用图像生成的
 * 绘本插画（600px 透明 PNG，`web/public/samples/`，已去白底并裁切），三架都**机头朝右**
 * （与校准「机头 →」及引擎 `rotate(atan2(vy,vx))` 约定一致）：
 *   prop    → 红蜻蜓号：红双翼 + 蜻蜓大眼 + 金色螺旋桨（双翼向后掠）
 *   rocket  → 彩虹火箭号：彩虹条纹 + 笑脸舷窗 + 红色鼻锥 + 尾焰
 *   balloon → 薄荷鲸鱼艇：薄荷鲸鱼 + 喷水 + 小吊篮
 *
 * 机库示例卡（`SamplePlaneSprite`）与天空精灵（`useSkySprites`）共用同一 URL；
 * 非示例且无素材的飞机仍用下面的橙色小喷气机 SVG 兜底（机头朝右、双翼后掠）。
 */

import type { FlightStyle } from '../types'

const SAMPLE_URL_BY_STYLE: Partial<Record<FlightStyle, string>> = {
  prop: '/samples/sample-prop.png',
  rocket: '/samples/sample-rocket.png',
  balloon: '/samples/sample-balloon.png',
}

/** 示例机（isSample）按飞行风格取插画 URL；未知/缺省风格返回 null（调用方回落通用兜底）。 */
export function sampleSpriteUrl(flightStyle: FlightStyle | null | undefined): string | null {
  if (!flightStyle) return null
  return SAMPLE_URL_BY_STYLE[flightStyle] ?? null
}

/* ==========================================================================
 * 通用兜底（无素材、非示例的飞机）：橙色小喷气机，机头朝右、双翼后掠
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
  <!-- 尾翼（顶端后掠向左） -->
  <path d="M62 54 C58 42 48 28 34 16 C29 12 23 17 26 23 L44 58 Z" fill="#e04a1b" stroke="#7c2d12" stroke-width="2.2" stroke-linejoin="round"/>
  <!-- 上翼（后掠向左上） -->
  <path d="M128 48 C110 36 78 24 44 20 C37 19 37 26 44 29 C72 38 98 48 114 57 Z" fill="#ff8f5e" stroke="#9a3412" stroke-width="2.2" stroke-linejoin="round"/>
  <!-- 机身 -->
  <path d="M28 64 C28 54 44 50 64 48 C88 46 112 46 132 51 C148 55 160 60 168 64 C160 68 148 73 132 77 C112 82 88 82 64 80 C44 78 28 74 28 64 Z" fill="url(#sfFbBody)" stroke="#9a3412" stroke-width="2.2" stroke-linejoin="round"/>
  <!-- 腰线 -->
  <path d="M120 49 C124 58 124 70 120 79 L127 78 C131 70 131 58 127 50 Z" fill="#fff1e6" opacity="0.9"/>
  <!-- 驾驶舱窗 -->
  <ellipse cx="143" cy="59" rx="9" ry="6" fill="#bfe9fb" stroke="#0b1b2b" stroke-width="2"/>
  <ellipse cx="140.5" cy="57.6" rx="3" ry="1.6" fill="#ffffff" opacity="0.9"/>
  <!-- 下翼（后掠向左下） -->
  <path d="M118 78 C98 86 72 98 46 104 C39 106 41 113 48 112 C78 108 104 99 120 90 Z" fill="url(#sfFbWing)" stroke="#7c2d12" stroke-width="2.2" stroke-linejoin="round"/>
</svg>`

let fallbackUrlCache: string | null = null

/** 通用兜底精灵（data URL，全屏共用一张）。 */
export function fallbackSpriteUrl(): string {
  if (fallbackUrlCache === null) {
    fallbackUrlCache = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(FALLBACK_PLANE_SVG)}`
  }
  return fallbackUrlCache
}
