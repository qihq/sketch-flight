/**
 * 彩绘飞翔 · 自写路由（T06，IMPL-ADDENDUM A2 覆盖 CONTRACT §B.14 的 react-router-dom 依赖）
 *
 * 只支持两条路径：
 *   `/`       → SkyView（创作端天空）
 *   `/screen` → ScreenView（大屏只读）
 *
 * 用法：
 *   const route = useRoute()          // '/' | '/screen'，路由变化自动重渲染
 *   navigate('/screen')               // pushState + 通知订阅者
 *   navigate('/', { replace: true })  // 替换当前历史项
 *
 * 刷新 `/screen` 由后端 SPA catch-all 返回 index.html，前端按 location.pathname 命中。
 * 任何未知路径一律回落 `/`（不报错、不白屏）。
 */

import { useSyncExternalStore } from 'react'
import type { RoutePath } from './types'

/** 路由表（唯一常量出口）。 */
export const ROUTES = {
  home: '/',
  screen: '/screen',
} as const satisfies Record<string, RoutePath>

/** 前端可见的路径。 */
export type Route = RoutePath

/** 路由变化的内部通知事件名（同页多订阅者共享一个 popstate 监听）。 */
const ROUTE_EVENT = 'sketchflight:route'

const listeners = new Set<() => void>()
let bound = false

function normalizePath(pathname: string): Route {
  const trimmed = pathname.replace(/\/+$/, '')
  return trimmed === ROUTES.screen ? ROUTES.screen : ROUTES.home
}

function currentPathname(): string {
  if (typeof window === 'undefined') {
    return ROUTES.home
  }
  return window.location.pathname
}

function emit(): void {
  for (const listener of listeners) {
    try {
      listener()
    } catch (err) {
      console.warn('[router] 订阅回调抛错（已隔离）', err)
    }
  }
}

function bind(): void {
  if (bound || typeof window === 'undefined') {
    return
  }
  bound = true
  window.addEventListener('popstate', emit)
  window.addEventListener(ROUTE_EVENT, emit)
}

function unbindIfIdle(): void {
  if (!bound || listeners.size > 0 || typeof window === 'undefined') {
    return
  }
  bound = false
  window.removeEventListener('popstate', emit)
  window.removeEventListener(ROUTE_EVENT, emit)
}

/** 当前路由（纯读取，不订阅）。 */
export function getRoute(): Route {
  return normalizePath(currentPathname())
}

/** 订阅路由变化；返回解绑函数。 */
export function subscribe(listener: () => void): () => void {
  bind()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    unbindIfIdle()
  }
}

/**
 * 跳转。
 * - 默认 `history.pushState`（新增历史项，可后退）；
 * - `{ replace: true }` 用 `replaceState`（不新增历史项）；
 * - 目标与当前相同则不发历史变更、也不重复通知。
 */
export function navigate(path: Route | string, opts: { replace?: boolean } = {}): void {
  if (typeof window === 'undefined') {
    return
  }
  const target = normalizePath(path)
  const alreadyThere =
    normalizePath(window.location.pathname) === target &&
    window.location.search.length === 0 &&
    window.location.hash.length === 0

  if (!alreadyThere) {
    const url = `${target}${window.location.hash}`
    if (opts.replace === true) {
      window.history.replaceState(null, '', url)
    } else {
      window.history.pushState(null, '', url)
    }
  }
  emit()
}

/** 是否处于大屏路由。 */
export function isScreenRoute(): boolean {
  return getRoute() === ROUTES.screen
}

/** React hook：订阅当前路由（`useSyncExternalStore`，无额外 re-render 噪音）。 */
export function useRoute(): Route {
  return useSyncExternalStore(subscribe, getRoute, getRoute)
}
