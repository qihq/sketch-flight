import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactElement } from 'react'
import { LoaderCircle, Plane as PlaneIcon } from 'lucide-react'

import { ROUTES, useRoute } from './router'
import type {
  AppBootState,
  DeviceRole,
  LaunchEventPayload,
  LaunchPayload,
  LocalPlane,
  OutboxOp,
  OutboxPayload,
  Profile,
  ProfileCreateInput,
  SkyThemeId,
  SyncSnapshot,
} from './types'
import { ApiError, configureApi, setApiDeviceRole } from './lib/api'
import {
  assetKey,
  getOrCreateClientId,
  uuidv4,
} from './lib/id'
import { isOnline, subscribeEnv } from './lib/env'
import {
  deleteAssetsByPlane,
  deletePlaneLocal,
  destroyObjectUrls,
  enqueue,
  getAsset,
  getAssetObjectUrl,
  listPlanesByProfile,
  patchPlaneLocal,
  putAsset,
  putPlane,
} from './lib/db'
import { SyncEngine } from './lib/sync'
import { pullProfilePlanes } from './lib/pull'
import {
  MAX_PROFILES,
  bootstrapProfiles,
  createProfile,
  getCurrentProfile,
  seedSamplePlanes,
  selectProfile,
  setCurrentProfile,
} from './lib/profiles'
import {
  getSettingsSnapshot,
  hydrateSettingsFromDb,
  patchSettings,
  subscribeSettings,
} from './lib/settings'
import { playEngine, setMuted as setAudioMuted } from './lib/audio'
import { applyUpdate, getPwaState, subscribePwa } from './pwa'
import { Modal, ToastHost, pushToast } from './ui'
import { SkyScreen } from './sky/SkyScreen'
import { ScreenView } from './screen/ScreenView'
import { StudioOverlay } from './studio/StudioOverlay'
import { LaunchFlow } from './launch/LaunchFlow'
import type { LaunchHandoffExtras } from './launch/LaunchFlow'
import { HangarDialog } from './hangar/HangarDialog'
import type { HangarTab } from './hangar/HangarDialog'
import { ProfilePicker } from './profile/ProfilePicker'
import type { SkyEngine, SkyPlane } from './engine/skyEngine'

/**
 * 彩绘飞翔 · App 总装（M1：画 → 校准 → 发射 → 天空 → 机库）
 *
 * 只做「状态编排 + 路由分发 + 全屏弹窗装配」，业务 UI 全部来自已完成模块：
 * - `/`        → SkyScreen(creator) + StudioOverlay / LaunchFlow / HangarDialog / ProfilePicker
 * - `/screen`  → SkyScreen(role="screen") 只读（TODO(T12)：screen/ 模块与 WS 订阅未落地，
 *                这里用 SkyScreen 的只读角色兜底，不阻塞天空渲染）
 *
 * 启动顺序（CONTRACT §B.14）：
 * clientId → configureApi → hydrateSettingsFromDb → bootstrapProfiles
 * → 载入当前档案的本地飞机（空则播种 3 架示例）→ SyncEngine.start() + flush('startup')
 *
 * 数据流一律「本地优先」：先写 IndexedDB（putPlane / putAsset / enqueue），再驱动天空，
 * 最后由 SyncEngine 在后台补发 outbox；网络失败只 toast + 徽章，不阻塞画/校准/发射。
 */

// ============================================================================
// 常量
// ============================================================================

/** 主题轮换顺序（与 sky/ThemeSwitcher 的顺序一致）。 */
const THEME_ORDER: readonly SkyThemeId[] = ['day', 'sunset', 'aurora', 'night']

/** 浏览器地址栏 / PWA 主题色跟随当前天空主题。 */
const THEME_META_COLOR: Record<SkyThemeId, string> = {
  day: '#38bdf8',
  sunset: '#f43f5e',
  aurora: '#020617',
  night: '#0f172a',
}

// ============================================================================
// 纯函数小工具
// ============================================================================

/** 把任意异常转成给用户看的一句话（不泄漏堆栈 / 路径）。 */
function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message.length > 0 ? error.message : `请求失败（${error.code}）`
  }
  if (error instanceof Error && error.message.length > 0) {
    return error.message
  }
  return '未知错误，请稍后再试'
}

