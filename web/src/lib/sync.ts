/**
 * 彩绘飞翔 / Sketch Flight · 离线同步引擎（T10）
 *
 * 依据：CONTRACT §B.8 / §D / §E.2-E.3、IMPL-ADDENDUM A3（camelCase）/ A8（不装 idb）。
 * 职责：消费 IndexedDB outbox，按 FIFO + 同飞机 rank 顺序逐条重放 REST；
 * 失败矩阵（网络/5xx 退避、4xx failed、429 继续、409 LWW 重试一次、410/404 视为完成）。
 * 本文件**不直接 fetch**：一律走 lib/api.ts；队列读写一律走 lib/db.ts。
 */
import { ApiError } from './api'
import * as api from './api'
import * as db from './db'
import type {
  AssetKind,
  FlushReason,
  LocalPlane,
  OutboxFailure,
  OutboxOp,
  OutboxOpKind,
  Plane,
  PlaneSyncState,
  SyncSnapshot,
  SyncState,
} from '../types'

// ============================================================================
// 常量（契约 §B.8 逐字数值）
// ============================================================================

/** 单轮最多处理 20 条。 */
export const FLUSH_BATCH_LIMIT = 20
/** 触发点防抖 1s（FR-54）。 */
export const FLUSH_DEBOUNCE_MS = 1000
/** 指数退避基数 1s。 */
export const BACKOFF_BASE_MS = 1000
/** 退避封顶 30s（契约 §B.8；任务书口述 60s 与契约冲突时以契约为准）。 */
export const BACKOFF_MAX_MS = 30_000
/** ±20% 抖动，避免多设备同拍。 */
export const BACKOFF_JITTER = 0.2
/** 周期兜底触发（第 6 触发点「每 60s」）。 */
export const PERIODIC_FLUSH_MS = 60_000
/** `GET /api/health` 探活超时（任务书要求 2s）。 */
export const HEALTH_PROBE_TIMEOUT_MS = 2000
/** 探活成功结果缓存，避免防抖/手动连续触发时重复探活；失败结果不缓存。 */
export const HEALTH_PROBE_CACHE_MS = 10_000
/** 取「待同步项」的上限（排序前先取够，避免 limit 破坏 rank 顺序）。 */
const OUTBOX_SCAN_LIMIT = 200

// ============================================================================
// 依赖注入（单测用）
// ============================================================================

export interface SyncDeps {
  /** 注入时钟（毫秒） */
  now?: () => number
  /** 默认 () => navigator.onLine */
  isOnline?: () => boolean
  /** 默认 window.setTimeout */
  setTimer?: (fn: () => void, ms: number) => number
  /** 默认 window.clearTimeout */
  clearTimer?: (id: number) => void
}

export interface FlushResult {
  /** 是否「完整跑完一轮且无网络失败」 */
  ok: boolean
  /** 本轮处理条数 */
  processed: number
  succeeded: number
  /** 本轮新标记 failed 的条数 */
  failed: number
  /** 结束后仍未完成的条数（= 待同步 N） */
  remaining: number
  last_error: OutboxFailure | null
}

type FailureOutcome = 'success' | 'handled' | 'failed' | 'continue' | 'break'

// ============================================================================
// 纯函数工具（可单测）
// ============================================================================

/** ISO8601 固定宽度字符串比较（契约 §D.4 用字符串比较）。 */
export function compareIsoTime(a: string, b: string): number {
  if (a === b) {
    return 0
  }
  return a < b ? -1 : 1
}

/** outbox 同飞机内的执行 rank（§D.2 表：upsert < put_asset < patch/post_event < delete/restore）。 */
const OP_RANK: Record<OutboxOpKind, number> = {
  upsert_plane: 0,
  put_asset: 1,
  patch_plane: 2,
  post_event: 2.5,
  delete_plane: 3,
  restore_plane: 3,
}

/**
 * 稳定排序（§D.2）：先按 plane 分组；组内按 rank → createdAt → seq；
 * 组间按组内最小 createdAt → 最小 seq。返回扁平数组。
 */
export function orderOutboxOps(ops: readonly OutboxOp[]): OutboxOp[] {
  const groups = new Map<string, OutboxOp[]>()
  for (const op of ops) {
    // planeId 为 null 的事件（如 theme_change）互不依赖：各自独立成组
    const groupKey = op.planeId ?? `__event__:${op.opId}`
    const list = groups.get(groupKey)
    if (list === undefined) {
      groups.set(groupKey, [op])
    } else {
      list.push(op)
    }
  }
  const ordered = Array.from(groups.values()).map((list) => {
    const sorted = [...list].sort((a, b) => {
      const rankDiff = (OP_RANK[a.kind] ?? 9) - (OP_RANK[b.kind] ?? 9)
      if (rankDiff !== 0) {
        return rankDiff
      }
      const timeDiff = compareIsoTime(a.createdAt, b.createdAt)
      if (timeDiff !== 0) {
        return timeDiff
      }
      return (a.seq ?? 0) - (b.seq ?? 0)
    })
    const head = sorted[0]
    return { sorted, minCreated: head.createdAt, minSeq: head.seq ?? 0 }
  })
  ordered.sort((a, b) => {
    const timeDiff = compareIsoTime(a.minCreated, b.minCreated)
    if (timeDiff !== 0) {
      return timeDiff
    }
    return a.minSeq - b.minSeq
  })
  return ordered.flatMap((group) => group.sorted)
}

