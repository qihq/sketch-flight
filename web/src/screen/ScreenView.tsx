/**
 * screen/ScreenView.tsx —— `/screen` 纯净只读大屏（T12；补齐 G1：WS 下行联动）
 *
 * 权威：
 * - CONTRACT §B.14「`/screen` 约束」：不得渲染 BottomDock / StudioOverlay / HangarDialog /
 *   ProfileSwitcher；即使 deviceRole 被伪造为 creator，`/screen` 也强制只读（AC-18）。
 * - UI.md §2.6：全屏天空 + 右上角极简角标；无 HUD 主胶囊 / 无坞 / 无画室入口 / 无档案切换。
 * - CONTRACT §C.6：WS 帧协议；§D.6：大屏启动拉一次 `/api/planes`（全局）对齐，断线不补发，
 *   重连成功后再拉一次全量对齐（本组件 60s 周期轮询 + welcome/可见性触发）。
 *
 * 数据流（只读）：
 *   GET /api/planes（全局/指定档案）→ 本地展示列表 → useSkySprites 解码 → SkyCanvas 渲染
 *   WS event/launch|tap|theme_change|plane_update|plane_delete|plane_restore → 本地列表 + 引擎
 *   WS presence/error/welcome/subscribed/pong → 角标/状态
 *
 * 只读铁律：
 * - 本组件不调用任何写 API（无 POST/PATCH/DELETE），不 import sync/outbox；
 * - 点击飞机只触发引擎自带筋斗动画（`planeTap`），无任何网络请求；
 * - 静音只改本地音频状态（`lib/audio.setMuted`），不落设置/服务端。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import type {
  EventPayload,
  LaunchEventPayload,
  LaunchPlanePayload,
  LocalPlane,
  PlaneRestoreEventPayload,
  SkyThemeId,
} from '../types'
import type { SkyEngine, SkyEngineOptions } from '../engine/skyEngine'
import { getSkyTheme } from '../engine/skyEngine'
import { useSkySprites } from '../sky/useSkyRuntime'
import { SkyCanvas } from '../sky/SkyCanvas'
import { ensureAudio, isMuted, playEngine, setMuted as setAudioMuted } from '../lib/audio'
import { listPlanes } from '../lib/api'
import { isTouch } from '../lib/env'
import { ensureClientId } from '../lib/id'
import { getSettingsSnapshot } from '../lib/settings'
import { SkySocket } from '../lib/ws'
import { ScreenBadge } from './ScreenBadge'
import { cx } from '../ui'

// ============================================================================
// props（契约 §A.1 `ScreenViewProps { profileId }` 的超集：initialPlanes 可选）
// ============================================================================

export interface ScreenViewProps {
  /** null = 全局天空（跨档案）；非 null = 只拉该档案生成的飞机 */
  profileId: string | null
  /**
   * App 已聚合的本地只读兜底（IndexedDB，离线时仍能看到本机缓存）；
   * 仅在全量对齐成功前合并，之后以服务端列表为准。
   */
  initialPlanes?: LocalPlane[]
}

// ============================================================================
// 常量
// ============================================================================

/** 全量对齐分页大小（服务端 MAX_PAGE_LIMIT = 100）。 */
const PAGE_SIZE = 100
/** 最多翻 5 页 = 500 架（SPEC 单档案配额上限），防病态数据把大屏拖死。 */
const MAX_PAGES = 5
/** 轮询全量对齐间隔（CONTRACT §D.6：断线期间事件不补发，大屏靠周期拉取对齐）。 */
const RESYNC_INTERVAL_MS = 60_000
/** error 帧红点持续时间。 */
const ERROR_FLASH_MS = 3_000
/** 鼠标无操作隐藏延时（实现要点：3s 无操作隐藏）。 */
const CURSOR_IDLE_MS = 3_000
/** 录音 Blob 缓存上限（按 URL；大屏长时间运行防无界增长）。 */
const RECORDED_CACHE_LIMIT = 40

/**
 * v2：`/screen` 引擎构造选项 —— 同屏上限 8 架（文档 §4.4）。
 * 超编时引擎让最早一架「平滑飞出」而不是硬消失；创作端不传本选项，保持契约默认 30 架。
 */
