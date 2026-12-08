/**
 * 彩绘飞翔 · PWA 注册与更新管理（T06 + v2.0.1 修复）
 *
 * 职责：
 * 1. 注册 Service Worker（`vite-plugin-pwa` 的 `virtual:pwa-register`；
 *    vite.config.ts 已设 `injectRegister: null`，全站唯一注册点就是这里）；
 * 2. **主动检查更新**：每 60s（页面可见时）调用 `registration.update()`，
 *    并在回前台时检查；避免 iOS / 旧 PWA 长期停留在旧缓存版本；
 * 3. **版本比对**：构建版本 `__APP_VERSION__` 与 `/api/version` 不一致时，
 *    即使 SW 尚未换新，也会亮出「发现新版本」提示（兜底）；
 * 4. 把生命周期转成两条通道：DOM 事件 `sketchflight:pwa` + 轻量 store；
 * 5. 安装引导标记：捕获 `beforeinstallprompt`，`promptInstall()` 触发安装。
 */

import { registerSW } from 'virtual:pwa-register'
import { isStandalone } from './lib/env'

/** 自定义事件名（UI 层可监听它显示「有新版本 / 可离线」提示）。 */
export const PWA_EVENT_NAME = 'sketchflight:pwa'

/** 当前构建版本（缺省 0.0.0 仅用于极端兜底）。 */
export const APP_VERSION: string = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0'

/** 主动检查更新的间隔（页面可见时）。 */
export const UPDATE_CHECK_INTERVAL_MS = 60_000

/** SW 生命周期事件（detail 里带 type）。 */
export type PwaEvent =
  | { type: 'need-refresh'; version: string | null }
  | { type: 'offline-ready' }

/** 可供 UI 订阅的 PWA 状态快照（稳定引用，适合 useSyncExternalStore）。 */
export interface PwaState {
  /** 有新版本可用（SW 已更新，或服务端版本比当前构建新） */
  updateAvailable: boolean
  /** 已知的新版本号（可能为 null：只知道「有新 SW」但还没取到版本） */
  latestVersion: string | null
  /** 离线缓存已就绪 */
  offlineReady: boolean
  /** 浏览器已给出安装提示（Android/Chrome）；iOS 需手动「添加到主屏」 */
  installable: boolean
  /** 已作为 PWA 安装运行 */
  installed: boolean
}

const INITIAL_STATE: PwaState = Object.freeze({
  updateAvailable: false,
  latestVersion: null,
  offlineReady: false,
  installable: isStandalone(),
  installed: isStandalone(),
})

let state: PwaState = INITIAL_STATE
let started = false
let updateServiceWorker: ((reloadPage?: boolean) => Promise<void>) | null = null
let deferredPrompt: BeforeInstallPromptEvent | null = null
/** 已注册的 SW（用于周期 update 检查）。 */
let registeredSw: ServiceWorkerRegistration | null = null
/** 页面启动时是否已被 SW 控制：只有「更新」引发的 controllerchange 才算新版本。 */
let hadController = false
let checkTimer: number | null = null
const stateListeners = new Set<() => void>()

/** Chrome/Edge 的安装提示事件（TS 标准库未内置，这里最小声明）。 */
interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: readonly string[]
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform?: string }>
  prompt: () => Promise<void>
}

/** 当前 PWA 状态（`useSyncExternalStore` 的 getSnapshot）。 */
export function getPwaState(): PwaState {
  return state
}

/** 订阅 PWA 状态变化；返回解绑函数。 */
export function subscribePwa(listener: () => void): () => void {
  stateListeners.add(listener)
  return () => {
    stateListeners.delete(listener)
  }
}

/** 订阅 SW 生命周期事件（need-refresh / offline-ready）；返回解绑函数。 */
export function onPwaEvent(handler: (event: PwaEvent) => void): () => void {
  if (typeof window === 'undefined') {
    return () => undefined
  }
  const wrapped = (event: Event): void => {
    const detail = (event as CustomEvent<PwaEvent>).detail
    if (detail !== undefined) {
      handler(detail)
    }
  }
  window.addEventListener(PWA_EVENT_NAME, wrapped)
  return () => {
    window.removeEventListener(PWA_EVENT_NAME, wrapped)
  }
}

/**
 * 启动 SW 注册 + 更新检查 + 安装提示监听（main.tsx 调一次；内部幂等）。
 */
