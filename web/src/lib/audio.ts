/**
 * 彩绘飞翔 · 音频引擎（T09）
 *
 * 契约权威：CONTRACT.md §B.9（导出签名逐字照抄）+ IMPL-ADDENDUM A5（录音 ≤512KB）。
 *
 * 设计要点（iOS 硬约束，§B.9 细 5）：
 * - AudioContext 只在首次用户手势后创建（`ensureAudio` 由点击回调触发）；
 *   模块顶层绝不 new，否则 iOS 会 suspend 且不再恢复。
 * - 三种合成音纯 Web Audio 合成，无外部音频文件；听感对齐 `sketch_flight_mvp.html`
 *   的 `playEngineSound()` / `playCollectChime()`。
 * - 录音用 `MediaRecorder`（mp4 → webm 降级），时长用 `performance.now()` 计时，
 *   不用音频时钟；无权限 / 不支持时**不抛未捕获异常**，返回 `mime === null` 的 handle。
 * - `stopAll()` 停播放 + 停录音 + 清定时器，但**不 close AudioContext**（契约 §B.9）。
 */

import type { SoundKind, SynthSoundKind } from '../types'

/* ========================================================================== */
/* 契约常量                                                                   */
/* ========================================================================== */

/** 录音时长硬上限（SPEC P11 / D-05）。 */
export const RECORD_MAX_MS = 3000

/**
 * 录音 MIME 偏好顺序（SPEC FR-24：mp4 优先，webm 降级）。
 *
 * 说明：契约 §B.9 的注释示例为 `['audio/mp4','audio/webm','audio/ogg']`（只选前两个），
 * 任务书要求中间补 `audio/webm;codecs=opus`。此处取并集——`pickAudioMime()` 只会
 * 返回 `'audio/mp4' | 'audio/webm'`，`audio/ogg` 永不返回。
 */
export const MIME_PREFERENCE: readonly string[] = Object.freeze([
  'audio/mp4',
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg',
])

/** 三种内置合成音（3 选 1 卡片顺序）。 */
export const SYNTH_KINDS: readonly SynthSoundKind[] = Object.freeze([
  'jet',
  'prop',
  'magic',
] as const)

/** 运行时可用录音容器（不含 codecs 字符串，便于拼扩展名 / 传给后端）。 */
export type RecordedMime = 'audio/mp4' | 'audio/webm'

/** 录音句柄（CONTRACT §B.9 逐字）。 */
export interface RecorderHandle {
  /** null = 不支持录音（将走合成音） */
  readonly mime: RecordedMime | null
  /** performance.now() */
  readonly startedAt: number
  /** 停止并返回 Blob（≤3s，自动截断）；无权限 / 无 MediaRecorder → resolve(null)。 */
  stop(): Promise<Blob | null>
  /** 立即停止并丢弃结果。 */
  cancel(): void
  /** 倒计时回调（每 ~100ms 一次，参数为**剩余毫秒**）；返回取消订阅。 */
  onTick(cb: (msLeft: number) => void): () => void
}

/** 仅测试用注入点（CONTRACT §B.9）。 */
export interface AudioTestHooks {
  createContext?: () => AudioContext
  createRecorder?: (stream: MediaStream, mime: string) => MediaRecorder
}

/* ========================================================================== */
/* 模块内状态                                                                 */
/* ========================================================================== */

type AudioContextCtor = new () => AudioContext

const RECORD_TICK_MS = 100
const NOISE_DURATION_S = 0.7
/** 白噪声 buffer 缓存（同一 sampleRate 复用；AudioBuffer 可跨 context 使用）。 */
let noiseBuffer: AudioBuffer | null = null
let audioContext: AudioContext | null = null
let muted = false
let audioHooks: AudioTestHooks = {}

/** 所有已排程的合成音节点（stopAll 时统一 stop）。 */
const liveSources = new Set<AudioScheduledSourceNode>()
/** 正在播放的录音（同一时刻只保留一条）。 */
let playingRecord: AudioBufferSourceNode | null = null
/** 进行中的录音会话（stopAll 时统一 cancel）。 */
const activeSessions = new Set<RecordingSession>()