const SCREEN_ENGINE_OPTIONS: SkyEngineOptions = { maxFlying: 8 }

// ============================================================================
// 纯函数 / 小工具
// ============================================================================

/** WS launch/restore 负载 → 本地展示行（字段与 `lib/api.ts` 的 planeFromWire 对齐）。 */
function localPlaneFromLaunch(plane: LaunchPlanePayload, fallbackProfileId: string | null): LocalPlane {
  const now = new Date().toISOString()
  return {
    id: plane.id,
    clientId: plane.id,
    profileId: plane.profileId.length > 0 ? plane.profileId : fallbackProfileId ?? '',
    name: plane.name,
    trailColor: plane.trailColor,
    // v2：WS 广播透传的飞行风格 / 拉烟主色（老服务端缺省 → 'jet' / ''，前端回退 trailColor）
    flightStyle: plane.flightStyle ?? 'jet',
    contrailColor: plane.contrailColor ?? '',
    soundKind: plane.soundKind,
    isActive: true,
    isSample: false,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    version: 1,
    spriteUrl: plane.spriteUrl,
    audioUrl: plane.audioUrl ?? null,
    rotation: 0,
    flipH: false,
    muted: false,
    syncState: 'synced',
  }
}

/** 单条 upsert（保持数组引用仅在内容变化时更新，避免引擎无谓 sync）。 */
function upsertPlaneRow(list: LocalPlane[], next: LocalPlane): LocalPlane[] {
  const index = list.findIndex((item) => item.id === next.id)
  if (index === -1) {
    return [...list, next]
  }
  const copy = list.slice()
  copy[index] = { ...list[index], ...next }
  return copy
}

// ----------------------------------------------------------------------------
// 引擎筋斗桥（已知缺口：SkyEngine 未暴露公开 loop(planeId)）
// ----------------------------------------------------------------------------

interface EngineFlightPlaneView {
  meta: { id: string }
  loopTimer: number
}

interface EngineInternalsView {
  planes?: EngineFlightPlaneView[]
}

/**
 * 触发指定飞机筋斗（WS `tap` 帧 → 对应飞机翻一次筋斗）。
 *
 * SkyEngine 目前只有私有 `loopTimer`（点击画布命中飞机时由 handleTap 写入），
 * 未提供公开方法。为了不改 `engine/`（T12 写入范围之外），这里以**受控类型断言**
 * 读写该运行时字段；找不到飞机时返回 false（下一次全量对齐会补上）。
 */
function triggerPlaneLoop(engine: SkyEngine | null, planeId: string): boolean {
  if (engine === null) {
    return false
  }
  const internals = engine as unknown as EngineInternalsView
  const flight = internals.planes?.find((item) => item.meta.id === planeId)
  if (flight === undefined) {
    return false
  }
  flight.loopTimer = 0.0001
  return true
}

// ----------------------------------------------------------------------------
// 引擎声（大屏播报：优先录音，失败/缺省回退合成音）
// ----------------------------------------------------------------------------

const recordedBlobCache = new Map<string, Promise<Blob | null>>()

function loadRecordedBlob(url: string): Promise<Blob | null> {
  const cached = recordedBlobCache.get(url)
  if (cached !== undefined) {
    return cached
  }
  if (recordedBlobCache.size >= RECORDED_CACHE_LIMIT) {
    const oldest = recordedBlobCache.keys().next()
    if (!oldest.done) {
      recordedBlobCache.delete(oldest.value)
    }
  }
  const promise = fetch(url, { credentials: 'same-origin' })
    .then((response) => (response.ok ? response.blob() : null))
    .catch(() => null)
  recordedBlobCache.set(url, promise)
  return promise
}

/** `event.launch` → 引擎声（静音跳过；AudioContext 未解锁时静默失败，不弹窗）。 */
async function playLaunchSound(plane: LaunchPlanePayload, muted: boolean): Promise<void> {
  if (muted || isMuted()) {
    return
  }
  try {
    await ensureAudio()
  } catch {
    return // 无手势解锁 / 浏览器拒绝：大屏不报错
  }
  let blob: Blob | null = null
  if (plane.soundKind === 'recorded' && plane.audioUrl !== undefined) {
    blob = await loadRecordedBlob(plane.audioUrl)
  }
  try {
    await playEngine(plane.soundKind, blob)
  } catch {
    // 音频失败不影响飞行
  }
}

