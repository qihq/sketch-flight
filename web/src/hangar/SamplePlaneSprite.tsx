/**
 * SamplePlaneSprite —— 示例飞机插画（v2.1.1）
 *
 * 背景：3 架本地示例飞机（BR-15：红蜻蜓号 / 彩虹火箭号 / 薄荷鲸鱼艇）没有上传素材
 * （`spriteUrl === null`）。v2.1 之前机库用通用占位 SVG、天空用橙色涂鸦兜底，
 * 形状含糊、还不分机，飞起来容易看成「反着飞」。
 *
 * 现在：按 `flightStyle` 取对应**机头朝右**的绘本风 SVG 插画（`art/samplePlanes.ts`，
 * 与天空精灵 `useSkySprites` 共用同一份 data URL）；未知风格或无素材飞机回落到
 * 朝右的橙色小喷气机。纯内联 data URL，无网络请求、无资产依赖、不写 IndexedDB。
 *
 * 无障碍：整图 `aria-hidden`（卡片名称已由 `<h3>` 提供，装饰图不重复朗读）。
 */
import type * as React from 'react';
import { fallbackSpriteUrl, sampleSpriteUrl } from '../art/samplePlanes';
import type { FlightStyle } from '../types';

export interface SamplePlaneSpriteProps {
  /** 飞机的飞行风格（示例机与插画一一对应：prop / rocket / balloon）。 */
  flightStyle?: FlightStyle | null;
}

export function SamplePlaneSprite({ flightStyle }: SamplePlaneSpriteProps): React.ReactElement {
  const src = sampleSpriteUrl(flightStyle) ?? fallbackSpriteUrl();
  return (
    <div className="grid h-full w-full place-items-center" aria-hidden="true">
      <img
        src={src}
        alt=""
        draggable={false}
        decoding="async"
        className="max-h-[86%] w-auto max-w-[90%] object-contain drop-shadow-[0_3px_6px_rgba(11,27,43,0.16)]"
      />
    </div>
  );
}

export default SamplePlaneSprite;