/**
 * LWW 胜负判定（§D.4）：墓碑优先 → updatedAt → version → 服务端胜。
 *
 * 墓碑优先按 §B.8 `onStaleVersion` 的字面规则落地：
 * 一侧有 `deletedAt`、另一侧没有时，有墓碑的一侧胜（等于与 `''` 比较）；
 * 两侧都有墓碑时 `deletedAt` 更晚者胜。
 * 返回 'local' 表示本地更新较新（应带服务端 version 重试 patch）。
 */
export function pickLwwWinner(local: LocalPlane, server: Plane): 'local' | 'server' {
  const localDeleted = local.deletedAt
  const serverDeleted = server.deletedAt
  if (localDeleted !== null || serverDeleted !== null) {
    if (localDeleted !== null && serverDeleted !== null) {
      return compareIsoTime(serverDeleted, localDeleted) >= 0 ? 'server' : 'local'
    }
    return serverDeleted !== null ? 'server' : 'local'
  }
  const byUpdated = compareIsoTime(server.updatedAt, local.updatedAt)
  if (byUpdated !== 0) {
    return byUpdated > 0 ? 'server' : 'local'
  }
  if (server.version !== local.version) {
    return server.version > local.version ? 'server' : 'local'
  }
  return 'server'
}

/**
 * 整行 LWW 合并（§D.4；不做字段级 merge）。
 * 服务端胜时保留本地专有字段（rotation / flipH / muted / isSample），避免校准结果丢失。
 * v2：`flightStyle` / `contrailColor` 随整行走 LWW；缺省值由 api.ts 归一（老服务端 → 'jet'/''），
 * 这里再显式归一一次，防止旧 IndexedDB 记录里的 undefined 漏进合并结果。
 */
export function mergePlane(local: LocalPlane, server: Plane): LocalPlane {
  if (pickLwwWinner(local, server) === 'local') {
    return {
      ...local,
      flightStyle: api.normalizeFlightStyle(local.flightStyle),
      contrailColor: api.normalizeContrailColor(local.contrailColor),
    }
  }
  return {
    ...server,
    // v2：两字段属于服务端字段，服务端胜时以服务端为准（老服务端缺字段时 api 已补默认值）
    flightStyle: api.normalizeFlightStyle(server.flightStyle),
    contrailColor: api.normalizeContrailColor(server.contrailColor),
    isSample: local.isSample,
    rotation: local.rotation,
    flipH: local.flipH,
    muted: local.muted,
    spriteUrl: server.spriteUrl ?? local.spriteUrl,
    audioUrl: server.audioUrl ?? local.audioUrl,
    syncState: server.deletedAt !== null ? 'deleted' : 'synced',
  }
}

/** ApiError → OutboxFailure（网络错误 status 为 null）。 */
export function failureOfError(error: ApiError): OutboxFailure {
  return {
    code: error.code,
    message: error.message,
    status: error.status > 0 ? error.status : null,
  }
}

function clientFailure(
  code: 'CLIENT_NETWORK' | 'CLIENT_OFFLINE' | 'CLIENT_TIMEOUT' | 'CLIENT_ABORTED',
  message: string,
): OutboxFailure {
  return { code, message, status: null }
}

function asApiError(error: unknown): ApiError {
  if (error instanceof ApiError) {
    return error
  }
  return new ApiError({
    code: 'CLIENT_NETWORK',
    status: 0,
    message: error instanceof Error ? error.message : String(error),
  })
}

function invalidOpError(message: string): ApiError {
  return new ApiError({ code: 'INVALID_REQUEST', status: 400, message })
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function nowIso(ms: number): string {
  return new Date(ms).toISOString()
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true
}

function defaultIsOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false
}

function defaultSetTimer(fn: () => void, ms: number): number {
  if (typeof window !== 'undefined') {
    return window.setTimeout(fn, ms)
  }
  return (globalThis as unknown as { setTimeout: (f: () => void, m: number) => number }).setTimeout(fn, ms)
}

function defaultClearTimer(id: number): void {
  if (typeof window !== 'undefined') {
    window.clearTimeout(id)
    return
  }
  (globalThis as unknown as { clearTimeout: (id: number) => void }).clearTimeout(id)
}