/* ========================================================================== */
/* AudioContext 生命周期                                                      */
/* ========================================================================== */

function createAudioContext(): AudioContext | null {
  if (audioHooks.createContext) {
    try {
      return audioHooks.createContext()
    } catch {
      return null
    }
  }
  if (typeof window === 'undefined') return null
  const win = window as unknown as {
    AudioContext?: AudioContextCtor
    webkitAudioContext?: AudioContextCtor
  }
  const Ctor = win.AudioContext ?? win.webkitAudioContext
  if (!Ctor) return null
  try {
    return new Ctor()
  } catch {
    return null
  }
}

/** 懒建单例并尝试 resume（同步版；供 playChime 等同步入口使用）。 */
function getContext(): AudioContext | null {
  if (audioContext && audioContext.state === 'closed') audioContext = null
  if (!audioContext) audioContext = createAudioContext()
  const ctx = audioContext
  if (!ctx) return null
  if (ctx.state === 'suspended') {
    // iOS：只有用户手势内 resume 才会成功；失败时保持 suspended，下次手势再试
    void ctx.resume().catch(() => undefined)
  }
  return ctx
}

/** 必须在用户手势内调用；重复调用返回同一 AudioContext，并 resume()（iOS 要求）。 */
export async function ensureAudio(): Promise<AudioContext> {
  const ctx = getContext()
  if (!ctx) throw new Error('AUDIO_UNSUPPORTED')
  if (ctx.state === 'suspended') {
    try {
      await ctx.resume()
    } catch {
      // 非手势上下文 resume 被拒是预期行为；保持现有状态，不向上抛
    }
  }
  return ctx
}

/** AudioContext 是否已创建且处于 running。 */
export function isAudioReady(): boolean {
  return audioContext !== null && audioContext.state === 'running'
}

/** 全局静音（FR-43）；true 时 play* 全部 no-op，并立刻静音正在播放的声音。 */
export function setMuted(next: boolean): void {
  muted = Boolean(next)
  if (muted) stopPlayback()
}

/** 当前是否全局静音。 */
export function isMuted(): boolean {
  return muted
}

/* ========================================================================== */
/* 播放基础设施                                                               */
/* ========================================================================== */

function trackSource<T extends AudioScheduledSourceNode>(node: T): T {
  liveSources.add(node)
  node.onended = () => {
    liveSources.delete(node)
  }
  return node
}

function stopPlayback(): void {
  for (const node of liveSources) {
    try {
      node.stop()
    } catch {
      // 已结束的节点 stop() 会抛 InvalidStateError：忽略
    }
  }
  liveSources.clear()
  playingRecord = null
}

function getNoiseBuffer(ctx: AudioContext): AudioBuffer {
  if (!noiseBuffer || noiseBuffer.sampleRate !== ctx.sampleRate) {
    const length = Math.max(1, Math.ceil(ctx.sampleRate * NOISE_DURATION_S))
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate)
    const data = buffer.getChannelData(0)
    for (let i = 0; i < length; i += 1) data[i] = Math.random() * 2 - 1
    noiseBuffer = buffer
  }
  return noiseBuffer
}

/* ========================================================================== */
/* 合成音（三种）                                                             */
/* ========================================================================== */

/**
 * 喷气呼啸：白噪声 + bandpass 扫频 + 增益包络（MVP `playEngineSound` 直译），
 * 叠一层低音量锯齿扫频（契约 B.9-4「锯齿扫频 + 噪声呼啸」）。
 */
