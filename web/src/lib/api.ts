/**
 * 彩绘飞翔 · 唯一 HTTP 出口（T06）
 *
 * 职责：
 * 1. **唯一 fetch / XHR 调用点**（CONTRACT §B.0：其它模块一律不直接碰网络）；
 * 2. **唯一编码转换点**（IMPL-ADDENDUM A3）：进入 `toCamel()`、发出 `toSnake()`，
 *    并把服务端 `active:0|1` / `is_sample:0|1` 语义化为 `isActive` / `isSample` 布尔值；
 * 3. 统一 `ApiError`（code/status/requestId/retryable/retryAfterMs）+ 429/5xx 指数退避重试 1 次；
 * 4. 统一请求头：`X-Client-Id`、写请求 `X-Device-Role`、PATCH 的 `If-Match`。
 *
 * 依赖规则：仅 import `../types` 与 `./id`（无 React、无 db.ts、无环）。
 */

import type {
  AssetKind,
  DeviceRole,
  EventPayload,
  EventType,
  FlightStyle,
  Page,
  Plane,
  PlaneAsset,
  PlaneCreateInput,
  PlanePatch,
  Profile,
  ProfileCreateInput,
  ProfilePatch,
} from '../types'
import { ensureClientId } from './id'

// ============================================================================
// 错误
// ============================================================================

/** 服务端拒绝码（必须与 SPEC §拒绝码词表逐字一致：全大写 + 下划线）。 */
export type ServerErrorCode =
  | 'INVALID_REQUEST'
  | 'INVALID_NAME'
  | 'ASSET_INVALID'
  | 'PATH_INVALID'
  | 'ROLE_FORBIDDEN'
  | 'PLANE_NOT_FOUND'
  | 'PROFILE_NOT_FOUND'
  | 'MEDIA_NOT_FOUND'
  | 'QUOTA_PLANES'
  | 'QUOTA_PROFILES'
  | 'ASSET_KIND_EXISTS'
  | 'ASSET_PLANE_MISMATCH'
  | 'PLANE_IN_USE'
  | 'STALE_VERSION'
  | 'PROFILE_NOT_EMPTY'
  | 'PLANE_DELETED'
  | 'PROFILE_DELETED'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'INSUFFICIENT_STORAGE'
  | 'INTERNAL'
  | 'SERVICE_BUSY'

/** 客户端侧错误码（网络/离线/超时/主动取消）。 */
export type ClientErrorCode = 'CLIENT_NETWORK' | 'CLIENT_OFFLINE' | 'CLIENT_TIMEOUT' | 'CLIENT_ABORTED'

export type ApiErrorCode = ServerErrorCode | ClientErrorCode

/** 全部服务端拒绝码（供测试 / 收窄使用）。 */
export const SERVER_ERROR_CODES: readonly ServerErrorCode[] = Object.freeze([
  'INVALID_REQUEST',
  'INVALID_NAME',
  'ASSET_INVALID',
  'PATH_INVALID',
  'ROLE_FORBIDDEN',
  'PLANE_NOT_FOUND',
  'PROFILE_NOT_FOUND',
  'MEDIA_NOT_FOUND',
  'QUOTA_PLANES',
  'QUOTA_PROFILES',
  'ASSET_KIND_EXISTS',
  'ASSET_PLANE_MISMATCH',
  'PLANE_IN_USE',
  'STALE_VERSION',
  'PROFILE_NOT_EMPTY',
  'PLANE_DELETED',
  'PROFILE_DELETED',
  'PAYLOAD_TOO_LARGE',
  'RATE_LIMITED',
  'INSUFFICIENT_STORAGE',
  'INTERNAL',
  'SERVICE_BUSY',
])

export class ApiError extends Error {
  readonly code: ApiErrorCode
  /** HTTP 状态；CLIENT_* 时为 0 */
  readonly status: number
  readonly requestId: string | null
  /** 5xx / 网络 / RATE_LIMITED → true；4xx（除 429）→ false */
  readonly retryable: boolean
  readonly retryAfterMs: number | null

