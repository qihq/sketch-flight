/**
 * 彩绘飞翔 / Sketch Flight · 档案（T10）
 *
 * 依据：CONTRACT §B.11（签名逐字）、SPEC BR-07/BR-09/BR-15、IMPL-ADDENDUM A3。
 *
 * 契约裁定（§B.11 + §D-15，重要）：
 * - 档案的「新建/改名/删除/排序」**只在在线时可用**（离线按钮禁用 + toast「联网后才能管理档案」）；
 * - plane 的写操作仍然完全离线可用（走 outbox，见 lib/sync.ts）；
 * - 因此本文件不产生 profile 类 outbox op（types.ts 的 OutboxOpKind 也确实没有 profile 类目）。
 *
 * 另：`seedSamplePlanes()` 为 BR-15 的本地示例播种（`isSample=true`，**不入 outbox、不上传**）。
 */
import { ApiError } from './api'
import * as api from './api'
import * as db from './db'
import { isOnline } from './env'
import { uuidv4 } from './id'
import { getSettings, setProfileId } from './settings'
import type {
  FlightStyle,
  LocalPlane,
  Profile,
  ProfileCreateInput,
  ProfilePatch,
  SoundKind,
} from '../types'

// ============================================================================
// 常量与校验（SPEC BR-07 / BR-09）
// ============================================================================

/** 档案数上限（BR-07）。 */
export const MAX_PROFILES = 8
/** 档案名字符数上限（BR-09；用 Array.from 计「字符」而不是 UTF-16 码元）。 */
export const PROFILE_NAME_MAX = 12
/** 头像 emoji 的 UTF-8 字节上限。 */
export const PROFILE_AVATAR_MAX_BYTES = 8
/** 档案颜色格式（#RRGGBB）。 */
export const PROFILE_COLOR_RE = /^#[0-9a-fA-F]{6}$/

/** 是否合法档案名：trim 后 1..12 个字符。 */
export function isValidProfileName(raw: string): boolean {
  const name = raw.trim()
  if (name.length === 0) {
    return false
  }
  const length = Array.from(name).length
  return length >= 1 && length <= PROFILE_NAME_MAX
}

/** 是否合法颜色：#RRGGBB。 */
export function isValidProfileColor(raw: string): boolean {
  return PROFILE_COLOR_RE.test(raw)
}

/** 是否合法头像：非空且 UTF-8 ≤ 8 字节（单个 emoji 通常 4~7 字节）。 */
export function isValidProfileAvatar(raw: string): boolean {
  if (raw.length === 0) {
    return false
  }
  try {
    return new TextEncoder().encode(raw).length <= PROFILE_AVATAR_MAX_BYTES
  } catch {
    // 极旧环境没有 TextEncoder：按码点数粗估（保守）
    return Array.from(raw).length <= 2
  }
}

/** 归一化档案名（trim；不改大小写）。 */
export function normalizeProfileName(raw: string): string {
  return raw.trim()
}

function invalidRequest(message: string): ApiError {
  return new ApiError({ code: 'INVALID_REQUEST', status: 400, message })
}

function requireValidInput(input: ProfileCreateInput): ProfileCreateInput {
  const name = normalizeProfileName(input.name)
  if (!isValidProfileName(name)) {
    throw new ApiError({
      code: 'INVALID_NAME',
      status: 400,
      message: `档案名需要 1~${PROFILE_NAME_MAX} 个字符`,
    })
  }
  if (!isValidProfileColor(input.color)) {
    throw invalidRequest('档案颜色需要是 #RRGGBB 格式')
  }
  if (!isValidProfileAvatar(input.avatar)) {
    throw invalidRequest('头像只能是一个 emoji（UTF-8 ≤ 8 字节）')
  }
  const out: ProfileCreateInput = { ...input, name }
  if (input.sort !== undefined && (!Number.isFinite(input.sort) || input.sort < 0)) {
    throw invalidRequest('档案排序值不合法')
  }
  return out
}

