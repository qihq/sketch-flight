/**
 * sky/ThemeSwitcher.tsx —— 天空天气切换按钮（T07；CONTRACT §B.13 `ThemeSwitcherProps`）
 *
 * 规格（UI.md §3.4）：
 * - `<button>`：emoji(20) + 名称(18，平板/桌面可见；手机仅 emoji)；
 * - 命中盒 44×44（`heatAreaPx` 可调，默认 44，必须 ≥44）；四主题循环由上层 `onChange` 负责；
 * - emoji 以 SPEC「天空主题清单」为准（☀️/🌅/🌌/🌙），不得用 lucide 图标替换；
 * - `aria-label="切换天空天气，当前：晴空"`（随主题更新）；切换动效 = emoji 弹入。
 */

import type * as React from 'react'
import type { SkyThemeId } from '../types'
import { SKY_THEMES } from '../engine/skyEngine'
import { cx } from '../ui'

export interface ThemeSwitcherProps {
  themeId: SkyThemeId
  onChange(): void
  /** 命中盒边长，默认 44（FR-06 硬门槛，不允许小于 44） */
  heatAreaPx?: number
}

export interface ThemeSwitcherExtraProps extends ThemeSwitcherProps {
  className?: string
}

export function ThemeSwitcher({
  themeId,
  onChange,
  heatAreaPx = 44,
  className,
}: ThemeSwitcherExtraProps): React.ReactElement {
  const theme = SKY_THEMES[themeId] ?? SKY_THEMES.day
  const hit = Math.max(44, heatAreaPx)

  return (
    <button
      type="button"
      onClick={onChange}
      aria-label={`切换天空天气，当前：${theme.name}`}
      title={`切换天空天气（当前：${theme.name}）`}
      style={{ minWidth: hit, minHeight: hit }}
      className={cx(
        'inline-flex select-none touch-manipulation items-center justify-center gap-1.5 rounded-full px-2',
        'text-[color:var(--ink)] text-btn font-bold',
        'transition-transform duration-150 ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
        'hover:bg-[rgba(15,23,42,0.06)] active:scale-95',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
        className,
      )}
    >
      {/* key 变化 → 重放弹入动效（UI.md §3.4「emoji rotate(-12deg)→0 + 淡入」） */}
      <span key={theme.id} aria-hidden="true" className="inline-block text-[20px] leading-none animate-bounce-in">
        {theme.icon}
      </span>
      <span className="hidden whitespace-nowrap sm:inline">{theme.name}</span>
    </button>
  )
}

export default ThemeSwitcher