  constructor(init: {
    code: ApiErrorCode
    status: number
    message: string
    requestId?: string | null
    retryAfterMs?: number | null
  }) {
    super(init.message)
    this.name = 'ApiError'
    this.code = init.code
    this.status = init.status
    this.requestId = init.requestId ?? null
    this.retryAfterMs = init.retryAfterMs ?? null
    this.retryable = isRetryable(init.code, init.status)
  }
}

function isRetryable(code: ApiErrorCode, status: number): boolean {
  switch (code) {
    case 'CLIENT_NETWORK':
    case 'CLIENT_OFFLINE':
    case 'CLIENT_TIMEOUT':
    case 'RATE_LIMITED':
    case 'INTERNAL':
    case 'SERVICE_BUSY':
      return true
    case 'CLIENT_ABORTED':
      return false
    default:
      return status === 429 || status >= 500
  }
}

// ============================================================================
// 配置
// ============================================================================

export interface ApiConfig {
  /** 同域部署默认 ''（相对 /api） */
  baseUrl: string
  /** 写到 X-Device-Role */
  deviceRole: DeviceRole
  /** 写到 X-Client-Id（B-01 广播排除依据） */
  clientId: string
  /** 普通请求超时，默认 15000 */
  timeoutMs?: number
  /** 上传超时，默认 60000 */
  uploadTimeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_UPLOAD_TIMEOUT_MS = 60_000
/** 429/5xx/网络类错误最多重试 1 次（契约要求「重试 1 次」，重试主体仍是 sync.ts 的 outbox）。 */
const MAX_RETRIES = 1
const RETRY_BASE_MS = 200

let apiConfig: ApiConfig = {
  baseUrl: '',
  deviceRole: 'creator',
  clientId: '',
  timeoutMs: DEFAULT_TIMEOUT_MS,
  uploadTimeoutMs: DEFAULT_UPLOAD_TIMEOUT_MS,
}

/** 合并式配置（App 启动时调一次；后续只改变化项）。 */
export function configureApi(config: Partial<ApiConfig>): void {
  apiConfig = { ...apiConfig, ...config }
}

export function getApiConfig(): Readonly<ApiConfig> {
  return apiConfig
}

/** 角色可能在运行中变化（/ screen 命中、设置页切换），单独提供轻量 setter。 */
export function setApiDeviceRole(role: DeviceRole): void {
  apiConfig = { ...apiConfig, deviceRole: role }
}

// ============================================================================
// 公共编码转换（唯一转换点；WS 消费方也可复用 toCamel 归一化服务端帧）
// ============================================================================

/** snake_case → camelCase，并把 active/is_sample 语义化为布尔（服务端 → 前端）。 */
export function toCamel<T = unknown>(value: unknown): T {
  return fromWire(value) as T
}

/** camelCase → snake_case，并把 isActive/isSample 转回 0|1（前端 → 服务端）。 */
export function toSnake<T = unknown>(value: unknown): T {
  return toWire(value) as T
}

function fromWire(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => fromWire(item))
  }
  if (!isPlainObject(value)) {
    return value
  }
  const out: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(value)) {
    let nextKey = snakeToCamel(key)
    let nextValue: unknown
    if (nextKey === 'active') {
      nextKey = 'isActive'
      nextValue = toBool(raw)
    } else if (nextKey === 'isSample') {
      nextValue = toBool(raw)
    } else {
      nextValue = fromWire(raw)
    }
    out[nextKey] = nextValue
  }
  return out
}

function toWire(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => toWire(item))
  }
  if (!isPlainObject(value)) {
    return value
  }
  const out: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (key === 'isActive') {
      out.active = toBit(raw)
      continue
    }
    if (key === 'isSample') {
      out.is_sample = toBit(raw)
      continue
    }
    out[camelToSnake(key)] = toWire(raw)
  }
  return out
}

function snakeToCamel(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_match, char: string) => char.toUpperCase())
}

function camelToSnake(key: string): string {
  return key.replace(/[A-Z]/g, (char) => `_${char.toLowerCase()}`)
}

function toBool(value: unknown): boolean {
  return value === true || value === 1 || value === '1'
}

function toBit(value: unknown): 0 | 1 {
  return toBool(value) ? 1 : 0
}

// ============================================================================
// v2 语义字段归一化（老服务端 / 老 IndexedDB 记录缺字段 → 默认值）
// ============================================================================

