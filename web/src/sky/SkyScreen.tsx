/**
 * sky/SkyScreen.tsx —— 天空主界面（V3 任务卡 · 纸飞机工坊）
 *
 * 形态：纸白底 + 顶部品牌条 + 居中任务卡。
 *   - 卡片上半：实时天空（SkyCanvas，沿用原引擎 / 天气 / 星星 / 点飞机翻跟头）；
 *   - 卡片下半：「今天想飞哪儿？」+ 两个大行动（画一架新飞机 / 看看我的机库）+ 换天空、声音、同步；
 *   - 「大人的设置」折叠区：档案切换、同步、静音、版本；
 *   - 驾驶模式：任务卡展开为整屏舞台（drag / 陀螺仪 / 键盘都由 SkyCanvas 原样负责）。
 *
 * 保留的既有行为：
 *   - 0 架飞机空态（仅创作端）；
 *   - 切驾驶时天上 0 架 → 不切换 + Toast C-33；
 *   - 分数会话级（档案切换归零）；
 *   - `/screen` 只读分支原样保留（无 HUD / 坞 / CTA，AC-18）。
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import type * as React from 'react'
import type { LocalPlane, SkyMode, SkyThemeId, SyncState } from '../types'
import type { SkyEngine } from '../engine/skyEngine'
import { SKY_THEMES } from '../engine/skyEngine'
import {
  Brush,
  Cloud,
  EmptyState,
  IconButton,
  Plane,
  RefreshCw,
  Star,
  Volume2,
  VolumeX,
  Warehouse,
  pushToast,
} from '../ui'
import { SkyCanvas } from './SkyCanvas'
import { StatusLamp } from './StatusLamp'
import { ThemeSwitcher } from './ThemeSwitcher'
import { useSkySprites } from './useSkyRuntime'
import { APP_VERSION } from '../pwa'

/** 画布元素 id（HUD 中胶囊的 aria-controls 指向它） */
const CANVAS_ID = 'sky-canvas'

export interface SkyScreenProps {
  role: 'creator' | 'screen'
  /** 当前档案的飞机（screen 角色为全局） */
  planes: LocalPlane[]
  themeId: SkyThemeId
  syncState: SyncState
  pendingCount: number
  muted: boolean
  /** 发射中 / 加载中：禁用主按钮 */
  busy: boolean
  onOpenStudio(): void
  onOpenHangar(): void
  onCycleTheme(): void
  onToggleMuted(): void
  onManualSync(): void
  onSwitchProfile(): void
  onPlaneTap(planeId: string): void
}

export interface SkyScreenExtraProps extends SkyScreenProps {
  /** 弹窗打开时暂停画布渲染（缺省 false） */
  paused?: boolean
  /** 当前档案名（缺省空串 → 显示「切换档案」） */
  profileName?: string
  /** 供 LaunchFlow 调 `engine.launch()` */
  engineRef?: React.MutableRefObject<SkyEngine | null>
  onLaunchComplete?(planeId: string): void
  onFps?(fps: number): void
  className?: string
}

const SYNC_LABEL: Record<SyncState, string> = {
  offline: '离线可用，联网后自动同步',
  syncing: '正在同步…',
  synced: '已同步到家里的 NAS',
  error: '同步出错了，点一下重试',
}

/** 四套天空的图标（内联 SVG，不用 emoji） */
function ThemeGlyph({ id }: { id: SkyThemeId }): React.ReactElement {
  if (id === 'sunset') {
    return (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 18h18" />
        <path d="M7 18a5 5 0 0 1 10 0" />
        <path d="M12 4v3M4.5 9.5 6 11M19.5 9.5 18 11" />
        <path d="M3 21h18" />
      </svg>
    )
  }
  if (id === 'aurora') {
    return (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 9c3-4 6 1 9-2s6 2 9-1" />
        <path d="M3 15c3-4 6 1 9-2s6 2 9-1" />
      </svg>
    )
  }
  if (id === 'night') {
    return (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M20 14.5A8 8 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5Z" />
      </svg>
    )
  }
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4" />
    </svg>
  )
}

