/**
 * CalibrationDialog —— 校准机头（T09 · CONTRACT §B.13 / FR-21~FR-22 / UI.md §2.4）
 *
 * props 权威：CONTRACT.md §B.13 `CalibrationDialogProps`（逐字）；`showConfirm` 为可选扩展
 * （UI.md §2.4 把校准、命名、录音、合成音画在同一个大模态里，LaunchFlow 以内嵌形态复用本组件，
 * 因此可关掉自带「确认校准」按钮）。
 *
 * 组成：说明文案 + 透明棋盘格预览（CSS conic-gradient）+ 实时旋转/翻转预览 +
 * 右侧红色「机头 →」胶囊 + 三个 48px 变换按钮（左转 45° / 水平翻转 / 右转 45°）。
 *
 * 校准结果：`prepareSprite()` = `composeCalibration`（旋转/翻转/裁透明边/长边 ≤512）
 * → `buildSprite`（PNG，>128KB 自动降采样一次，仍超限抛 SPRITE_TOO_LARGE）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { CalibrationState } from '../types'
import { SPRITE_MAX_EDGE, buildSprite, composeCalibration } from '../lib/image'
import { BigButton, FlipHorizontal, RotateCcw, RotateCw, pushToast } from '../ui'

export interface CalibrationDialogProps {
  open: boolean
  source: HTMLCanvasElement | null
  state: CalibrationState
  onStateChange(patch: Partial<CalibrationState>): void
  /** 内部：composeCalibration → buildSprite → onPrepared */
  onConfirm(): void
  onPrepared(sprite: { blob: Blob; canvas: HTMLCanvasElement }): void
  onCancel(): void
  /* ---------- 可选扩展（UI.md §2.4；默认 true） ---------- */
  /** 是否渲染自带的「确认校准 / 取消」按钮（LaunchFlow 内嵌时传 false） */
  showConfirm?: boolean
}

/** 预览画布内部分辨率（2× 于 240 CSS px，保证 DPR 下不糊）。 */
const PREVIEW_BACKING = 480
/** 图像占预览框的比例（留出 45° 旋转后的对角线空间，避免被裁角）。 */
const PREVIEW_IMAGE_RATIO = 0.62

/** 透明棋盘格：16px 格子（token --checker-*），用 CSS conic-gradient 平铺。 */
const CHECKER_STYLE: React.CSSProperties = {
  backgroundColor: 'var(--checker-bg)',
  backgroundImage:
    'conic-gradient(var(--checker-fg) 25%, transparent 0 50%, var(--checker-fg) 0 75%, transparent 0)',
  backgroundSize: 'calc(var(--checker-size, 16px) * 2) calc(var(--checker-size, 16px) * 2)',
}

/** 把校准状态画到预览画布（中心对中；只做「看」的实时预览，不做像素导出）。 */
function drawPreview(
  canvas: HTMLCanvasElement,
  source: HTMLCanvasElement | null,
  rotation45: number,
  flipH: boolean,
): void {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const { width, height } = canvas
  ctx.clearRect(0, 0, width, height)
  if (!source || source.width < 1 || source.height < 1) return

  const box = Math.min(width, height) * PREVIEW_IMAGE_RATIO
  const scale = Math.min(box / source.width, box / source.height)
  const drawWidth = Math.max(1, source.width * scale)
  const drawHeight = Math.max(1, source.height * scale)
  const steps = ((Math.round(rotation45) % 8) + 8) % 8

  ctx.save()
  ctx.translate(width / 2, height / 2)
  ctx.rotate((steps * Math.PI) / 4)
  if (flipH) ctx.scale(-1, 1)
  ctx.drawImage(source, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight)
  ctx.restore()
}

/**
 * 发射前精灵生产（纯函数式，LaunchFlow 与 CalibrationDialog.onConfirm 共用）：
 * 旋转/翻转 + 裁透明边 + 长边 ≤512 → PNG（≤128KB，超限自动降采样一次）。
 */
export async function prepareSprite(
  source: HTMLCanvasElement,
  state: Pick<CalibrationState, 'rotation45' | 'flipH'>,
): Promise<{ blob: Blob; canvas: HTMLCanvasElement }> {
  const composed = composeCalibration(source, {
    rotation45: state.rotation45,
    flipH: state.flipH,
    maxEdge: SPRITE_MAX_EDGE,
  })
  const built = await buildSprite(composed)
  if (built.blob.type && built.blob.type !== 'image/png') throw new Error('SPRITE_NOT_PNG')
  return { blob: built.blob, canvas: built.canvas }
}

