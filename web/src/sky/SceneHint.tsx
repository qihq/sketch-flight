/**
 * sky/SceneHint.tsx —— 情景提示条（T07；CONTRACT §B.13 `SceneHintProps`）
 *
 * 文案（UI.md §5 C-11 / C-12 逐字，FR-04）：
 * - 巡航：点一下天上的飞机，看它翻筋斗、喷彩烟！
 * - 驾驶：拖动屏幕或倾斜 iPad 驾驶飞机，去撞星星和彩虹圈！
 *
 * 交互（UI.md §3.6）：
 * - `pointer-events: none`，绝不拦截画布点击；
 * - 模式切换时 240ms 交叉淡入（旧文案淡出 → 新文案淡入），高度不变。
 */

import { useEffect, useState } from 'react'
import type * as React from 'react'
import type { SkyMode } from '../types'
import { cx, HintPill } from '../ui'

const HINT_TEXT: Readonly<Record<SkyMode, string>> = {
  cruise: '点一下天上的飞机，看它翻筋斗、喷彩烟！',
  pilot: '拖动屏幕或倾斜 iPad 驾驶飞机，去撞星星和彩虹圈！',
}

export interface SceneHintProps {
  mode: SkyMode
  visible: boolean
}

export interface SceneHintExtraProps extends SceneHintProps {
  className?: string
}

/** 交叉淡入的半程时长（总 240ms：120ms 淡出 + 120ms 淡入） */
const SWAP_DELAY_MS = 120

export function SceneHint({
  mode,
  visible,
  className,
}: SceneHintExtraProps): React.ReactElement {
  const [shownMode, setShownMode] = useState<SkyMode>(mode)
  const [fading, setFading] = useState(false)

  useEffect(() => {
    if (mode === shownMode) {
      return
    }
    setFading(true)
    const timer = window.setTimeout(() => {
      setShownMode(mode)
      setFading(false)
    }, SWAP_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [mode, shownMode])

  return (
    <div
      className={cx(
        'pointer-events-none absolute left-1/2 z-10 -translate-x-1/2',
        'top-[calc(var(--safe-top)+128px)] sm:top-[calc(var(--safe-top)+76px)]',
        className,
      )}
    >
      <HintPill visible={visible && !fading}>{HINT_TEXT[shownMode]}</HintPill>
    </div>
  )
}

export default SceneHint
