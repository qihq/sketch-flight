/**
 * 彩绘飞翔 · 设置（T06）
 *
 * 存储策略（CONTRACT §B.4）：
 * - **IndexedDB `meta` 是权威持久层**，但 IDB 打开是异步的；
 * - **localStorage 是启动期同步镜像** —— 首帧就要能拿到 themeId/muted/deviceRole/profileId。
 *
 * 因此本模块：
 * - `getSettings()` 同步读 localStorage（首帧可用）；
 * - `patchSettings()` 同步写镜像 + 通知订阅者，并异步落 IDB（失败只 warn）；
 * - `hydrateSettingsFromDb()` 在 IDB 打开后用 DB 覆盖镜像（App 启动调一次）。
 *
 * IDB 适配器由 T10 的 `lib/db.ts` 通过 `registerSettingsDb()` 注入，
 * 本模块**不 import db.ts**，避免 Wave A 的依赖未就绪 + 循环依赖。
 */

import type { DeviceRole, SkyThemeId, SoundKind } from '../types'

/** 应用设置（camelCase；localStorage key 见 STORAGE_KEYS）。 */
export interface AppSettings {
  themeId: SkyThemeId
  muted: boolean
  /** 上次选择的档案（记住上次）；null = 未选择 */
  profileId: string | null
  deviceRole: DeviceRole
  /** 合成音偏好（校准弹窗 3 选 1 的默认值），默认 'jet' */
  soundChoice: SoundKind
}

/** 所有 key 统一前缀（便于版本迁移 / 一键清理）。 */
export const STORAGE_PREFIX = 'sketchflight.v1.'

export const STORAGE_KEYS = {
  theme: 'sketchflight.v1.theme',
  muted: 'sketchflight.v1.muted',
  lastProfile: 'sketchflight.v1.lastProfile',
  deviceRole: 'sketchflight.v1.deviceRole',
  soundChoice: 'sketchflight.v1.soundChoice',
} as const

/**
 * IndexedDB `meta` 的 key 名（与 SPEC §数据模型本地表一致）：
 * 'theme' | 'muted' | 'last_profile' | 'device_role' | 'sw_version' | 'device_client_id'
 * T10 的 db.ts 读写这些 key；本模块只通过适配器拿到已经归一化的 AppSettings 片段。
 */
export const SETTINGS_META_KEYS = {
  theme: 'theme',
  muted: 'muted',
  lastProfile: 'last_profile',
  deviceRole: 'device_role',
} as const

/** 默认设置（localStorage 全空 / 脏数据时使用）。 */
export const DEFAULT_SETTINGS: Readonly<AppSettings> = Object.freeze({
  themeId: 'day',
  muted: false,
  profileId: null,
  deviceRole: 'creator',
  soundChoice: 'jet',
})

const SKY_THEME_IDS: readonly SkyThemeId[] = ['day', 'sunset', 'aurora', 'night']
const DEVICE_ROLES: readonly DeviceRole[] = ['creator', 'screen']
const SOUND_KINDS: readonly SoundKind[] = ['jet', 'prop', 'magic', 'recorded']

// ---------------------------------------------------------------------------
// 模块内单源快照（useSyncExternalStore 需要稳定引用）
// ---------------------------------------------------------------------------

let snapshot: AppSettings | null = null
let hydrating = false
const listeners = new Set<() => void>()

/** IDB 适配器（T10 注入）；未注入时所有 IDB 操作静默跳过。 */
export interface SettingsDbAdapter {
  /** 读取已持久化的设置片段（缺失的键可不返回）。 */
  read(): Promise<Partial<AppSettings>>
  /** 写入设置片段（T10 负责映射到 meta 的 snake_case key）。 */
  write(patch: Partial<AppSettings>): Promise<void>
}

let dbAdapter: SettingsDbAdapter | null = null

/** 由 T10 在 db 打开后调用一次；传 null 可卸载（测试用）。 */
export function registerSettingsDb(adapter: SettingsDbAdapter | null): void {
  dbAdapter = adapter
}

// ---------------------------------------------------------------------------
// 读取
// ---------------------------------------------------------------------------

/** 同步读 localStorage（启动第一帧即可用；IDB 未打开时的唯一来源）。 */
export function getSettings(): AppSettings {
  if (snapshot === null) {
    snapshot = readFromStorage()
  }
  return snapshot
}