function TransformButton({
  label,
  icon,
  disabled,
  onClick,
}: {
  label: string
  icon: React.ReactNode
  disabled: boolean
  onClick(): void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      className={[
        'flex h-12 min-h-hit flex-1 items-center justify-center gap-2 rounded-btn',
        'bg-[#f1f5f9] text-btn leading-6 font-bold text-ink',
        'select-none touch-manipulation transition-colors duration-fast hover:bg-[#e2e8f0]',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
        'disabled:cursor-not-allowed disabled:opacity-45',
      ].join(' ')}
    >
      <span aria-hidden="true" className="inline-flex shrink-0 items-center">
        {icon}
      </span>
      <span className="truncate">{label}</span>
    </button>
  )
}

export function CalibrationDialog({
  open,
  source,
  state,
  onStateChange,
  onConfirm,
  onPrepared,
  onCancel,
  showConfirm = true,
}: CalibrationDialogProps) {
  const previewRef = useRef<HTMLCanvasElement | null>(null)
  const busyRef = useRef(false)
  const [busy, setBusy] = useState(false)

  /* 实时预览：source / rotation45 / flipH 任一变化都重画 */
  useEffect(() => {
    if (!open) return
    const canvas = previewRef.current
    if (!canvas) return
    drawPreview(canvas, source, state.rotation45, state.flipH)
  }, [open, source, state.rotation45, state.flipH])

  const rotateLeft = useCallback(() => {
    // 契约：每次「右转」+1、「左转」-1，0..7 循环
    onStateChange({ rotation45: (((state.rotation45 - 1) % 8) + 8) % 8 })
  }, [onStateChange, state.rotation45])

  const rotateRight = useCallback(() => {
    onStateChange({ rotation45: (((state.rotation45 + 1) % 8) + 8) % 8 })
  }, [onStateChange, state.rotation45])

  const toggleFlip = useCallback(() => {
    onStateChange({ flipH: !state.flipH })
  }, [onStateChange, state.flipH])

  const confirm = useCallback(async () => {
    if (!source || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      const prepared = await prepareSprite(source, state)
      onPrepared(prepared)
      onConfirm()
    } catch (error) {
      const code = error instanceof Error ? error.message : ''
      if (code === 'SPRITE_TOO_LARGE') pushToast('图片太复杂，再画简单一点试试', 'error')
      else if (code === 'EMPTY_CANVAS') pushToast('先画一架飞机吧', 'error')
      else pushToast('校准失败，请再试一次', 'error')
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }, [onConfirm, onPrepared, source, state])

  if (!open) return null

  const disabled = !source

  return (
    <div>
      <p className="text-[16px] leading-6 font-medium text-[color:var(--ink-soft)]">
        转动方向或水平翻转，让红色箭头指向机头前进方向
      </p>

      {/* 预览：CSS 棋盘格 + 透明画布 + 固定右侧「机头 →」 */}
      <div className="mt-3 flex justify-center">
        <div className="relative h-[200px] w-[200px] sm:h-[240px] sm:w-[240px]">
          <div
            aria-hidden="true"
            style={CHECKER_STYLE}
            className="absolute inset-0 rounded-[20px] border-2 border-[#e2e8f0]"
          />
          <canvas
            ref={previewRef}
            width={PREVIEW_BACKING}
            height={PREVIEW_BACKING}
            role="img"
            aria-label="校准预览"
            className="absolute inset-0 h-full w-full rounded-[20px]"
          />
          <span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded-pill bg-[#be123c] px-3 py-0.5 text-[14px] leading-6 font-extrabold whitespace-nowrap text-white">
            机头 →
          </span>
        </div>
      </div>

      {/* 三个变换按钮：≥480px 横排三等分，手机纵向堆叠全宽 */}
      <div className="mt-3 flex flex-col gap-2 min-[480px]:flex-row">
        <TransformButton
          label="左转 45°"
          icon={<RotateCcw size={20} />}
          disabled={disabled}
          onClick={rotateLeft}
        />
        <TransformButton
          label="水平翻转"
          icon={<FlipHorizontal size={20} />}
          disabled={disabled}
          onClick={toggleFlip}
        />
        <TransformButton
          label="右转 45°"
          icon={<RotateCw size={20} />}
          disabled={disabled}
          onClick={rotateRight}
        />
      </div>

      {showConfirm ? (
        <div className="mt-3 flex gap-2">
          <BigButton variant="secondary" size="lg" fullWidth onClick={onCancel}>
            取消
          </BigButton>
          <BigButton
            variant="primary"
            size="lg"
            fullWidth
            loading={busy}
            disabled={disabled}
            onClick={() => {
              void confirm()
            }}
          >
            确认校准
          </BigButton>
        </div>
      ) : null}
    </div>
  )
}

export default CalibrationDialog
