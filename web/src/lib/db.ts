/**
 * 彩绘飞翔 / Sketch Flight · 本地库封装（T10）
 *
 * 依据：CONTRACT §B.7（签名逐字）、IMPL-ADDENDUM A3（前端字段 camelCase）/ A8（原生 IndexedDB，不装 idb）。
 * 硬约束：
 * 1) 全部走原生 `indexedDB`，不引第三方库；
 * 2) 所有写操作在 `tx.oncomplete` 之后才 resolve（「先写业务表再入 outbox」的崩溃一致性）；
 * 3) `QuotaExceededError` 原样抛出 DOMException（由调用方转中文 toast），绝不伪装成 ApiError；
 * 4) store / keyPath 记录字段用 camelCase（types.ts 权威）；索引「名字」沿用契约的 snake_case 标识符。
 */
import type {
  AssetBlobRecord,
  AssetKind,
  DraftRecord,
  LocalPlane,
  OutboxFailure,
  OutboxOp,
  OutboxState,
  PlaneSyncState,
  Profile,
} from '../types'
import { normalizeContrailColor, normalizeFlightStyle } from './api'
import { assetKey, peekClientId } from './id'
import type { AppSettings } from './settings'
import { registerSettingsDb } from './settings'

// ============================================================================
// 常量与类型
// ============================================================================

/** 本地库名（契约 §B.7 逐字）。 */
export const DB_NAME = 'sketch_flight_local'
/** 本地库版本；v1 内禁止改结构，后续变更必须 +1 且只增迁移。 */
export const DB_VERSION = 1

export type StoreName = 'profiles' | 'planes' | 'asset_blobs' | 'drafts' | 'outbox' | 'meta'

export type MetaKey =
  | 'theme'
  | 'muted'
  | 'last_profile'
  | 'device_role'
  | 'sw_version'
  | 'device_client_id'

/** 已 done 日志保留条数（契约：保留最近 200 条用于排障）。 */
export const OUTBOX_DONE_KEEP = 200

export interface StorageEstimate {
  usage: number
  quota: number
  /** usage / quota；quota 为 0 时 ratio 为 0 */
  ratio: number
}

// ============================================================================
// 错误归一（中文信息；QuotaExceededError 原样透传）
// ============================================================================

/** 判断是否配额错误（Chromium：QuotaExceededError；部分浏览器可能是其它 name）。 */
export function isQuotaExceededError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false
  }
  const name = (error as { name?: string }).name
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED'
}

/**
 * 把底层 IDB 错误转成中文 Error。
 * - 配额错误：原样返回（契约要求调用方看到 name==='QuotaExceededError' 的 DOMException）；
 * - 其它：包一层中文信息，保留原始 message 便于排障。
 */
function normalizeError(error: unknown, message: string): unknown {
  if (isQuotaExceededError(error)) {
    return error
  }
  if (error instanceof Error) {
    const detail = error.message.trim()
    return new Error(detail.length > 0 ? `${message}：${detail}` : message)
  }
  if (typeof error === 'string' && error.length > 0) {
    return new Error(`${message}：${error}`)
  }
  return new Error(message)
}

/** 单个 IDBRequest → Promise（统一中文错误）。 */
function requestToPromise<T>(request: IDBRequest<T>, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => {
      resolve(request.result)
    }
    request.onerror = () => {
      reject(normalizeError(request.error, message))
    }
  })
}

// ============================================================================
// 连接单例
// ============================================================================

let dbPromise: Promise<IDBDatabase> | null = null
let settingsAdapterInstalled = false
let clientIdMirrored = false

/** v0 → v1 DDL（幂等：已存在的 store 不重复创建）。 */
function upgradeSchema(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains('profiles')) {
    const store = db.createObjectStore('profiles', { keyPath: 'id' })
    store.createIndex('updated_at', 'updatedAt')
  }
  if (!db.objectStoreNames.contains('planes')) {
    const store = db.createObjectStore('planes', { keyPath: 'id' })
    store.createIndex('by_profile_created', ['profileId', 'createdAt'])
    store.createIndex('by_sync_state', 'syncState')
  }
  if (!db.objectStoreNames.contains('asset_blobs')) {
    const store = db.createObjectStore('asset_blobs', { keyPath: 'key' })
    store.createIndex('by_plane', 'planeId')
  }
  if (!db.objectStoreNames.contains('drafts')) {
    const store = db.createObjectStore('drafts', { keyPath: 'profileId' })
    store.createIndex('updated_at', 'updatedAt')
  }
  if (!db.objectStoreNames.contains('outbox')) {
    const store = db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true })
    store.createIndex('by_created', 'createdAt')
    store.createIndex('by_plane', 'planeId')
    store.createIndex('by_state', 'state')
  }
  if (!db.objectStoreNames.contains('meta')) {
    db.createObjectStore('meta', { keyPath: 'key' })
  }
}

