/**
 * SynthPicker —— 内置合成音 3 选 1（T09 · UI.md §3.16 / FR-25）
 *
 * props 权威：CONTRACT.md §B.13 `SynthPickerProps`（逐字）；`previewing` 为可选扩展
 * （只影响「播放中」指示，不改变契约必填项）。
 *
 * 交互（§3.16）：点击即选中 + 试听（`onChange` 后紧跟 `onPreview`）；←/→ 切换并试听，
 * Enter 选中；`role="radiogroup"` + `role="radio" aria-checked`，roving tabindex。
 */
import { useRef } from 'react'
import type * as React from 'react'
import type { SynthSoundKind } from '../types'
import { cx } from '../ui'

export interface SynthOption {
  kind: SynthSoundKind
  emoji: string
  label: string
  ariaLabel: string
}

/** 卡片顺序与文案逐字对齐 UI.md §2.4 / C-47。 */
export const SYNTH_OPTIONS: readonly SynthOption[] = Object.freeze([
  { kind: 'jet', emoji: '🚀', label: '喷气呼啸', ariaLabel: '喷气呼啸，点按试听' },
  { kind: 'prop', emoji: '✈️', label: '螺旋桨', ariaLabel: '螺旋桨，点按试听' },
  { kind: 'magic', emoji: '✨', label: '魔法星尘', ariaLabel: '魔法星尘，点按试听' },
] as const)

export interface SynthPickerProps {
  value: SynthSoundKind
  onChange(k: SynthSoundKind): void
  onPreview(k: SynthSoundKind): void
  disabled: boolean
  /* ---------- 可选扩展（UI.md §3.16「播放中」态） ---------- */
  previewing?: SynthSoundKind | null
}

/** 播放中小指示：3 根 2px 竖条脉动（纯装饰）。 */
function AudioBars({ className }: { className?: string }) {
  const heights = [8, 12, 6]
  return (
    <span aria-hidden="true" className={cx('inline-flex h-3 items-end gap-[2px]', className)}>
      {heights.map((height, index) => (
        <span
          key={index}
          className="w-[2px] animate-pulse-soft rounded-full bg-current"
          style={{
            height: `${height}px`,
            animationDuration: `${0.6 + index * 0.15}s`,
            animationDelay: `${index * 80}ms`,
          }}
        />
      ))}
    </span>
  )
}

export function SynthPicker({
  value,
  onChange,
  onPreview,
  disabled,
  previewing = null,
}: SynthPickerProps) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (disabled) return
    let nextIndex = -1
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (index + 1) % SYNTH_OPTIONS.length
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (index - 1 + SYNTH_OPTIONS.length) % SYNTH_OPTIONS.length
    } else {
      return
    }
    event.preventDefault()
    const option = SYNTH_OPTIONS[nextIndex]
    onChange(option.kind)
    onPreview(option.kind)
    buttonRefs.current[nextIndex]?.focus()
  }

  return (
    <div role="radiogroup" aria-label="选择引擎音效" className="mt-2 grid grid-cols-3 gap-2">
      {SYNTH_OPTIONS.map((option, index) => {
        const selected = option.kind === value
        return (
          <button
            key={option.kind}
            ref={(node) => {
              buttonRefs.current[index] = node
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={option.ariaLabel}
            tabIndex={selected ? 0 : -1}
            disabled={disabled}
            onClick={() => {
              onChange(option.kind)
              onPreview(option.kind)
            }}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={cx(
              'relative flex h-14 min-h-hit items-center justify-center gap-1 rounded-chip border-2 px-1',
              'text-[18px] leading-6 font-bold transition-colors duration-fast',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
              selected
                ? 'border-[color:var(--accent)] bg-[color:var(--accent-bg)] text-[color:var(--accent)]'
                : 'border-[#e2e8f0] bg-[color:var(--paper)] text-[color:var(--ink-soft)] hover:bg-[#f8fafc]',
              disabled && 'cursor-not-allowed opacity-60',
            )}
          >
            <span aria-hidden="true" className="shrink-0 text-[20px] leading-6">
              {option.emoji}
            </span>
            <span className="truncate">{option.label}</span>
            {previewing === option.kind ? (
              <AudioBars className="absolute top-1 right-1.5" />
            ) : null}
          </button>
        )
      })}
    </div>
  )
}

export default SynthPicker
