/**
 * 彩绘飞翔 · 本地身份 / ID 生成（T06）
 *
 * 归属说明：CONTRACT §B.2 把 id.ts 归给 T10，但 Wave A 的 api.ts 依赖它，
 * 故由 T06 先落地「最终接口」，T10 直接 import，**不要重写本文件**。
 *
 * 依赖规则：本模块不得 import React / db.ts（T10 的 IDB 封装），只用 localStorage 镜像，
 * 这样在 IndexedDB 打开前即可同步/异步拿到稳定 clientId。
 */

/** 本设备 clientId 的 localStorage key（与 settings.ts 的 `sketchflight.v1.` 前缀同族）。 */
export const CLIENT_ID_STORAGE_KEY = 'sketchflight.v1.deviceClientId'

/** UUIDv4 正则（小写）。 */
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const SHORT_ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'

/** 模块内缓存，避免每次调用都打 localStorage。 */
let cachedClientId: string | null = null

function getCrypto(): Crypto | null {
  const c = globalThis.crypto as Crypto | undefined
  return c && typeof c.getRandomValues === 'function' ? c : null
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex: string[] = []
  for (let i = 0; i < bytes.length; i += 1) {
    hex.push(bytes[i].toString(16).padStart(2, '0'))
  }
  return `${hex[0]}${hex[1]}${hex[2]}${hex[3]}-${hex[4]}${hex[5]}-${hex[6]}${hex[7]}-${hex[8]}${hex[9]}-${hex[10]}${hex[11]}${hex[12]}${hex[13]}${hex[14]}${hex[15]}`
}

/**
 * UUIDv4（小写）。
 * 优先 `crypto.randomUUID()`（iOS Safari 15.4+ / Chrome 92+）；
 * 不可用时用 `crypto.getRandomValues()` 手工拼 v4（该 API iOS Safari 11+ 可用）；
 * 极端环境（无 crypto）退化为 Math.random，仅保证形状正确。
 */
export function uuidv4(): string {
  const c = getCrypto()
  if (c) {
    const maybeRandomUuid = (c as Crypto & { randomUUID?: () => string }).randomUUID
    if (typeof maybeRandomUuid === 'function') {
      return maybeRandomUuid.call(c).toLowerCase()
    }
    const bytes = new Uint8Array(16)
    c.getRandomValues(bytes)
    // version = 4
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    // variant = RFC 4122
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    return bytesToUuid(bytes)
  }

  const fallback = new Uint8Array(16)
  for (let i = 0; i < 16; i += 1) {
    fallback[i] = Math.floor(Math.random() * 256)
  }
  fallback[6] = (fallback[6] & 0x0f) | 0x40
  fallback[8] = (fallback[8] & 0x3f) | 0x80
  return bytesToUuid(fallback)
}

/** 新飞机：id 与 clientId 必须相同（SPEC §幂等键）。 */
export function newPlaneId(): string {
  return uuidv4()
}

/** 事件幂等键（POST /api/events 的 eventId；WS event 帧 id 复用）。 */
export function newEventId(): string {
  return uuidv4()
}

/** 短 id（6..16 位小写 base36），用于文件名 / 临时 key，不具备全局唯一保证。 */
export function shortId(length = 8): string {
  const safeLength = Math.min(16, Math.max(4, Math.trunc(length)))
  const c = getCrypto()
  let out = ''
  if (c) {
    const bytes = new Uint8Array(safeLength)
    c.getRandomValues(bytes)
    for (let i = 0; i < safeLength; i += 1) {
      out += SHORT_ID_ALPHABET[bytes[i] % SHORT_ID_ALPHABET.length]
    }
    return out
  }
  for (let i = 0; i < safeLength; i += 1) {
    out += SHORT_ID_ALPHABET[Math.floor(Math.random() * SHORT_ID_ALPHABET.length)]
  }
  return out
}

/** 校验形如 UUIDv4 的字符串（服务端返回的 id / 缓存脏数据防护）。 */
export function isUuidV4(value: string): boolean {
  return typeof value === 'string' && UUID_V4_RE.test(value.toLowerCase())
}

/**
 * 本设备标识：首次启动生成并持久化（供 X-Client-Id 头 / WS client_id）。
 *
 * 持久层说明：当前写 localStorage 镜像（同步、启动第一帧可用）；
 * T10 落地 lib/db.ts 后可把它镜像进 IDB `meta.device_client_id`，本函数签名不变。
 */
export async function getOrCreateClientId(): Promise<string> {
  return ensureClientId()
}

/** 同步版（启动引导里若已拿到可直接用；首次没有则生成并落盘）。 */
export function ensureClientId(): string {
  if (cachedClientId !== null) {
    return cachedClientId
  }

  const stored = readStoredClientId()
  if (stored !== null && isUuidV4(stored)) {
    cachedClientId = stored.toLowerCase()
    return cachedClientId
  }

  const created = uuidv4()
  cachedClientId = created
  writeStoredClientId(created)
  return created
}

/** 只读窥视：不生成、不落盘（用于日志 / 调试）。 */
export function peekClientId(): string | null {
  if (cachedClientId !== null) {
    return cachedClientId
  }
  const stored = readStoredClientId()
  return stored !== null && isUuidV4(stored) ? stored.toLowerCase() : null
}

/** 测试 / 换设备时重置内存缓存（不删 localStorage）。 */
export function resetClientIdCache(): void {
  cachedClientId = null
}

/** 本地资产主键：`${planeId}:${kind}`。 */
export function assetKey(planeId: string, kind: 'sprite' | 'original' | 'audio'): string {
  return `${planeId}:${kind}`
}

// ---------------------------------------------------------------------------
// localStorage 兜底读写（隐私模式 / 禁用存储时静默失败，不抛错）
// ---------------------------------------------------------------------------

function readStoredClientId(): string | null {
  try {
    return globalThis.localStorage?.getItem(CLIENT_ID_STORAGE_KEY) ?? null
  } catch (err) {
    console.warn('[id] 读取 clientId 失败（存储被禁用？）', err)
    return null
  }
}

function writeStoredClientId(value: string): void {
  try {
    globalThis.localStorage?.setItem(CLIENT_ID_STORAGE_KEY, value)
  } catch (err) {
    console.warn('[id] 写入 clientId 失败（存储被禁用？）', err)
  }
}
