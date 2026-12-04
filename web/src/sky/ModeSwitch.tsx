/**
 * sky/ModeSwitch.tsx —— 巡航 / 驾驶分段器（T07；CONTRACT §A.1 文件名占位）
 *
 * 裁定说明（A11 目录权威）：
 * - CONTRACT §A.1 把 `sky/ModeSwitch.tsx` 列为 T07 文件，但 §B.13 的 `ModeSwitchProps`
 *   已被 fe-ui 实现并落在 `web/src/ui/ModeSwitch.tsx`（唯一出口 `web/src/ui/index.ts`）；
 * - A11 明确「UI 组件库落 `web/src/ui/`，跨模块 import 只允许走已定义出口」，
 *   → 本文件**不做第二份实现**，只按 A.1 的文件名转出 ui 层实现，避免两处逻辑漂移。
 */
export { ModeSwitch } from '../ui'
export type { ModeSwitchProps, ExtendedModeSwitchProps } from '../ui'

export { ModeSwitch as default } from '../ui'