function synthJet(ctx: AudioContext, startAt: number): void {
  const noise = trackSource(ctx.createBufferSource())
  noise.buffer = getNoiseBuffer(ctx)

  const bandpass = ctx.createBiquadFilter()
  bandpass.type = 'bandpass'
  bandpass.Q.value = 2.2
  bandpass.frequency.setValueAtTime(280, startAt)
  bandpass.frequency.exponentialRampToValueAtTime(1500, startAt + 0.28)
  bandpass.frequency.exponentialRampToValueAtTime(420, startAt + 0.65)

  const noiseGain = ctx.createGain()
  noiseGain.gain.setValueAtTime(0.001, startAt)
  noiseGain.gain.linearRampToValueAtTime(0.22, startAt + 0.14)
  noiseGain.gain.exponentialRampToValueAtTime(0.001, startAt + 0.66)

  noise.connect(bandpass)
  bandpass.connect(noiseGain)
  noiseGain.connect(ctx.destination)
  noise.start(startAt)
  noise.stop(startAt + NOISE_DURATION_S)

  const saw = trackSource(ctx.createOscillator())
  saw.type = 'sawtooth'
  saw.frequency.setValueAtTime(180, startAt)
  saw.frequency.exponentialRampToValueAtTime(720, startAt + 0.3)
  saw.frequency.exponentialRampToValueAtTime(260, startAt + 0.68)

  const sawGain = ctx.createGain()
  sawGain.gain.setValueAtTime(0.0005, startAt)
  sawGain.gain.linearRampToValueAtTime(0.045, startAt + 0.12)
  sawGain.gain.exponentialRampToValueAtTime(0.0005, startAt + 0.7)

  saw.connect(sawGain)
  sawGain.connect(ctx.destination)
  saw.start(startAt)
  saw.stop(startAt + 0.72)
}

/**
 * 螺旋桨：低频锯齿（110→195Hz）+ 方波 LFO 10Hz 调幅（AM 脉冲），短衰减。
 */
function synthProp(ctx: AudioContext, startAt: number): void {
  const osc = trackSource(ctx.createOscillator())
  osc.type = 'sawtooth'
  osc.frequency.setValueAtTime(110, startAt)
  osc.frequency.exponentialRampToValueAtTime(195, startAt + 0.45)

  const gain = ctx.createGain()
  gain.gain.setValueAtTime(0.001, startAt)
  gain.gain.linearRampToValueAtTime(0.12, startAt + 0.06)
  gain.gain.exponentialRampToValueAtTime(0.001, startAt + 0.58)

  // AM：8~12Hz 方波 LFO 调制增益，形成「突突突」螺旋桨脉冲
  const pulse = trackSource(ctx.createOscillator())
  pulse.type = 'square'
  pulse.frequency.setValueAtTime(10, startAt)
  const pulseDepth = ctx.createGain()
  pulseDepth.gain.value = 0.055
  pulse.connect(pulseDepth)
  pulseDepth.connect(gain.gain)

  osc.connect(gain)
  gain.connect(ctx.destination)
  osc.start(startAt)
  pulse.start(startAt)
  osc.stop(startAt + 0.6)
  pulse.stop(startAt + 0.6)
}

/**
 * 魔法星尘：四音上行琶音（523.25/659.25/783.99/1046.5Hz，契约逐字）
 * + 高音正弦闪烁滑音 + 短衰减垫音。
 */