/**
 * 打开（或复用）单例连接；并发调用共享同一个 Promise。
 * 升级在 `onupgradeneeded` 内完成；`versionchange`（其它标签页升级）时主动关闭。
 */
export function openDb(): Promise<IDBDatabase> {
  if (dbPromise !== null) {
    return dbPromise
  }
  const promise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined' || indexedDB === null) {
      reject(new Error('当前浏览器不支持本地数据库（IndexedDB），离线功能不可用'))
      return
    }
    let request: IDBOpenDBRequest
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION)
    } catch (error) {
      reject(normalizeError(error, '本地数据库打开失败'))
      return
    }
    request.onupgradeneeded = () => {
      upgradeSchema(request.result)
    }
    request.onblocked = () => {
      console.warn('[db] 本地数据库升级被其它标签页阻塞，请关闭其它页面后重试')
    }
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => {
        db.close()
        dbPromise = null
        console.warn('[db] 本地数据库版本变化，连接已关闭（请刷新页面）')
      }
      installSettingsAdapterOnce()
      void mirrorClientIdOnce()
      resolve(db)
    }
    request.onerror = () => {
      reject(normalizeError(request.error, '本地数据库打开失败'))
    }
  })
  dbPromise = promise
  void promise.catch(() => {
    // 打开失败后允许下次重试（否则单例会永久缓存失败）
    if (dbPromise === promise) {
      dbPromise = null
    }
  })
  return promise
}

/** 关闭连接并清空单例（测试 / 版本升级前用）。 */
export function closeDb(): void {
  const current = dbPromise
  dbPromise = null
  if (current === null) {
    return
  }
  void current
    .then((db) => {
      try {
        db.close()
      } catch {
        // ignore：重复 close 不报错
      }
    })
    .catch(() => undefined)
}

/** 删除整个本地库（「清理本地缓存」用；调用前必须已确认 outbox 安全）。 */
export function deleteDb(): Promise<void> {
  closeDb()
  destroyObjectUrls()
  return new Promise<void>((resolve, reject) => {
    if (typeof indexedDB === 'undefined' || indexedDB === null) {
      reject(new Error('当前浏览器不支持本地数据库（IndexedDB）'))
      return
    }
    let request: IDBOpenDBRequest
    try {
      request = indexedDB.deleteDatabase(DB_NAME)
    } catch (error) {
      reject(normalizeError(error, '删除本地数据库失败'))
      return
    }
    request.onsuccess = () => resolve()
    request.onerror = () => reject(normalizeError(request.error, '删除本地数据库失败'))
    request.onblocked = () => reject(new Error('其它页面正在使用本地数据库，请关闭后重试'))
  })
}

// ============================================================================
// 事务执行器
// ============================================================================

/**
 * 单事务泛型执行器：回调内只能做同步 IDB 操作；返回 Promise 化结果。
 * 写事务只在 `tx.oncomplete` 之后 resolve（契约 §B.7 硬约束 ①）。
 */
export function withStore<T>(
  storeName: StoreName,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore, tx: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        let tx: IDBTransaction
        try {
          tx = db.transaction(storeName, mode)
        } catch (error) {
          reject(normalizeError(error, '本地数据库事务创建失败'))
          return
        }
        const store = tx.objectStore(storeName)
        let result: Promise<T> | T
        try {
          result = fn(store, tx)
        } catch (error) {
          try {
            tx.abort()
          } catch {
            // ignore：事务可能已自动结束
          }
          reject(normalizeError(error, '本地数据库操作失败'))
          return
        }
        let txError: unknown = null
        tx.oncomplete = () => {
          Promise.resolve(result).then(resolve, reject)
        }
        tx.onerror = () => {
          txError = tx.error
        }
        tx.onabort = () => {
          reject(txError ?? normalizeError(tx.error, '本地数据库事务被中止'))
        }
      }),
  )
}