/** 飞行风格缺省值（老服务端/老记录缺失 → 'jet'，与服务端 flight_style DEFAULT 同口径）。 */
export const DEFAULT_FLIGHT_STYLE: FlightStyle = 'jet'

/** 拉烟主色缺省值（'' = 未提取，前端回退 trailColor）。 */
export const DEFAULT_CONTRAIL_COLOR = ''

/** 归一化飞行风格：4 值之外（含 undefined）→ 'jet'。 */
export function normalizeFlightStyle(value: unknown): FlightStyle {
  if (value === 'jet' || value === 'prop' || value === 'rocket' || value === 'balloon') {
    return value
  }
  return DEFAULT_FLIGHT_STYLE
}

/** 拉烟主色是否合法：空串（未提取）或 #RRGGBB。 */
export function isValidContrailColor(value: string): boolean {
  return value === '' || /^#[0-9a-fA-F]{6}$/.test(value)
}

/** 归一化拉烟主色：合法 #RRGGBB 统一小写；其它（含 undefined）→ ''（未提取）。 */
export function normalizeContrailColor(value: unknown): string {
  if (typeof value !== 'string') {
    return DEFAULT_CONTRAIL_COLOR
  }
  const text = value.trim()
  return /^#[0-9a-fA-F]{6}$/.test(text) ? text.toLowerCase() : DEFAULT_CONTRAIL_COLOR
}

// ============================================================================
// 传输核心
// ============================================================================

type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE'

interface ExecOptions {
  method: HttpMethod
  body?: unknown
  /** patch 的乐观锁版本（写 `If-Match: <version>`） */
  ifMatch?: number
  timeoutMs?: number
  /** false = 不重试（上传时由外层控制） */
  retry?: boolean
}

type Reader<T> = (response: Response) => Promise<T>

async function sendJson<T = Record<string, unknown>>(
  path: string,
  options: ExecOptions,
): Promise<T> {
  return send<T>(path, options, async (response) => {
    const text = await response.text()
    if (text.length === 0) {
      return {} as T
    }
    try {
      return JSON.parse(text) as T
    } catch {
      throw new ApiError({
        code: 'INTERNAL',
        status: response.status,
        message: '服务端返回了无法解析的 JSON',
        requestId: response.headers.get('X-Request-Id'),
      })
    }
  })
}

async function sendVoid(path: string, options: ExecOptions): Promise<void> {
  await send<void>(path, options, async () => undefined)
}

async function sendBlob(path: string, options: ExecOptions): Promise<Blob> {
  return send<Blob>(path, options, (response) => response.blob())
}

async function send<T>(path: string, options: ExecOptions, read: Reader<T>): Promise<T> {
  const retryAllowed = options.retry !== false
  const maxAttempts = retryAllowed ? MAX_RETRIES + 1 : 1
  let lastError: ApiError | null = null

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const response = await doFetch(path, options)
      if (!response.ok) {
        throw await errorFromResponse(response)
      }
      return await read(response)
    } catch (error) {
      const apiError = error instanceof ApiError ? error : networkErrorFrom(error)
      lastError = apiError
      const hasNextAttempt = attempt < maxAttempts - 1
      if (!apiError.retryable || !hasNextAttempt) {
        throw apiError
      }
      const backoff = apiError.retryAfterMs ?? RETRY_BASE_MS * 2 ** attempt
      await sleep(backoff)
    }
  }

  throw lastError ?? new ApiError({ code: 'INTERNAL', status: 0, message: '请求失败' })
}

async function doFetch(path: string, options: ExecOptions): Promise<Response> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new ApiError({ code: 'CLIENT_OFFLINE', status: 0, message: '设备当前离线' })
  }

  const timeoutMs = options.timeoutMs ?? apiConfig.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  const timer = globalThis.setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  try {
    const body = options.body === undefined ? undefined : JSON.stringify(toSnake(options.body))
    return await fetch(joinUrl(path), {
      method: options.method,
      headers: buildHeaders(options, body !== undefined),
      body,
      signal: controller.signal,
      credentials: 'same-origin',
      cache: 'no-store',
    })
  } catch (error) {
    if (timedOut) {
      throw new ApiError({
        code: 'CLIENT_TIMEOUT',
        status: 0,
        message: `请求超时（${timeoutMs}ms）`,
      })
    }
    if (isAbortError(error)) {
      throw new ApiError({ code: 'CLIENT_ABORTED', status: 0, message: '请求已取消' })
    }
    throw networkErrorFrom(error)
  } finally {
    globalThis.clearTimeout(timer)
  }
}