function synthMagic(ctx: AudioContext, startAt: number): void {
  const notes = [523.25, 659.25, 783.99, 1046.5]
  notes.forEach((freq, index) => {
    const at = startAt + index * 0.06
    const osc = trackSource(ctx.createOscillator())
    osc.type = 'triangle'
    osc.frequency.setValueAtTime(freq, at)
    const gain = ctx.createGain()
    gain.gain.setValueAtTime(0.001, at)
    gain.gain.linearRampToValueAtTime(0.14, at + 0.03)
    gain.gain.exponentialRampToValueAtTime(0.001, at + 0.35)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start(at)
    osc.stop(at + 0.38)
  })

  const sparkles: readonly { at: number; from: number; to: number; level: number }[] = [
    { at: startAt + 0.18, from: 1567.98, to: 2093, level: 0.05 },
    { at: startAt + 0.32, from: 2093, to: 2637.02, level: 0.035 },
  ]
  for (const sparkle of sparkles) {
    const osc = trackSource(ctx.createOscillator())
    osc.type = 'sine'
    osc.frequency.setValueAtTime(sparkle.from, sparkle.at)
    osc.frequency.exponentialRampToValueAtTime(sparkle.to, sparkle.at + 0.22)
    const gain = ctx.createGain()
    gain.gain.setValueAtTime(0.0005, sparkle.at)
    gain.gain.linearRampToValueAtTime(sparkle.level, sparkle.at + 0.02)
    gain.gain.exponentialRampToValueAtTime(0.0005, sparkle.at + 0.24)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start(sparkle.at)
    osc.stop(sparkle.at + 0.26)
  }

  // 上行滑音垫（多正弦滑音）
  const glide = trackSource(ctx.createOscillator())
  glide.type = 'sine'
  glide.frequency.setValueAtTime(261.63, startAt)
  glide.frequency.exponentialRampToValueAtTime(1046.5, startAt + 0.5)
  const glideGain = ctx.createGain()
  glideGain.gain.setValueAtTime(0.0005, startAt)
  glideGain.gain.linearRampToValueAtTime(0.03, startAt + 0.06)
  glideGain.gain.exponentialRampToValueAtTime(0.0005, startAt + 0.55)
  glide.connect(glideGain)
  glideGain.connect(ctx.destination)
  glide.start(startAt)
  glide.stop(startAt + 0.58)
}

function playSynth(ctx: AudioContext, kind: SynthSoundKind): void {
  const startAt = ctx.currentTime + 0.01
  if (kind === 'prop') {
    synthProp(ctx, startAt)
    return
  }
  if (kind === 'magic') {
    synthMagic(ctx, startAt)
    return
  }
  synthJet(ctx, startAt)
}

/* ========================================================================== */
/* 对外播放 API                                                               */
/* ========================================================================== */

/** 运行时可用的录音 MIME：mp4 → webm → null（SPEC FR-24）。 */
export function pickAudioMime(): RecordedMime | null {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return null
  }
  for (const mime of MIME_PREFERENCE) {
    let supported = false
    try {
      supported = MediaRecorder.isTypeSupported(mime)
    } catch {
      supported = false
    }
    if (!supported) continue
    if (mime === 'audio/mp4') return 'audio/mp4'
    if (mime.startsWith('audio/webm')) return 'audio/webm'
  }
  return null
}

async function playRecordedBlob(ctx: AudioContext, blob: Blob): Promise<boolean> {
  try {
    const buffer = await ctx.decodeAudioData(await blob.arrayBuffer())
    if (muted) return true
    if (playingRecord) {
      try {
        playingRecord.stop()
      } catch {
        // 已结束：忽略
      }
      playingRecord = null
    }
    const source = trackSource(ctx.createBufferSource())
    source.buffer = buffer
    const gain = ctx.createGain()
    gain.gain.value = 0.95
    source.connect(gain)
    gain.connect(ctx.destination)
    source.onended = () => {
      liveSources.delete(source)
      if (playingRecord === source) playingRecord = null
    }
    playingRecord = source
    source.start()
    return true
  } catch {
    // 解码失败（如 Safari 对 webm）→ 由调用方回退合成音
    return false
  }
}

/** 播放引擎声：kind==='recorded' 且有 blob → 播放录制；否则按 kind 合成；muted → 立即返回。 */
export async function playEngine(kind: SoundKind, blob: Blob | null): Promise<void> {
  if (muted) return
  const ctx = getContext()
  if (!ctx) return
  if (kind === 'recorded' && blob) {
    const played = await playRecordedBlob(ctx, blob)
    if (played) return
  }
  playSynth(ctx, kind === 'recorded' ? 'jet' : kind)
}

/** 五声音阶（C D E G A C，score 越高音越高）。 */
const CHIME_NOTES = [523.25, 587.33, 659.25, 783.99, 880, 1046.5] as const

/**
 * 得分提示音：star=单音 +1；ring=三音和弦 +3（FR-40）。
 * 和弦取五声音阶 `[x, x+2, x+3]`（C-E-G 型），分数越高整体移调越高。
 */