function requireValidPatch(patch: ProfilePatch): ProfilePatch {
  const out: ProfilePatch = {}
  if (patch.name !== undefined) {
    const name = normalizeProfileName(patch.name)
    if (!isValidProfileName(name)) {
      throw new ApiError({
        code: 'INVALID_NAME',
        status: 400,
        message: `档案名需要 1~${PROFILE_NAME_MAX} 个字符`,
      })
    }
    out.name = name
  }
  if (patch.color !== undefined) {
    if (!isValidProfileColor(patch.color)) {
      throw invalidRequest('档案颜色需要是 #RRGGBB 格式')
    }
    out.color = patch.color
  }
  if (patch.avatar !== undefined) {
    if (!isValidProfileAvatar(patch.avatar)) {
      throw invalidRequest('头像只能是一个 emoji（UTF-8 ≤ 8 字节）')
    }
    out.avatar = patch.avatar
  }
  if (patch.sort !== undefined) {
    if (!Number.isFinite(patch.sort) || patch.sort < 0) {
      throw invalidRequest('档案排序值不合法')
    }
    out.sort = patch.sort
  }
  return out
}

function ensureOnline(action: string): void {
  if (!isOnline()) {
    throw new ApiError({ code: 'CLIENT_OFFLINE', status: 0, message: `联网后才能${action}` })
  }
}

function bySortThenCreated(a: Profile, b: Profile): number {
  if (a.sort !== b.sort) {
    return a.sort - b.sort
  }
  return a.createdAt.localeCompare(b.createdAt)
}

// ============================================================================
// 当前档案（内存单源 + localStorage 镜像）
// ============================================================================

let currentProfile: Profile | null = null
const currentListeners = new Set<(profile: Profile | null) => void>()

function notifyCurrent(): void {
  for (const listener of Array.from(currentListeners)) {
    try {
      listener(currentProfile)
    } catch (error) {
      console.warn('[profiles] 订阅回调抛错（已隔离）', error)
    }
  }
}

/** 当前档案（同步读内存缓存；未选返回 null）。 */
export function getCurrentProfile(): Profile | null {
  return currentProfile
}

/** 订阅当前档案变化；返回取消函数。 */
export function subscribeCurrentProfile(fn: (profile: Profile | null) => void): () => void {
  currentListeners.add(fn)
  return () => {
    currentListeners.delete(fn)
  }
}

/**
 * 设置当前档案（不校验存在性；供 IDB 已就绪后的内存初始化）。
 * 写 meta.last_profile + settings/localStorage 镜像。
 */
export async function setCurrentProfile(profile: Profile | null): Promise<void> {
  if (profile === null) {
    await clearCurrentProfile()
    return
  }
  currentProfile = profile
  setProfileId(profile.id)
  await db.setMeta('last_profile', profile.id)
  notifyCurrent()
}

/** 清除当前档案（回到档案选择页）。 */
export async function clearCurrentProfile(): Promise<void> {
  currentProfile = null
  setProfileId(null)
  try {
    await db.deleteMeta('last_profile')
  } catch (error) {
    console.warn('[profiles] 清除 last_profile 失败（忽略）', error)
  }
  notifyCurrent()
}

/**
 * 选择档案：写 meta.last_profile + localStorage 镜像 + 刷新内存当前档案。
 * 只读本地（不 await 网络），UI 可立即切换。
 */
export async function selectProfile(id: string): Promise<Profile> {
  const profile = await db.getProfileLocal(id)
  if (profile === undefined || profile.deletedAt !== null) {
    throw new Error('档案不存在或已被删除')
  }
  currentProfile = profile
  setProfileId(profile.id)
  await db.setMeta('last_profile', profile.id)
  notifyCurrent()
  return profile
}

/** 从本地缓存 / meta / localStorage 恢复当前档案（启动引导用）。 */
async function restoreCurrentFromCache(profiles: readonly Profile[]): Promise<void> {
  const storedId = getSettings().profileId
  let candidate: Profile | undefined
  if (storedId !== null) {
    candidate = profiles.find((profile) => profile.id === storedId)
  }
  if (candidate === undefined) {
    try {
      const metaId = await db.getMeta('last_profile')
      if (typeof metaId === 'string' && metaId.length > 0) {
        candidate = profiles.find((profile) => profile.id === metaId)
      }
    } catch (error) {
      console.warn('[profiles] 读取 meta.last_profile 失败（忽略）', error)
    }
  }
  const next = candidate ?? null
  const changed = (currentProfile?.id ?? null) !== (next?.id ?? null)
  currentProfile = next
  if (changed) {
    notifyCurrent()
  }
}