function buildHeaders(options: ExecOptions, hasBody: boolean): Headers {
  const headers = new Headers({ Accept: 'application/json' })
  const clientId = apiConfig.clientId.length > 0 ? apiConfig.clientId : ensureClientId()
  headers.set('X-Client-Id', clientId)
  if (options.method !== 'GET') {
    headers.set('X-Device-Role', apiConfig.deviceRole)
  }
  if (hasBody) {
    headers.set('Content-Type', 'application/json; charset=utf-8')
  }
  if (options.ifMatch !== undefined) {
    // 十进制整数、不加引号（服务端两种都收）
    headers.set('If-Match', String(options.ifMatch))
  }
  return headers
}

function joinUrl(path: string): string {
  if (path.startsWith('http://') || path.startsWith('https://')) {
    return path
  }
  const base = apiConfig.baseUrl.replace(/\/+$/, '')
  return `${base}${path.startsWith('/') ? path : `/${path}`}`
}

async function errorFromResponse(response: Response): Promise<ApiError> {
  const requestIdHeader = response.headers.get('X-Request-Id')
  const retryAfterMs = parseRetryAfter(response.headers.get('Retry-After'))
  let text = ''
  try {
    text = await response.text()
  } catch {
    text = ''
  }
  return buildApiError(response.status, text, requestIdHeader, retryAfterMs)
}

function buildApiError(
  status: number,
  bodyText: string,
  requestIdHeader: string | null,
  retryAfterMs: number | null,
): ApiError {
  const fallbackCode = statusToCode(status)
  let code: ApiErrorCode = fallbackCode
  let message = defaultMessage(status, fallbackCode)
  let requestId = requestIdHeader

  if (bodyText.length > 0) {
    try {
      const parsed = JSON.parse(bodyText) as unknown
      const envelope = extractErrorEnvelope(parsed)
      if (envelope !== null) {
        code = envelope.code
        message = envelope.message
        requestId = envelope.requestId ?? requestId
      }
    } catch {
      // 非 JSON 错误体：保留按状态码映射的默认值，不回显原始内容（防注入/防泄漏）
    }
  }

  return new ApiError({ code, status, message, requestId, retryAfterMs })
}

function extractErrorEnvelope(
  value: unknown,
): { code: ApiErrorCode; message: string; requestId: string | null } | null {
  if (!isPlainObject(value)) {
    return null
  }
  const error = value.error
  if (!isPlainObject(error)) {
    return null
  }
  const rawCode = typeof error.code === 'string' ? error.code : null
  if (rawCode === null) {
    return null
  }
  const code: ApiErrorCode = isServerErrorCode(rawCode) ? rawCode : 'INTERNAL'
  const message = typeof error.message === 'string' ? error.message : code
  const requestId =
    typeof error.request_id === 'string'
      ? error.request_id
      : typeof error.requestId === 'string'
        ? error.requestId
        : null
  return { code, message, requestId }
}

function isServerErrorCode(value: string): value is ServerErrorCode {
  return (SERVER_ERROR_CODES as readonly string[]).includes(value)
}

function statusToCode(status: number): ServerErrorCode {
  switch (status) {
    case 400:
      return 'INVALID_REQUEST'
    case 401:
    case 403:
      return 'ROLE_FORBIDDEN'
    case 404:
      return 'PLANE_NOT_FOUND'
    case 409:
      return 'STALE_VERSION'
    case 410:
      return 'PLANE_DELETED'
    case 413:
      return 'PAYLOAD_TOO_LARGE'
    case 429:
      return 'RATE_LIMITED'
    case 503:
      return 'SERVICE_BUSY'
    case 507:
      return 'INSUFFICIENT_STORAGE'
    default:
      return 'INTERNAL'
  }
}

