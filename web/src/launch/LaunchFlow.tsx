/**
 * LaunchFlow —— 发射大模态（T09 · CONTRACT §B.13 / FR-20~FR-27 / UI.md §2.4）
 *
 * props 权威：CONTRACT.md §B.13 `LaunchFlowProps`（逐字）。一个模态串起完整发射流程：
 * 渐变标题条「起飞前校准机头」→ 校准预览 + 三个 45° 变换按钮 → 命名（预填随机童趣名）
 * → 录音（≤3s，无权限降级）→ 3 选 1 合成音 → 全宽「发射起飞！」。
 *
 * 发射流水线（本组件负责，**不写 DB**——上层拿到 payload 后落库 / outbox / 广播）：
 *   1. `prepareSprite`：composeCalibration（旋转/翻转 + 裁透明边 + 长边 ≤512）→ buildSprite（PNG ≤128KB）
 *   2. 录音有效（非空且 ≤512KB）→ `soundKind='recorded'` + `audio=Blob`；否则用所选取合成音
 *   3. 组装 `LocalPlane`（id/clientId/rotation/flipH/trailColor/flightStyle/contrailColor/syncState='pending'…）
 *   4. `onLaunched(payload)`；`busy` 防重复点击；失败中文 toast 且**不关闭弹窗**。
 *
 * v2（文档 §4.1 / §4.2）：
 *   - 打开流程 / `art` 变化时用 `extractDominantColor(art.canvas)` 自动提取画作主色，写入
 *     `cal.contrailColor`（提取失败 / 全灰白黑由 lib/color.ts 回退 #38bdf8）；
 *   - 校准弹窗里的 4 选 1 飞行风格与拉烟色微调都经 `onStateChange` 写回 `CalibrationState`，
 *     发射时落进 `LocalPlane.flightStyle` / `LocalPlane.contrailColor`（`trailColor` 仍按主题）。
 *
 * 对上层的小提示：payload 额外附带 `spriteBlob` / `audioMime` / `source`（运行时字段，
 * TS 类型仍是契约的 `LaunchPayload`），落库时可直接复用，避免二次 PNG 重编码。
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type {
  CalibrationState,
  LaunchPayload,
  LocalPlane,
  SkyThemeId,
  SoundKind,
  SynthSoundKind,
} from '../types'
import {
  RECORD_MAX_MS,
  ensureAudio,
  playEngine,
  startRecording,
  stopAll,
} from '../lib/audio'
import type { RecorderHandle } from '../lib/audio'
import { CONTRAIL_FALLBACK_COLOR, extractDominantColor } from '../lib/color'
import { newPlaneId } from '../lib/id'
import {
  NAME_MAX_LENGTH,
  isValidPlaneName,
  normalizePlaneName,
  randomName,
} from '../lib/names'
import { BigButton, Rocket, X, pushToast } from '../ui'
import { CalibrationDialog, prepareSprite } from './CalibrationDialog'
import { NameField } from './NameField'
import { RecordButton } from './RecordButton'
import type { RecordStatus } from './RecordButton'
import { SynthPicker } from './SynthPicker'

/** 录音体积上限（IMPL-ADDENDUM A5：audio ≤512KB；超出回退合成音）。 */
export const AUDIO_MAX_BYTES = 512 * 1024

/** 主题 → 拉烟色（Plane.trailColor；day 取契约示例 #38bdf8）。 */
const TRAIL_COLORS: Record<SkyThemeId, string> = {
  day: '#38bdf8',
  sunset: '#f43f5e',
  aurora: '#34d399',
  night: '#c7d2fe',
}

export interface LaunchFlowProps {
  open: boolean
  profileId: string
  art: { canvas: HTMLCanvasElement; spriteBlob: Blob; source: 'draw' | 'photo' } | null
  /** 最近 3 个名字（随机取名时避开） */
  recentNames: readonly string[]
  currentTheme: SkyThemeId
  onCancel(): void
  /** 成功后由上层写入 DB / outbox / skyEngine.launch() */
  onLaunched(payload: LaunchPayload): void
}

/** 运行时附加字段（不改变契约类型；供上层落库复用已编码的 PNG / 录音 MIME）。 */
export interface LaunchHandoffExtras {
  spriteBlob: Blob
  audioMime: string | null
  source: 'draw' | 'photo'
}

/** 实际传给 `onLaunched` 的对象：契约 LaunchPayload + 可选运行时字段。 */
export type LaunchHandoff = LaunchPayload & Partial<LaunchHandoffExtras>