// ============================================================================
// profiles
// ============================================================================

function bySortThenCreated(a: Profile, b: Profile): number {
  if (a.sort !== b.sort) {
    return a.sort - b.sort
  }
  return a.createdAt.localeCompare(b.createdAt)
}

export async function putProfileLocal(profile: Profile): Promise<void> {
  await withStore('profiles', 'readwrite', (store) => requestToPromise(store.put(profile), '保存档案失败'))
}

export async function getProfileLocal(id: string): Promise<Profile | undefined> {
  return withStore('profiles', 'readonly', (store) =>
    requestToPromise<Profile | undefined>(store.get(id) as IDBRequest<Profile | undefined>, '读取档案失败'),
  )
}

/** 列表（默认过滤软删），按 sort → createdAt 升序。 */
export async function listProfilesLocal(opts?: { includeDeleted?: boolean }): Promise<Profile[]> {
  const all = await withStore('profiles', 'readonly', (store) =>
    requestToPromise<Profile[]>(store.getAll() as IDBRequest<Profile[]>, '读取档案列表失败'),
  )
  const rows = opts?.includeDeleted === true ? all : all.filter((row) => row.deletedAt === null)
  return rows.sort(bySortThenCreated)
}

/** 硬删除本地档案行（清理缓存 / 档案级联删除用；业务软删由服务端负责）。 */
export async function deleteProfileLocal(id: string): Promise<void> {
  await withStore('profiles', 'readwrite', (store) => requestToPromise(store.delete(id), '删除本地档案失败'))
}

// ============================================================================
// planes
// ============================================================================

/**
 * 归一化 planes 记录（v2）：老版本 IndexedDB 里已存在的记录没有
 * `flightStyle` / `contrailColor`，读出来是 undefined 会破坏 UI 与 outbox 重放；
 * 这里在**读、写、局部合并**三处统一补齐默认值（'jet' / ''），老库打开零迁移成本。
 */
function normalizePlaneRecord(plane: LocalPlane): LocalPlane {
  return {
    ...plane,
    flightStyle: normalizeFlightStyle(plane.flightStyle),
    contrailColor: normalizeContrailColor(plane.contrailColor),
  }
}

export async function putPlane(plane: LocalPlane): Promise<void> {
  await withStore('planes', 'readwrite', (store) =>
    requestToPromise(store.put(normalizePlaneRecord(plane)), '保存飞机失败'),
  )
}

export async function getPlane(id: string): Promise<LocalPlane | undefined> {
  const row = await withStore('planes', 'readonly', (store) =>
    requestToPromise<LocalPlane | undefined>(store.get(id) as IDBRequest<LocalPlane | undefined>, '读取飞机失败'),
  )
  return row === undefined ? undefined : normalizePlaneRecord(row)
}

/** 局部更新（同一事务内读改写，避免 flush 与 UI 写入互相覆盖）；返回更新后的记录。 */
export function patchPlaneLocal(
  id: string,
  patch: Partial<Omit<LocalPlane, 'id'>>,
): Promise<LocalPlane | undefined> {
  return withStore(
    'planes',
    'readwrite',
    (store) =>
      new Promise<LocalPlane | undefined>((resolve, reject) => {
        const getReq = store.get(id)
        getReq.onsuccess = () => {
          const prev = getReq.result as LocalPlane | undefined
          if (prev === undefined) {
            resolve(undefined)
            return
          }
          // v2：merge 后再归一化，patch 里带 flightStyle/contrailColor 时原样生效
          const next: LocalPlane = normalizePlaneRecord({ ...prev, ...patch, id: prev.id })
          const putReq = store.put(next)
          putReq.onsuccess = () => resolve(next)
          putReq.onerror = () => reject(normalizeError(putReq.error, '更新飞机本地记录失败'))
        }
        getReq.onerror = () => reject(normalizeError(getReq.error, '读取飞机失败'))
      }),
  )
}