function defaultMessage(status: number, code: ServerErrorCode): string {
  switch (code) {
    case 'ROLE_FORBIDDEN':
      return status === 401 ? '身份未识别' : '这台设备是大屏只读模式'
    case 'PAYLOAD_TOO_LARGE':
      return '文件太大了'
    case 'INSUFFICIENT_STORAGE':
      return 'NAS 空间不足，暂时无法保存'
    case 'RATE_LIMITED':
      return '请求太频繁，稍后自动重试'
    case 'SERVICE_BUSY':
      return '服务正在启动，请稍候'
    case 'INTERNAL':
      return `服务异常（HTTP ${status}）`
    default:
      return code
  }
}

function networkErrorFrom(_error: unknown): ApiError {
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false
  return new ApiError({
    code: offline ? 'CLIENT_OFFLINE' : 'CLIENT_NETWORK',
    status: 0,
    message: offline ? '设备当前离线' : '网络请求失败',
  })
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

function parseRetryAfter(value: string | null): number | null {
  if (value === null || value.length === 0) {
    return null
  }
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 60_000)
  }
  const date = Date.parse(value)
  if (Number.isFinite(date)) {
    return Math.max(0, Math.min(date - Date.now(), 60_000))
  }
  return null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms)
  })
}

// ============================================================================
// 系统
// ============================================================================

export interface HealthResponse {
  ok: true
  db: 'ok'
  version: string
  time: string
}

export async function health(): Promise<HealthResponse> {
  const raw = await sendJson<Record<string, unknown>>('/api/health', { method: 'GET' })
  return {
    ok: true,
    db: 'ok',
    version: asString(raw.version),
    time: asString(raw.time),
  }
}

export interface ApiVersionResponse {
  version: string
  apiVersion: '1'
}

export async function apiVersion(): Promise<ApiVersionResponse> {
  const raw = await sendJson<Record<string, unknown>>('/api/version', { method: 'GET' })
  return {
    version: asString(raw.version),
    apiVersion: '1',
  }
}

// ============================================================================
// 档案
// ============================================================================

export async function listProfiles(opts: { includeDeleted?: boolean } = {}): Promise<Profile[]> {
  const query = buildQuery({
    include_deleted: opts.includeDeleted === true ? 'true' : undefined,
  })
  const raw = await sendJson<Record<string, unknown>>(`/api/profiles${query}`, { method: 'GET' })
  return asArray(raw.items).map(profileFromWire)
}

export async function createProfile(input: ProfileCreateInput): Promise<Profile> {
  const raw = await sendJson<Record<string, unknown>>('/api/profiles', {
    method: 'POST',
    body: toSnake(input),
  })
  return profileFromWire(raw.profile)
}