export function initPwa(): void {
  if (started || typeof window === 'undefined') {
    return
  }
  started = true
  bindInstallPrompt()

  if ('serviceWorker' in navigator) {
    hadController = navigator.serviceWorker.controller !== null
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      // 首次安装也会 claim（无 controller → 有 controller），只有受控后再次变化才是「更新」
      if (hadController) {
        markUpdateAvailable(null)
      }
      hadController = true
    })
    // SW 附加脚本无法 navigate 时（个别浏览器）会发消息兜底：这里至少亮出更新横幅
    navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
      const data = event.data as { type?: unknown } | null
      if (data !== null && typeof data === 'object' && data.type === 'sketchflight:reload') {
        markUpdateAvailable(null)
      }
    })
  }

  try {
    updateServiceWorker = registerSW({
      immediate: true,
      onRegisteredSW(_swUrl, registration) {
        registeredSw = registration ?? null
        void checkSwUpdate()
        if (checkTimer === null) {
          checkTimer = window.setInterval(() => {
            if (document.visibilityState === 'visible') {
              void checkSwUpdate()
            }
          }, UPDATE_CHECK_INTERVAL_MS)
        }
      },
      onNeedRefresh() {
        markUpdateAvailable(null)
      },
      onOfflineReady() {
        updateState({ offlineReady: true })
        dispatchEvent({ type: 'offline-ready' })
      },
      onRegisterError(error: unknown) {
        console.warn('[pwa] Service Worker 注册失败（离线能力不可用，不影响在线使用）', error)
      },
    })
  } catch (error) {
    // 开发期 / 非安全上下文（http 局域网 IP）下 SW 注册会抛错，不应阻断应用
    console.warn('[pwa] Service Worker 注册异常（忽略）', error)
  }

  // 版本兜底比对：SW 更新检查可能有延迟（尤其 iOS PWA），服务端版本更权威
  void checkServerVersion()
  window.setInterval(() => {
    if (document.visibilityState === 'visible') {
      void checkServerVersion()
    }
  }, UPDATE_CHECK_INTERVAL_MS)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      return
    }
    void checkSwUpdate()
    void checkServerVersion()
  })
}

/** 手动检查一次更新（设置页 / 调试用）。 */
export async function checkForUpdates(): Promise<void> {
  await checkSwUpdate()
  await checkServerVersion()
}

/** 用户点「更新」：启用新 SW 并刷新页面。 */
export function applyUpdate(): void {
  if (updateServiceWorker === null) {
    if (typeof window !== 'undefined') {
      window.location.reload()
    }
    return
  }
  void updateServiceWorker(true)
}

/** 触发浏览器安装引导（需在用户手势里调用）。 */
export async function promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  if (deferredPrompt === null) {
    return 'unavailable'
  }
  const prompt = deferredPrompt
  deferredPrompt = null
  try {
    await prompt.prompt()
    const choice = await prompt.userChoice
    if (choice.outcome === 'accepted') {
      updateState({ installed: true, installable: false })
      return 'accepted'
    }
    // 用户这次拒绝：Chrome 一般不会再次触发 beforeinstallprompt，标记为不可安装
    updateState({ installable: false })
    return 'dismissed'
  } catch (error) {
    console.warn('[pwa] 安装引导失败', error)
    return 'unavailable'
  }
}

/** 是否可作为 PWA 安装（Android/Chrome 可编程提示；iOS 只能手动添加到主屏）。 */
export function canPromptInstall(): boolean {
  return deferredPrompt !== null
}

/** 重置（测试 / 热重载用；不会卸载已注册的 SW）。 */
export function resetPwaForTests(): void {
  started = false
  updateServiceWorker = null
  deferredPrompt = null
  registeredSw = null
  hadController = false
  if (checkTimer !== null) {
    window.clearInterval(checkTimer)
    checkTimer = null
  }
  state = INITIAL_STATE
  notifyState()
}

// ---------------------------------------------------------------------------
// 内部
// ---------------------------------------------------------------------------

/** 主动让浏览器检查一次 `/sw.js` 是否有新版本（无副作用，失败静默）。 */
async function checkSwUpdate(): Promise<void> {
  if (registeredSw === null) {
    try {
      registeredSw = (await navigator.serviceWorker.getRegistration('/')) ?? null
    } catch {
      registeredSw = null
    }
  }
  if (registeredSw === null) {
    return
  }
  try {
    await registeredSw.update()
  } catch {
    // 离线 / 网络波动：下次再试
  }
}

/** 读取服务端版本并与当前构建版本比对；服务器更新但 SW 未换新时也能提示。 */
async function checkServerVersion(): Promise<void> {
  try {
    const response = await fetch('/api/version', { cache: 'no-store' })
    if (!response.ok) {
      return
    }
    const body = (await response.json()) as { version?: unknown }
    const version = typeof body.version === 'string' ? body.version : null
    if (version !== null && version !== APP_VERSION) {
      markUpdateAvailable(version)
    }
  } catch {
    // 离线 / 服务不可用：忽略
  }
}

function markUpdateAvailable(version: string | null): void {
  if (state.updateAvailable && (version === null || state.latestVersion === version)) {
    return
  }
  updateState({ updateAvailable: true, latestVersion: version ?? state.latestVersion })
  dispatchEvent({ type: 'need-refresh', version: version ?? state.latestVersion })
}

function bindInstallPrompt(): void {
  window.addEventListener('beforeinstallprompt', (event: Event) => {
    // 阻止 Chrome 的默认迷你信息条，改用应用内「安装」按钮
    event.preventDefault()
    deferredPrompt = event as BeforeInstallPromptEvent
    updateState({ installable: true })
  })

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null
    updateState({ installed: true, installable: false })
  })

  if (isStandalone()) {
    updateState({ installed: true })
  }
}

function dispatchEvent(event: PwaEvent): void {
  try {
    window.dispatchEvent(new CustomEvent<PwaEvent>(PWA_EVENT_NAME, { detail: event }))
  } catch (error) {
    console.warn('[pwa] 派发自定义事件失败', error)
  }
}

function updateState(patch: Partial<PwaState>): void {
  state = { ...state, ...patch }
  notifyState()
}

function notifyState(): void {
  for (const listener of stateListeners) {
    try {
      listener()
    } catch (error) {
      console.warn('[pwa] 状态订阅回调抛错（已隔离）', error)
    }
  }
}
