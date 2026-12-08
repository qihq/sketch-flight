/**
 * sky/SkyScreen.tsx —— 天空主界面（T07；CONTRACT §B.13 `SkyScreenProps`）
 *
 * 组成（层级 z-index 冻结，UI.md §2.2）：
 *   z0  canvas（SkyCanvas：引擎 + 可视化）
 *   z10 情景提示条（SceneHint，pointer-events:none）
 *   z20 HUD 三段（SkyHud）+ 底部坞（BottomDock）+ 联机灯
 *   z20 空态（0 架飞机时，DashBoard 上方的 CTA）
 *
 * 职责边界：
 * - 纯展示 + 回调：数据全部来自 props；不 fetch、不碰 IndexedDB、不播音（音效由上层 App 播）；
 * - `/screen` 只读（role='screen'）：不渲染 HUD 三段 / 底部坞 / 空态 CTA（AC-18），
 *   只保留右上角极简角标（主题 / 联机灯 / 静音，各 48 命中）。
 *
 * 模式 / 驾驶目标 / 分数为**本屏 UI 状态**（SkyScreenProps 未下发）：
 * - 切驾驶时若天上 0 架 → 不切换 + Toast C-33；
 * - 分数会话级（FR-41）：档案切换（profileId 变化）归零。
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import type * as React from 'react'
import type { LocalPlane, SkyMode, SkyThemeId, SyncState } from '../types'
import type { SkyEngine } from '../engine/skyEngine'
import {
  BigButton,
  Brush,
  Cloud,
  EmptyState,
  IconButton,
  Volume2,
  VolumeX,
  pushToast,
} from '../ui'
import { BottomDock } from './BottomDock'
import { SceneHint } from './SceneHint'
import { SkyCanvas } from './SkyCanvas'
import { SkyHud } from './SkyHud'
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
  /** 当前档案名（HUD 副标题；缺省空串 → HUD 显示「切换档案」） */
  profileName?: string
  /** 供 LaunchFlow 调 `engine.launch()` */
  engineRef?: React.MutableRefObject<SkyEngine | null>
  onLaunchComplete?(planeId: string): void
  onFps?(fps: number): void
  className?: string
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

  // 0 架空态（仅创作端；大屏不出现任何 CTA）
  const showEmptyState = role === 'creator' && flyingCount === 0

  return (
    <div
      className={[
        'relative h-full w-full overflow-hidden bg-[color:var(--sky-top)]',
        className ?? '',
      ].join(' ')}
      data-theme={themeId}
      data-role={role}
    >
      {/* 首帧前的渐变兜底（UI.md §4.7：≤300ms 不闪白） */}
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

      {role === 'creator' ? (
        <>
          <SceneHint mode={mode} visible />
          <SkyHud
            profileName={profileName}
            flyingCount={flyingCount}
            mode={mode}
            score={score}
            themeId={themeId}
            syncState={syncState}
            muted={muted}
            pendingCount={pendingCount}
            onModeChange={handleModeChange}
            onCycleTheme={onCycleTheme}
            onToggleMuted={onToggleMuted}
            onManualSync={onManualSync}
            onSwitchProfile={onSwitchProfile}
            canvasId={CANVAS_ID}
            appVersion={APP_VERSION}
          />
          <BottomDock
            planeCount={planes.length}
            disabled={busy}
            onOpenStudio={onOpenStudio}
            onOpenHangar={onOpenHangar}
          />
          {showEmptyState && (
            <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center px-6">
              <EmptyState
                icon={<Cloud size={30} />}
                title="天空空空的，快画一架吧"
                description="画一架属于你的飞机，它会飞进这片天空。"
                action={
                  <BigButton
                    onClick={onOpenStudio}
                    icon={<Brush size={20} />}
                    className="pointer-events-auto"
                  >
                    画一架新飞机
                  </BigButton>
                }
              />
            </div>
          )}
        </>
      ) : (
        // /screen 只读：右上角极简角标（无 HUD 三段、无坞、无 CTA，AC-18）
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
      )}
    </div>
  )
}

/** 占位：契约要求 onLaunchComplete 必填，但本屏默认不关心 */
function noopLaunchComplete(): void {
  // 有意为空：发射完成由上层（LaunchFlow / App）处理
}

export default SkyScreen
