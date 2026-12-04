/**
 * lib/ws.ts —— `SkySocket`：`/ws/sky` 长连接的唯一客户端（T12 补齐 G1）
 *
 * 协议权威：CONTRACT.md §C.6
 * - 握手 query：`?role=creator|screen&profile_id=<uuid>&client_id=<uuid>`（§C.6.1）
 * - 帧信封：`{v:1, id, type, ts, source_client_id, payload}`（§C.6.2）
 * - 客户端 5 帧：hello / subscribe / pilot_claim / pilot_release / ping；服务端 6 帧：
 *   welcome / subscribed / event / presence / pong / error（§C.6.3 / §C.6.4）
 * - 心跳 25s、退避 1s→2s→4s→8s→16s→30s + ±20% 抖动、收到 welcome 归零、
 *   `close`/`error`/`online`/`visibilitychange` 触发重连（§C.6.5）
 *
 * 设计要点：
 * - 本模块只做「连接 + 帧收发 + 状态机」，不 import React、不碰业务/IndexedDB；
 * - 入站帧统一走 `lib/api.ts` 的 `toCamel()`（唯一编码转换点：snake_case → camelCase，
 *   `active` 语义化为 `isActive` 布尔），出站帧走 `toSnake()`；
 * - JSON 容错：非字符串 / 非 JSON / 非 object / `v !== 1` 一律丢弃并 console.warn，绝不抛错；
 * - 大屏只读：本类不提供任何写通道，`send()` 由调用方决定帧类型。
 */

import type { DeviceRole, WsClientMessage, WsServerMessage } from '../types'
import { toCamel, toSnake } from './api'
import { uuidv4 } from './id'

// ============================================================================
// 类型
// ============================================================================

/** 连接状态（`connecting` 含首次连接与重连等待）。 */
export type SkySocketState = 'idle' | 'connecting' | 'open' | 'closed'

/** 状态变化原因（排障 / 角标文案用）。 */
export type SkySocketStatusReason =
  | 'open'
  | 'close'
  | 'error'
  | 'reconnect'
  | 'visible'
  | 'online'
  | 'manual'

export interface SkySocketStatus {
  state: SkySocketState
  /** 当前连续重连次数；welcome 后归零 */
  attempt: number
  reason: SkySocketStatusReason
}

export interface SkySocketOptions {
  /** 握手 role；大屏固定 `screen`（只读） */
  role: DeviceRole
  /** UUIDv4；同一 client_id 新连接会顶替旧连接（§C.6.1） */
  clientId: string
  /** creator 建议携带；screen 可省略（全局天空） */
  profileId?: string | null
  /** 订阅频道，默认 `['sky']`（目前服务端只接受 sky） */
  topics?: readonly string[]
  /** 覆盖默认地址（默认 = 同源 `ws(s)://<host>/ws/sky?...`） */
  url?: string
}

/** 心跳间隔（§C.6.5：客户端每 25s 一次 ping）。 */
export const PING_INTERVAL_MS = 25_000
/** 退避基数 / 封顶（§C.6.5：1s→2s→4s→8s→16s→30s）。 */
const BACKOFF_BASE_MS = 1_000
const BACKOFF_MAX_MS = 30_000
/** 抖动比例（±20%）。 */
const BACKOFF_JITTER_RATIO = 0.2
/** 默认订阅频道。 */
const DEFAULT_TOPICS: readonly string[] = ['sky']
/** `WebSocket.OPEN` 的常量值（避免 SSR 环境访问 WebSocket 全局）。 */
const WS_OPEN = 1

type ServerFrameHandler = (message: SkyServerFrame) => void

/** 入站帧（已归一化为 camelCase）。 */
export type SkyServerFrame = WsServerMessage

// ============================================================================
// 地址构造
// ============================================================================

