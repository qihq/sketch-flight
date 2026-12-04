/**
 * 彩绘飞翔 · PWA 注册与更新/安装提示（T06）
 *
 * 职责：
 * 1. 注册 Service Worker（vite-plugin-pwa，`registerType: 'autoUpdate'`）；
 * 2. 把 SW 生命周期回调转成两条通道：
 *    - **自定义 DOM 事件** `sketchflight:pwa`（任何组件都可 `window.addEventListener`）；
 *    - **轻量订阅 store**（`subscribePwa` + `getPwaState`，可直接喂 `useSyncExternalStore`）；
 * 3. 安装引导标记：捕获 `beforeinstallprompt`，`promptInstall()` 触发安装；`appinstalled` 置位。
 *
 * 归属说明：CONTRACT §A.1 的 `web/src/pwa/registerSW.ts` + `updatePrompt.ts` 在本任务里合并为
 * 单文件 `web/src/pwa.ts`（任务书 inScope 口径），对外 API 已覆盖两者语义。
 */

import { registerSW } from 'virtual:pwa-register'
import { isStandalone } from './lib/env'

/** 自定义事件名（UI 层可监听它显示「有新版本 / 可离线」提示）。 */
export const PWA_EVENT_NAME = 'sketchflight:pwa'

/** SW 生命周期事件（detail 里带 type）。 */
export type PwaEvent = { type: 'need-refresh' } | { type: 'offline-ready' }

/** 可供 UI 订阅的 PWA 状态快照（稳定引用，适合 useSyncExternalStore）。 */
export interface PwaState {
  /** 有新版本等待启用（需要用户点「更新」） */
  updateAvailable: boolean
  /** 离线缓存已就绪 */
  offlineReady: boolean
  /** 浏览器已给出安装提示（Android/Chrome）；iOS 需手动「添加到主屏」 */
  installable: boolean
  /** 已作为 PWA 安装运行 */
  installed: boolean
}

const INITIAL_STATE: PwaState = Object.freeze({
  updateAvailable: false,
  offlineReady: false,
  installable: isStandalone(),
  installed: isStandalone(),
})

let state: PwaState = INITIAL_STATE
let started = false
let updateServiceWorker: ((reloadPage?: boolean) => Promise<void>) | null = null
let deferredPrompt: BeforeInstallPromptEvent | null = null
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
 * 启动 SW 注册 + 安装提示监听（App 挂载时调一次；内部幂等，StrictMode 双调用安全）。
 */
export function initPwa(): void {
  if (started || typeof window === 'undefined') {
    return
  }
  started = true
  bindInstallPrompt()

  try {
    updateServiceWorker = registerSW({
      immediate: true,
      onNeedRefresh() {
        updateState({ updateAvailable: true })
        dispatchEvent({ type: 'need-refresh' })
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
  state = INITIAL_STATE
  notifyState()
}

// ---------------------------------------------------------------------------
// 内部
// ---------------------------------------------------------------------------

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