function createInitialCalibration(): CalibrationState {
  return {
    open: true,
    rotation45: 0,
    flipH: false,
    name: '',
    recBlob: null,
    recMime: null,
    synth: 'jet',
    // v2：飞行风格默认喷气机；拉烟色先留空，打开流程后由 art.canvas 自动提取覆盖
    flightStyle: 'jet',
    contrailColor: '',
    busy: false,
  }
}

/** PNG Blob → HTMLImageElement（onload 后 revoke URL，与 lib/image.ts 同一模式）。 */
function blobToImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const url = URL.createObjectURL(blob)
    const image = new Image()
    image.decoding = 'async'
    image.onload = () => {
      URL.revokeObjectURL(url)
      resolve(image)
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('SPRITE_DECODE_FAILED'))
    }
    image.src = url
  })
}

export function LaunchFlow({
  open,
  profileId,
  art,
  recentNames,
  currentTheme,
  onCancel,
  onLaunched,
}: LaunchFlowProps) {
  const titleId = useId()
  const panelRef = useRef<HTMLDivElement | null>(null)
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)

  const [cal, setCal] = useState<CalibrationState>(createInitialCalibration)
  const [recStatus, setRecStatus] = useState<RecordStatus>('idle')
  const [recording, setRecording] = useState(false)
  const [msLeft, setMsLeft] = useState(RECORD_MAX_MS)
  const [recordedMs, setRecordedMs] = useState(0)
  const [recPlaying, setRecPlaying] = useState(false)
  const [previewingSynth, setPreviewingSynth] = useState<SynthSoundKind | null>(null)
  /** v2：自动提取到的画作主色（用户手动换色不改它，用于校准弹窗调色板首位与提取提示）。 */
  const [autoContrailColor, setAutoContrailColor] = useState(CONTRAIL_FALLBACK_COLOR)

  const patchCal = useCallback((patch: Partial<CalibrationState>) => {
    setCal((prev) => ({ ...prev, ...patch }))
  }, [])

  /* ---------------- 生命周期守卫 ---------------- */
  const openRef = useRef(open)
  openRef.current = open
  const launchedRef = useRef(false)
  const wasOpenRef = useRef(false)
  const fallbackNameRef = useRef('')
  const recentNamesRef = useRef(recentNames)
  recentNamesRef.current = recentNames

  /* ---------------- 录音会话 refs ---------------- */
  const handleRef = useRef<RecorderHandle | null>(null)
  const tickUnsubRef = useRef<(() => void) | null>(null)
  const requestingRef = useRef(false)
  const synthTimerRef = useRef<number | null>(null)
  const recTimerRef = useRef<number | null>(null)

  /* ---------------- 打开时初始化（预填随机童趣名，避开最近 3 个） ---------------- */
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      return
    }
    if (wasOpenRef.current) return
    wasOpenRef.current = true
    launchedRef.current = false
    const fallback = randomName(recentNamesRef.current)
    fallbackNameRef.current = fallback
    setCal({ ...createInitialCalibration(), name: fallback })
    setRecStatus('idle')
    setRecording(false)
    setMsLeft(RECORD_MAX_MS)
    setRecordedMs(0)
    setRecPlaying(false)
    setPreviewingSynth(null)
  }, [open])

  /* ---------------- v2：自动提取画作主色 → 拉烟色（文档 §4.2） ---------------- */
  useEffect(() => {
    if (!open || art === null) return
    let color = CONTRAIL_FALLBACK_COLOR
    try {
      // 过滤灰/白/黑后按色相众数桶取主色；全灰白黑 / 空图内部自动回退 #38bdf8
      color = extractDominantColor(art.canvas)
    } catch {
      // 画布不可读 / 环境不支持：仍用兜底色，不阻断发射流程
      color = CONTRAIL_FALLBACK_COLOR
    }
    setAutoContrailColor(color)
    // 只在「打开流程 / art 变化」时自动覆盖；用户点按微调后不会被再次冲掉
    setCal((prev) => ({ ...prev, contrailColor: color }))
  }, [open, art])

  /* ---------------- 关闭 / 卸载时收尾（停录音、停试听；已发射则保留引擎声） ---------------- */
  useEffect(() => {
    if (open) return
    tickUnsubRef.current?.()
    tickUnsubRef.current = null
    handleRef.current?.cancel()
    handleRef.current = null
    setRecording(false)
    setRecStatus('idle')
  }, [open])

  useEffect(() => {
    return () => {
      tickUnsubRef.current?.()
      tickUnsubRef.current = null
      handleRef.current?.cancel()
      handleRef.current = null
      if (synthTimerRef.current !== null) window.clearTimeout(synthTimerRef.current)
      if (recTimerRef.current !== null) window.clearTimeout(recTimerRef.current)
      // 未发射就关闭：把残留的合成音 / 试听一并停掉；已发射则让进入天空的引擎声继续
      if (!launchedRef.current) stopAll()
    }
  }, [])

  /* ---------------- 模态：body 滚动锁 + 焦点管理 + ESC ---------------- */
  useEffect(() => {
    if (!open) return
    const previousActive =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    const prevOverflow = document.body.style.overflow
    const prevTouchAction = document.body.style.touchAction
    document.body.style.overflow = 'hidden'
    document.body.style.touchAction = 'none'
    const timer = window.setTimeout(() => closeButtonRef.current?.focus(), 0)
    return () => {
      window.clearTimeout(timer)
      document.body.style.overflow = prevOverflow
      document.body.style.touchAction = prevTouchAction
      previousActive?.focus?.()
    }
  }, [open])

  /* ---------------- 录音 ---------------- */
  const finishRecording = useCallback(async (handle: RecorderHandle, autoStopped: boolean) => {
    tickUnsubRef.current?.()
    tickUnsubRef.current = null
    const wallMs = Math.max(0, Math.round(performance.now() - handle.startedAt))
    let blob: Blob | null = null
    try {
      blob = await handle.stop()
    } catch {
      blob = null
    }
    if (handleRef.current === handle) handleRef.current = null
    setRecording(false)
    setMsLeft(0)

    if (!blob || blob.size === 0) {
      setRecStatus('denied')
      patchCal({ recBlob: null, recMime: null, synth: 'jet' })
      pushToast('没有麦克风权限，用内置音效也能起飞', 'warn')
      return
    }
    if (blob.size > AUDIO_MAX_BYTES) {
      setRecStatus('idle')
      patchCal({ recBlob: null, recMime: null })
      pushToast('录音太长啦，先用内置音效起飞吧', 'warn')
      return
    }
    setRecordedMs(Math.min(RECORD_MAX_MS, wallMs))
    setRecStatus('recorded')
    patchCal({ recBlob: blob, recMime: blob.type || handle.mime || null })
    if (autoStopped) pushToast('最多 3 秒，已经帮你剪好了', 'info')
  }, [patchCal])

  const beginRecording = useCallback(() => {
    if (requestingRef.current || handleRef.current) return
    requestingRef.current = true
    tickUnsubRef.current?.()
    tickUnsubRef.current = null
    setRecPlaying(false)
    patchCal({ recBlob: null, recMime: null })
    setRecStatus('requesting')
    setMsLeft(RECORD_MAX_MS)
    setRecordedMs(0)

    void (async () => {
      let handle: RecorderHandle | null = null
      try {
        handle = await startRecording(RECORD_MAX_MS)
      } catch {
        handle = null
      }
      requestingRef.current = false
      // 等权限期间弹窗被关掉 / 已发射：立刻丢弃这次录音
      if (!openRef.current || launchedRef.current) {
        handle?.cancel()
        return
      }
      if (!handle || handle.mime === null) {
        setRecStatus('denied')
        patchCal({ synth: 'jet' })
        pushToast('没有麦克风权限，用内置音效也能起飞', 'warn')
        return
      }
      handleRef.current = handle
      setRecording(true)
      setRecStatus('recording')
      tickUnsubRef.current = handle.onTick((left) => {
        setMsLeft(left)
        if (left > 0) return
        const current = handleRef.current
        if (current) void finishRecording(current, true)
      })
    })()
  }, [finishRecording, patchCal])

  const cancelRecording = useCallback(() => {
    tickUnsubRef.current?.()
    tickUnsubRef.current = null
    const handle = handleRef.current
    handleRef.current = null
    handle?.cancel()
    setRecording(false)
    setRecStatus('idle')
    setMsLeft(RECORD_MAX_MS)
  }, [])

  const stopRecording = useCallback(() => {
    const handle = handleRef.current
    if (!handle) return
    void finishRecording(handle, false)
  }, [finishRecording])

  const reRecord = useCallback(() => {
    cancelRecording()
    setRecordedMs(0)
    beginRecording()
  }, [beginRecording, cancelRecording])

  /* ---------------- 试听 ---------------- */
  const previewSynth = useCallback((kind: SynthSoundKind) => {
    // iOS：必须在用户手势内创建 / resume AudioContext
    void ensureAudio().catch(() => undefined)
    void playEngine(kind, null)
    setPreviewingSynth(kind)
    if (synthTimerRef.current !== null) window.clearTimeout(synthTimerRef.current)
    synthTimerRef.current = window.setTimeout(() => {
      synthTimerRef.current = null
      setPreviewingSynth(null)
    }, 900)
  }, [])

  const changeSynth = useCallback(
    (kind: SynthSoundKind) => {
      patchCal({ synth: kind })
      previewSynth(kind)
    },
    [patchCal, previewSynth],
  )

  const previewRecorded = useCallback(() => {
    const blob = cal.recBlob
    if (!blob) return
    void ensureAudio().catch(() => undefined)
    void playEngine('recorded', blob)
    setRecPlaying(true)
    if (recTimerRef.current !== null) window.clearTimeout(recTimerRef.current)
    recTimerRef.current = window.setTimeout(() => {
      recTimerRef.current = null
      setRecPlaying(false)
    }, 1600)
  }, [cal.recBlob])

  /* ---------------- 关闭 ---------------- */
  const handleCancel = useCallback(() => {
    if (cal.busy) return
    cancelRecording()
    onCancel()
  }, [cal.busy, cancelRecording, onCancel])

  /* ---------------- 发射 ---------------- */
  const launchingRef = useRef(false)

  const handleLaunch = useCallback(async () => {
    if (launchingRef.current || cal.busy || !art) {
      if (!art) pushToast('先画一架飞机吧', 'warn')
      return
    }
    launchingRef.current = true
    patchCal({ busy: true })
    try {
      // 0) 若正在录音：先停掉，能在本次发射里用上就用（FR-24 允许录音中直接发射）
      let recordedBlob: Blob | null = cal.recBlob
      const liveHandle = handleRef.current
      if (liveHandle) {
        tickUnsubRef.current?.()
        tickUnsubRef.current = null
        handleRef.current = null
        try {
          recordedBlob = await liveHandle.stop()
        } catch {
          recordedBlob = null
        }
        setRecording(false)
      }
      const useRecording =
        recordedBlob !== null &&
        recordedBlob.size > 0 &&
        recordedBlob.size <= AUDIO_MAX_BYTES

      // 1) 命名（空 → 随机默认名，FR-23）
      const fallback = fallbackNameRef.current || randomName(recentNamesRef.current)
      const finalName = normalizePlaneName(cal.name, fallback)
      if (!isValidPlaneName(finalName)) {
        pushToast('给飞机起个 1–16 字的名字吧', 'error')
        patchCal({ busy: false })
        return
      }

      // 2) 精灵：旋转/翻转 + 裁透明边 + 512 → PNG（≤128KB）
      const prepared = await prepareSprite(art.canvas, {
        rotation45: cal.rotation45,
        flipH: cal.flipH,
      })
      const sprite = await blobToImage(prepared.blob)

      // 3) 声音：录音优先，否则合成音兜底（FR-25）
      const soundKind: SoundKind = useRecording ? 'recorded' : cal.synth
      const audio = useRecording ? recordedBlob : null

      // 4) 组装 LocalPlane（DB 写入由上层负责）
      const now = new Date().toISOString()
      const planeId = newPlaneId()
      const plane: LocalPlane = {
        id: planeId,
        clientId: planeId,
        profileId,
        name: finalName,
        trailColor: TRAIL_COLORS[currentTheme] ?? '#38bdf8',
        soundKind,
        // v2：飞行风格与自动提取的拉烟主色（Level 2 数据层已加可选字段；老服务端缺省 jet / ''）
        flightStyle: cal.flightStyle,
        contrailColor: cal.contrailColor,
        isActive: true,
        isSample: false,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        version: 1,
        spriteUrl: null,
        audioUrl: null,
        rotation: cal.rotation45,
        flipH: cal.flipH,
        muted: false,
        syncState: 'pending',
      }

      const handoff: LaunchHandoff = {
        plane,
        sprite,
        audio,
        spriteBlob: prepared.blob,
        audioMime: audio ? audio.type || cal.recMime : null,
        source: art.source,
      }
      launchedRef.current = true
      onLaunched(handoff)
      // 成功后由上层关闭弹窗；这里保持 busy（loading）直到 open=false
    } catch (error) {
      const code = error instanceof Error ? error.message : ''
      if (code === 'SPRITE_TOO_LARGE') pushToast('图片太复杂，再画简单一点试试', 'error')
      else if (code === 'EMPTY_CANVAS') pushToast('先画一架飞机吧', 'error')
      else pushToast('起飞失败，请再试一次', 'error')
      patchCal({ busy: false })
    } finally {
      launchingRef.current = false
    }
  }, [art, cal.busy, cal.contrailColor, cal.flightStyle, cal.flipH, cal.name, cal.recBlob, cal.recMime, cal.rotation45, cal.synth, currentTheme, onLaunched, patchCal, profileId])

  /* ---------------- Escape 关闭（busy 时忽略） ---------------- */
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !cal.busy) {
        event.preventDefault()
        handleCancel()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [cal.busy, handleCancel, open])

  if (!open) return null

  const busy = cal.busy
  const fallbackName = fallbackNameRef.current || '彩虹闪电号'
  const namePlaceholder = '例如：彩虹闪电号'
  const displayFallback = cal.name.trim().length > 0 ? cal.name : fallbackName

  const dialog = (
    <div className="fixed inset-0 z-40 flex items-center justify-center p-4">
      {/* 遮罩：rgba(15,23,42,.6) + blur(4px)；点遮罩不关闭（防误触丢作品，UI.md §2.4） */}
      <div aria-hidden="true" className="absolute inset-0 bg-[color:var(--scrim)] backdrop-blur-[4px]" />

      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy || undefined}
        className={[
          'relative flex w-full max-w-[560px] flex-col overflow-hidden rounded-[28px]',
          'border border-[rgba(255,255,255,0.7)] bg-[color:var(--glass-bg-strong)]',
          'shadow-[var(--glass-shadow)] animate-bounce-in motion-reduce:animate-none',
        ].join(' ')}
        style={{ maxHeight: '92vh' }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            if (!busy) handleCancel()
          }
        }}
      >
        {/* 标题条：天蓝→靛蓝渐变（UI.md B-13 调整值 #0369a1 → #4338ca） */}
        <div
          className="flex h-14 shrink-0 items-center gap-2 px-4 text-white"
          style={{ backgroundImage: 'linear-gradient(90deg, #0369a1 0%, #4338ca 100%)' }}
        >
          <span aria-hidden="true" className="text-[20px] leading-6">
            🧭
          </span>
          <h2
            id={titleId}
            className="min-w-0 flex-1 truncate text-[20px] leading-6 font-extrabold sm:text-title"
          >
            起飞前校准机头
          </h2>
          <button
            ref={closeButtonRef}
            type="button"
            aria-label="关闭"
            onClick={handleCancel}
            disabled={busy}
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full text-white transition-colors duration-fast hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-[#0369a1] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <X size={24} />
          </button>
        </div>

        {/* 内容区：超出 92vh 内部滚动；标题条与发射按钮不吸底（UI.md §2.4） */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-4 pb-5">
          <fieldset disabled={recording || busy} className="m-0 min-w-0 border-0 p-0">
            <CalibrationDialog
              open={open}
              source={art?.canvas ?? null}
              state={cal}
              onStateChange={patchCal}
              onConfirm={() => undefined}
              onPrepared={() => undefined}
              onCancel={handleCancel}
              showConfirm={false}
              extractedColor={autoContrailColor}
            />
            <div className="mt-4">
              <NameField
                value={displayFallback}
                onChange={(value) => patchCal({ name: value })}
                placeholder={namePlaceholder}
                maxLength={NAME_MAX_LENGTH}
                onEnter={() => {
                  if (!busy) void handleLaunch()
                }}
              />
            </div>
          </fieldset>

          <h3 className="mt-4 text-[16px] leading-6 font-bold text-ink">引擎音效</h3>
          <RecordButton
            handle={handleRef.current}
            recording={recording}
            msLeft={msLeft}
            blob={cal.recBlob}
            mime={cal.recMime}
            onStart={beginRecording}
            onStop={stopRecording}
            onReRecord={reRecord}
            status={recStatus}
            playing={recPlaying}
            onPreview={previewRecorded}
            recordedMs={recordedMs}
            maxMs={RECORD_MAX_MS}
          />

          <fieldset disabled={recording || busy} className="m-0 min-w-0 border-0 p-0">
            <SynthPicker
              value={cal.synth}
              onChange={changeSynth}
              onPreview={previewSynth}
              disabled={recording || busy}
              previewing={previewingSynth}
            />
          </fieldset>

          <div className="mt-5">
            <BigButton
              variant="primary"
              size="xl"
              fullWidth
              loading={busy}
              disabled={!art}
              icon={<Rocket size={20} />}
              onClick={() => {
                void handleLaunch()
              }}
            >
              {busy ? '正在起飞…' : '发射起飞！'}
            </BigButton>
          </div>
        </div>
      </div>
    </div>
  )

  if (typeof document === 'undefined') return dialog
  return createPortal(dialog, document.body)
}

export default LaunchFlow