/** Blob → SHA-256 小写 hex（与 lib/db AssetBlobRecord.sha256 对齐）。 */
async function sha256Hex(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer()
  if (typeof crypto === 'undefined' || typeof crypto.subtle === 'undefined') {
    return `${blob.size.toString(16)}-${Date.now().toString(16)}`
  }
  const digest = await crypto.subtle.digest('SHA-256', buffer)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** 统一构造 outbox 记录（seq 由 IDB 自增；其余字段在此一次填齐）。 */
function makeOutboxOp(
  kind: OutboxOp['kind'],
  plane: LocalPlane,
  payload: OutboxPayload,
  baseVersion: number | null = null,
): Omit<OutboxOp, 'seq'> {
  return {
    opId: uuidv4(),
    kind,
    planeId: plane.id,
    profileId: plane.profileId,
    payload,
    baseVersion,
    createdAt: new Date().toISOString(),
    attempts: 0,
    state: 'pending',
    lastError: null,
    nextRetryAt: null,
  }
}

/** 给飞机补上「本地 blob: 贴图地址」（只改视图层副本，不污染 IndexedDB 记录）。 */
function attachSpriteUrls(
  planes: readonly LocalPlane[],
  urls: Readonly<Record<string, string>>,
): LocalPlane[] {
  return planes.map((plane) => {
    const url = urls[plane.id]
    return url === undefined ? plane : { ...plane, spriteUrl: url }
  })
}

// ============================================================================
// App
// ============================================================================

export default function App(): ReactElement {
  const route = useRoute()
  const isScreen = route === ROUTES.screen

  // ---- 全局设置（localStorage 镜像 + IDB 异步覆盖） ----
  const settings = useSyncExternalStore(subscribeSettings, getSettingsSnapshot, getSettingsSnapshot)
  const online = useSyncExternalStore(subscribeEnv, isOnline, () => true)
  // ---- PWA 版本状态：SW 更新 / 服务端版本不一致时提示「点这里更新」 ----
  const pwa = useSyncExternalStore(subscribePwa, getPwaState, getPwaState)

  // ---- SyncEngine（唯一事实源；生命周期见下方 effect） ----
  const [syncEngine] = useState<SyncEngine>(() => new SyncEngine())
  const [syncSnapshot, setSyncSnapshot] = useState<SyncSnapshot>(() => syncEngine.getState())

  // ---- 天空引擎（SkyScreen 内部创建，App 通过 ref 在发射时调用 launch） ----
  const engineRef = useRef<SkyEngine | null>(null)

  // ---- 启动 / 档案 ----
  const [boot, setBoot] = useState<AppBootState>('booting')
  const [bootError, setBootError] = useState<string | null>(null)
  const [profiles, setProfiles] = useState<Profile[]>([])
  const [activeProfile, setActiveProfile] = useState<Profile | null>(null)
  const [retryToken, setRetryToken] = useState(0)
  const [creatingProfile, setCreatingProfile] = useState(false)
  const [profileError, setProfileError] = useState<string | null>(null)
  const [profileSwitchOpen, setProfileSwitchOpen] = useState(false)

  // ---- 飞机（本地权威） ----
  const [planes, setPlanes] = useState<LocalPlane[]>([])
  const [screenPlanes, setScreenPlanes] = useState<LocalPlane[]>([])
  const [spriteUrls, setSpriteUrls] = useState<Record<string, string>>({})
  const [planesLoading, setPlanesLoading] = useState(false)
  /** 下行同步把远端飞机合并进本地库后 +1，触发重新读取（见下方 load effect 的依赖） */
  const [planesReloadToken, setPlanesReloadToken] = useState(0)

  // ---- 画室 / 发射 ----
  const [studioOpen, setStudioOpen] = useState(false)
  const [launchArt, setLaunchArt] = useState<{
    canvas: HTMLCanvasElement
    spriteBlob: Blob
    source: 'draw' | 'photo'
  } | null>(null)
  const [launchOpen, setLaunchOpen] = useState(false)
  const [launching, setLaunching] = useState(false)

  // ---- 机库 ----
  const [hangarOpen, setHangarOpen] = useState(false)
  const [hangarTab, setHangarTab] = useState<HangarTab>('hangar')
  const [pilotPlaneId, setPilotPlaneId] = useState<string | null>(null)
  const [pendingPilotId, setPendingPilotId] = useState<string | null>(null)
  const [busyPlaneId, setBusyPlaneId] = useState<string | null>(null)
  const [downloadingPlaneId, setDownloadingPlaneId] = useState<string | null>(null)

  const offline = !online || syncSnapshot.state === 'offline'

  // ==========================================================================
  // 主题 / 静音：设置 → DOM / 音频
  // ==========================================================================

  useEffect(() => {
    if (typeof document === 'undefined') return
    document.documentElement.dataset.theme = settings.themeId
    const meta = document.querySelector('meta[name="theme-color"]')
    if (meta !== null) {
      meta.setAttribute('content', THEME_META_COLOR[settings.themeId])
    }
  }, [settings.themeId])

  useEffect(() => {
    setAudioMuted(settings.muted)
  }, [settings.muted])

  // ==========================================================================
  // 启动编排：身份 → API → 设置 → 档案
  // ==========================================================================

  useEffect(() => {
    let cancelled = false

    async function run(): Promise<void> {
      setBoot('booting')
      setBootError(null)
      try {
        // 1) 设备身份（X-Client-Id / WS client_id）
        const clientId = await getOrCreateClientId()
        if (cancelled) return
        const deviceRole: DeviceRole = isScreen ? 'screen' : 'creator'
        // 2) API 配置
        configureApi({ clientId, deviceRole })
        setApiDeviceRole(deviceRole)
        // 3) IDB 覆盖 localStorage 镜像
        await hydrateSettingsFromDb()
        if (cancelled) return
        // 4) 档案引导（本地缓存优先；离线首次进入返回空 → 引导页）
        const result = await bootstrapProfiles()
        if (cancelled) return
        setProfiles(result.profiles)
        const current = getCurrentProfile() ?? result.profiles[0] ?? null
        if (current !== null) {
          await setCurrentProfile(current)
          if (cancelled) return
          setActiveProfile(current)
        }
        // 5) 大屏端不依赖档案；创作端无档案 → 档案门
        setBoot(isScreen || result.profiles.length > 0 ? 'ready' : 'needs-profile')
      } catch (error) {
        if (cancelled) return
        setBootError(describeError(error))
        setBoot('error')
      }
    }

    void run()
    return () => {
      cancelled = true
    }
  }, [isScreen, retryToken])

  // ==========================================================================
  // SyncEngine：boot ready 后启动；卸载 stop()
  // ==========================================================================

  useEffect(() => {
    if (boot !== 'ready') return
    setSyncSnapshot(syncEngine.getState())
    const unsubscribe = syncEngine.subscribe(setSyncSnapshot)
    syncEngine.start()
    // 启动即补发一次（离线/失败不阻塞业务）
    void syncEngine.flush('startup').catch(() => {
      // flush 内部已写快照与错误态；这里只吞掉异常，避免 unhandledrejection
    })
    return () => {
      unsubscribe()
      syncEngine.stop()
    }
  }, [boot, syncEngine])

  // ==========================================================================
  // 载入当前档案的飞机（空则播种 3 架示例，isSample=true 不入 outbox）
  // ==========================================================================

  useEffect(() => {
    if (isScreen) return
    if (boot !== 'ready' || activeProfile === null) return
    const profileId = activeProfile.id
    let cancelled = false
    setPlanesLoading(true)

    void (async () => {
      try {
        let rows = await listPlanesByProfile(profileId, { includeDeleted: true })
        if (rows.length === 0) {
          // FR-30 / BR-15：首次进入该档案且本地无飞机 → 播种示例
          await seedSamplePlanes(profileId)
          rows = await listPlanesByProfile(profileId, { includeDeleted: true })
        }
        const urls: Record<string, string> = {}
        for (const plane of rows) {
          if (plane.deletedAt !== null) continue
          const url = plane.spriteUrl ?? (await getAssetObjectUrl(plane.id, 'sprite'))
          if (url !== null && url.length > 0) {
            urls[plane.id] = url
          }
        }
        if (cancelled) return
        setPlanes(rows)
        setSpriteUrls((prev) => ({ ...prev, ...urls }))
        setPilotPlaneId(null)
        setPendingPilotId(null)
      } catch (error) {
        if (!cancelled) pushToast(`读取机库失败：${describeError(error)}`, 'error')
      } finally {
        if (!cancelled) setPlanesLoading(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [activeProfile?.id, boot, isScreen, planesReloadToken])

  // ==========================================================================
  // 下行同步（v2.2）：把服务端本档案的飞机合并进本地 IndexedDB（上行仍由 outbox 负责）
  // ==========================================================================

  const pullRemotePlanes = useCallback(
    async (announce: boolean): Promise<void> => {
      const profile = activeProfile
      if (profile === null) return
      try {
        const summary = await pullProfilePlanes(profile.id)
        if (summary.added > 0 || summary.updated > 0) {
          setPlanesReloadToken((token) => token + 1)
        }
        if (announce) {
          const changes = summary.added + summary.updated
          pushToast(
            changes > 0 ? `已同步：新来 ${summary.added} 架、更新 ${summary.updated} 架` : '已是最新',
            'success',
          )
        }
      } catch (error) {
        if (announce) pushToast(`同步失败：${describeError(error)}`, 'error')
      }
    },
    [activeProfile],
  )

  useEffect(() => {
    if (isScreen || boot !== 'ready' || activeProfile === null) return
    let cancelled = false
    const run = (): void => {
      if (!cancelled) void pullRemotePlanes(false)
    }
    run() // 进档案先拉一次（另一台设备刚画的飞机也能马上看到）
    const timer = window.setInterval(() => {
      if (!document.hidden) run()
    }, 60_000)
    const onOnline = (): void => run()
    const onVisible = (): void => {
      if (!document.hidden) run()
    }
    window.addEventListener('online', onOnline)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener('online', onOnline)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [isScreen, boot, activeProfile?.id, pullRemotePlanes])

  // ==========================================================================
  // /screen：聚合所有档案的飞机（本地只读兜底 → T12 ScreenView 的 initialPlanes；
  // 服务端 GET /api/planes 全量对齐成功后以服务端为准）
  // ==========================================================================

  useEffect(() => {
    if (!isScreen || boot !== 'ready') return
    let cancelled = false

    void (async () => {
      const collected: LocalPlane[] = []
      for (const profile of profiles) {
        try {
          const rows = await listPlanesByProfile(profile.id, { includeDeleted: false })
          collected.push(...rows)
        } catch {
          // 单个档案读取失败不阻塞大屏
        }
      }
      collected.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      const urls: Record<string, string> = {}
      for (const plane of collected) {
        const url = plane.spriteUrl ?? (await getAssetObjectUrl(plane.id, 'sprite').catch(() => null))
        if (url !== null && url.length > 0) urls[plane.id] = url
      }
      if (cancelled) return
      setScreenPlanes(attachSpriteUrls(collected, urls))
      setSpriteUrls((prev) => ({ ...prev, ...urls }))
    })()

    return () => {
      cancelled = true
    }
  }, [isScreen, boot, profiles])

  // ==========================================================================
  // 机库「驾驶」：等飞机进入天空后再把引擎切到 pilot
  // ==========================================================================

  useEffect(() => {
    if (pendingPilotId === null) return
    const plane = planes.find((item) => item.id === pendingPilotId && item.deletedAt === null)
    if (plane === undefined) {
      setPendingPilotId(null)
      return
    }
    if (!plane.isActive) return
    const engine = engineRef.current
    if (engine === null) return
    engine.setPilotPlane(plane.id)
    engine.setMode('pilot')
    setPendingPilotId(null)
  }, [pendingPilotId, planes])

  // 卸载：回收所有 blob: URL
  useEffect(() => {
    return () => {
      destroyObjectUrls()
    }
  }, [])

  // ==========================================================================
  // 档案回调
  // ==========================================================================

  const handleSelectProfile = useCallback(async (id: string): Promise<void> => {
    setProfileError(null)
    try {
      const profile = await selectProfile(id)
      await setCurrentProfile(profile)
      setActiveProfile(profile)
      setProfileSwitchOpen(false)
      setBoot('ready')
      pushToast(`欢迎回来，${profile.name}`, 'success')
    } catch (error) {
      const message = `切换档案失败：${describeError(error)}`
      setProfileError(message)
      pushToast(message, 'error')
    }
  }, [])

  const handleCreateProfile = useCallback(async (input: ProfileCreateInput): Promise<void> => {
    setCreatingProfile(true)
    try {
      // 新建档案需要联网（离线时 ProfilePicker 已禁用创建）；失败抛回给表单展示错误
      const created = await createProfile(input)
      setProfiles((prev) => [...prev, created])
      await setCurrentProfile(created)
      setActiveProfile(created)
      setBoot('ready')
      pushToast('档案已创建，开始画飞机吧', 'success')
    } finally {
      setCreatingProfile(false)
    }
  }, [])

  const handleRetryBoot = useCallback((): void => {
    setRetryToken((token) => token + 1)
  }, [])

  // ==========================================================================
  // 天空 / HUD 回调
  // ==========================================================================

  const handleCycleTheme = useCallback((): void => {
    const index = THEME_ORDER.indexOf(settings.themeId)
    const next = THEME_ORDER[(index + 1) % THEME_ORDER.length]
    patchSettings({ themeId: next })
  }, [settings.themeId])

  const handleToggleMuted = useCallback((): void => {
    const next = !getSettingsSnapshot().muted
    patchSettings({ muted: next })
    setAudioMuted(next)
  }, [])

  const handleManualSync = useCallback((): void => {
    void syncEngine
      .flush('manual')
      .then(async (result) => {
        if (result.ok) {
          await pullRemotePlanes(true)
        } else {
          pushToast('同步没跑完，稍后会自动重试', 'error')
        }
      })
      .catch((error: unknown) => {
        pushToast(`同步失败：${describeError(error)}`, 'error')
      })
  }, [syncEngine, pullRemotePlanes])

  const handlePlaneTap = useCallback(
    (planeId: string): void => {
      const plane = planes.find((item) => item.id === planeId)
      if (plane === undefined) return
      void playEngine(plane.soundKind, null).catch(() => {
        // 声音失败不影响点击行为
      })
    },
    [planes],
  )

  // ==========================================================================
  // 画室 → 发射 → 天空（M1 主链路）
  // ==========================================================================

  const handleOpenStudio = useCallback((): void => {
    setStudioOpen(true)
  }, [])

  const handleCloseStudio = useCallback((): void => {
    setStudioOpen(false)
  }, [])

  const handleRequestLaunch = useCallback(
    (art: { canvas: HTMLCanvasElement; spriteBlob: Blob; source: 'draw' | 'photo' }): void => {
      setLaunchArt(art)
      setLaunchOpen(true)
    },
    [],
  )

  const handleCancelLaunch = useCallback((): void => {
    setLaunchOpen(false)
    setLaunchArt(null)
  }, [])

  /**
   * LaunchFlow 成功回调（校准 + 命名 + 录音已在模块内完成）：
   * 1) putPlane 落本地库；2) sprite/audio blob 入 asset_blobs；
   * 3) enqueue upsert_plane + put_asset(s)；4) engine.launch() 进天空；
   * 5) 关闭画室/发射 → 后台 flush（失败不阻塞）。
   */
  const handleLaunched = useCallback(
    async (payload: LaunchPayload): Promise<void> => {
      const handoff = payload as LaunchPayload & Partial<LaunchHandoffExtras>
      const profile = activeProfile
      if (profile === null) {
        pushToast('档案还没准备好，请稍后再试', 'error')
        return
      }
      const plane: LocalPlane = { ...handoff.plane, profileId: profile.id }
      setLaunching(true)
      try {
        // 1) 本地飞机记录
        await putPlane(plane)

        // 2) sprite 素材（复用 LaunchFlow 已编码的 PNG，避免二次重编码）
        let spriteUrl: string | null = null
        const spriteBlob = handoff.spriteBlob ?? null
        if (spriteBlob !== null) {
          await putAsset({
            key: assetKey(plane.id, 'sprite'),
            planeId: plane.id,
            kind: 'sprite',
            blob: spriteBlob,
            mime: spriteBlob.type.length > 0 ? spriteBlob.type : 'image/png',
            bytes: spriteBlob.size,
            sha256: await sha256Hex(spriteBlob),
            createdAt: plane.createdAt,
          })
          spriteUrl = await getAssetObjectUrl(plane.id, 'sprite')
        }

        // 3) 录音素材（可选）
        const audio = payload.audio
        if (audio !== null) {
          const audioMime = handoff.audioMime ?? (audio.type.length > 0 ? audio.type : 'audio/webm')
          await putAsset({
            key: assetKey(plane.id, 'audio'),
            planeId: plane.id,
            kind: 'audio',
            blob: audio,
            mime: audioMime,
            bytes: audio.size,
            sha256: await sha256Hex(audio),
            createdAt: plane.createdAt,
          })
        }

        // 4) outbox：先建飞机记录，再传素材（SyncEngine 按 createdAt→seq 顺序消费）
        await enqueue(makeOutboxOp('upsert_plane', plane, { kind: 'upsert_plane', plane }, null))
        if (spriteBlob !== null) {
          await enqueue(
            makeOutboxOp('put_asset', plane, { kind: 'put_asset', assetKind: 'sprite' }, null),
          )
        }
        if (audio !== null) {
          await enqueue(
            makeOutboxOp('put_asset', plane, { kind: 'put_asset', assetKind: 'audio' }, null),
          )
        }

        // 4.5) v2 联机闭环：广播 launch 事件（/screen 1 秒内以对应风格入场）。
        //      outbox rank 保证 upsert_plane → put_asset → post_event 顺序，
        //      服务端广播前会用 DB 权威数据补全 sprite_url/audio_url 与风格字段。
        const launchEvent: LaunchEventPayload = {
          type: 'launch',
          plane: {
            id: plane.id,
            name: plane.name,
            // 客户端只知道本地 blob: URL；服务端广播前会按素材表补成 /media/...
            spriteUrl: '',
            trailColor: plane.trailColor,
            soundKind: plane.soundKind,
            audioUrl: undefined,
            profileId: plane.profileId,
            flightStyle: plane.flightStyle,
            contrailColor: plane.contrailColor,
          },
          theme: settings.themeId,
        }
        await enqueue(
          makeOutboxOp('post_event', plane, {
            kind: 'post_event',
            event: {
              eventId: uuidv4(),
              type: 'launch',
              profileId: plane.profileId,
              planeId: plane.id,
              payload: launchEvent,
            },
          }),
        )

        // 5) 视图态 + 引擎发射（直接从画布左下角起飞）
        const planeWithUrl: LocalPlane =
          spriteUrl === null ? plane : { ...plane, spriteUrl: spriteUrl }
        setPlanes((prev) => [...prev.filter((item) => item.id !== plane.id), planeWithUrl])
        if (spriteUrl !== null) {
          const url = spriteUrl
          setSpriteUrls((prev) => ({ ...prev, [plane.id]: url }))
        }
        const skyPlane: SkyPlane = {
          id: plane.id,
          name: plane.name,
          sprite: payload.sprite,
          spriteUrl: spriteUrl ?? '',
          trailColor: plane.trailColor,
          soundKind: plane.soundKind,
          audioUrl: null,
          profileId: plane.profileId,
          active: 1,
          // v2：飞行风格与拉烟主色（LaunchFlow 校准阶段写入 LocalPlane）
          flightStyle: plane.flightStyle,
          contrailColor: plane.contrailColor,
        }
        engineRef.current?.launch(skyPlane)

        // 6) 收尾：关弹窗 + toast + 后台补发（失败不阻塞）
        setLaunchOpen(false)
        setLaunchArt(null)
        setStudioOpen(false)
        pushToast('起飞成功', 'success')
        void syncEngine.flush('manual').catch(() => {
          // 离线/网络失败：SyncEngine 内部退避重试，App 不阻塞
        })
      } catch (error) {
        pushToast(`起飞保存失败：${describeError(error)}`, 'error')
      } finally {
        setLaunching(false)
      }
    },
    [activeProfile, settings.themeId, syncEngine],
  )

  // ==========================================================================
  // 机库回调
  // ==========================================================================

  const replacePlane = useCallback((next: LocalPlane): void => {
    setPlanes((prev) => prev.map((item) => (item.id === next.id ? next : item)))
  }, [])

  const handleOpenHangar = useCallback((): void => {
    setHangarTab('hangar')
    setHangarOpen(true)
  }, [])

  const handleCloseHangar = useCallback((): void => {
    setHangarOpen(false)
  }, [])

  const handleRecallOrLaunch = useCallback(
    async (planeId: string): Promise<void> => {
      const plane = planes.find((item) => item.id === planeId)
      if (plane === undefined || plane.deletedAt !== null) return
      const nextActive = !plane.isActive
      try {
        const updated = await patchPlaneLocal(planeId, {
          isActive: nextActive,
          syncState: 'pending',
        })
        if (updated !== undefined) replacePlane(updated)
        if (!plane.isSample) {
          await enqueue(
            makeOutboxOp(
              'patch_plane',
              plane,
              {
                kind: 'patch_plane',
                patch: { isActive: nextActive },
                prev: {
                  name: plane.name,
                  trailColor: plane.trailColor,
                  soundKind: plane.soundKind,
                  isActive: plane.isActive,
                },
              },
              plane.version,
            ),
          )
        }
        if (!nextActive && pilotPlaneId === planeId) {
          setPilotPlaneId(null)
          engineRef.current?.setPilotPlane(null)
          engineRef.current?.setMode('cruise')
        }
        pushToast(nextActive ? '起飞成功' : '已召回停机坪', 'success')
      } catch (error) {
        pushToast(`${nextActive ? '起飞' : '召回'}失败：${describeError(error)}`, 'error')
      }
    },
    [planes, pilotPlaneId, replacePlane],
  )

  const handlePilot = useCallback(
    async (planeId: string): Promise<void> => {
      const plane = planes.find((item) => item.id === planeId)
      if (plane === undefined || plane.deletedAt !== null) return
      setHangarOpen(false)
      try {
        if (!plane.isActive) {
          const updated = await patchPlaneLocal(planeId, {
            isActive: true,
            syncState: 'pending',
          })
          if (updated !== undefined) replacePlane(updated)
          if (!plane.isSample) {
            await enqueue(
              makeOutboxOp(
                'patch_plane',
                plane,
                {
                  kind: 'patch_plane',
                  patch: { isActive: true },
                  prev: {
                    name: plane.name,
                    trailColor: plane.trailColor,
                    soundKind: plane.soundKind,
                    isActive: plane.isActive,
                  },
                },
                plane.version,
              ),
            )
          }
        }
        setPilotPlaneId(planeId)
        setPendingPilotId(planeId)
        pushToast('进入驾驶模式：拖动画布开飞机', 'info')
      } catch (error) {
        pushToast(`进入驾驶失败：${describeError(error)}`, 'error')
      }
    },
    [planes, replacePlane],
  )

  const handleDownload = useCallback(
    async (planeId: string): Promise<void> => {
      const plane = planes.find((item) => item.id === planeId)
      if (plane === undefined) return
      setDownloadingPlaneId(planeId)
      try {
        let blob: Blob | null = null
        const record = await getAsset(planeId, 'sprite')
        if (record !== undefined) {
          blob = record.blob
        } else if (plane.spriteUrl !== null) {
          const response = await fetch(plane.spriteUrl)
          if (response.ok) blob = await response.blob()
        }
        if (blob === null) {
          pushToast('这架飞机还没有可下载的画作', 'info')
          return
        }
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = `${plane.name.length > 0 ? plane.name : '我的飞机'}.png`
        document.body.appendChild(anchor)
        anchor.click()
        anchor.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 2000)
        pushToast('已开始下载 PNG', 'success')
      } catch (error) {
        pushToast(`下载失败：${describeError(error)}`, 'error')
      } finally {
        setDownloadingPlaneId(null)
      }
    },
    [planes],
  )

  const handleDelete = useCallback(
    async (planeId: string): Promise<void> => {
      const plane = planes.find((item) => item.id === planeId)
      if (plane === undefined) return
      setBusyPlaneId(planeId)
      try {
        if (plane.isSample) {
          // 示例飞机只存在本地：直接物理删除（素材 + 记录），不进 outbox
          await deleteAssetsByPlane(planeId)
          await deletePlaneLocal(planeId)
          setPlanes((prev) => prev.filter((item) => item.id !== planeId))
        } else {
          // 真实作品：软删除进回收站（deletedAt + syncState='deleted'），outbox 发 delete_plane
          const updated = await patchPlaneLocal(planeId, {
            deletedAt: new Date().toISOString(),
            syncState: 'deleted',
          })
          if (updated !== undefined) replacePlane(updated)
          await enqueue(
            makeOutboxOp('delete_plane', plane, { kind: 'delete_plane' }, plane.version),
          )
        }
        if (pilotPlaneId === planeId) {
          setPilotPlaneId(null)
          engineRef.current?.setPilotPlane(null)
          engineRef.current?.setMode('cruise')
        }
        pushToast('已放入回收站', 'success')
      } catch (error) {
        pushToast(`删除失败：${describeError(error)}`, 'error')
      } finally {
        setBusyPlaneId(null)
      }
    },
    [planes, pilotPlaneId, replacePlane],
  )

  const handleRestore = useCallback(
    async (planeId: string): Promise<void> => {
      const plane = planes.find((item) => item.id === planeId)
      if (plane === undefined) return
      setBusyPlaneId(planeId)
      try {
        const updated = await patchPlaneLocal(planeId, {
          deletedAt: null,
          syncState: 'pending',
        })
        if (updated !== undefined) replacePlane(updated)
        await enqueue(
          makeOutboxOp('restore_plane', plane, { kind: 'restore_plane' }, plane.version),
        )
        pushToast('已从回收站恢复', 'success')
      } catch (error) {
        pushToast(`恢复失败：${describeError(error)}`, 'error')
      } finally {
        setBusyPlaneId(null)
      }
    },
    [planes, replacePlane],
  )

  // ==========================================================================
  // 派生视图数据
  // ==========================================================================

  const visiblePlanes = useMemo(
    () => attachSpriteUrls(
      planes.filter((plane) => plane.deletedAt === null),
      spriteUrls,
    ),
    [planes, spriteUrls],
  )

  const trashPlanes = useMemo(
    () =>
      planes
        .filter((plane) => plane.deletedAt !== null)
        .sort((a, b) => (b.deletedAt ?? '').localeCompare(a.deletedAt ?? '')),
    [planes],
  )

  const recentNames = useMemo(
    () => planes.slice(-3).map((plane) => plane.name),
    [planes],
  )

  const thumbUrlFor = useCallback(
    (plane: LocalPlane): string | null => spriteUrls[plane.id] ?? plane.spriteUrl,
    [spriteUrls],
  )

  // ==========================================================================
  // 路由分发
  // ==========================================================================

  const ready = boot === 'ready' && activeProfile !== null && !isScreen

  let main: ReactElement
  if (boot === 'booting') {
    main = <LoadingScreen />
  } else if (boot === 'error') {
    main = <ErrorScreen message={bootError ?? '启动失败'} onRetry={handleRetryBoot} />
  } else if (isScreen) {
    // /screen：纯只读大屏（T12 `ScreenView` + WS 下行联动）；不渲染 HUD/坞/画室入口（AC-18）
    main = <ScreenView profileId={null} initialPlanes={screenPlanes} />
  } else if (boot === 'needs-profile' || activeProfile === null) {
    main = (
      <ProfilePicker
        profiles={profiles}
        loading={false}
        offline={offline}
        onCreate={() => {
          pushToast('先填写名字，再点「创建档案」', 'info')
        }}
        onSelect={(id) => {
          void handleSelectProfile(id)
        }}
        canCreate={profiles.length < MAX_PROFILES}
        currentProfileId={activeProfile?.id ?? null}
        creating={creatingProfile}
        error={profileError}
        onCreateSubmit={handleCreateProfile}
      />
    )
  } else {
    main = (
      <SkyScreen
        role="creator"
        profileName={activeProfile?.name ?? ''}
        planes={visiblePlanes}
        themeId={settings.themeId}
        syncState={syncSnapshot.state}
        pendingCount={syncSnapshot.pending}
        muted={settings.muted}
        busy={launching}
        onOpenStudio={handleOpenStudio}
        onOpenHangar={handleOpenHangar}
        onCycleTheme={handleCycleTheme}
        onToggleMuted={handleToggleMuted}
        onManualSync={handleManualSync}
        onSwitchProfile={() => setProfileSwitchOpen(true)}
        onPlaneTap={handlePlaneTap}
        paused={studioOpen || launchOpen || hangarOpen || profileSwitchOpen}
        engineRef={engineRef}
      />
    )
  }

  return (
    <div className="relative h-full w-full overflow-hidden bg-[color:var(--paper)] text-ink">
      <div className="relative z-10 h-full w-full">{main}</div>

      {/* ---------------- 全屏业务弹窗（仅在主视图 ready 时挂载） ---------------- */}
      {ready && (
        <>
          <StudioOverlay
            profileId={activeProfile.id}
            open={studioOpen}
            onClose={handleCloseStudio}
            onRequestLaunch={handleRequestLaunch}
            onOpenHangar={handleOpenHangar}
          />

          <LaunchFlow
            open={launchOpen && launchArt !== null}
            profileId={activeProfile.id}
            art={launchArt}
            recentNames={recentNames}
            currentTheme={settings.themeId}
            onCancel={handleCancelLaunch}
            onLaunched={(payload) => {
              void handleLaunched(payload)
            }}
          />

          <HangarDialog
            open={hangarOpen}
            profileId={activeProfile.id}
            profileName={activeProfile.name}
            planes={visiblePlanes}
            trashPlanes={trashPlanes}
            tab={hangarTab}
            syncSnapshot={syncSnapshot}
            onTabChange={setHangarTab}
            onClose={handleCloseHangar}
            onRecallOrLaunch={(planeId) => {
              void handleRecallOrLaunch(planeId)
            }}
            onPilot={(planeId) => {
              void handlePilot(planeId)
            }}
            onDownload={(planeId) => {
              void handleDownload(planeId)
            }}
            onDelete={(planeId) => {
              void handleDelete(planeId)
            }}
            onRestore={(planeId) => {
              void handleRestore(planeId)
            }}
            onRetrySync={handleManualSync}
            pilotPlaneId={pilotPlaneId}
            onCreate={() => {
              setHangarOpen(false)
              setStudioOpen(true)
            }}
            thumbUrlFor={thumbUrlFor}
            loading={planesLoading}
            deletingPlaneId={busyPlaneId}
            downloadingPlaneId={downloadingPlaneId}
          />

          <ProfileSwitcherModal
            open={profileSwitchOpen}
            profiles={profiles}
            currentProfileId={activeProfile.id}
            onClose={() => setProfileSwitchOpen(false)}
            onSelect={(id) => {
              void handleSelectProfile(id)
            }}
          />
        </>
      )}

      {/* v2.0.1：发现新版本（SW 已更新 / 服务端版本比当前构建新）→ 一键刷新。
          只在天空主界面提示，避免打断作画；大屏端不提示。 */}
      {ready && pwa.updateAvailable && !studioOpen && !launchOpen && !hangarOpen && !profileSwitchOpen ? (
        <div className="pointer-events-none fixed inset-x-0 top-0 z-40 flex justify-center px-3 pt-[calc(var(--safe-top)+8px)]">
          <button
            type="button"
            data-testid="app-update-banner"
            onClick={() => applyUpdate()}
            className="pointer-events-auto flex min-h-[44px] max-w-full items-center gap-2 rounded-pill border border-white/70 bg-white/95 px-4 py-2 text-[15px] font-extrabold text-[color:var(--ink)] shadow-[var(--glass-shadow)] backdrop-blur-[6px] transition-transform active:scale-95"
          >
            <span aria-hidden="true">✨</span>
            <span className="truncate">
              {pwa.latestVersion !== null
                ? `发现新版本 v${pwa.latestVersion}，点这里更新`
                : '发现新版本，点这里更新'}
            </span>
          </button>
        </div>
      ) : null}

      <ToastHost position="dock" />
    </div>
  )
}

// ============================================================================
// 壳层内部组件
// ============================================================================

/** 首屏加载态：身份 / 档案就绪前的占位，避免白屏。 */
function LoadingScreen(): ReactElement {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-4 px-6">
      <div className="glass-pill flex h-20 w-20 items-center justify-center">
        <PlaneIcon className="h-9 w-9 animate-pulse-soft text-white drop-shadow" aria-hidden="true" />
      </div>
      <div className="flex items-center gap-2 text-body font-semibold text-white/90">
        <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
        正在展开天空…
      </div>
    </div>
  )
}

/** 启动失败态：给一句人话 + 重试。 */
function ErrorScreen(props: { message: string; onRetry: () => void }): ReactElement {
  const { message, onRetry } = props
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-4 px-6 text-center">
      <p className="text-title font-bold text-white drop-shadow">天空暂时没打开</p>
      <p className="max-w-[26rem] text-body text-white/85">{message}</p>
      <button
        type="button"
        onClick={onRetry}
        className="mt-1 min-h-[var(--hit-min)] rounded-pill bg-white px-6 py-2.5 text-body font-bold text-[color:var(--ink)] shadow-card transition-transform active:scale-95"
      >
        再试一次
      </button>
    </div>
  )
}

/** 档案切换弹窗（顶栏无受控入口，App 在右下角提供胶囊入口）。 */
function ProfileSwitcherModal(props: {
  open: boolean
  profiles: readonly Profile[]
  currentProfileId: string
  onClose: () => void
  onSelect: (id: string) => void
}): ReactElement {
  const { open, profiles, currentProfileId, onClose, onSelect } = props
  return (
    <Modal open={open} onClose={onClose} title="切换档案" variant="dialog" maxHeightVh={80}>
      <div className="flex flex-col gap-2">
        {profiles.map((profile) => {
          const current = profile.id === currentProfileId
          return (
            <button
              key={profile.id}
              type="button"
              onClick={() => onSelect(profile.id)}
              aria-current={current ? 'true' : undefined}
              className={[
                'flex min-h-[var(--hit-min)] w-full items-center gap-3 rounded-[16px] border px-3 py-2 text-left transition-colors',
                current
                  ? 'border-[color:var(--accent)] bg-[color:var(--accent-bg)]'
                  : 'border-[color:var(--paper-line)] bg-[color:var(--paper)] active:bg-[color:var(--accent-bg)]',
              ].join(' ')}
            >
              <span
                aria-hidden="true"
                className="grid size-10 shrink-0 place-items-center rounded-full text-[20px]"
                style={{ backgroundColor: `${profile.color}33` }}
              >
                {profile.avatar}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body font-bold text-[color:var(--ink)]">
                  {profile.name}
                </span>
                <span className="block text-meta text-[color:var(--ink-faint)]">
                  {current ? '当前档案' : '点击切换'}
                </span>
              </span>
            </button>
          )
        })}
      </div>
    </Modal>
  )
}