/** 某档案下的飞机（默认过滤软删），按 createdAt 升序。 */
export async function listPlanesByProfile(
  profileId: string,
  opts?: { includeDeleted?: boolean },
): Promise<LocalPlane[]> {
  const range = IDBKeyRange.bound([profileId, ''], [profileId, '\uffff'])
  const rows = await withStore('planes', 'readonly', (store) => {
    const index = store.index('by_profile_created')
    return requestToPromise<LocalPlane[]>(
      index.getAll(range) as IDBRequest<LocalPlane[]>,
      '读取档案下的飞机失败',
    )
  })
  const visible = opts?.includeDeleted === true ? rows : rows.filter((row) => row.deletedAt === null)
  return visible.map(normalizePlaneRecord).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export async function listPlanesBySyncState(state: PlaneSyncState): Promise<LocalPlane[]> {
  const rows = await withStore('planes', 'readonly', (store) => {
    const index = store.index('by_sync_state')
    return requestToPromise<LocalPlane[]>(
      index.getAll(state) as IDBRequest<LocalPlane[]>,
      '读取待同步飞机失败',
    )
  })
  return rows.map(normalizePlaneRecord)
}

export async function setPlaneSyncState(id: string, state: PlaneSyncState): Promise<void> {
  const updated = await patchPlaneLocal(id, { syncState: state })
  if (updated === undefined) {
    throw new Error(`设置同步状态失败：飞机 ${id} 不存在`)
  }
}

/** **硬删除**本地行：仅用于「清理本地缓存」与测试；业务删除一律软删（§B.8 / §E）。 */
export async function deletePlaneLocal(id: string): Promise<void> {
  revokeObjectUrlsByPlane(id)
  await withStore('planes', 'readwrite', (store) => requestToPromise(store.delete(id), '删除本地飞机失败'))
}

/** 机库计数（只统计 `deletedAt === null`；示例飞机计入总数，见 FR-30/FR-34）。 */
export async function countPlanesByProfile(profileId: string): Promise<number> {
  const rows = await listPlanesByProfile(profileId)
  return rows.length
}

// ============================================================================
// asset_blobs
// ============================================================================

export async function putAsset(record: AssetBlobRecord): Promise<void> {
  await withStore('asset_blobs', 'readwrite', (store) => requestToPromise(store.put(record), '保存素材失败'))
}

export async function getAsset(planeId: string, kind: AssetKind): Promise<AssetBlobRecord | undefined> {
  const key = assetKey(planeId, kind)
  return withStore('asset_blobs', 'readonly', (store) =>
    requestToPromise<AssetBlobRecord | undefined>(
      store.get(key) as IDBRequest<AssetBlobRecord | undefined>,
      '读取素材失败',
    ),
  )
}

export async function listAssetsByPlane(planeId: string): Promise<AssetBlobRecord[]> {
  return withStore('asset_blobs', 'readonly', (store) => {
    const index = store.index('by_plane')
    return requestToPromise<AssetBlobRecord[]>(
      index.getAll(planeId) as IDBRequest<AssetBlobRecord[]>,
      '读取飞机素材失败',
    )
  })
}

export async function deleteAsset(planeId: string, kind: AssetKind): Promise<void> {
  const key = assetKey(planeId, kind)
  revokeObjectUrl(key)
  await withStore('asset_blobs', 'readwrite', (store) => requestToPromise(store.delete(key), '删除素材失败'))
}

/** 删除某飞机的全部素材（档案级联删除 / 本地清理用）；返回删除条数。 */
export function deleteAssetsByPlane(planeId: string): Promise<number> {
  revokeObjectUrlsByPlane(planeId)
  return withStore(
    'asset_blobs',
    'readwrite',
    (store) =>
      new Promise<number>((resolve, reject) => {
        const index = store.index('by_plane')
        const req = index.getAllKeys(planeId)
        req.onsuccess = () => {
          const keys = req.result as IDBValidKey[]
          if (keys.length === 0) {
            resolve(0)
            return
          }
          let left = keys.length
          let failed: unknown = null
          for (const key of keys) {
            const del = store.delete(key)
            del.onsuccess = () => {
              left -= 1
              if (left === 0) {
                if (failed !== null) {
                  reject(normalizeError(failed, '删除飞机素材失败'))
                } else {
                  resolve(keys.length)
                }
              }
            }
            del.onerror = () => {
              if (failed === null) {
                failed = del.error
              }
              left -= 1
              if (left === 0) {
                reject(normalizeError(failed, '删除飞机素材失败'))
              }
            }
          }
        }
        req.onerror = () => reject(normalizeError(req.error, '读取飞机素材失败'))
      }),
  )
}

// ---- 对象 URL 缓存（<img>/<audio> 用） ----

const objectUrls = new Map<string, string>()

/** 供 <img>/<audio> 使用的对象 URL 缓存；同一 key 复用，destroyObjectUrls() 统一 revoke。 */
export async function getAssetObjectUrl(planeId: string, kind: AssetKind): Promise<string | null> {
  const key = assetKey(planeId, kind)
  const cached = objectUrls.get(key)
  if (cached !== undefined) {
    return cached
  }
  const record = await getAsset(planeId, kind)
  if (record === undefined) {
    return null
  }
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return null
  }
  const url = URL.createObjectURL(record.blob)
  objectUrls.set(key, url)
  return url
}

