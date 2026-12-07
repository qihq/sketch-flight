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
 * v2 扩展（文档 §4.1 / §4.2，不改契约必填项）：
 * - 4 选 1「飞行风格」图标按钮（喷气机 / 螺旋桨 / 太空火箭 / 热气球）：内联 SVG + 中文短标签，
 *   命中盒 ≥120×60（手机 2×2）/ ≥96×72（≥480px 四列），远高于 44/48 门槛；
 *   选中态 = 颜色 + 边框双通道 + `aria-pressed`；
 * - 「拉烟色」预览圆点：显示 LaunchFlow 自动提取的画作主色，点按在「提取色 + 预设色」间循环微调。
 *
 * 校准结果：`prepareSprite()` = `composeCalibration`（旋转/翻转/裁透明边/长边 ≤512）
 * → `buildSprite`（PNG，>128KB 自动降采样一次，仍超限抛 SPRITE_TOO_LARGE）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { CalibrationState, FlightStyle } from '../types'
import { CONTRAIL_FALLBACK_COLOR, isValidHexColor } from '../lib/color'
import { SPRITE_MAX_EDGE, buildSprite, composeCalibration } from '../lib/image'
import { BigButton, FlipHorizontal, RotateCcw, RotateCw, cx, pushToast } from '../ui'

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
  /**
   * v2：LaunchFlow 自动提取到的画作主色（`extractDominantColor(art.canvas)`）。
   * 只用于「拉烟色」循环候选与已提取提示；缺省时回退到 `state.contrailColor`。
   */
  extractedColor?: string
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

/* ========================================================================== */
/* v2：飞行风格（文档 §4.1）—— 4 选 1 图标按钮，图标全部本文件内联 SVG          */
/* ========================================================================== */

/** 24×24 线性图标公共外壳（与 ui/icons.tsx 视觉契约一致：stroke 2 / round / currentColor）。 */
function StyleIcon({ size = 26, children }: { size?: number; children: React.ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable={false}
    >
      {children}
    </svg>
  )
}

/** 喷气机：俯视后掠翼飞机。 */
function JetIcon({ size }: { size?: number }) {
  return (
    <StyleIcon size={size}>
      <path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2Z" />
    </StyleIcon>
  )
}

/** 螺旋桨：三叶桨（桨毂 + 三片桨叶）。 */
function PropIcon({ size }: { size?: number }) {
  return (
    <StyleIcon size={size}>
      <path d="M10.827 16.379a6.082 6.082 0 0 1-8.618-7.002l5.412 1.45a6.082 6.082 0 0 1 7.002-8.618l-1.45 5.412a6.082 6.082 0 0 1 8.618 7.002l-5.412-1.45a6.082 6.082 0 0 1-7.002 8.618l1.45-5.412Z" />
      <path d="M12 12v.01" />
    </StyleIcon>
  )
}

/** 太空火箭：箭体 + 尾翼 + 尾焰。 */
function RocketIcon({ size }: { size?: number }) {
  return (
    <StyleIcon size={size}>
      <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09Z" />
      <path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2Z" />
      <path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0" />
      <path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5" />
    </StyleIcon>
  )
}

/** 热气球：球囊 + 中缝 + 吊绳 + 吊篮。 */
function BalloonIcon({ size }: { size?: number }) {
  return (
    <StyleIcon size={size}>
      <path d="M12 2.6c3.7 0 6.6 2.7 6.6 6.1 0 3-2.1 5.7-4.7 7.3H10.1C7.5 14.4 5.4 11.7 5.4 8.7c0-3.4 2.9-6.1 6.6-6.1Z" />
      <path d="M12 2.8v13" />
      <path d="m10.2 16.1-.6 2.4M13.8 16.1l.6 2.4" />
      <path d="M9.6 18.5h4.8l-.7 2.5h-3.4l-.7-2.5Z" />
    </StyleIcon>
  )
}

export interface FlightStyleOption {
  value: FlightStyle
  label: string
  ariaLabel: string
  Icon: (props: { size?: number }) => React.ReactElement
}

/** 4 选 1 飞行风格（顺序对齐文档 §4.1；图标一律内联 SVG，不进 ui/icons.tsx）。 */
export const FLIGHT_STYLE_OPTIONS: readonly FlightStyleOption[] = [
  { value: 'jet', label: '喷气机', ariaLabel: '喷气机，飞得又快又稳', Icon: JetIcon },
  { value: 'prop', label: '螺旋桨', ariaLabel: '螺旋桨，飞得一摇一摆', Icon: PropIcon },
  { value: 'rocket', label: '太空火箭', ariaLabel: '太空火箭，冲天起飞', Icon: RocketIcon },
  { value: 'balloon', label: '热气球', ariaLabel: '热气球，慢慢飘', Icon: BalloonIcon },
]

/* ========================================================================== */
/* v2：拉烟色（文档 §4.2）—— 自动提取主色预览 + 点按循环微调                   */
/* ========================================================================== */

/** 预设微调色（顺序即点按循环顺序；与自动提取色按小写去重）。 */
const CONTRAIL_PRESETS: readonly { color: string; label: string }[] = [
  { color: '#ef4444', label: '红色' },
  { color: '#f97316', label: '橙色' },
  { color: '#facc15', label: '黄色' },
  { color: '#22c55e', label: '绿色' },
  { color: '#0ea5e9', label: '天蓝色' },
  { color: '#a855f7', label: '紫色' },
]