// ============================================================================
// 组件
// ============================================================================

export function ScreenView(props: ScreenViewProps): React.ReactElement {
  const { profileId, initialPlanes } = props

  const [planes, setPlanes] = useState<LocalPlane[]>(() => initialPlanes ?? [])
  const [themeId, setThemeId] = useState<SkyThemeId>(() => getSettingsSnapshot().themeId)
  const [muted, setMuted] = useState<boolean>(() => getSettingsSnapshot().muted)
  const [connected, setConnected] = useState(false)
  const [presence, setPresence] = useState<{ screens: number; creators: number } | null>(null)
  const [errorFlash, setErrorFlash] = useState(false)
  const [cursorHidden, setCursorHidden] = useState(false)
  const [hidden, setHidden] = useState(false)

  const engineRef = useRef<SkyEngine | null>(null)
  const socketRef = useRef<SkySocket | null>(null)
  const mutedRef = useRef(muted)
  /** WS launch 已到达、等待贴图行进入 sprites 后调用 engine.launch 的飞机 id */
  const pendingLaunchesRef = useRef<Set<string>>(new Set())
  const restLoadedRef = useRef(false)
  const refreshingRef = useRef(false)
  const errorTimerRef = useRef<number | null>(null)

  useEffect(() => {
    mutedRef.current = muted
  }, [muted])

  // --------------------------------------------------------------------------
  // 全量对齐：GET /api/planes（只读；分页最多 5 页）
  // --------------------------------------------------------------------------
  const refreshPlanes = useCallback(async (): Promise<void> => {
    if (refreshingRef.current) {
      return
    }
    refreshingRef.current = true
    try {
      const collected: LocalPlane[] = []
      let cursor: string | null = null
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result = await listPlanes(profileId, {
          includeDeleted: false,
          limit: PAGE_SIZE,
          cursor,
        })
        collected.push(...result.items)
        cursor = result.nextCursor
        if (cursor === null) {
          break
        }
      }
      restLoadedRef.current = true
      setPlanes(collected)
    } catch (error) {
      // 离线 / 服务端不可用：保留当前天空（本地优先，不阻塞大屏渲染）
      console.warn('[screen] 全量对齐失败，保留当前天空', error)
    } finally {
      refreshingRef.current = false
    }
  }, [profileId])

  // 启动 + 每 60s 全量对齐（CONTRACT §D.6）
  useEffect(() => {
    void refreshPlanes()
    const timer = window.setInterval(() => {
      if (document.hidden) {
        return
      }
      void refreshPlanes()
    }, RESYNC_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [refreshPlanes])

  // App 的本地兜底列表晚于本组件就绪时合并（服务端列表已到则忽略）
  useEffect(() => {
    if (initialPlanes === undefined || restLoadedRef.current) {
      return
    }
    setPlanes((prev) => {
      const known = new Set(prev.map((plane) => plane.id))
      const additions = initialPlanes.filter((plane) => !known.has(plane.id))
      return additions.length === 0 ? prev : [...prev, ...additions]
    })
  }, [initialPlanes])

  // --------------------------------------------------------------------------
  // WS 事件应用（event.payload 6 类中的入口类）
  // --------------------------------------------------------------------------

  function applyLaunchEvent(payload: LaunchEventPayload): void {
    const plane = localPlaneFromLaunch(payload.plane, profileId)
    pendingLaunchesRef.current.add(plane.id)
    setPlanes((prev) => upsertPlaneRow(prev, plane))
    setThemeId(payload.theme)
    void playLaunchSound(payload.plane, mutedRef.current)
  }

  function applyRestoreEvent(payload: PlaneRestoreEventPayload): void {
    const plane = localPlaneFromLaunch(payload.plane, profileId)
    pendingLaunchesRef.current.add(plane.id)
    setPlanes((prev) => upsertPlaneRow(prev, plane))
  }

  // --------------------------------------------------------------------------
  // WS：连接 / 订阅 / 12 类帧 → 动作
  // --------------------------------------------------------------------------
  useEffect(() => {
    const socket = new SkySocket()
    socketRef.current = socket

    const unsubscribe: Array<() => void> = []

    // 连接状态（角标联机灯）
    unsubscribe.push(
      socket.onStatus((status) => {
        setConnected(status.state === 'open')
      }),
    )

    // ---- 服务端 6 帧：welcome / subscribed / event / presence / pong / error ----

    unsubscribe.push(
      socket.on('welcome', () => {
        setConnected(true)
        // 重连成功：重新全量对齐（断线期间事件不补发，CONTRACT §D.6）
        void refreshPlanes()
      }),
    )

    unsubscribe.push(
      socket.on('subscribed', () => {
        // 已订阅 sky：无需额外动作（握手链路 hello→welcome→subscribe→subscribed 完成）
      }),
    )

    unsubscribe.push(
      socket.on('event', (frame) => {
        const payload: EventPayload = frame.payload
        switch (payload.type) {
          case 'launch': {
            applyLaunchEvent(payload)
            break
          }
          case 'tap': {
            triggerPlaneLoop(engineRef.current, payload.planeId)
            break
          }
          case 'theme_change': {
            setThemeId(payload.theme)
            break
          }
          case 'plane_update': {
            const { planeId, isActive } = payload
            if (!isActive) {
              setPlanes((prev) => prev.filter((plane) => plane.id !== planeId))
              break
            }
            setPlanes((prev) =>
              prev.map((plane) => (plane.id === planeId ? { ...plane, isActive: true } : plane)),
            )
            // 召回/起飞只带 plane_id + active：用一次全量对齐补齐 sprite 等字段
            void refreshPlanes()
            break
          }
          case 'plane_delete': {
            setPlanes((prev) => prev.filter((plane) => plane.id !== payload.planeId))
            break
          }
          case 'plane_restore': {
            applyRestoreEvent(payload)
            break
          }
          default: {
            // 未知 payload.type（协议向前兼容）：只 warn，不影响大屏
            console.warn('[screen] 未知 event.payload.type', (payload as { type?: string }).type)
          }
        }
      }),
    )

    unsubscribe.push(
      socket.on('presence', (frame) => {
        setPresence({ screens: frame.payload.screens, creators: frame.payload.creators })
      }),
    )

    unsubscribe.push(
      socket.on('pong', () => {
        // 心跳回执：连接健康探测，无需动作（RTT 计算暂未展示）
      }),
    )

    unsubscribe.push(
      socket.on('error', (frame) => {
        // 大屏不弹窗（UI.md §2.6）：角标红点 + console.warn
        console.warn('[screen] WS error', frame.payload.code, frame.payload.message)
        setErrorFlash(true)
        if (errorTimerRef.current !== null) {
          window.clearTimeout(errorTimerRef.current)
        }
        errorTimerRef.current = window.setTimeout(() => {
          errorTimerRef.current = null
          setErrorFlash(false)
        }, ERROR_FLASH_MS)
      }),
    )

    // ---- 连接（hello 由 SkySocket 自动发；subscribe ['sky'] 自动发；断线自动重连）----
    socket.connect({ role: 'screen', clientId: ensureClientId(), profileId })

    return () => {
      for (const off of unsubscribe) {
        off()
      }
      socket.close()
      socketRef.current = null
      if (errorTimerRef.current !== null) {
        window.clearTimeout(errorTimerRef.current)
        errorTimerRef.current = null
      }
    }
  }, [profileId, refreshPlanes])

  // --------------------------------------------------------------------------
  // 引擎桥：LocalPlane[] → SkySprites → SkyCanvas（DPR 上限由引擎默认 2 保证）
  // --------------------------------------------------------------------------
  const sprites = useSkySprites(planes)

  // 入场动画：WS launch 到达 → 贴图行进入 sprites 后调用 engine.launch（加速入场 + 彩烟）
  useEffect(() => {
    const engine = engineRef.current
    const pending = pendingLaunchesRef.current
    if (engine === null || pending.size === 0) {
      return
    }
    for (const sprite of sprites) {
      if (pending.delete(sprite.id)) {
        engine.launch(sprite)
      }
    }
  }, [sprites])

  // 点击飞机：引擎内部已处理（命中 60px → 筋斗 + 粒子 + planeTap）；此处只读、不发请求
  const handlePlaneTap = useCallback((): void => {
    // 只读大屏：不写任何业务数据；筋斗动画由引擎在 handleTap 内完成
  }, [])
  const handleScoreChange = useCallback((): void => {
    // 巡航模式不产生分数（驾驶模式已禁用）
  }, [])
  const handleLaunchComplete = useCallback((): void => {
    // 入场完成无需 UI 动作（引擎自带加速入场表现）
  }, [])

  // --------------------------------------------------------------------------
  // 静音（只改本地音频状态）
  // --------------------------------------------------------------------------
  const toggleMuted = useCallback((): void => {
    setMuted((prev) => {
      const next = !prev
      mutedRef.current = next
      setAudioMuted(next)
      return next
    })
  }, [])

  // 首次用户手势解锁 AudioContext（iOS/Safari 硬约束；失败静默）
  useEffect(() => {
    const unlock = (): void => {
      void ensureAudio().catch(() => undefined)
    }
    window.addEventListener('pointerdown', unlock, { once: true })
    window.addEventListener('keydown', unlock, { once: true })
    return () => {
      window.removeEventListener('pointerdown', unlock)
      window.removeEventListener('keydown', unlock)
    }
  }, [])

  // --------------------------------------------------------------------------
  // 鼠标 3s 无操作隐藏（触屏设备不隐藏，实现要点 4）
  // --------------------------------------------------------------------------
  useEffect(() => {
    if (isTouch()) {
      return
    }
    let timer: number | null = window.setTimeout(() => setCursorHidden(true), CURSOR_IDLE_MS)
    const wake = (): void => {
      setCursorHidden(false)
      if (timer !== null) {
        window.clearTimeout(timer)
      }
      timer = window.setTimeout(() => setCursorHidden(true), CURSOR_IDLE_MS)
    }
    window.addEventListener('pointermove', wake)
    window.addEventListener('pointerdown', wake)
    window.addEventListener('keydown', wake)
    return () => {
      if (timer !== null) {
        window.clearTimeout(timer)
      }
      window.removeEventListener('pointermove', wake)
      window.removeEventListener('pointerdown', wake)
      window.removeEventListener('keydown', wake)
    }
  }, [])

  // --------------------------------------------------------------------------
  // 页面可见性（隐藏时暂停引擎 + WS 心跳；回前台立即对齐）
  // --------------------------------------------------------------------------
  useEffect(() => {
    const handleVisibility = (): void => {
      setHidden(document.hidden)
      if (!document.hidden) {
        void refreshPlanes()
      }
    }
    setHidden(document.hidden)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => document.removeEventListener('visibilitychange', handleVisibility)
  }, [refreshPlanes])

  // --------------------------------------------------------------------------
  // 渲染：全屏天空 + 右上角标（无 HUD / 坞 / 画室入口 / 档案切换）
  // --------------------------------------------------------------------------
  const theme = useMemo(() => getSkyTheme(themeId), [themeId])

  return (
    <div
      data-role="screen"
      data-testid="screen-view"
      className={cx(
        'fixed inset-0 overflow-hidden',
        cursorHidden ? 'cursor-none' : 'cursor-default',
      )}
      style={{ backgroundColor: theme.skyTop }}
    >
      <SkyCanvas
        id="screen-sky-canvas"
        className="z-0"
        planes={sprites}
        themeId={themeId}
        mode="cruise"
        pilotPlaneId={null}
        paused={hidden}
        engineOptions={SCREEN_ENGINE_OPTIONS}
        onPlaneTap={handlePlaneTap}
        onScoreChange={handleScoreChange}
        onLaunchComplete={handleLaunchComplete}
        engineRef={engineRef}
      />
      <ScreenBadge
        themeId={themeId}
        connected={connected}
        muted={muted}
        presence={presence}
        errorFlash={errorFlash}
        onToggleMuted={toggleMuted}
      />
    </div>
  )
}

export default ScreenView
