/**
 * RecordButton —— 录音按钮（T09 · CONTRACT §B.9 + UI.md §3.15 / FR-24）
 *
 * props 权威：CONTRACT.md §B.13 `RecordButtonProps`（逐字）；`status` / `playing` /
 * `onPreview` / `recordedMs` / `maxMs` 为可选扩展（UI.md §3.15 的 denied / 试听 / 时长态），
 * 缺省时由契约必填 props（recording / blob / msLeft）推导，不改变契约语义。
 *
 * 交互（同时支持「按住」与「点击」）：
 * - pointerdown 开始；pointerup 时按住 ≥300ms 则停止（防误触，§3.15）；
 * - 点击模式：短按进入录音后继续保持，再按一次停止（pointerdown 即停）；
 * - 键盘 Enter / Space：click(detail===0) 切换开始/停止；
 * - 录音中红色 + pulse-soft + 倒计时环（ProgressRing）+ 24 根波形；`aria-pressed` 必填。
 */
import { useRef } from 'react'
import type * as React from 'react'
import type { RecorderHandle } from '../lib/audio'
import { IconButton, Mic, ProgressRing, RotateCcw, cx } from '../ui'

/** 录音状态机（UI.md §3.15 的 7 态，合并 error → denied）。 */
export type RecordStatus = 'idle' | 'requesting' | 'recording' | 'recorded' | 'denied' | 'unsupported'

export interface RecordButtonProps {
  handle: RecorderHandle | null
  recording: boolean
  msLeft: number
  blob: Blob | null
  mime: string | null
  onStart(): void
  onStop(): void
  onReRecord(): void
  /* ---------- 可选扩展（UI.md §3.15 推导，非契约必填） ---------- */
  status?: RecordStatus
  playing?: boolean
  onPreview?(): void
  /** 实际录制时长（ms），用于「已录音 2.4 秒」 */
  recordedMs?: number
  /** 倒计时总时长，默认 RECORD_MAX_MS */
  maxMs?: number
}

const MIN_HOLD_MS = 300
const WAVE_BARS = Array.from({ length: 24 }, (_, index) =>
  Math.round(8 + Math.abs(Math.sin(index * 1.7 + 0.6)) * 24),
)

/* ------------------------------ 内联小图标 ------------------------------ */
/* 说明：ui/icons.tsx（T15 资产）没有 Play/Square/MicOff，禁止改 y 目录，故本地内联。 */

function PlayIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11-6.86a1 1 0 0 0 0-1.7l-11-6.86A1 1 0 0 0 8 5.14Z" />
    </svg>
  )
}

function StopIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <rect x="6" y="6" width="12" height="12" rx="2.5" />
    </svg>
  )
}

function MicOffIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M15 9.34V5a3 3 0 0 0-5.94-.6" />
      <path d="M9 9v3a3 3 0 0 0 5.12 2.12" />
      <path d="M5 10v2a7 7 0 0 0 11.14 5.66" />
      <path d="M19 10v2a7 7 0 0 1-.34 2.14" />
      <path d="M12 19v3" />
      <path d="M3 3l18 18" />
    </svg>
  )
}

function formatMime(mime: string | null): string {
  if (!mime) return ''
  if (mime.includes('mp4')) return 'mp4'
  if (mime.includes('webm')) return 'webm'
  return ''
}