// ============================================================================
// 列表 / 引导（本地优先）
// ============================================================================

/** 列表（本地优先；含软删过滤），按 sort → createdAt 升序。 */
export async function listProfilesCached(): Promise<Profile[]> {
  return db.listProfilesLocal()
}

/** 任务书命名兼容别名：本地优先列表。 */
export async function listProfiles(): Promise<Profile[]> {
  return listProfilesCached()
}

/**
 * 启动引导：先本地缓存；本地空则拉服务端并落本地；
 * 服务端不可达且本地空 → 返回空数组（页面显示 FR-59 引导）。
 */
export async function bootstrapProfiles(): Promise<{
  profiles: Profile[]
  from_cache: boolean
  offline: boolean
}> {
  const cached = await listProfilesCached()
  if (cached.length > 0) {
    await restoreCurrentFromCache(cached)
    return { profiles: cached, from_cache: true, offline: !isOnline() }
  }
  try {
    const fresh = await refreshProfiles()
    await restoreCurrentFromCache(fresh)
    return { profiles: fresh, from_cache: false, offline: false }
  } catch (error) {
    console.warn('[profiles] 引导拉取档案失败（按离线空态处理）', error)
    return { profiles: [], from_cache: false, offline: true }
  }
}

/** 在线刷新（失败抛 ApiError，由调用方决定是否 toast）。服务端列表为权威，本地缺失的缓存行会被清理。 */
export async function refreshProfiles(): Promise<Profile[]> {
  const server = await api.listProfiles()
  const serverIds = new Set(server.map((profile) => profile.id))
  for (const profile of server) {
    await db.putProfileLocal(profile)
  }
  const cachedAll = await db.listProfilesLocal({ includeDeleted: true })
  for (const row of cachedAll) {
    if (!serverIds.has(row.id)) {
      await db.deleteProfileLocal(row.id)
    }
  }
  if (currentProfile !== null) {
    const fresh = server.find((profile) => profile.id === currentProfile?.id)
    if (fresh === undefined) {
      currentProfile = null
      setProfileId(null)
      notifyCurrent()
    } else {
      currentProfile = fresh
      notifyCurrent()
    }
  }
  return [...server].sort(bySortThenCreated)
}

// ============================================================================
// 写操作（仅在线；§B.11 契约裁定 / D-15）
// ============================================================================

/** 新建档案：要求在线；成功后落本地并返回。 */
export async function createProfileOnline(input: ProfileCreateInput): Promise<Profile> {
  ensureOnline('创建档案')
  const safe = requireValidInput(input)
  const existing = await db.listProfilesLocal()
  if (existing.length >= MAX_PROFILES) {
    throw new ApiError({
      code: 'QUOTA_PROFILES',
      status: 409,
      message: `最多只能有 ${MAX_PROFILES} 个档案`,
    })
  }
  const created = await api.createProfile(safe)
  await db.putProfileLocal(created)
  return created
}

export async function patchProfileOnline(
  id: string,
  patch: ProfilePatch,
  version: number,
): Promise<Profile> {
  ensureOnline('修改档案')
  const safe = requireValidPatch(patch)
  if (Object.keys(safe).length === 0) {
    throw invalidRequest('没有需要修改的内容')
  }
  const updated = await api.patchProfile(id, safe, version)
  await db.putProfileLocal(updated)
  if (currentProfile?.id === updated.id) {
    currentProfile = updated
    notifyCurrent()
  }
  return updated
}

/** 删除档案（软删，cascade=true）：仅在线 + 二次确认（危险操作，SPEC §安全边界三级）。 */
export async function deleteProfileOnline(
  id: string,
  opts: { cascade: true },
): Promise<{ deleted_planes: number }> {
  ensureOnline('删除档案')
  if (opts.cascade !== true) {
    throw invalidRequest('删除档案必须级联删除其中的飞机（cascade=true）')
  }
  const result = await api.deleteProfile(id, { cascade: true })
  await purgeProfileLocal(id)
  if (currentProfile?.id === id) {
    await clearCurrentProfile()
  }
  return { deleted_planes: result.deletedPlanes }
}