function sameFailure(a: OutboxFailure | null, b: OutboxFailure | null): boolean {
  if (a === b) {
    return true
  }
  if (a === null || b === null) {
    return false
  }
  return a.code === b.code && a.message === b.message && a.status === b.status
}

/** 上传时的文件名（服务端只接受 .png/.mp4/.m4a/.webm，见 IMPL-ADDENDUM A5）。 */
function assetFilename(kind: AssetKind, mime: string): string {
  const sub = mime.split('/')[1]?.split(';')[0]?.trim().toLowerCase() ?? ''
  if (kind === 'audio') {
    if (sub.includes('webm')) {
      return 'audio.webm'
    }
    return 'audio.m4a'
  }
  return `${kind}.png`
}

// ============================================================================
// SyncEngine
// ============================================================================

type InternalDeps = Required<SyncDeps>

/**
 * 同步引擎。使用方式：
 *   const sync = new SyncEngine();
 *   sync.start();                       // 绑定六触发点 + 启动首轮
 *   sync.subscribe(snapshot => ...)     // React 侧 useSyncExternalStore
 */
export class SyncEngine {
  private readonly deps: InternalDeps
  private readonly listeners = new Set<(snapshot: SyncSnapshot) => void>()

  private snapshot: SyncSnapshot = {
    state: 'synced',
    pending: 0,
    failed: 0,
    lastSyncAt: null,
    lastError: null,
    nextRetryAt: null,
  }

  private started = false
  private syncing = false
  private inflight: Promise<FlushResult> | null = null
  private debounceTimer: number | null = null
  private periodicTimer: number | null = null
  private retryTimer: number | null = null
  private pendingReason: FlushReason = 'manual'
  private lastProbeOkAt = 0
  private inflightRecovered = false

  constructor(deps: SyncDeps = {}) {
    this.deps = {
      now: deps.now ?? (() => Date.now()),
      isOnline: deps.isOnline ?? defaultIsOnline,
      setTimer: deps.setTimer ?? defaultSetTimer,
      clearTimer: deps.clearTimer ?? defaultClearTimer,
    }
  }

  // ---- 生命周期 ---------------------------------------------------------