export function playChime(score: number): void {
  if (muted) return
  const ctx = getContext()
  if (!ctx) return
  const startAt = ctx.currentTime + 0.01
  const safeScore = Number.isFinite(score) ? Math.max(1, Math.min(5, Math.round(score))) : 1
  let notes: readonly number[]
  if (safeScore >= 3) {
    const base = Math.min(2, safeScore - 3)
    notes = [CHIME_NOTES[base], CHIME_NOTES[base + 2], CHIME_NOTES[base + 3]]
  } else {
    notes = [CHIME_NOTES[safeScore - 1]]
  }
  const chord = notes.length > 1
  notes.forEach((freq, index) => {
    const at = startAt + index * (chord ? 0.045 : 0)
    const osc = trackSource(ctx.createOscillator())
    osc.type = 'sine'
    osc.frequency.setValueAtTime(freq, at)
    const gain = ctx.createGain()
    gain.gain.setValueAtTime(0.12, at)
    gain.gain.exponentialRampToValueAtTime(0.0005, at + 0.28)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start(at)
    osc.stop(at + 0.3)
  })
}

/* ========================================================================== */
/* 录音                                                                       */
/* ========================================================================== */

function clampRecordMs(value: number): number {
  if (!Number.isFinite(value)) return RECORD_MAX_MS
  return Math.max(RECORD_TICK_MS * 2, Math.min(RECORD_MAX_MS, Math.round(value)))
}

function stopStream(stream: MediaStream | null): void {
  if (!stream) return
  try {
    stream.getTracks().forEach((track) => track.stop())
  } catch {
    // 流可能已被浏览器回收：忽略
  }
}

function createRecorder(stream: MediaStream, mime: RecordedMime): MediaRecorder {
  if (audioHooks.createRecorder) return audioHooks.createRecorder(stream, mime)
  return new MediaRecorder(stream, { mimeType: mime })
}

/** 无权限 / 不支持时的降级 handle：mime=null，stop() resolve(null)。 */
function createUnsupportedHandle(): RecorderHandle {
  return {
    mime: null,
    startedAt: performance.now(),
    stop: () => Promise.resolve(null),
    cancel: () => undefined,
    onTick: () => () => undefined,
  }
}

/**
 * 一次录音会话：100ms 计时 + 到点自动 stop + 事件分发。
 * 内部自建 MediaStream（由 startRecording 传入），失败一律 resolve(null) 不抛。
 */
class RecordingSession {
  readonly handle: RecorderHandle
  private readonly mime: RecordedMime
  private readonly startedAt: number
  private readonly maxMs: number
  private readonly tickers = new Set<(msLeft: number) => void>()
  private readonly chunks: Blob[] = []
  private readonly recorder: MediaRecorder
  private readonly stream: MediaStream
  private timer: number | null = null
  private finished = false
  private canceled = false
  private readonly blobPromise: Promise<Blob | null>
  private settle: (blob: Blob | null) => void = () => undefined

  constructor(stream: MediaStream, recorder: MediaRecorder, mime: RecordedMime, maxMs: number) {
    this.stream = stream
    this.recorder = recorder
    this.mime = mime
    this.maxMs = maxMs
    this.startedAt = performance.now()

    this.blobPromise = new Promise<Blob | null>((resolve) => {
      this.settle = resolve
    })

    this.handle = {
      mime: this.mime,
      startedAt: this.startedAt,
      stop: () => this.finish(),
      cancel: () => this.cancel(),
      onTick: (cb) => this.onTick(cb),
    }

    recorder.ondataavailable = (event: BlobEvent) => {
      if (event.data && event.data.size > 0) this.chunks.push(event.data)
    }
    recorder.onerror = () => {
      this.canceled = true
      void this.finish()
    }
    stream.getAudioTracks().forEach((track) => {
      track.onended = () => {
        void this.finish()
      }
    })

    try {
      // timeslice=100ms：每 100ms 抛一次 dataavailable，保证 stop 时数据已就绪
      recorder.start(RECORD_TICK_MS)
    } catch {
      this.canceled = true
      void this.finish()
      return
    }
    if (typeof window !== 'undefined') {
      this.timer = window.setInterval(this.tick, RECORD_TICK_MS)
    }
    activeSessions.add(this)
  }