/** 稳定引用版本（`useSyncExternalStore` 的 getSnapshot）。 */
export function getSettingsSnapshot(): AppSettings {
  return getSettings()
}

/** 订阅设置变化（`useSyncExternalStore` 的 subscribe）。 */
export function subscribeSettings(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

// ---------------------------------------------------------------------------
// 写入
// ---------------------------------------------------------------------------

/**
 * 同步写 localStorage 镜像 + 触发异步写 IDB meta（不 await，失败只 warn）。
 * @returns 合并后的最新设置
 */
export function patchSettings(patch: Partial<AppSettings>): AppSettings {
  const next: AppSettings = { ...getSettings(), ...sanitizePartial(patch) }
  const changed = diffSettings(getSettings(), next)
  snapshot = next
  writeMirror(changed)
  notify()
  if (Object.keys(changed).length > 0) {
    void persistSettings(changed).catch((err: unknown) => {
      console.warn('[settings] 异步持久化失败（已保留 localStorage 镜像）', err)
    })
  }
  return next
}

/** 便捷写法：切主题。 */
export function setThemeId(themeId: SkyThemeId): AppSettings {
  return patchSettings({ themeId })
}

/** 便捷写法：静音开关。 */
export function setMuted(muted: boolean): AppSettings {
  return patchSettings({ muted })
}

/** 便捷写法：记住上次选择的档案。 */
export function setProfileId(profileId: string | null): AppSettings {
  return patchSettings({ profileId })
}

/** 便捷写法：合成音偏好。 */
export function setSoundChoice(soundChoice: SoundKind): AppSettings {
  return patchSettings({ soundChoice })
}

/**
 * 角色解析优先级：URL `?role=` > localStorage > 默认 'creator'；非法值忽略（回落，不报错）。
 *
 * 纯函数式设计：`search` 与 `stored` 都可注入，便于单测（不传时读 location/localStorage）。
 */
export function resolveDeviceRole(search?: string, stored?: DeviceRole): DeviceRole {
  const rawSearch = search ?? (typeof window !== 'undefined' ? window.location.search : '')
  const fromUrl = parseRoleParam(rawSearch)
  if (fromUrl !== null) {
    return fromUrl
  }
  const fallback = stored ?? getSettings().deviceRole
  return isDeviceRole(fallback) ? fallback : DEFAULT_SETTINGS.deviceRole
}

/** 把角色写入 localStorage 镜像（不改 URL）。 */
export function applyDeviceRole(role: DeviceRole): void {
  if (!isDeviceRole(role)) {
    return
  }
  if (getSettings().deviceRole === role) {
    return
  }
  patchSettings({ deviceRole: role })
}

/** 用 IDB meta 覆盖内存与 localStorage 镜像（App 启动、DB 打开后调用一次）。 */
export async function hydrateSettingsFromDb(): Promise<AppSettings> {
  if (dbAdapter === null) {
    return getSettings()
  }
  hydrating = true
  try {
    const raw = await dbAdapter.read()
    const merged = { ...getSettings(), ...sanitizePartial(raw) }
    const changed = diffSettings(getSettings(), merged)
    snapshot = merged
    writeMirror(changed)
    notify()
    return merged
  } catch (err) {
    console.warn('[settings] IDB 覆盖失败，继续使用 localStorage 镜像', err)
    return getSettings()
  } finally {
    hydrating = false
  }
}

/**
 * 写 IDB meta（theme/profile/deviceRole/soundChoice）+ localStorage 镜像；muted 只写 localStorage。
 * 与 `patchSettings` 的区别：本函数是「持久化动作」，不触发订阅通知，供 App/测试显式调用。
 */
export async function persistSettings(patch: Partial<AppSettings>): Promise<void> {
  if (dbAdapter === null) {
    return
  }
  const safe = sanitizePartial(patch)
  // muted 按契约只留本地镜像，不进 IDB
  const dbPatch: Partial<AppSettings> = { ...safe }
  delete dbPatch.muted
  if (Object.keys(dbPatch).length === 0) {
    return
  }
  await dbAdapter.write(dbPatch)
}

/** 是否正在从 IDB 覆盖（T10 可用于避免回写风暴）。 */
export function isHydratingSettings(): boolean {
  return hydrating
}

// ---------------------------------------------------------------------------
// 内部：localStorage 读写 / 校验 / 合并
// ---------------------------------------------------------------------------

function readFromStorage(): AppSettings {
  const theme = readRaw(STORAGE_KEYS.theme)
  const muted = readRaw(STORAGE_KEYS.muted)
  const profile = readRaw(STORAGE_KEYS.lastProfile)
  const role = readRaw(STORAGE_KEYS.deviceRole)
  const sound = readRaw(STORAGE_KEYS.soundChoice)

  return {
    themeId: isSkyThemeId(theme) ? theme : DEFAULT_SETTINGS.themeId,
    muted: muted === '1' || muted === 'true',
    profileId: profile !== null && profile.length > 0 ? profile : null,
    deviceRole: isDeviceRole(role) ? role : DEFAULT_SETTINGS.deviceRole,
    soundChoice: isSoundKind(sound) ? sound : DEFAULT_SETTINGS.soundChoice,
  }
}

function writeMirror(patch: Partial<AppSettings>): void {
  if (patch.themeId !== undefined) {
    writeRaw(STORAGE_KEYS.theme, patch.themeId)
  }
  if (patch.muted !== undefined) {
    writeRaw(STORAGE_KEYS.muted, patch.muted ? '1' : '0')
  }
  if (patch.profileId !== undefined) {
    writeRaw(STORAGE_KEYS.lastProfile, patch.profileId ?? '')
  }
  if (patch.deviceRole !== undefined) {
    writeRaw(STORAGE_KEYS.deviceRole, patch.deviceRole)
  }
  if (patch.soundChoice !== undefined) {
    writeRaw(STORAGE_KEYS.soundChoice, patch.soundChoice)
  }
}

function readRaw(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null
  } catch (err) {
    console.warn('[settings] 读取 localStorage 失败（隐私模式？）', err)
    return null
  }
}