export async function patchProfile(id: string, patch: ProfilePatch, version: number): Promise<Profile> {
  const raw = await sendJson<Record<string, unknown>>(`/api/profiles/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: toSnake(patch),
    ifMatch: version,
  })
  return profileFromWire(raw.profile)
}

export async function deleteProfile(
  id: string,
  opts: { cascade?: boolean } = {},
): Promise<{ deletedPlanes: number }> {
  const query = buildQuery({ cascade: opts.cascade === true ? 'true' : undefined })
  const raw = await sendJson<Record<string, unknown>>(
    `/api/profiles/${encodeURIComponent(id)}${query}`,
    { method: 'DELETE' },
  )
  return { deletedPlanes: asNumber(raw.deletedPlanes, 0) }
}

// ============================================================================
// 飞机
// ============================================================================

export interface ListPlanesOpts {
  includeDeleted?: boolean
  /** v2.2 下行同步：请求服务端在列表里直接带 assets（默认 false = 旧行为，assets 留空） */
  withAssets?: boolean
  limit?: number
  cursor?: string | null
}

export async function listPlanes(profileId: string | null, opts: ListPlanesOpts = {}): Promise<Page<Plane>> {
  const query = buildQuery({
    // 契约：profileId 为 null 时「不带」该参数（= 全部档案，供 /screen）；绝不发空串
    profile_id: profileId === null ? undefined : profileId,
    include_deleted: opts.includeDeleted === true ? 'true' : undefined,
    with_assets: opts.withAssets === true ? 'true' : undefined,
    limit: opts.limit,
    cursor: opts.cursor ?? undefined,
  })
  const raw = await sendJson<Record<string, unknown>>(`/api/planes${query}`, { method: 'GET' })
  // 响应是 snake_case，未经 `toCamel`；兼容两种写法（原实现只读 nextCursor → 分页恒失效）
  const nextCursorRaw = raw.nextCursor ?? raw.next_cursor
  return {
    items: asArray(raw.items).map(planeFromWire),
    nextCursor: typeof nextCursorRaw === 'string' ? nextCursorRaw : null,
    total: asNumber(raw.total, 0),
  }
}

export async function createPlane(input: PlaneCreateInput): Promise<{ plane: Plane; created: boolean }> {
  const body = {
    id: input.id,
    client_id: input.clientId ?? input.id,
    profile_id: input.profileId,
    name: input.name,
    trail_color: input.trailColor,
    sound_kind: input.soundKind,
    // v2：缺省也显式下发，保证老/新服务端落库口径一致（'' = 未提取）
    flight_style: normalizeFlightStyle(input.flightStyle),
    contrail_color: normalizeContrailColor(input.contrailColor),
    active: toBit(input.isActive ?? true),
    created_at: input.createdAt,
    updated_at: input.updatedAt,
  }
  const raw = await sendJson<Record<string, unknown>>('/api/planes', { method: 'POST', body })
  return { plane: planeFromWire(raw.plane), created: raw.created === true }
}

export async function getPlane(
  id: string,
  opts: { includeDeleted?: boolean } = {},
): Promise<{ plane: Plane; assets: PlaneAsset[] }> {
  const query = buildQuery({
    include_deleted: opts.includeDeleted === true ? 'true' : undefined,
  })
  const raw = await sendJson<Record<string, unknown>>(
    `/api/planes/${encodeURIComponent(id)}${query}`,
    { method: 'GET' },
  )
  const assets = asArray(raw.assets).map(assetFromWire)
  return { plane: applyAssetUrls(planeFromWire(raw.plane), assets), assets }
}

export async function patchPlane(id: string, patch: PlanePatch, version: number): Promise<Plane> {
  const body: Record<string, unknown> = {}
  if (patch.name !== undefined) body.name = patch.name
  if (patch.trailColor !== undefined) body.trail_color = patch.trailColor
  if (patch.soundKind !== undefined) body.sound_kind = patch.soundKind
  // v2：两字段可更新；contrailColor='' 是合法的「清空」（wire 显式发空串，不是省略）
  if (patch.flightStyle !== undefined) body.flight_style = normalizeFlightStyle(patch.flightStyle)
  if (patch.contrailColor !== undefined) {
    body.contrail_color = normalizeContrailColor(patch.contrailColor)
  }
  if (patch.isActive !== undefined) body.active = toBit(patch.isActive)
  if (patch.updatedAt !== undefined) body.updated_at = patch.updatedAt

  const raw = await sendJson<Record<string, unknown>>(`/api/planes/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body,
    ifMatch: version,
  })
  return planeFromWire(raw.plane)
}