function revokeObjectUrl(key: string): void {
  const url = objectUrls.get(key)
  if (url === undefined) {
    return
  }
  objectUrls.delete(key)
  try {
    URL.revokeObjectURL(url)
  } catch {
    // ignore：已 revoke
  }
}

function revokeObjectUrlsByPlane(planeId: string): void {
  const prefix = `${planeId}:`
  for (const key of Array.from(objectUrls.keys())) {
    if (key.startsWith(prefix)) {
      revokeObjectUrl(key)
    }
  }
}

export function destroyObjectUrls(): void {
  for (const key of Array.from(objectUrls.keys())) {
    revokeObjectUrl(key)
  }
  objectUrls.clear()
}

// ============================================================================
// drafts
// ============================================================================

export async function putDraft(record: DraftRecord): Promise<void> {
  await withStore('drafts', 'readwrite', (store) => requestToPromise(store.put(record), '保存画室草稿失败'))
}

export async function getDraft(profileId: string): Promise<DraftRecord | undefined> {
  return withStore('drafts', 'readonly', (store) =>
    requestToPromise<DraftRecord | undefined>(
      store.get(profileId) as IDBRequest<DraftRecord | undefined>,
      '读取画室草稿失败',
    ),
  )
}

/** 列出全部草稿（多档案切换/清理用；契约外补充）。 */
export async function listDrafts(): Promise<DraftRecord[]> {
  return withStore('drafts', 'readonly', (store) =>
    requestToPromise<DraftRecord[]>(store.getAll() as IDBRequest<DraftRecord[]>, '读取画室草稿失败'),
  )
}

export async function deleteDraft(profileId: string): Promise<void> {
  await withStore('drafts', 'readwrite', (store) =>
    requestToPromise(store.delete(profileId), '删除画室草稿失败'),
  )
}

// ============================================================================
// outbox
// ============================================================================

/** 入队：写 outbox，返回自增 seq；调用方负责「先写业务表再入队」（SPEC FR-53）。 */
export async function enqueue(op: Omit<OutboxOp, 'seq'>): Promise<number> {
  const seq = await withStore('outbox', 'readwrite', (store) =>
    requestToPromise<IDBValidKey>(store.add(op), '写入同步队列失败'),
  )
  return typeof seq === 'number' ? seq : Number(seq)
}

/**
 * 取队列（默认全部），按 createdAt ASC → seq ASC。
 * `limit` 在过滤 + 排序之后才裁剪（契约：批量上限是「处理条数」，不是「读取条数」）。
 */
export async function listOutbox(opts?: { limit?: number; states?: OutboxState[] }): Promise<OutboxOp[]> {
  const all = await withStore('outbox', 'readonly', (store) => {
    const index = store.index('by_created')
    return requestToPromise<OutboxOp[]>(index.getAll() as IDBRequest<OutboxOp[]>, '读取同步队列失败')
  })
  const states = opts?.states
  let rows = states === undefined ? all : all.filter((op) => states.includes(op.state))
  rows = rows.sort((a, b) => {
    const byTime = a.createdAt.localeCompare(b.createdAt)
    if (byTime !== 0) {
      return byTime
    }
    return (a.seq ?? 0) - (b.seq ?? 0)
  })
  const limit = opts?.limit
  if (limit !== undefined && limit > 0) {
    rows = rows.slice(0, limit)
  }
  return rows
}