export function SkyScreen(props: SkyScreenExtraProps): React.ReactElement {
  const {
    role,
    planes,
    themeId,
    syncState,
    pendingCount,
    muted,
    busy,
    onOpenStudio,
    onOpenHangar,
    onCycleTheme,
    onToggleMuted,
    onManualSync,
    onSwitchProfile,
    onPlaneTap,
    paused = false,
    profileName = '',
    engineRef,
    onLaunchComplete,
    onFps,
    className,
  } = props

  const sprites = useSkySprites(planes)
  const [mode, setMode] = useState<SkyMode>('cruise')
  const [pilotPlaneId, setPilotPlaneId] = useState<string | null>(null)
  const [score, setScore] = useState(0)
  const [settingsOpen, setSettingsOpen] = useState(false)

  const activeIds = useMemo(
    () => planes.filter((plane) => plane.isActive).map((plane) => plane.id),
    [planes],
  )
  const flyingCount = activeIds.length
  const profileKey = planes[0]?.profileId ?? ''

  // 档案切换（profileId 变化）→ 分数归零、回到巡航（FR-41）
  useEffect(() => {
    setScore(0)
    setMode('cruise')
    setPilotPlaneId(null)
    engineRef?.current?.resetScore()
  }, [profileKey, engineRef])

  // 驾驶目标失效（飞机被召回/删除）→ 顺延到第一架可驾驶飞机
  useEffect(() => {
    if (mode !== 'pilot') {
      return
    }
    if (pilotPlaneId !== null && activeIds.includes(pilotPlaneId)) {
      return
    }
    setPilotPlaneId(activeIds[0] ?? null)
    if (activeIds.length === 0) {
      setMode('cruise')
    }
  }, [mode, activeIds, pilotPlaneId])

  const handleModeChange = useCallback(
    (next: SkyMode) => {
      if (next === mode) {
        return
      }
      if (next === 'pilot' && flyingCount === 0) {
        // UI.md §3.3 / C-33：切驾驶时天上 0 架 → 不切换 + Toast
        pushToast('天上还没有飞机，先画一架吧', 'warn')
        return
      }
      setMode(next)
      if (next === 'pilot' && pilotPlaneId === null) {
        setPilotPlaneId(activeIds[0] ?? null)
      }
    },
    [mode, flyingCount, pilotPlaneId, activeIds],
  )

  const handleScoreChange = useCallback((next: number) => {
    setScore(next)
  }, [])

  /* ------------------------------ /screen 只读分支（保持原样） ------------------------------ */

  if (role === 'screen') {
    return (
      <div
        className={['relative h-full w-full overflow-hidden bg-[color:var(--sky-top)]', className ?? ''].join(' ')}
        data-theme={themeId}
        data-role={role}
      >
        <div aria-hidden="true" className="sky-gradient absolute inset-0" />
        <SkyCanvas
          id={CANVAS_ID}
          planes={sprites}
          themeId={themeId}
          mode={mode}
          pilotPlaneId={pilotPlaneId}
          paused={paused}
          onPlaneTap={onPlaneTap}
          onScoreChange={handleScoreChange}
          onLaunchComplete={onLaunchComplete ?? noopLaunchComplete}
          onFps={onFps}
          engineRef={engineRef}
        />
        <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex justify-end px-[calc(var(--safe-right)+12px)] pt-[calc(var(--safe-top)+12px)]">
          <div className="pointer-events-auto flex items-center gap-0.5 rounded-pill border border-[color:var(--glass-border)] bg-[color:var(--glass-bg)] p-1 shadow-[var(--glass-shadow)] backdrop-blur-[var(--glass-blur)]">
            <ThemeSwitcher themeId={themeId} onChange={onCycleTheme} heatAreaPx={48} />
            <StatusLamp state={syncState} pendingCount={pendingCount} onClick={onManualSync} />
            <IconButton
              onClick={onToggleMuted}
              ariaLabel={muted ? '取消静音' : '静音'}
              active={!muted}
              minHitPx={48}
            >
              {muted ? <VolumeX size={20} /> : <Volume2 size={20} />}
            </IconButton>
          </div>
        </div>
      </div>
    )
  }

  /* ------------------------------ 创作端：V3 任务卡 ------------------------------ */

  const pilot = mode === 'pilot'
  const showEmptyState = flyingCount === 0
  const theme = SKY_THEMES[themeId] ?? SKY_THEMES.day
  const profileInitial = (profileName || '未').trim().slice(0, 1)
  const syncText = pendingCount > 0 && syncState !== 'offline' ? `待同步 ${pendingCount} 架` : SYNC_LABEL[syncState]
  const hintText = pilot ? '拖动飞机，或用方向键 / WASD 驾驶' : '点一下天上的飞机，看它翻跟头'
  const openingStudio = busy

  return (
    <div
      className={['sf-sky', pilot ? 'is-pilot' : '', className ?? ''].join(' ')}
      data-theme={themeId}
      data-role={role}
    >
      <header className="sf-sky-top">
        <div className="sf-brand">
          <span className="sf-brand-mark" aria-hidden="true">
            <Plane size={19} />
          </span>
          <span className="sf-brand-txt">
            <b>彩绘飞翔</b>
            <small>{profileName ? `${profileName}的天空` : '未央的天空'}</small>
          </span>
        </div>
        <div className="sf-top-right">
          <button
            type="button"
            onClick={onSwitchProfile}
            aria-label={`切换档案，当前 ${profileName || '未选择'}`}
            className="sf-profile"
          >
            <span className="sf-avatar" aria-hidden="true">
              {profileInitial}
            </span>
            <span>{profileName || '切换档案'}</span>
          </button>
        </div>
      </header>

      <main className="sf-mission">
        <section className="sf-card" aria-label="今天想飞哪儿">
          {/* ---------- 卡片上半：实时天空 ---------- */}
          <div className="sf-scene">
            <div aria-hidden="true" className="sky-gradient sf-scene-fallback" />
            <SkyCanvas
              id={CANVAS_ID}
              planes={sprites}
              themeId={themeId}
              mode={mode}
              pilotPlaneId={pilotPlaneId}
              paused={paused}
              onPlaneTap={onPlaneTap}
              onScoreChange={handleScoreChange}
              onLaunchComplete={onLaunchComplete ?? noopLaunchComplete}
              onFps={onFps}
              engineRef={engineRef}
            />

            <div className="sf-scene-hud">
              <div className="sf-hud" role="status" aria-live="polite" aria-atomic="true" aria-label={`得分 ${score}`}>
                <span className="sf-hud-ic" aria-hidden="true">
                  <Star size={18} />
                </span>
                <span>
                  <small>星星</small>
                  <b>{score}</b>
                </span>
              </div>
              <button
                type="button"
                className="sf-chip"
                onClick={onCycleTheme}
                aria-label={`切换天空天气，当前：${theme.name}`}
                title={`切换天空天气（当前：${theme.name}）`}
              >
                <ThemeGlyph id={themeId} />
                <span>{theme.name}</span>
              </button>
            </div>

            <div className="sf-scene-mode" role="group" aria-label="飞行模式">
              <button
                type="button"
                aria-pressed={mode === 'cruise'}
                onClick={() => handleModeChange('cruise')}
              >
                巡航
              </button>
              <button
                type="button"
                aria-pressed={mode === 'pilot'}
                onClick={() => handleModeChange('pilot')}
              >
                驾驶
              </button>
            </div>

            {showEmptyState && (
              <div className="sf-empty">
                <EmptyState
                  icon={<Cloud size={28} />}
                  title="天空空空的，快画一架吧"
                  description="点下面的「画一架新飞机」，它会飞进这片天空。"
                />
              </div>
            )}

            {pilot && (
              <div className="sf-pilot-note" role="status">
                <span>{hintText}</span>
                <button type="button" className="sf-chip" onClick={() => handleModeChange('cruise')}>
                  退出驾驶
                </button>
              </div>
            )}
          </div>

          {/* ---------- 卡片下半：去哪 / 做什么 ---------- */}
          <div className="sf-card-body">
            <p className="sf-eyebrow">
              {flyingCount > 0 ? `${flyingCount} 架在飞 · 收下 ${score} 颗星星` : '还没有飞机在天上'}
            </p>
            <h1 className="sf-title">{pilot ? '自己开一开' : '今天想飞哪儿？'}</h1>
            <p className="sf-sub">{hintText}</p>

            <div className="sf-actions">
              <button
                type="button"
                className="sf-big sf-big--primary"
                onClick={onOpenStudio}
                disabled={openingStudio}
                aria-label="打开画室，画一架新飞机"
              >
                <span className="sf-big-ic" aria-hidden="true">
                  <Brush size={22} />
                </span>
                <span className="sf-big-txt">
                  <b>画一架新飞机</b>
                  <small>用画笔、贴纸和临摹线</small>
                </span>
              </button>
              <button type="button" className="sf-big" onClick={onOpenHangar} aria-label="打开机库，看看我的机库">
                <span className="sf-big-ic" aria-hidden="true">
                  <Warehouse size={22} />
                </span>
                <span className="sf-big-txt">
                  <b>看看我的机库</b>
                  <small>{planes.length > 0 ? `${planes.length} 架在机库里等你` : '还没有作品，画完就会出现在这里'}</small>
                </span>
                <span className="sf-big-count" aria-hidden="true">
                  {planes.length}
                </span>
              </button>
            </div>

            <div className="sf-quick">
              <button
                type="button"
                className="sf-chip"
                onClick={onToggleMuted}
                aria-label={muted ? '打开声音' : '静音'}
                aria-pressed={!muted}
              >
                {muted ? <VolumeX size={17} /> : <Volume2 size={17} />}
                <span>{muted ? '声音已关' : '听发动机'}</span>
              </button>
              <button
                type="button"
                className="sf-chip"
                onClick={onManualSync}
                aria-label={`立即同步（${syncText}）`}
              >
                <RefreshCw size={16} aria-hidden="true" />
                <span>{syncText}</span>
              </button>
              <button
                type="button"
                className="sf-chip sf-chip--quiet"
                onClick={() => setSettingsOpen((open) => !open)}
                aria-expanded={settingsOpen}
                aria-controls="sky-adult-settings"
              >
                大人的设置
              </button>
            </div>

            {settingsOpen && (
              <div id="sky-adult-settings" className="sf-settings">
                <div className="sf-setting">
                  <span>
                    <b>孩子档案</b>
                    <small>{profileName || '还没有选择档案'}</small>
                  </span>
                  <button type="button" className="sf-chip" onClick={onSwitchProfile}>
                    切换
                  </button>
                </div>
                <div className="sf-setting">
                  <span>
                    <b>同步</b>
                    <small>{syncText}</small>
                  </span>
                  <button type="button" className="sf-chip" onClick={onManualSync}>
                    立即同步
                  </button>
                </div>
                <div className="sf-setting">
                  <span>
                    <b>声音</b>
                    <small>{muted ? '发动机和风都静音了' : '发动机和风都开着'}</small>
                  </span>
                  <button type="button" className="sf-chip" onClick={onToggleMuted}>
                    {muted ? '打开声音' : '静音'}
                  </button>
                </div>
                <div className="sf-setting">
                  <span>
                    <b>版本</b>
                    <small>v{APP_VERSION} · 家庭局域网 · 数据留在家里</small>
                  </span>
                </div>
              </div>
            )}
          </div>
        </section>

        <p className="sf-foot-note">画完点「准备起飞」，它就会飞进客厅的电视。</p>
      </main>
    </div>
  )
}

/** 占位：契约要求 onLaunchComplete 必填，但本屏默认不关心 */
function noopLaunchComplete(): void {
  // 有意为空：发射完成由上层（LaunchFlow / App）处理
}

export default SkyScreen