/** 清理某档案的全部本地数据（档案被服务端级联删除后调用）。 */
export async function purgeProfileLocal(profileId: string): Promise<void> {
  const planes = await db.listPlanesByProfile(profileId, { includeDeleted: true })
  for (const plane of planes) {
    await db.deleteAssetsByPlane(plane.id)
    await db.deletePlaneLocal(plane.id)
  }
  await db.deleteDraft(profileId)
  await db.deleteProfileLocal(profileId)
}

// ---- 任务书命名兼容别名（行为同 Online 版本；档案写操作仅在线） ----------------

export async function createProfile(input: ProfileCreateInput): Promise<Profile> {
  return createProfileOnline(input)
}

export async function patchProfile(
  id: string,
  patch: ProfilePatch,
  version: number,
): Promise<Profile> {
  return patchProfileOnline(id, patch, version)
}

export async function deleteProfile(id: string): Promise<{ deleted_planes: number }> {
  return deleteProfileOnline(id, { cascade: true })
}

// ============================================================================
// BR-15：本地 3 架示例飞机（is_sample=true；不入 outbox、不上传 NAS）
// ============================================================================

interface SampleSeed {
  name: string
  trailColor: string
  soundKind: SoundKind
  /** v2 飞行风格：3 架示例分别展示 prop / rocket / balloon（jet 是缺省值） */
  flightStyle: FlightStyle
  /** v2 拉烟主色：与 trailColor 一致，展示「画作主色 → 拉烟」联动 */
  contrailColor: string
}

/** SPEC FR-34 固定的 3 架示例（v2：风格/拉烟色各不相同，开箱即可看到新能力）。 */
export const SAMPLE_PLANES: readonly SampleSeed[] = Object.freeze([
  {
    name: '红蜻蜓号',
    trailColor: '#ef4444',
    soundKind: 'jet',
    flightStyle: 'prop',
    contrailColor: '#ef4444',
  },
  {
    name: '彩虹火箭号',
    trailColor: '#a855f7',
    soundKind: 'prop',
    flightStyle: 'rocket',
    contrailColor: '#a855f7',
  },
  {
    name: '薄荷鲸鱼艇',
    trailColor: '#34d399',
    soundKind: 'magic',
    flightStyle: 'balloon',
    contrailColor: '#34d399',
  },
])

/**
 * 播种 3 架本地示例飞机（示例仅本地：`isSample=true`、`syncState='synced'`、**不写 outbox**）。
 * 幂等：该档案已有示例行时直接返回，不重复播种。
 */
export async function seedSamplePlanes(profileId: string): Promise<LocalPlane[]> {
  const existing = (await db.listPlanesByProfile(profileId, { includeDeleted: true })).filter(
    (plane) => plane.isSample,
  )
  if (existing.length > 0) {
    return existing
  }
  const now = new Date().toISOString()
  const seeded: LocalPlane[] = []
  for (let index = 0; index < SAMPLE_PLANES.length; index += 1) {
    const sample = SAMPLE_PLANES[index]
    const id = uuidv4()
    const plane: LocalPlane = {
      id,
      clientId: id,
      profileId,
      name: sample.name,
      trailColor: sample.trailColor,
      soundKind: sample.soundKind,
      // v2：示例飞机也带风格与拉烟主色（纯本地行，不入 outbox）
      flightStyle: sample.flightStyle,
      contrailColor: sample.contrailColor,
      // 首架默认在天空巡航，其余停机坪
      isActive: index === 0,
      isSample: true,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      version: 1,
      // 示例素材由 T11 的 samples.ts 提供；此处保持可空（精灵缺失时 UI 退回「仅名称」占位，不崩）
      spriteUrl: null,
      audioUrl: null,
      rotation: 0,
      flipH: false,
      muted: false,
      // 示例不计入同步状态
      syncState: 'synced',
    }
    await db.putPlane(plane)
    seeded.push(plane)
  }
  return seeded
}