export async function listOutboxByPlane(planeId: string): Promise<OutboxOp[]> {
  return withStore('outbox', 'readonly', (store) => {
    const index = store.index('by_plane')
    return requestToPromise<OutboxOp[]>(
      index.getAll(planeId) as IDBRequest<OutboxOp[]>,
      '读取飞机的同步队列失败',
    )
  })
}

export async function getOutbox(seq: number): Promise<OutboxOp | undefined> {
  return withStore('outbox', 'readonly', (store) =>
    requestToPromise<OutboxOp | undefined>(
      store.get(seq) as IDBRequest<OutboxOp | undefined>,
      '读取同步队列项失败',
    ),
  )
}

export async function removeOutbox(seq: number): Promise<void> {
  await withStore('outbox', 'readwrite', (store) =>
    requestToPromise(store.delete(seq), '移除同步队列项失败'),
  )
}

function updateOutboxRecord(
  seq: number,
  mutate: (prev: OutboxOp | undefined) => OutboxOp | undefined,
): Promise<OutboxOp | undefined> {
  return withStore(
    'outbox',
    'readwrite',
    (store) =>
      new Promise<OutboxOp | undefined>((resolve, reject) => {
        const getReq = store.get(seq)
        getReq.onsuccess = () => {
          const prev = getReq.result as OutboxOp | undefined
          const next = mutate(prev)
          if (next === undefined) {
            resolve(undefined)
            return
          }
          const putReq = store.put(next)
          putReq.onsuccess = () => resolve(next)
          putReq.onerror = () => reject(normalizeError(putReq.error, '更新同步队列失败'))
        }
        getReq.onerror = () => reject(normalizeError(getReq.error, '读取同步队列项失败'))
      }),
  )
}

/** 标记状态（pending→inflight→done/failed）+ 失败信息 + 下次重试时间。 */
export async function markOutbox(
  seq: number,
  state: OutboxState,
  failure?: OutboxFailure | null,
  nextRetryAt?: string | null,
): Promise<void> {
  await updateOutboxRecord(seq, (prev) => {
    if (prev === undefined) {
      return undefined
    }
    const next: OutboxOp = { ...prev, state }
    if (failure !== undefined) {
      next.lastError = failure
    }
    if (nextRetryAt !== undefined) {
      next.nextRetryAt = nextRetryAt
    }
    return next
  })
}

/** 失败重试计数 +1 并写入退避时间（§B.8 退避表）；返回累计 attempts。 */
export async function bumpOutboxRetry(
  seq: number,
  failure: OutboxFailure,
  nextRetryAt: string,
): Promise<number> {
  let attempts = 0
  await updateOutboxRecord(seq, (prev) => {
    if (prev === undefined) {
      return undefined
    }
    attempts = prev.attempts + 1
    return { ...prev, attempts, state: 'pending', lastError: failure, nextRetryAt }
  })
  return attempts
}

/** 用户手动「重试」：attempts 重置 0、nextRetryAt=null、state=pending（§E.2）。 */
export async function resetOutbox(seq: number): Promise<void> {
  await updateOutboxRecord(seq, (prev) => {
    if (prev === undefined) {
      return undefined
    }
    return { ...prev, attempts: 0, state: 'pending', lastError: null, nextRetryAt: null }
  })
}

export async function countOutbox(states?: OutboxState[]): Promise<number> {
  const all = await withStore('outbox', 'readonly', (store) =>
    requestToPromise<OutboxOp[]>(store.getAll() as IDBRequest<OutboxOp[]>, '读取同步队列失败'),
  )
  if (states === undefined || states.length === 0) {
    return all.length
  }
  return all.filter((op) => states.includes(op.state)).length
}

/** 清理已 done 的日志（保留最近 200 条用于排障）；返回删除条数。 */
export async function pruneOutbox(): Promise<number> {
  const done = await listOutbox({ states: ['done'] })
  if (done.length <= OUTBOX_DONE_KEEP) {
    return 0
  }
  const extra = done.slice(0, done.length - OUTBOX_DONE_KEEP)
  for (const op of extra) {
    if (op.seq !== undefined) {
      await removeOutbox(op.seq)
    }
  }
  return extra.length
}

// ============================================================================
// meta
// ============================================================================

interface MetaRecord {
  key: string
  value: unknown
}