/** 204 无内容；已删也返回成功（B-06 / B-14 幂等）。 */
export async function deletePlane(id: string): Promise<void> {
  await sendVoid(`/api/planes/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function restorePlane(id: string): Promise<Plane> {
  const raw = await sendJson<Record<string, unknown>>(
    `/api/planes/${encodeURIComponent(id)}/restore`,
    { method: 'POST' },
  )
  return planeFromWire(raw.plane)
}

export async function listPlaneAssets(id: string): Promise<PlaneAsset[]> {
  const raw = await sendJson<Record<string, unknown>>(
    `/api/planes/${encodeURIComponent(id)}/assets`,
    { method: 'GET' },
  )
  return asArray(raw.items).map(assetFromWire)
}

export interface UploadAssetOptions {
  filename?: string
  /** 上传进度（loaded/total 字节）；重试时可能从头再来 */
  onProgress?: (loaded: number, total: number) => void
}

/**
 * multipart 上传（XHR，fetch 无上传进度）。
 * 201 = 新建；200 = 同 kind 同 sha256 复用（`reused: true`）。
 * 幂等：同 kind 同内容重复上传服务端返回 200 + reused。
 */
export async function uploadAsset(
  planeId: string,
  kind: AssetKind,
  blob: Blob,
  opts: UploadAssetOptions = {},
): Promise<{ asset: PlaneAsset; reused: boolean }> {
  const maxAttempts = MAX_RETRIES + 1
  let lastError: ApiError | null = null

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const raw = await uploadOnce(planeId, kind, blob, opts)
      return { asset: assetFromWire(raw.asset), reused: raw.reused === true }
    } catch (error) {
      const apiError = error instanceof ApiError ? error : networkErrorFrom(error)
      lastError = apiError
      const hasNextAttempt = attempt < maxAttempts - 1
      if (!apiError.retryable || !hasNextAttempt) {
        throw apiError
      }
      await sleep(apiError.retryAfterMs ?? RETRY_BASE_MS * 2 ** attempt)
    }
  }

  throw lastError ?? new ApiError({ code: 'INTERNAL', status: 0, message: '上传失败' })
}

function uploadOnce(
  planeId: string,
  kind: AssetKind,
  blob: Blob,
  opts: UploadAssetOptions,
): Promise<Record<string, unknown>> {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      reject(new ApiError({ code: 'CLIENT_OFFLINE', status: 0, message: '设备当前离线' }))
      return
    }

    const timeoutMs = apiConfig.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS
    const xhr = new XMLHttpRequest()
    xhr.open('POST', joinUrl(`/api/planes/${encodeURIComponent(planeId)}/assets`), true)
    xhr.timeout = timeoutMs
    // multipart 的 Content-Type 由浏览器生成（含 boundary），绝不手写
    xhr.setRequestHeader('Accept', 'application/json')
    xhr.setRequestHeader(
      'X-Client-Id',
      apiConfig.clientId.length > 0 ? apiConfig.clientId : ensureClientId(),
    )
    xhr.setRequestHeader('X-Device-Role', apiConfig.deviceRole)

    if (opts.onProgress !== undefined) {
      const onProgress = opts.onProgress
      xhr.upload.onprogress = (event: ProgressEvent): void => {
        if (event.lengthComputable) {
          onProgress(event.loaded, event.total)
        }
      }
    }

    xhr.onload = (): void => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const parsed: unknown = JSON.parse(xhr.responseText)
          if (!isPlainObject(parsed)) {
            reject(new ApiError({ code: 'INTERNAL', status: xhr.status, message: '上传响应格式异常' }))
            return
          }
          resolve(parsed)
        } catch {
          reject(new ApiError({ code: 'INTERNAL', status: xhr.status, message: '上传响应无法解析' }))
        }
        return
      }
      reject(
        buildApiError(
          xhr.status,
          xhr.responseText,
          xhr.getResponseHeader('X-Request-Id'),
          parseRetryAfter(xhr.getResponseHeader('Retry-After')),
        ),
      )
    }

    xhr.onerror = (): void => {
      reject(networkErrorFrom(new Error('XMLHttpRequest error')))
    }

    xhr.ontimeout = (): void => {
      reject(new ApiError({ code: 'CLIENT_TIMEOUT', status: 0, message: `上传超时（${timeoutMs}ms）` }))
    }

    xhr.onabort = (): void => {
      reject(new ApiError({ code: 'CLIENT_ABORTED', status: 0, message: '上传已取消' }))
    }

    const form = new FormData()
    form.append('kind', kind)
    form.append('file', blob, opts.filename ?? defaultFilename(kind, blob))
    xhr.send(form)
  })
}

function defaultFilename(kind: AssetKind, blob: Blob): string {
  const mime = blob.type
  if (kind === 'sprite') return 'sprite.png'
  if (kind === 'audio') return mime.includes('webm') ? 'audio.webm' : 'audio.m4a'
  if (mime.includes('webp')) return 'original.webp'
  if (mime.includes('png')) return 'original.png'
  return 'original.jpg'
}

/** GET /api/planes/{id}/download → PNG Blob（前端触发浏览器下载）。 */
export async function downloadPlanePng(id: string): Promise<Blob> {
  return sendBlob(`/api/planes/${encodeURIComponent(id)}/download`, {
    method: 'GET',
    timeoutMs: DEFAULT_UPLOAD_TIMEOUT_MS,
  })
}

// ============================================================================
// 事件
// ============================================================================

export interface PostEventInput {
  eventId: string
  type: EventType
  profileId: string | null
  planeId: string | null
  payload: EventPayload
}

export async function postEvent(
  input: PostEventInput,
): Promise<{ accepted: true } | { duplicate: true }> {
  const body = {
    event_id: input.eventId,
    type: input.type,
    profile_id: input.profileId,
    plane_id: input.planeId,
    payload: toSnake(input.payload),
  }
  const raw = await sendJson<Record<string, unknown>>('/api/events', { method: 'POST', body })
  return raw.duplicate === true ? { duplicate: true } : { accepted: true }
}

// ============================================================================
// 内部：实体映射（wire → camelCase 实体）
// ============================================================================

function profileFromWire(raw: unknown): Profile {
  const o = asRecord(toCamel<unknown>(raw))
  return {
    id: asString(o.id),
    name: asString(o.name),
    color: asString(o.color, '#38bdf8'),
    avatar: asString(o.avatar, '🐳'),
    sort: asNumber(o.sort, 0),
    createdAt: asString(o.createdAt),
    updatedAt: asString(o.updatedAt),
    deletedAt: asNullableString(o.deletedAt),
    version: asNumber(o.version, 1),
  }
}

function planeFromWire(raw: unknown): Plane {
  const o = asRecord(toCamel<unknown>(raw))
  const id = asString(o.id)
  return {
    id,
    clientId: asString(o.clientId, id),
    profileId: asString(o.profileId),
    name: asString(o.name),
    trailColor: asString(o.trailColor, '#38bdf8'),
    soundKind: asSoundKind(o.soundKind),
    // v2：老服务端不返回这两字段 → 'jet' / ''（字段缺失/非法都收敛到默认值）
    flightStyle: normalizeFlightStyle(o.flightStyle),
    contrailColor: normalizeContrailColor(o.contrailColor),
    isActive: toBool(o.isActive),
    isSample: toBool(o.isSample),
    createdAt: asString(o.createdAt),
    updatedAt: asString(o.updatedAt),
    deletedAt: asNullableString(o.deletedAt),
    version: asNumber(o.version, 1),
    // 本地派生字段：服务端不下发，先给默认值；由 db / getPlane 的 assets 填充
    spriteUrl: asNullableString(o.spriteUrl),
    audioUrl: asNullableString(o.audioUrl),
    rotation: asNumber(o.rotation, 0),
    flipH: toBool(o.flipH),
    muted: toBool(o.muted),
    syncState: 'synced',
    // list?with_assets=true / detail 端点才带；缺省时为空数组
    assets: asArray(o.assets).map(assetFromWire),
  }
}

function assetFromWire(raw: unknown): PlaneAsset {
  const o = asRecord(toCamel<unknown>(raw))
  return {
    id: asString(o.id),
    planeId: asString(o.planeId),
    kind: asAssetKind(o.kind),
    path: asString(o.path),
    bytes: asNumber(o.bytes, 0),
    sha256: asString(o.sha256),
    mime: asString(o.mime, 'application/octet-stream'),
    createdAt: asString(o.createdAt),
    deletedAt: asNullableString(o.deletedAt),
    url: asString(o.url),
  }
}

/** 用素材列表补齐 plane 的 spriteUrl / audioUrl（服务端 Plane 本身不带 URL）。 */
function applyAssetUrls(plane: Plane, assets: readonly PlaneAsset[]): Plane {
  let spriteUrl = plane.spriteUrl
  let audioUrl = plane.audioUrl
  for (const asset of assets) {
    if (asset.kind === 'sprite') {
      spriteUrl = asset.url
    } else if (asset.kind === 'audio') {
      audioUrl = asset.url
    }
  }
  return { ...plane, spriteUrl, audioUrl }
}

// ============================================================================
// 内部：杂项工具
// ============================================================================

function buildQuery(params: Record<string, string | number | boolean | null | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) {
      continue
    }
    search.set(key, typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value))
  }
  const query = search.toString()
  return query.length > 0 ? `?${query}` : ''
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function asSoundKind(value: unknown): Plane['soundKind'] {
  if (value === 'jet' || value === 'prop' || value === 'magic' || value === 'recorded') {
    return value
  }
  return 'jet'
}

function asAssetKind(value: unknown): PlaneAsset['kind'] {
  if (value === 'sprite' || value === 'original' || value === 'audio') {
    return value
  }
  return 'sprite'
}