/** 调色板 = 自动提取色（首位）+ 预设色，按小写去重；永远非空。 */
function buildContrailPalette(extracted: string): string[] {
  const palette: string[] = []
  const seen = new Set<string>()
  for (const color of [extracted, ...CONTRAIL_PRESETS.map((preset) => preset.color)]) {
    const key = color.toLowerCase()
    if (!isValidHexColor(key) || seen.has(key)) continue
    seen.add(key)
    palette.push(key)
  }
  return palette
}

/** 颜色的中文短名（aria-label 用；未在预设表里的提取色叫「画作主色」）。 */
function describeContrailColor(color: string, isExtracted: boolean): string {
  const preset = CONTRAIL_PRESETS.find((item) => item.color === color.toLowerCase())
  if (preset) return preset.label
  return isExtracted ? '画作主色' : '自定义颜色'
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
  extractedColor,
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

  /* v2：拉烟色循环——「自动提取色 → 6 个预设色」点按切换，结果写回 CalibrationState */
  const autoExtracted =
    typeof extractedColor === 'string' && isValidHexColor(extractedColor)
      ? extractedColor.toLowerCase()
      : CONTRAIL_FALLBACK_COLOR
  const contrailPalette = buildContrailPalette(autoExtracted)
  const currentContrailColor = isValidHexColor(state.contrailColor)
    ? state.contrailColor.toLowerCase()
    : autoExtracted
  const contrailIndex = contrailPalette.indexOf(currentContrailColor)
  const nextContrailColor =
    contrailPalette[(contrailIndex + 1) % contrailPalette.length] ?? CONTRAIL_FALLBACK_COLOR
  const isAutoColor = currentContrailColor === autoExtracted
  const contrailAriaLabel = `拉烟颜色：${describeContrailColor(
    currentContrailColor,
    isAutoColor,
  )}，点按换下一个颜色`

  const cycleContrailColor = useCallback(() => {
    onStateChange({ contrailColor: nextContrailColor })
  }, [nextContrailColor, onStateChange])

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

      {/* v2：飞行风格 4 选 1（命中盒 ≥60/72px；颜色 + 边框双通道 + aria-pressed）。
          手机竖屏 2×2（320px 视口下内嵌模态内容区仅约 248px，4 列会挤成 56px 一列），
          ≥480px 起恢复 4 列一行，与 560px 宽模态协调。 */}
      <div className="mt-4">
        <h3 className="text-[16px] leading-6 font-bold text-ink">飞行风格</h3>
        <div
          role="group"
          aria-label="选择飞行风格"
          className="mt-2 grid grid-cols-2 gap-2 min-[480px]:grid-cols-4"
        >
          {FLIGHT_STYLE_OPTIONS.map((option) => {
            const selected = state.flightStyle === option.value
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={selected}
                aria-label={selected ? `${option.ariaLabel}，已选中` : option.ariaLabel}
                onClick={() => {
                  onStateChange({ flightStyle: option.value })
                }}
                className={cx(
                  'flex h-[60px] flex-col items-center justify-center gap-1 rounded-chip border-2 px-1',
                  'min-[480px]:h-[72px]',
                  'select-none touch-manipulation transition-colors duration-150 motion-reduce:transition-none',
                  'active:scale-95 disabled:cursor-not-allowed disabled:opacity-60',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
                  selected
                    ? 'border-[color:var(--accent)] bg-[color:var(--accent-bg)] text-[color:var(--accent)]'
                    : 'border-[#e2e8f0] bg-[color:var(--paper)] text-[color:var(--ink-soft)] hover:bg-[#f8fafc]',
                )}
              >
                <option.Icon size={26} />
                <span className="text-[14px] leading-5 font-bold whitespace-nowrap">
                  {option.label}
                </span>
              </button>
            )
          })}
        </div>
      </div>

      {/* v2：拉烟色预览圆点（自动提取主色 + 点按在「提取色 → 预设色」间循环微调） */}
      <div className="mt-3 flex min-h-11 items-center gap-3 rounded-chip border border-[#e2e8f0] bg-[#f8fafc] py-1.5 pr-1.5 pl-3">
        <span className="shrink-0 text-[16px] leading-6 font-bold text-ink">拉烟色</span>
        <button
          type="button"
          onClick={cycleContrailColor}
          aria-label={contrailAriaLabel}
          title="点按换下一个拉烟颜色"
          className={cx(
            'ml-auto flex min-h-11 items-center gap-2 rounded-full border-2 border-[#e2e8f0] bg-white px-2 py-1',
            'select-none touch-manipulation transition-colors duration-150 motion-reduce:transition-none',
            'hover:bg-[#f1f5f9] active:scale-95 disabled:cursor-not-allowed disabled:opacity-60',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
          )}
        >
          <span
            aria-hidden="true"
            style={{ backgroundColor: currentContrailColor }}
            className="size-7 shrink-0 rounded-full shadow-[inset_0_0_0_1px_rgba(15,23,42,0.12)]"
          />
          <span className="whitespace-nowrap text-[14px] leading-5 font-medium text-[color:var(--ink-soft)]">
            点按换色
          </span>
        </button>
      </div>
      <p className="mt-1 text-[13px] leading-4 text-[color:var(--ink-faint)]">
        自动吸取画作主色，点一下还能换颜色
      </p>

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