export async function getMeta<K extends MetaKey>(key: K): Promise<unknown> {
  const record = await withStore('meta', 'readonly', (store) =>
    requestToPromise<MetaRecord | undefined>(
      store.get(key) as IDBRequest<MetaRecord | undefined>,
      '读取本地设置失败',
    ),
  )
  return record?.value
}

export async function setMeta(key: MetaKey, value: unknown): Promise<void> {
  await withStore('meta', 'readwrite', (store) =>
    requestToPromise(store.put({ key, value }), '保存本地设置失败'),
  )
}

export async function deleteMeta(key: MetaKey): Promise<void> {
  await withStore('meta', 'readwrite', (store) => requestToPromise(store.delete(key), '删除本地设置失败'))
}

// ============================================================================
// 配额
// ============================================================================

export async function estimateStorage(): Promise<StorageEstimate> {
  const empty: StorageEstimate = { usage: 0, quota: 0, ratio: 0 }
  try {
    const manager = typeof navigator === 'undefined' ? undefined : navigator.storage
    if (manager === undefined || typeof manager.estimate !== 'function') {
      return empty
    }
    const estimate = await manager.estimate()
    const usage = estimate.usage ?? 0
    const quota = estimate.quota ?? 0
    return { usage, quota, ratio: quota > 0 ? usage / quota : 0 }
  } catch (error) {
    console.warn('[db] 读取存储配额失败', error)
    return empty
  }
}

/** 申请持久化存储（减少被浏览器回收的概率）；不支持时返回 false。 */
export async function requestPersist(): Promise<boolean> {
  try {
    const manager = typeof navigator === 'undefined' ? undefined : navigator.storage
    if (manager === undefined || typeof manager.persist !== 'function') {
      return false
    }
    return await manager.persist()
  } catch (error) {
    console.warn('[db] 申请持久化存储失败', error)
    return false
  }
}

// ============================================================================
// 与 settings.ts / id.ts 的适配（各注入一次）
// ============================================================================

/**
 * 把 settings 的 IDB 适配器注册进来（settings.ts 明确要求 T10 的 db.ts 注入）。
 * 映射：themeId→meta.theme、profileId→meta.last_profile、deviceRole→meta.device_role、muted→meta.muted。
 */
function installSettingsAdapterOnce(): void {
  if (settingsAdapterInstalled) {
    return
  }
  settingsAdapterInstalled = true
  registerSettingsDb({
    read: async (): Promise<Partial<AppSettings>> => {
      const [theme, lastProfile, deviceRole, muted] = await Promise.all([
        getMeta('theme'),
        getMeta('last_profile'),
        getMeta('device_role'),
        getMeta('muted'),
      ])
      const out: Partial<AppSettings> = {}
      if (typeof theme === 'string' && theme.length > 0) {
        out.themeId = theme as AppSettings['themeId']
      }
      if (typeof lastProfile === 'string' && lastProfile.length > 0) {
        out.profileId = lastProfile
      } else if (lastProfile === null) {
        out.profileId = null
      }
      if (typeof deviceRole === 'string' && deviceRole.length > 0) {
        out.deviceRole = deviceRole as AppSettings['deviceRole']
      }
      if (typeof muted === 'boolean') {
        out.muted = muted
      }
      return out
    },
    write: async (patch: Partial<AppSettings>): Promise<void> => {
      const jobs: Promise<void>[] = []
      if (patch.themeId !== undefined) {
        jobs.push(setMeta('theme', patch.themeId))
      }
      if (patch.profileId !== undefined) {
        jobs.push(setMeta('last_profile', patch.profileId))
      }
      if (patch.deviceRole !== undefined) {
        jobs.push(setMeta('device_role', patch.deviceRole))
      }
      if (patch.muted !== undefined) {
        jobs.push(setMeta('muted', patch.muted))
      }
      await Promise.all(jobs)
    },
  })
}

/** 把 id.ts 的 deviceClientId 镜像进 meta.device_client_id（id.ts 注释里的 T10 落点）。 */
async function mirrorClientIdOnce(): Promise<void> {
  if (clientIdMirrored) {
    return
  }
  clientIdMirrored = true
  try {
    const existing = await getMeta('device_client_id')
    const current = peekClientId()
    if (existing === undefined && current !== null && current.length > 0) {
      await setMeta('device_client_id', current)
    }
  } catch (error) {
    console.warn('[db] 镜像 device_client_id 失败（忽略）', error)
  }
}