function writeRaw(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value)
  } catch (err) {
    console.warn('[settings] 写入 localStorage 失败（隐私模式？）', err)
  }
}

/** 过滤非法字段（localStorage 被手改 / 旧版本数据迁移防护）。 */
function sanitizePartial(patch: Partial<AppSettings>): Partial<AppSettings> {
  const out: Partial<AppSettings> = {}
  if (patch.themeId !== undefined && isSkyThemeId(patch.themeId)) {
    out.themeId = patch.themeId
  }
  if (patch.muted !== undefined) {
    out.muted = Boolean(patch.muted)
  }
  if (patch.profileId !== undefined) {
    out.profileId = typeof patch.profileId === 'string' && patch.profileId.length > 0 ? patch.profileId : null
  }
  if (patch.deviceRole !== undefined && isDeviceRole(patch.deviceRole)) {
    out.deviceRole = patch.deviceRole
  }
  if (patch.soundChoice !== undefined && isSoundKind(patch.soundChoice)) {
    out.soundChoice = patch.soundChoice
  }
  return out
}

function diffSettings(prev: AppSettings, next: AppSettings): Partial<AppSettings> {
  const out: Partial<AppSettings> = {}
  if (prev.themeId !== next.themeId) out.themeId = next.themeId
  if (prev.muted !== next.muted) out.muted = next.muted
  if (prev.profileId !== next.profileId) out.profileId = next.profileId
  if (prev.deviceRole !== next.deviceRole) out.deviceRole = next.deviceRole
  if (prev.soundChoice !== next.soundChoice) out.soundChoice = next.soundChoice
  return out
}

function notify(): void {
  for (const listener of listeners) {
    try {
      listener()
    } catch (err) {
      console.warn('[settings] 订阅回调抛错（已隔离）', err)
    }
  }
}

function parseRoleParam(search: string): DeviceRole | null {
  if (!search) {
    return null
  }
  try {
    const value = new URLSearchParams(search.startsWith('?') ? search : `?${search}`).get('role')
    return value !== null && isDeviceRole(value) ? value : null
  } catch {
    return null
  }
}

function isSkyThemeId(value: unknown): value is SkyThemeId {
  return typeof value === 'string' && (SKY_THEME_IDS as readonly string[]).includes(value)
}

function isDeviceRole(value: unknown): value is DeviceRole {
  return typeof value === 'string' && (DEVICE_ROLES as readonly string[]).includes(value)
}

function isSoundKind(value: unknown): value is SoundKind {
  return typeof value === 'string' && (SOUND_KINDS as readonly string[]).includes(value)
}