/** 默认 WS 地址：同源 + `/ws/sky` + 握手 query（协议随页面 https 自动切 wss）。 */
export function buildSkySocketUrl(
  role: DeviceRole,
  clientId: string,
  profileId?: string | null,
): string {
  const protocol =
    typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  const host = typeof window !== 'undefined' ? window.location.host : '127.0.0.1'
  const params = new URLSearchParams({ role, client_id: clientId })
  if (profileId !== undefined && profileId !== null && profileId.length > 0) {
    params.set('profile_id', profileId)
  }
  return `${protocol}//${host}/ws/sky?${params.toString()}`
}

// ============================================================================
// SkySocket
// ============================================================================

/**
 * `/ws/sky` 客户端。
 *
 * ```ts
 * const socket = new SkySocket()
 * socket.on('welcome', () => socket.send(...))          // 服务端帧（已归一化）
 * socket.onStatus((s) => console.log(s.state))           // 连接状态（不经过 React）
 * socket.connect({ role: 'screen', clientId })
 * socket.close()
 * ```
 */
export class SkySocket {
  private socket: WebSocket | null = null
  private options: SkySocketOptions | null = null
  private state: SkySocketState = 'idle'
  /** 连续失败次数（收到 welcome 归零，§C.6.5） */
  private attempt = 0
  /** 手动 close() 后不再自动重连 */
  private manualClosed = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private readonly handlers = new Map<string, Set<ServerFrameHandler>>()
  private readonly statusHandlers = new Set<(status: SkySocketStatus) => void>()
  private browserListenersAttached = false

  // --------------------------------------------------------------------------
  // 公开 API
  // --------------------------------------------------------------------------

  /** 建立连接（重复调用 = 以新参数重连一次）。 */
  connect(options: SkySocketOptions): void {
    this.options = {
      ...options,
      topics: options.topics !== undefined && options.topics.length > 0 ? options.topics : DEFAULT_TOPICS,
    }
    this.manualClosed = false
    this.attempt = 0
    this.attachBrowserListeners()
    this.open()
  }

  /** 主动关闭：清空定时器、解绑浏览器事件、不再自动重连。 */
  close(code = 1000, reason = 'client close'): void {
    this.manualClosed = true
    this.clearReconnectTimer()
    this.stopHeartbeat()
    this.detachBrowserListeners()
    const socket = this.socket
    this.socket = null
    this.state = 'closed'
    this.emitStatus('manual')
    if (socket !== null) {
      try {
        socket.close(code, reason)
      } catch {
        // 已关闭 / 不可关闭：忽略
      }
    }
    this.handlers.clear()
    this.statusHandlers.clear()
  }

  /** 发送一帧（camelCase → snake_case）；未连接返回 false，不排队。 */
  send(message: WsClientMessage): boolean {
    const socket = this.socket
    if (socket === null || socket.readyState !== WS_OPEN) {
      return false
    }
    try {
      socket.send(JSON.stringify(toSnake(message)))
      return true
    } catch {
      return false
    }
  }

  /**
   * 订阅一个服务端帧类型；返回取消函数。
   * 注意：handler 只在连接打开且帧合法（JSON + v===1）时触发。
   */
  on<M extends WsServerMessage['type']>(
    type: M,
    handler: (message: Extract<WsServerMessage, { type: M }>) => void,
  ): () => void {
    let set = this.handlers.get(type)
    if (set === undefined) {
      set = new Set<ServerFrameHandler>()
      this.handlers.set(type, set)
    }
    set.add(handler as ServerFrameHandler)
    return () => this.off(type, handler)
  }

  /** 退订；`handler` 缺省 = 清空该类型全部监听。 */
  off<M extends WsServerMessage['type']>(
    type: M,
    handler?: (message: Extract<WsServerMessage, { type: M }>) => void,
  ): void {
    const set = this.handlers.get(type)
    if (set === undefined) {
      return
    }
    if (handler === undefined) {
      this.handlers.delete(type)
      return
    }
    set.delete(handler as ServerFrameHandler)
    if (set.size === 0) {
      this.handlers.delete(type)
    }
  }

