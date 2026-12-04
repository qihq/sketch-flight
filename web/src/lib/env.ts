/**
 * 彩绘飞翔 · 运行环境探测（T06）
 *
 * 设备角色优先级（IMPL-ADDENDUM A2 覆盖 CONTRACT §B.14）：
 *   `/screen` 路由命中 → 'screen'（强制只读，覆盖 localStorage）
 *   否则 URL `?role=` > localStorage 镜像 > 默认 'creator'
 *
 * 本模块只做「同步、无副作用」的探测，不写 storage（写角色是 settings.applyDeviceRole 的事）。
 */

import type { DeviceRole } from '../types'
import { getSettings, resolveDeviceRole } from './settings'

/** 大屏路由路径（与 router.tsx 的 ROUTES.screen 保持一致，避免循环依赖这里不 import router）。 */
export const SCREEN_PATH = '/screen'

/** 规范化 pathname：去尾部斜杠、空值回落 '/'。 */
function normalizePathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, '')
  return trimmed.length > 0 ? trimmed : '/'
}

/** 当前是否处于 `/screen` 大屏路由（可注入 pathname 便于单测）。 */
export function isScreenPath(pathname?: string): boolean {
  const path =
    pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '/')
  return normalizePathname(path) === SCREEN_PATH
}

/**
 * 解析本设备角色：
 * `/screen` 命中即 screen（A2 强制），否则 URL `?role=` > localStorage > 'creator'。
 */
export function detectDeviceRole(
  pathname?: string,
  search?: string,
): DeviceRole {
  if (isScreenPath(pathname)) {
    return 'screen'
  }
  return resolveDeviceRole(search, getSettings().deviceRole)
}

/** 触屏设备（iPad / iPhone / Android 平板；用于热区与手势策略）。 */
export function isTouch(): boolean {
  if (typeof window === 'undefined') {
    return false
  }
  const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
  const touchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints > 0 : false
  return coarse || touchPoints
}

/** iOS / iPadOS（含 iPadOS 13+ 伪装成 Mac 的情况）。 */
export function isIOS(): boolean {
  if (typeof navigator === 'undefined') {
    return false
  }
  const ua = navigator.userAgent
  const classic = /iPad|iPhone|iPod/.test(ua)
  const iPadOSDesktopUA = /Macintosh/.test(ua) && isTouch()
  return classic || iPadOSDesktopUA
}

/** 是否已作为 PWA 安装并独立窗口运行（standalone / fullscreen / minimal-ui）。 */
export function isStandalone(): boolean {
  if (typeof window === 'undefined') {
    return false
  }
  const modes = ['standalone', 'fullscreen', 'minimal-ui'] as const
  if (typeof window.matchMedia === 'function') {
    for (const mode of modes) {
      if (window.matchMedia(`(display-mode: ${mode})`).matches) {
        return true
      }
    }
  }
  // iOS Safari 的私有标记
  const legacy = (navigator as Navigator & { standalone?: boolean }).standalone
  return legacy === true
}

/** 是否在线（navigator.onLine 不可靠时按「在线」乐观处理）。 */
export function isOnline(): boolean {
  if (typeof navigator === 'undefined') {
    return true
  }
  return navigator.onLine !== false
}

/** 用户是否要求减少动效（UI.md M-04）。 */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** 当前视口断点（UI.md §2.1；tv 只由 `/screen` 路由决定，这里返回 max 到 desktop）。 */
export type ViewportKind = 'phone' | 'tablet' | 'desktop'

export function getViewportKind(width?: number): ViewportKind {
  const w = width ?? (typeof window !== 'undefined' ? window.innerWidth : 390)
  if (w >= 1280) {
    return 'desktop'
  }
  if (w >= 768) {
    return 'tablet'
  }
  return 'phone'
}

/** 监听视口 / 在线状态变化（返回解绑函数；SSR 安全）。 */
export function subscribeEnv(listener: () => void): () => void {
  if (typeof window === 'undefined') {
    return () => undefined
  }
  window.addEventListener('online', listener)
  window.addEventListener('offline', listener)
  window.addEventListener('resize', listener)
  return () => {
    window.removeEventListener('online', listener)
    window.removeEventListener('offline', listener)
    window.removeEventListener('resize', listener)
  }
}