  /** 绑定 online / visibilitychange / focus 监听、注册启动 flush、启动定时器。幂等。 */
  start(): void {
    if (this.started) {
      return
    }
    this.started = true
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.onOnline)
      window.addEventListener('focus', this.onFocus)
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibility)
    }
    void this.refreshCounts()
    // 触发点 3：应用启动
    this.scheduleFlushInternal('startup')
    // 触发点 6：周期兜底（60s）
    this.armPeriodicTimer()
  }

  /** 解绑全部监听并清理定时器；不清空 outbox。 */
  stop(): void {
    if (!this.started) {
      return
    }
    this.started = false
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onOnline)
      window.removeEventListener('focus', this.onFocus)
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibility)
    }
    this.clearDebounceTimer()
    this.clearRetryTimer()
    if (this.periodicTimer !== null) {
      this.deps.clearTimer(this.periodicTimer)
      this.periodicTimer = null
    }
  }

  private readonly onOnline = (): void => {
    // 触发点 1：网络恢复（页面隐藏时也允许，因为这是「可能恢复」的最强信号）
    this.scheduleFlushInternal('online')
  }

  private readonly onFocus = (): void => {
    // 触发点 5：窗口聚焦（与 visibility 由 1s 防抖合并）
    this.scheduleFlushInternal('visibility')
  }

  private readonly onVisibility = (): void => {
    // 触发点 2：回前台；隐藏时不做任何重试
    if (!isDocumentHidden()) {
      this.scheduleFlushInternal('visibility')
    }
  }

  // ---- 对外 API --------------------------------------------------------

  /** 立即执行一轮 flush（单飞：若已在 syncing，复用当前进行中的 Promise）。 */
  flush(reason: FlushReason): Promise<FlushResult> {
    if (this.inflight !== null) {
      return this.inflight
    }
    if (reason === 'timer' && isDocumentHidden()) {
      // 页面隐藏时不重试（§B.8 硬约束）
      return Promise.resolve({
        ok: true,
        processed: 0,
        succeeded: 0,
        failed: 0,
        remaining: this.snapshot.pending,
        last_error: this.snapshot.lastError,
      })
    }
    let run: Promise<FlushResult>
    run = this.runFlush(reason).finally(() => {
      if (this.inflight === run) {
        this.inflight = null
      }
    })
    this.inflight = run
    return run
  }

  /** 订阅快照变化；返回取消函数。仅在字段真变化时触发（浅比较）。 */
  subscribe(fn: (snapshot: SyncSnapshot) => void): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  /** 同步读取当前状态（不触发 IO）。 */
  getState(): SyncSnapshot {
    return this.snapshot
  }

  get isSyncing(): boolean {
    return this.syncing
  }

  /** 业务层在「本地写完成」后调用：触发 1s 防抖 flush（SPEC FR-53 第 4 步）。 */
  scheduleFlush(): void {
    this.scheduleFlushInternal('manual')
  }

  /** 重新排队某个失败项（机库「重试」按钮）。 */
  async retryOp(seq: number): Promise<void> {
    await db.resetOutbox(seq)
    await this.refreshCounts()
    await this.flush('manual')
  }

  /** 重新排队全部 failed 项。 */
  async retryAllFailed(): Promise<void> {
    const failed = await db.listOutbox({ states: ['failed'] })
    for (const op of failed) {
      if (op.seq !== undefined) {
        await db.resetOutbox(op.seq)
      }
    }
    await this.refreshCounts()
    if (failed.length > 0) {
      await this.flush('manual')
    }
  }

  // ---- 定时器 ----------------------------------------------------------

  private scheduleFlushInternal(reason: FlushReason): void {
    this.pendingReason = reason
    this.clearDebounceTimer()
    this.debounceTimer = this.deps.setTimer(() => {
      this.debounceTimer = null
      void this.flush(this.pendingReason)
    }, FLUSH_DEBOUNCE_MS)
    void this.refreshCounts()
  }

  private clearDebounceTimer(): void {
    if (this.debounceTimer !== null) {
      this.deps.clearTimer(this.debounceTimer)
      this.debounceTimer = null
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      this.deps.clearTimer(this.retryTimer)
      this.retryTimer = null
    }
  }

  private armPeriodicTimer(): void {
    if (!this.started) {
      return
    }
    if (this.periodicTimer !== null) {
      this.deps.clearTimer(this.periodicTimer)
      this.periodicTimer = null
    }
    this.periodicTimer = this.deps.setTimer(() => {
      this.periodicTimer = null
      if (!this.started) {
        return
      }
      if (!isDocumentHidden()) {
        void this.flush('timer')
      }
      this.armPeriodicTimer()
    }, PERIODIC_FLUSH_MS)
  }

  private armRetryTimer(): void {
    this.clearRetryTimer()
    if (!this.started) {
      return
    }
    const nextRetryAt = this.snapshot.nextRetryAt
    if (nextRetryAt === null) {
      return
    }
    const dueAt = Date.parse(nextRetryAt)
    if (Number.isNaN(dueAt)) {
      return
    }
    const delay = Math.max(0, dueAt - this.deps.now()) + 50
    this.retryTimer = this.deps.setTimer(() => {
      this.retryTimer = null
      if (!isDocumentHidden()) {
        void this.flush('timer')
      }
    }, delay)
  }

  // ---- 快照 ------------------------------------------------------------

  private commitSnapshot(next: SyncSnapshot): void {
    const prev = this.snapshot
    if (
      prev.state === next.state &&
      prev.pending === next.pending &&
      prev.failed === next.failed &&
      prev.lastSyncAt === next.lastSyncAt &&
      prev.nextRetryAt === next.nextRetryAt &&
      sameFailure(prev.lastError, next.lastError)
    ) {
      return
    }
    this.snapshot = next
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(next)
      } catch (error) {
        console.warn('[sync] 订阅回调抛错（已隔离）', error)
      }
    }
  }

  /** 从 outbox 重算 pending / failed / nextRetryAt（不改变 state）。 */
  private async refreshCounts(): Promise<void> {
    try {
      const open = await db.listOutbox({ states: ['pending', 'inflight', 'failed'] })
      const failed = open.filter((op) => op.state === 'failed').length
      const retryTimes = open
        .map((op) => op.nextRetryAt)
        .filter((value): value is string => typeof value === 'string' && value.length > 0)
        .map((value) => Date.parse(value))
        .filter((value) => !Number.isNaN(value))
      const nextRetryAt =
        retryTimes.length > 0 ? nowIso(Math.min(...retryTimes)) : null
      this.commitSnapshot({ ...this.snapshot, pending: open.length, failed, nextRetryAt })
    } catch (error) {
      console.warn('[sync] 读取队列计数失败（忽略）', error)
    }
  }

  // ---- flush 主循环 ----------------------------------------------------

  /**
   * 崩溃恢复（只做一次）：应用被杀时可能有 op 停留在 `inflight`，
   * 重置为 pending 否则永远不会被再次取到（§E.2 只有 inflight → done/failed/pending 三种出边）。
   */
  private async recoverInflightOnce(): Promise<void> {
    if (this.inflightRecovered) {
      return
    }
    this.inflightRecovered = true
    try {
      const stuck = await db.listOutbox({ states: ['inflight'] })
      for (const op of stuck) {
        if (op.seq !== undefined) {
          await db.markOutbox(op.seq, 'pending')
        }
      }
      if (stuck.length > 0) {
        console.info(`[sync] 恢复 ${stuck.length} 条中断的同步项（inflight → pending）`)
      }
    } catch (error) {
      this.inflightRecovered = false
      console.warn('[sync] 恢复 inflight 项失败（下轮重试）', error)
    }
  }

  private async runFlush(_reason: FlushReason): Promise<FlushResult> {
    // 0) 崩溃恢复：上次进程被杀留下的 inflight 项重置为 pending（否则永远取不到）
    await this.recoverInflightOnce()

    // 1) navigator.onLine 只作否定信号：false 直接判离线，不做无谓探活
    if (!this.deps.isOnline()) {
      await this.refreshCounts()
      this.commitSnapshot({ ...this.snapshot, state: 'offline' })
      return this.buildResult(false, 0, 0, 0, this.snapshot.lastError)
    }

    // 2) 取本轮待处理项（空队列 → synced，不探活、不发请求）
    let due: OutboxOp[]
    try {
      due = await this.pickDueOps()
    } catch (error) {
      const failure = clientFailure('CLIENT_NETWORK', messageOf(error))
      await this.refreshCounts()
      this.commitSnapshot({ ...this.snapshot, state: 'error', lastError: failure })
      return this.buildResult(false, 0, 0, 0, failure)
    }
    if (due.length === 0) {
      await this.refreshCounts()
      this.clearRetryTimer()
      this.commitSnapshot({ ...this.snapshot, state: 'synced', lastSyncAt: nowIso(this.deps.now()) })
      return this.buildResult(true, 0, 0, 0, null)
    }

    // 3) 探活（GET /api/health，2s 超时）：确认可达才进入重放
    const reachable = await this.probeReachable()
    if (!reachable) {
      const failure = clientFailure('CLIENT_OFFLINE', '设备离线或服务不可达')
      await this.refreshCounts()
      this.commitSnapshot({ ...this.snapshot, state: 'offline', lastError: failure })
      return this.buildResult(false, 0, 0, 0, failure)
    }

    // 4) 主循环
    this.syncing = true
    this.commitSnapshot({ ...this.snapshot, state: 'syncing' })
    let processed = 0
    let succeeded = 0
    let failed = 0
    let lastError: OutboxFailure | null = null
    let retryableFailure = false
    try {
      for (const op of due) {
        if (op.seq === undefined) {
          continue
        }
        const seq = op.seq
        await db.markOutbox(seq, 'inflight')
        processed += 1
        try {
          await this.applyOp(op)
          await db.removeOutbox(seq)
          await this.touchPlaneSynced(op.planeId)
          succeeded += 1
        } catch (raw) {
          const error = asApiError(raw)
          const outcome: FailureOutcome = await this.handleFailure(op, error)
          if (outcome === 'success') {
            succeeded += 1
          } else if (outcome === 'failed') {
            failed += 1
            lastError = failureOfError(error)
          } else if (outcome === 'handled') {
            lastError = failureOfError(error)
          } else if (outcome === 'continue') {
            retryableFailure = true
            lastError = failureOfError(error)
          } else {
            retryableFailure = true
            lastError = failureOfError(error)
            break
          }
        }
      }
    } finally {
      this.syncing = false
    }

    // 5) 收尾：重算计数与状态（§B.8 精确定义）
    await this.refreshCounts()
    const remaining = this.snapshot.pending
    let state: SyncState
    if (remaining === 0) {
      state = 'synced'
    } else if (!this.deps.isOnline()) {
      state = 'offline'
    } else {
      state = 'error'
    }
    const lastSyncAt = state === 'synced' ? nowIso(this.deps.now()) : this.snapshot.lastSyncAt
    this.commitSnapshot({
      ...this.snapshot,
      state,
      lastSyncAt,
      lastError: state === 'synced' ? null : (lastError ?? this.snapshot.lastError),
    })
    this.armRetryTimer()
    return {
      ok: !retryableFailure,
      processed,
      succeeded,
      failed,
      remaining,
      last_error: lastError,
    }
  }

  private buildResult(
    ok: boolean,
    processed: number,
    succeeded: number,
    failed: number,
    lastError: OutboxFailure | null,
  ): FlushResult {
    return {
      ok,
      processed,
      succeeded,
      failed,
      remaining: this.snapshot.pending,
      last_error: lastError,
    }
  }

  // ---- 取队列 / 探活 ---------------------------------------------------

  /** 取 pending + 到期的 failed，按 §D.2 排序后裁到 20 条。 */
  private async pickDueOps(): Promise<OutboxOp[]> {
    const nowMs = this.deps.now()
    const ops = await db.listOutbox({ states: ['pending', 'failed'], limit: OUTBOX_SCAN_LIMIT })
    const due = ops.filter((op) => {
      if (op.nextRetryAt === null || op.nextRetryAt.length === 0) {
        // 永久失败（nextRetryAt=null）不自动重试，只能由用户「重试」置回 pending（§E.2）
        return op.state === 'pending'
      }
      const at = Date.parse(op.nextRetryAt)
      return Number.isNaN(at) || at <= nowMs
    })
    return orderOutboxOps(due).slice(0, FLUSH_BATCH_LIMIT)
  }

  private async probeReachable(): Promise<boolean> {
    if (!this.deps.isOnline()) {
      return false
    }
    const nowMs = this.deps.now()
    if (this.lastProbeOkAt > 0 && nowMs - this.lastProbeOkAt < HEALTH_PROBE_CACHE_MS) {
      return true
    }
    const ok = await this.probeHealthOnce()
    if (ok) {
      this.lastProbeOkAt = nowMs
    }
    return ok
  }

  private probeHealthOnce(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false
      let timer: number | null = null
      const finish = (value: boolean): void => {
        if (settled) {
          return
        }
        settled = true
        if (timer !== null) {
          this.deps.clearTimer(timer)
          timer = null
        }
        resolve(value)
      }
      timer = this.deps.setTimer(() => finish(false), HEALTH_PROBE_TIMEOUT_MS)
      api
        .health()
        .then(() => finish(true))
        .catch((raw: unknown) => {
          // 只要服务端有 HTTP 响应（哪怕 4xx/5xx）就说明网络可达；纯网络/超时错误才判离线
          const status = raw instanceof ApiError ? raw.status : 0
          finish(status > 0)
        })
    })
  }

  // ---- 单条重放（§B.8 apply 分派表） -----------------------------------

  private async applyOp(op: OutboxOp): Promise<void> {
    switch (op.kind) {
      case 'upsert_plane':
        await this.applyUpsertPlane(op)
        return
      case 'put_asset':
        await this.applyPutAsset(op)
        return
      case 'patch_plane':
        await this.applyPatchPlane(op)
        return
      case 'delete_plane':
        await this.applyDeletePlane(op)
        return
      case 'restore_plane':
        await this.applyRestorePlane(op)
        return
      case 'post_event':
        await this.applyPostEvent(op)
        return
      default:
        throw invalidOpError(`未知的同步操作类型：${String(op.kind)}`)
    }
  }

  private async applyUpsertPlane(op: OutboxOp): Promise<void> {
    if (op.payload.kind !== 'upsert_plane') {
      throw invalidOpError('outbox 记录与操作类型不一致（upsert_plane）')
    }
    const plane = op.payload.plane
    const result = await api.createPlane({
      id: plane.id,
      clientId: plane.clientId,
      profileId: plane.profileId,
      name: plane.name,
      trailColor: plane.trailColor,
      soundKind: plane.soundKind,
      // v2：离线队列里快照下来的两字段必须原样补发（断网发射 → 联网补同步不丢）
      flightStyle: plane.flightStyle,
      contrailColor: plane.contrailColor,
      isActive: plane.isActive,
      createdAt: plane.createdAt,
      updatedAt: plane.updatedAt,
    })
    // created:false = 幂等命中，同样视为成功
    await db.patchPlaneLocal(plane.id, { version: result.plane.version })
  }

  private async applyPutAsset(op: OutboxOp): Promise<void> {
    if (op.planeId === null || op.payload.kind !== 'put_asset') {
      throw invalidOpError('outbox 记录与操作类型不一致（put_asset）')
    }
    const asset = await db.getAsset(op.planeId, op.payload.assetKind)
    if (asset === undefined) {
      // 素材已被本地清理：没有可上传的内容，视为成功跳过
      return
    }
    // reused:true = 同 sha256 同 kind 复用，同样视为成功
    await api.uploadAsset(op.planeId, op.payload.assetKind, asset.blob, {
      filename: assetFilename(op.payload.assetKind, asset.mime),
    })
  }

  private async applyPatchPlane(op: OutboxOp): Promise<void> {
    if (op.planeId === null || op.payload.kind !== 'patch_plane') {
      throw invalidOpError('outbox 记录与操作类型不一致（patch_plane）')
    }
    const local = await db.getPlane(op.planeId)
    const version = op.baseVersion ?? local?.version ?? 1
    // 坑位说明：op.payload.patch 是 PlanePatch，v2 的 flightStyle/contrailColor 已随
    // outbox 快照保存，api.patchPlane 负责 wire 编码（含空串「清空」语义），此处无需再挑字段。
    const remote = await api.patchPlane(op.planeId, op.payload.patch, version)
    await db.patchPlaneLocal(op.planeId, { version: remote.version, syncState: 'synced' })
  }

  private async applyDeletePlane(op: OutboxOp): Promise<void> {
    if (op.planeId === null) {
      throw invalidOpError('outbox 记录与操作类型不一致（delete_plane）')
    }
    // 204 / 已删也 204（B-06 / B-14 幂等）
    await api.deletePlane(op.planeId)
  }

  private async applyRestorePlane(op: OutboxOp): Promise<void> {
    if (op.planeId === null) {
      throw invalidOpError('outbox 记录与操作类型不一致（restore_plane）')
    }
    const remote = await api.restorePlane(op.planeId)
    await db.patchPlaneLocal(op.planeId, {
      deletedAt: null,
      version: remote.version,
      syncState: 'synced',
    })
  }

  private async applyPostEvent(op: OutboxOp): Promise<void> {
    if (op.payload.kind !== 'post_event') {
      throw invalidOpError('outbox 记录与操作类型不一致（post_event）')
    }
    // {accepted:true} / {duplicate:true} 都视为成功（event_id UNIQUE 幂等）
    await api.postEvent(op.payload.event)
  }

  // ---- 失败矩阵（§D.3 / §B.8） -----------------------------------------

  private async handleFailure(op: OutboxOp, error: ApiError): Promise<FailureOutcome> {
    const seq = op.seq
    if (seq === undefined) {
      return 'handled'
    }
    const failure = failureOfError(error)

    // 409 STALE_VERSION → refetch + LWW + 内部重试一次
    if (error.status === 409 && error.code === 'STALE_VERSION') {
      return this.resolveStaleVersion(op, error)
    }

    // 410 PLANE_DELETED（仅 patch / asset，§D.3）→ 本地置 deleted，删除该 op 与同 plane 后续 op
    if (
      (error.status === 410 || error.code === 'PLANE_DELETED') &&
      (op.kind === 'patch_plane' || op.kind === 'put_asset')
    ) {
      await this.markPlaneDeletedLocally(op.planeId)
      await this.removeOpsForPlane(op.planeId)
      return 'handled'
    }

    // 404 PLANE_NOT_FOUND（delete / post_event）→ 视为成功（目标已不存在）
    if (
      (error.status === 404 || error.code === 'PLANE_NOT_FOUND') &&
      (op.kind === 'delete_plane' || op.kind === 'post_event')
    ) {
      await db.removeOutbox(seq)
      return 'success'
    }

    // 429 RATE_LIMITED → 可重试但不阻塞队列（continue，避免一条 429 卡死整队）
    if (error.code === 'RATE_LIMITED' || error.status === 429) {
      const delay = error.retryAfterMs ?? this.backoffFor(op.attempts + 1)
      await db.bumpOutboxRetry(seq, failure, nowIso(this.deps.now() + delay))
      return 'continue'
    }

    // 网络 / 5xx / SERVICE_BUSY → 退避后退出本轮（break）
    if (error.retryable) {
      const delay = this.backoffFor(op.attempts + 1)
      await db.bumpOutboxRetry(seq, failure, nowIso(this.deps.now() + delay))
      return 'break'
    }

    // 永久失败（4xx）：标 failed 并保留日志；403 额外回滚本地变更（B-10）
    await db.markOutbox(seq, 'failed', failure, null)
    if (error.code === 'ROLE_FORBIDDEN') {
      await this.rollbackLocal(op)
    }
    return 'failed'
  }

  /**
   * 409 冲突处理（§B.8 onStaleVersion）：
   * refetch 最新 → LWW / 墓碑优先 → 本地更新时用服务端 version 重试一次，仍 409 → failed。
   */
  private async resolveStaleVersion(op: OutboxOp, error: ApiError): Promise<FailureOutcome> {
    const seq = op.seq
    if (seq === undefined) {
      return 'handled'
    }
    if (op.planeId === null) {
      await db.markOutbox(seq, 'failed', failureOfError(error), null)
      return 'failed'
    }
    const local = await db.getPlane(op.planeId)
    if (local === undefined) {
      await db.removeOutbox(seq)
      return 'success'
    }

    let serverPlane: Plane
    try {
      const result = await api.getPlane(op.planeId, { includeDeleted: true })
      serverPlane = result.plane
    } catch (raw) {
      const fetchError = asApiError(raw)
      if (fetchError.status === 404 || fetchError.code === 'PLANE_NOT_FOUND') {
        // 服务端已不存在：本地置墓碑并清掉该 plane 的日志
        await this.markPlaneDeletedLocally(op.planeId)
        await db.removeOutbox(seq)
        return 'handled'
      }
      if (fetchError.retryable) {
        const delay = this.backoffFor(op.attempts + 1)
        await db.bumpOutboxRetry(seq, failureOfError(fetchError), nowIso(this.deps.now() + delay))
        return 'break'
      }
      await db.markOutbox(seq, 'failed', failureOfError(fetchError), null)
      await this.rollbackLocal(op)
      return 'failed'
    }

    if (pickLwwWinner(local, serverPlane) === 'server') {
      // 服务端胜（含服务端墓碑更新）：本地采用服务端，丢弃本地 patch
      const merged = mergePlane(local, serverPlane)
      await db.putPlane(merged)
      await db.removeOutbox(seq)
      await this.touchPlaneSynced(op.planeId)
      return 'success'
    }

    // 本地更新较新：用服务端 version 重试一次（op.attempts 复用为 409 重试计数）
    if (op.attempts >= 1) {
      await db.markOutbox(seq, 'failed', failureOfError(error), null)
      return 'failed'
    }
    await db.bumpOutboxRetry(seq, failureOfError(error), nowIso(this.deps.now()))
    try {
      await this.applyPatchWithVersion(op, serverPlane.version)
      await db.removeOutbox(seq)
      await this.touchPlaneSynced(op.planeId)
      return 'success'
    } catch (raw) {
      await db.markOutbox(seq, 'failed', failureOfError(asApiError(raw)), null)
      return 'failed'
    }
  }

  /** 409 重试：用服务端最新 version 再 PATCH 一次。 */
  private async applyPatchWithVersion(op: OutboxOp, version: number): Promise<void> {
    if (op.planeId === null || op.payload.kind !== 'patch_plane') {
      throw invalidOpError('409 重试仅支持 patch_plane')
    }
    const remote = await api.patchPlane(op.planeId, op.payload.patch, version)
    await db.patchPlaneLocal(op.planeId, { version: remote.version, syncState: 'synced' })
  }

  // ---- 本地补偿 --------------------------------------------------------

  /** 该飞机没有剩余未完成 op 时，把 sync_state 收敛为 synced / deleted。 */
  private async touchPlaneSynced(planeId: string | null): Promise<void> {
    if (planeId === null) {
      return
    }
    const remaining = await db.listOutboxByPlane(planeId)
    const hasOpen = remaining.some(
      (op) => op.state === 'pending' || op.state === 'inflight' || op.state === 'failed',
    )
    if (hasOpen) {
      return
    }
    const local = await db.getPlane(planeId)
    if (local === undefined || local.isSample) {
      return
    }
    const nextState: PlaneSyncState = local.deletedAt !== null ? 'deleted' : 'synced'
    if (local.syncState !== nextState) {
      await db.patchPlaneLocal(planeId, { syncState: nextState })
    }
  }

  /** 本地置软删墓碑（410 / 服务端已不存在时）。 */
  private async markPlaneDeletedLocally(planeId: string | null): Promise<boolean> {
    if (planeId === null) {
      return false
    }
    const local = await db.getPlane(planeId)
    if (local === undefined) {
      return false
    }
    await db.patchPlaneLocal(planeId, {
      deletedAt: local.deletedAt ?? nowIso(this.deps.now()),
      syncState: 'deleted',
    })
    return true
  }

  /** 删除某飞机的剩余 outbox 项（410 / 墓碑先到时，避免后续 op 继续打服务端）。 */
  private async removeOpsForPlane(planeId: string | null): Promise<void> {
    if (planeId === null) {
      return
    }
    const ops = await db.listOutboxByPlane(planeId)
    for (const op of ops) {
      if (op.seq !== undefined) {
        await db.removeOutbox(op.seq)
      }
    }
  }

  /** B-10 回滚表（仅 403 等「角色/权限」永久失败时调用）。 */
  private async rollbackLocal(op: OutboxOp): Promise<void> {
    const planeId = op.planeId
    if (planeId === null) {
      return
    }
    switch (op.kind) {
      case 'upsert_plane':
        await this.markPlaneDeletedLocally(planeId)
        return
      case 'put_asset':
        if (op.payload.kind === 'put_asset') {
          await db.deleteAsset(planeId, op.payload.assetKind)
        }
        return
      case 'patch_plane':
        if (op.payload.kind === 'patch_plane') {
          await db.patchPlaneLocal(planeId, { ...op.payload.prev, syncState: 'synced' })
        }
        return
      case 'delete_plane':
        await db.patchPlaneLocal(planeId, { deletedAt: null, syncState: 'synced' })
        return
      case 'restore_plane':
        await this.markPlaneDeletedLocally(planeId)
        return
      case 'post_event':
        return
      default:
        return
    }
  }

  // ---- 退避 ------------------------------------------------------------

  /** 指数退避 + ±20% 抖动，封顶 30s（attempts 从 1 起算：1s/2s/4s/8s/16s/30s/30s…）。 */
  private backoffFor(attempt: number): number {
    const exponent = Math.max(0, attempt - 1)
    const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** exponent)
    const jitter = 1 + (Math.random() * 2 - 1) * BACKOFF_JITTER
    return Math.round(base * jitter)
  }
}
