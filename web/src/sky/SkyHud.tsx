/**
 * sky/SkyHud.tsx —— 顶部三段式 HUD（T07；CONTRACT §B.13 `SkyHudProps`）
 *
 * 规格（UI.md §2.2 / §3.3–§3.5）：
 * - 左胶囊（高 56）：图标圈 36 + 「彩绘飞翔」20/800 + 副标题 14/500
 *   （C-02「天空中有 {N} 架飞机」/ C-03「天空空空的，快画一架吧」）；档案名小胶囊可点 → 切档案；
 * - 中胶囊（高 52）：巡航/驾驶分段器（`ui/ModeSwitch`，驾驶时右侧展开计分徽章）；
 * - 右胶囊（高 52）：主题按钮（emoji + 名称/手机仅 emoji）+ 联机灯（44）+ 静音（44）；
 * - 手机竖屏折叠两行：row1 = 左胶囊 + 右胶囊；row2 = 中胶囊（视觉居中）；
 * - 容器 `pointer-events-none`，子元素 auto；飞行保护区（20%–80% × 25%–75%）不遮挡。
 *
 * 允许的附加可选 props（均非必填，不破坏契约）：`pendingCount` / `role` /
 * `onSwitchProfile` / `canvasId` / `className`。
 */

import type * as React from 'react'
import type { DeviceRole, SkyMode, SkyThemeId, SyncState } from '../types'
import { IconButton, ModeSwitch, Pill, Plane, Volume2, VolumeX, cx } from '../ui'
import { SKY_THEMES } from '../engine/skyEngine'
import { StatusLamp } from './StatusLamp'
import { ThemeSwitcher } from './ThemeSwitcher'

export interface SkyHudProps {
  profileName: string
  flyingCount: number
  mode: SkyMode
  score: number
  themeId: SkyThemeId
  syncState: SyncState
  muted: boolean
  onModeChange(mode: SkyMode): void
  onCycleTheme(): void
  onToggleMuted(): void
  onManualSync(): void
}

export interface SkyHudExtraProps extends SkyHudProps {
  /** 待同步条目数（联机灯角标；缺省 0） */
  pendingCount?: number
  role?: DeviceRole
  onSwitchProfile?(): void
  /** 中胶囊 `aria-controls` 指向的画布 id */
  canvasId?: string
  className?: string
  /** 当前构建版本（如 2.0.1；显示在左胶囊，便于家长确认是否已更新） */
  appVersion?: string
}

export function SkyHud(props: SkyHudExtraProps): React.ReactElement {
  const {
    profileName,
    flyingCount,
    mode,
    score,
    themeId,
    syncState,
    muted,
    onModeChange,
    onCycleTheme,
    onToggleMuted,
    onManualSync,
    pendingCount = 0,
    role = 'creator',
    onSwitchProfile,
    canvasId,
    className,
    appVersion,
  } = props

  const theme = SKY_THEMES[themeId] ?? SKY_THEMES.day
  // C-02 / C-03（FR-03 逐字）
  const subtitle =
    flyingCount > 0 ? `天空中有 ${flyingCount} 架飞机` : '天空空空的，快画一架吧'

  const leftPill = (
    <Pill
      height={56}
      tone="glass"
      size="dense"
      className={cx('min-w-0 max-w-[210px] gap-2 sm:max-w-[300px]')}
    >
      <span
        aria-hidden="true"
        className="grid size-7 shrink-0 place-items-center rounded-full bg-white/70 text-[color:var(--accent)] sm:size-9"
      >
        <Plane size={20} />
      </span>
      <span className="flex min-w-0 flex-col items-start justify-center text-left leading-tight">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="whitespace-nowrap text-brand font-extrabold text-[color:var(--ink)]">
            彩绘飞翔
          </span>
          {role === 'screen' && (
            <span className="whitespace-nowrap rounded-chip bg-[color:var(--warn-bg)] px-1.5 text-meta font-bold text-[color:var(--warn-fg)]">
              大屏只读
            </span>
          )}
          {typeof appVersion === 'string' && appVersion.length > 0 && (
            <span
              data-testid="app-version"
              title={`当前版本 v${appVersion}`}
              className="whitespace-nowrap rounded-chip bg-white/60 px-1.5 text-[10px] font-extrabold leading-4 text-[color:var(--ink-soft)]"
            >
              v{appVersion}
            </span>
          )}
          {onSwitchProfile !== undefined ? (
            <button
              type="button"
              onClick={onSwitchProfile}
              aria-label={profileName.length > 0 ? `当前档案 ${profileName}，点击切换` : '切换档案'}
              className="hidden max-w-[7.5rem] truncate rounded-chip bg-[color:var(--accent-bg)] px-1.5 text-meta font-bold text-[color:var(--accent)] active:scale-95 sm:inline-block"
            >
              {profileName.length > 0 ? profileName : '切换档案'}
            </button>
          ) : (
            profileName.length > 0 && (
              <span className="hidden max-w-[7.5rem] truncate rounded-chip bg-[color:var(--accent-bg)] px-1.5 text-meta font-bold text-[color:var(--accent)] sm:inline-block">
                {profileName}
              </span>
            )
          )}
        </span>
        <span className="w-full truncate text-meta font-medium text-[color:var(--ink-soft)]">
          {subtitle}
        </span>
      </span>
    </Pill>
  )

  const modeSwitch = (
    <ModeSwitch
      mode={mode}
      onChange={onModeChange}
      score={score}
      showScore={mode === 'pilot'}
      ariaControls={canvasId}
      ariaLabel="飞行模式"
    />
  )

  const rightPill = (
    <Pill height={52} tone="glass" size="dense" className="gap-0.5">
      <ThemeSwitcher themeId={themeId} onChange={onCycleTheme} />
      <StatusLamp state={syncState} pendingCount={pendingCount} onClick={onManualSync} />
      <IconButton
        onClick={onToggleMuted}
        ariaLabel={muted ? '取消静音' : '静音'}
        active={!muted}
      >
        {muted ? <VolumeX size={20} /> : <Volume2 size={20} />}
      </IconButton>
    </Pill>
  )

  return (
    <header
      className={cx('pointer-events-none absolute inset-x-0 top-0 z-20', className)}
      aria-label={`天空 HUD（${theme.name}）`}
    >
      <div className="flex flex-col gap-2 px-[calc(var(--safe-left)+12px)] pr-[calc(var(--safe-right)+12px)] pt-[calc(var(--safe-top)+8px)] sm:pt-[calc(var(--safe-top)+12px)]">
        {/* row1：左胶囊 +（平板/桌面）中胶囊（绝对居中）+ 右胶囊 */}
        <div className="relative flex items-start justify-between gap-2">
          <div className="pointer-events-auto min-w-0">{leftPill}</div>
          <div className="pointer-events-auto absolute left-1/2 top-0 hidden -translate-x-1/2 sm:block">
            {modeSwitch}
          </div>
          <div className="pointer-events-auto shrink-0">{rightPill}</div>
        </div>
        {/* row2（手机）：中胶囊单独一行，视觉居中 */}
        <div className="pointer-events-auto flex justify-center sm:hidden">{modeSwitch}</div>
      </div>
    </header>
  )
}

export default SkyHud