  private msLeft(): number {
    return Math.max(0, Math.round(this.maxMs - (performance.now() - this.startedAt)))
  }

  private emit(msLeft: number): void {
    for (const cb of [...this.tickers]) {
      try {
        cb(msLeft)
      } catch {
        // 订阅者异常不影响录音本身
      }
    }
  }

  private tick = (): void => {
    const left = this.msLeft()
    this.emit(left)
    if (left <= 0) void this.finish()
  }

  private onTick(cb: (msLeft: number) => void): () => void {
    this.tickers.add(cb)
    try {
      cb(this.msLeft())
    } catch {
      // 首次回调异常忽略
    }
    return () => {
      this.tickers.delete(cb)
    }
  }

  cancel(): void {
    this.canceled = true
    void this.finish()
  }

  private finish(): Promise<Blob | null> {
    if (!this.finished) {
      this.finished = true
      if (this.timer !== null) {
        window.clearInterval(this.timer)
        this.timer = null
      }
      void this.stopRecorder().then(() => this.complete())
    }
    return this.blobPromise
  }

  private stopRecorder(): Promise<void> {
    const recorder = this.recorder
    if (!recorder || recorder.state === 'inactive') return Promise.resolve()
    return new Promise<void>((resolve) => {
      let settled = false
      const settleOnce = (): void => {
        if (settled) return
        settled = true
        resolve()
      }
      try {
        recorder.addEventListener('stop', settleOnce, { once: true })
        recorder.stop()
      } catch {
        settleOnce()
      }
      // 兜底：个别浏览器 stop 事件不触发时最多等 500ms
      window.setTimeout(settleOnce, 500)
    })
  }

  private complete(): void {
    activeSessions.delete(this)
    stopStream(this.stream)
    this.emit(0)
    if (this.canceled || this.chunks.length === 0) {
      this.settle(null)
      return
    }
    try {
      const actualType = this.chunks.find((chunk) => chunk.type)?.type ?? this.mime
      const blob = new Blob(this.chunks, { type: actualType })
      this.settle(blob.size > 0 ? blob : null)
    } catch {
      this.settle(null)
    }
  }
}

/**
 * 开始录音：内部自建 MediaStream；maxMs 默认 RECORD_MAX_MS；到达上限自动 stop()。
 * 无权限 / 不支持 → resolve 一个 `mime === null` 的 handle（stop() resolve null），不抛异常。
 */
export async function startRecording(maxMs: number = RECORD_MAX_MS): Promise<RecorderHandle> {
  const limit = clampRecordMs(maxMs)
  const mime = pickAudioMime()
  if (mime === null) return createUnsupportedHandle()
  if (typeof navigator === 'undefined' || !navigator.mediaDevices) return createUnsupportedHandle()
  const { mediaDevices } = navigator
  if (typeof mediaDevices.getUserMedia !== 'function') return createUnsupportedHandle()

  let stream: MediaStream | null = null
  try {
    stream = await mediaDevices.getUserMedia({ audio: true })
    const recorder = createRecorder(stream, mime)
    return new RecordingSession(stream, recorder, mime, limit).handle
  } catch {
    // NotAllowedError / NotFoundError / NotReadableError / 构造失败：统一降级
    stopStream(stream)
    return createUnsupportedHandle()
  }
}

/* ========================================================================== */
/* 停止 / 测试钩子                                                            */
/* ========================================================================== */

/** 停止所有音频（页面切换 / unmount）：停掉正在播放的 blob、断开 source、清定时器；不 close AudioContext。 */
export function stopAll(): void {
  stopPlayback()
  for (const session of [...activeSessions]) session.cancel()
  activeSessions.clear()
}

/** 仅测试用：注入 AudioContext / MediaRecorder 工厂（传 {} 恢复）。 */
export function __setAudioTestHooks(hooks: AudioTestHooks): void {
  audioHooks = { ...hooks }
}