export function RecordButton({
  handle,
  recording,
  msLeft,
  blob,
  mime,
  onStart,
  onStop,
  onReRecord,
  status,
  playing = false,
  onPreview,
  recordedMs,
  maxMs = 3000,
}: RecordButtonProps) {
  const startedByPointerRef = useRef(false)
  const downAtRef = useRef(0)

  const currentStatus: RecordStatus = status ?? (recording ? 'recording' : blob ? 'recorded' : 'idle')
  const disabled = currentStatus === 'requesting'
  const denied = currentStatus === 'denied' || currentStatus === 'unsupported'
  const activeMime = mime ?? handle?.mime ?? null
  const totalMs = Math.max(1, maxMs)
  const safeLeft = Math.max(0, Math.min(totalMs, msLeft))
  const secondsLeft = Math.max(0, Math.ceil(safeLeft / 1000))
  const recordedSeconds = Math.max(0, (recordedMs ?? 0) / 1000)

  let label = '按住录音'
  if (currentStatus === 'requesting') label = '正在请求麦克风…'
  else if (currentStatus === 'recording') label = `录音中… ${secondsLeft} 秒`
  else if (currentStatus === 'recorded') label = '重新录音'
  else if (denied) label = '录音不可用'

  const ariaLabel = recording
    ? '停止录音'
    : denied
      ? '没有麦克风权限，点按重试'
      : '按住录音，最长 3 秒'

  const handlePointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    const element = event.currentTarget
    if (typeof element.setPointerCapture === 'function') {
      try {
        element.setPointerCapture(event.pointerId)
      } catch {
        // 个别浏览器不支持指针捕获：忽略
      }
    }
    if (disabled) return
    if (recording) {
      startedByPointerRef.current = false
      onStop()
      return
    }
    startedByPointerRef.current = true
    downAtRef.current = performance.now()
    onStart()
  }

  const handlePointerUp = () => {
    if (!startedByPointerRef.current) return
    startedByPointerRef.current = false
    if (recording && performance.now() - downAtRef.current >= MIN_HOLD_MS) onStop()
  }

  const handlePointerCancel = () => {
    if (!startedByPointerRef.current) return
    startedByPointerRef.current = false
    if (recording) onStop()
  }

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    // 只处理键盘触发的 click（detail === 0）；鼠标/触摸已由 pointer 事件处理
    if (event.detail !== 0 || disabled) return
    if (recording) onStop()
    else onStart()
  }

  return (
    <div className="mt-2">
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-pressed={recording}
          aria-label={ariaLabel}
          disabled={disabled}
          onClick={handleClick}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          className={cx(
            'flex h-14 min-h-hit min-w-0 flex-1 items-center justify-center gap-2 rounded-btn px-4',
            'text-btn leading-6 font-bold select-none touch-manipulation',
            'transition-[background-color,color,transform] duration-fast',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
            'disabled:cursor-wait disabled:opacity-70 sm:h-16',
            recording && 'animate-pulse-soft bg-[#dc2626] text-white',
            !recording &&
              currentStatus === 'recorded' &&
              'border-2 border-[color:var(--success-from)] bg-white text-[color:var(--success-from)]',
            !recording &&
              (currentStatus === 'idle' || currentStatus === 'requesting') &&
              'bg-[#f1f5f9] text-ink hover:bg-[#e2e8f0]',
            !recording &&
              denied &&
              'border border-[color:var(--danger-line)] bg-[color:var(--danger-bg)] text-[color:var(--danger-fg)]',
          )}
        >
          <span aria-hidden="true" className="inline-flex shrink-0 items-center">
            {currentStatus === 'recording' ? (
              <StopIcon size={20} />
            ) : denied ? (
              <MicOffIcon size={18} />
            ) : (
              <Mic size={20} />
            )}
          </span>
          <span className="truncate">{label}</span>
        </button>

        {recording ? (
          <ProgressRing
            value={safeLeft / totalMs}
            size={56}
            stroke={6}
            color="#dc2626"
            ariaLabel="录音倒计时"
          >
            <span className="text-[18px] leading-6 font-extrabold text-[#dc2626]">
              {secondsLeft}
            </span>
          </ProgressRing>
        ) : null}

        {!recording && blob ? (
          <IconButton ariaLabel="试听" active={playing} onClick={() => onPreview?.()} disabled={!onPreview}>
            <PlayIcon size={20} />
          </IconButton>
        ) : null}

        {!recording && blob ? (
          <IconButton ariaLabel="重录" onClick={onReRecord}>
            <RotateCcw size={20} />
          </IconButton>
        ) : null}
      </div>

      {recording ? (
        <div className="mt-2">
          <div aria-hidden="true" className="flex h-8 items-end justify-center gap-1">
            {WAVE_BARS.map((height, index) => (
              <span
                key={index}
                className="w-1 origin-bottom animate-pulse-soft rounded-full bg-[color:var(--accent)]"
                style={{
                  height: `${height}px`,
                  animationDuration: `${0.7 + (index % 4) * 0.12}s`,
                  animationDelay: `${(index % 6) * 60}ms`,
                }}
              />
            ))}
          </div>
          <p aria-live="polite" className="mt-1 text-center text-meta text-[color:var(--ink-soft)]">
            还剩 {secondsLeft} 秒
          </p>
        </div>
      ) : null}

      {!recording && blob ? (
        <p className="mt-1 text-meta text-[color:var(--ink-soft)]">
          已录音 {recordedSeconds.toFixed(1)} 秒
          {activeMime ? (
            <span className="ml-1 text-[color:var(--ink-faint)]">· {formatMime(activeMime)}</span>
          ) : null}
        </p>
      ) : null}

      {denied ? (
        <p
          role="alert"
          className="mt-2 flex items-center gap-2 rounded-chip bg-[color:var(--danger-bg)] px-3 py-2 text-meta text-[color:var(--danger-fg)]"
        >
          <MicOffIcon size={16} />
          没有麦克风权限，用内置音效也能起飞
        </p>
      ) : null}
    </div>
  )
}

export default RecordButton