  /** 订阅连接状态变化（open / close / 重连 / 可见性）；返回取消函数。 */
  onStatus(handler: (status: SkySocketStatus) => void): () => void {
    this.statusHandlers.add(handler)
    return () => {
      this.statusHandlers.delete(handler)
    }
  }

  /** 当前连接状态。 */
  getState(): SkySocketState {
    return this.state
  }

  // --------------------------------------------------------------------------
  // 连接生命周期
  // --------------------------------------------------------------------------

  private open(): void {
    if (this.options === null || this.manualClosed) {
      return
    }
    if (typeof WebSocket === 'undefined') {
      // 非浏览器环境（SSR / 单测）：静默保持 closed，不抛错
      this.state = 'closed'
      this.emitStatus('error')
      return
    }
    this.clearReconnectTimer()
    this.teardownSocket()

    const url = this.options.url ?? buildSkySocketUrl(this.options.role, this.options.clientId, this.options.profileId)
    let socket: WebSocket
    try {
      socket = new WebSocket(url)
    } catch {
      console.warn('[ws] 无法创建 WebSocket', url)
      this.state = 'closed'
      this.scheduleReconnect('error')
      return
    }
    this.socket = socket
    this.state = 'connecting'
    this.emitStatus('reconnect')

    socket.onopen = (): void => {
      if (this.socket !== socket) {
        return
      }
      this.state = 'open'
      this.emitStatus('open')
      // 握手：hello（5s 内必须）+ subscribe；重连后同样重发
      this.sendHello()
      this.sendSubscribe()
      this.startHeartbeat()
    }

    socket.onmessage = (event: MessageEvent): void => {
      if (this.socket !== socket) {
        return
      }
      this.handleMessage(event.data)
    }

    socket.onerror = (): void => {
      // onerror 后浏览器通常会跟一个 onclose；这里只记日志，重连交给 onclose
      if (this.socket === socket) {
        console.warn('[ws] 连接错误（等待 close 后自动重连）')
      }
    }

    socket.onclose = (): void => {
      if (this.socket !== socket) {
        return
      }
      this.socket = null
      this.stopHeartbeat()
      this.state = 'closed'
      if (this.manualClosed) {
        this.emitStatus('manual')
        return
      }
      this.emitStatus('close')
      this.scheduleReconnect('close')
    }
  }

  /** 关闭旧 socket（不触发自动重连：先置空 this.socket，onclose 会因身份不符直接返回）。 */
  private teardownSocket(): void {
    const socket = this.socket
    this.socket = null
    if (socket !== null) {
      try {
        socket.close(1000, 'teardown')
      } catch {
        // 忽略
      }
    }
  }

  private scheduleReconnect(reason: SkySocketStatusReason): void {
    if (this.manualClosed || this.options === null) {
      return
    }
    this.clearReconnectTimer()
    // 页面隐藏时不排定时器：回前台由 visibilitychange 立即重连（§C.6.5）
    if (typeof document !== 'undefined' && document.hidden) {
      return
    }
    const exponent = Math.min(this.attempt, 5) // 2^5=32 → 封顶 30s
    this.attempt += 1
    const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** exponent)
    const jitter = 1 + (Math.random() * 2 - 1) * BACKOFF_JITTER_RATIO
    const delay = Math.max(BACKOFF_BASE_MS, Math.round(base * jitter))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.open()
    }, delay)
    this.emitStatus(reason)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  // --------------------------------------------------------------------------
  // 心跳
  // --------------------------------------------------------------------------

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.pingTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) {
        return
      }
      this.sendPing()
    }, PING_INTERVAL_MS)
  }

  private stopHeartbeat(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
  }

  /** 页面重新可见：心跳恢复 + 未连接则立即重连（不受退避限制）。 */
  private handleVisibility = (): void => {
    if (this.manualClosed) {
      return
    }
    if (typeof document !== 'undefined' && document.hidden) {
      this.stopHeartbeat()
      return
    }
    if (this.state === 'open') {
      this.sendPing()
      this.startHeartbeat()
      return
    }
    this.clearReconnectTimer()
    this.emitStatus('visible')
    this.open()
  }

  /** 网络恢复：已连接则补一次 ping；未连接立即重连。 */
  private handleOnline = (): void => {
    if (this.manualClosed) {
      return
    }
    if (this.state === 'open') {
      this.sendPing()
      return
    }
    this.clearReconnectTimer()
    this.emitStatus('online')
    this.open()
  }

  private attachBrowserListeners(): void {
    if (this.browserListenersAttached || typeof window === 'undefined') {
      return
    }
    this.browserListenersAttached = true
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibility)
    }
    window.addEventListener('online', this.handleOnline)
  }

  private detachBrowserListeners(): void {
    if (!this.browserListenersAttached || typeof window === 'undefined') {
      return
    }
    this.browserListenersAttached = false
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibility)
    }
    window.removeEventListener('online', this.handleOnline)
  }

  // --------------------------------------------------------------------------
  // 帧编解码
  // --------------------------------------------------------------------------

  private handleMessage(data: unknown): void {
    if (typeof data !== 'string') {
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(data) as unknown
    } catch {
      console.warn('[ws] 丢弃非法 JSON 帧')
      return
    }
    if (typeof parsed !== 'object' || parsed === null) {
      return
    }
    let frame: SkyServerFrame
    try {
      // 入站统一归一化：snake_case → camelCase（唯一编码转换点，lib/api.ts）
      frame = toCamel<SkyServerFrame>(parsed)
    } catch {
      console.warn('[ws] 帧归一化失败，已丢弃')
      return
    }
    if (frame.v !== 1) {
      console.warn('[ws] 不支持的协议版本 v=', (frame as { v?: unknown }).v)
      return
    }
    if (typeof frame.type !== 'string' || frame.type.length === 0) {
      return
    }
    if (frame.type === 'welcome') {
      this.attempt = 0 // 握手成功 → 退避归零（§C.6.5）
    }
    const set = this.handlers.get(frame.type)
    if (set === undefined) {
      return
    }
    for (const handler of set) {
      try {
        handler(frame)
      } catch (error) {
        console.warn('[ws] 帧处理回调抛错 type=', frame.type, error)
      }
    }
  }

  private sendHello(): void {
    const options = this.options
    if (options === null) {
      return
    }
    const frame: WsClientMessage = {
      v: 1,
      id: uuidv4(),
      type: 'hello',
      ts: Date.now(),
      sourceClientId: options.clientId,
      payload: {
        clientId: options.clientId,
        deviceRole: options.role,
        profileId: options.profileId ?? null,
      },
    }
    this.send(frame)
  }

  private sendSubscribe(): void {
    const options = this.options
    if (options === null) {
      return
    }
    const topics = options.topics !== undefined ? [...options.topics] : [...DEFAULT_TOPICS]
    const frame: WsClientMessage = {
      v: 1,
      id: uuidv4(),
      type: 'subscribe',
      ts: Date.now(),
      sourceClientId: options.clientId,
      payload: { topics },
    }
    this.send(frame)
  }

  private sendPing(): void {
    const options = this.options
    if (options === null) {
      return
    }
    const now = Date.now()
    const frame: WsClientMessage = {
      v: 1,
      id: uuidv4(),
      type: 'ping',
      ts: now,
      sourceClientId: options.clientId,
      payload: { ts: now },
    }
    this.send(frame)
  }

  // --------------------------------------------------------------------------
  // 状态通知
  // --------------------------------------------------------------------------

  private emitStatus(reason: SkySocketStatusReason): void {
    const status: SkySocketStatus = { state: this.state, attempt: this.attempt, reason }
    for (const handler of this.statusHandlers) {
      try {
        handler(status)
      } catch (error) {
        console.warn('[ws] 状态回调抛错', error)
      }
    }
  }
}
