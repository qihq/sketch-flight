/**
 * web/src/studio/CutoutPanel.tsx —— 白纸去底微调浮条 + 修补笔工具条（T08 · 模块二 Step 2.1）
 *
 * 入口：照片导入后出现在画纸顶部（FR-14 / UI.md §2.3）：
 *   玻璃底、绝对定位 top 12、水平居中；内容 = Slider（15–95，默认 42，实时预览）
 *   + 自动提亮开关（默认开）+「完成去底」+「取消」+ 兜底「不去底，直接起飞」。
 * 修补：`PhotoBrushBar` 在舞台底部浮出（不与顶部浮条重叠）：
 *   擦除笔 / 还原笔 + 3 档画刷大小 + 独立撤销（不进入绘画快照栈）。
 * 热区：滑杆整条 44px、所有按钮 ≥44px；浮条 max-width 限制，手机可换行。
 * 纯展示：阈值 / 提亮 / 笔刷 / 撤销状态都在 StudioOverlay；重算节流 60ms 也在 StudioOverlay。
 */
import type * as React from 'react'
import { BigButton, IconButton, Loader2, Slider, Undo2, X, cx } from '../ui'
import type { PhotoBrushSize, PhotoBrushTool } from '../types'
import { BrightenIcon, EraserIcon, RestoreBrushIcon } from './studioIcons'

export interface CutoutPanelProps {
  threshold: number
  onThreshold(v: number): void
  onConfirm(): void
  onCancel(): void
  /** 正在重算预览（滑杆拖动中）：显示 spinner 并禁用「完成去底」。 */
  recalcing: boolean
  /** v2：自动提亮色彩开关（默认开启）。 */
  brighten: boolean
  onToggleBrighten(): void
  /** v2 兜底：不去底，用原始裁剪图直接进入发射流程（任何光线条件都能起飞）。 */
  onFallbackDirectFly(): void
}

/** 底部修补工具条（去底预览时浮在舞台底部）。 */
export interface PhotoBrushBarProps {
  tool: PhotoBrushTool | null
  brushSize: PhotoBrushSize
  onTool(tool: PhotoBrushTool | null): void
  onBrushSize(size: PhotoBrushSize): void
  /** 独立修补撤销深度（0 = 无可撤销）。 */
  undoDepth: number
  onUndo(): void
  /** 重算去底中：笔刷会作用在即将被替换的工作副本上，禁用涂抹入口。 */
  recalcing: boolean
}

/** 画刷大小三档（文档 模块二：小 / 中 / 大）。 */
const BRUSH_SIZES: readonly { size: PhotoBrushSize; label: string; dot: number }[] = [
  { size: 10, label: '小', dot: 5 },
  { size: 24, label: '中', dot: 9 },
  { size: 48, label: '大', dot: 13 },
]

/** 紧凑按钮（h-11 = 44px 热区）。 */
function MiniButton({
  label,
  onClick,
  disabled = false,
  tone = 'secondary',
}: {
  label: string
  onClick(): void
  disabled?: boolean
  tone?: 'secondary' | 'amber'
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={cx(
        'inline-flex h-11 shrink-0 items-center justify-center rounded-full px-3 text-[14px] font-bold',
        'select-none touch-manipulation transition-transform duration-150 motion-reduce:transition-none active:scale-95',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
        'disabled:cursor-not-allowed disabled:opacity-45 disabled:active:scale-100',
        tone === 'amber'
          ? 'bg-[color:var(--amber-bg)] text-[color:var(--amber-fg)]'
          : 'bg-[#f1f5f9] text-[color:var(--ink)]',
      )}
    >
      {label}
    </button>
  )
}

export function CutoutPanel({
  threshold,
  onThreshold,
  onConfirm,
  onCancel,
  recalcing,
  brighten,
  onToggleBrighten,
  onFallbackDirectFly,
}: CutoutPanelProps) {
  return (
    <section
      role="region"
      aria-label="白纸去底微调"
      aria-busy={recalcing || undefined}
      data-testid="studio-cutout-panel"
      className="glass-pill pointer-events-auto absolute left-1/2 top-3 z-30 flex w-[min(680px,calc(100%_-_24px))] -translate-x-1/2 flex-col gap-1 px-3 py-2"
    >
      <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1">
        <div className="w-[150px] max-w-full shrink-0 sm:w-[176px]">
          <Slider
            value={threshold}
            onChange={onThreshold}
            min={15}
            max={95}
            step={1}
            label="白纸去底强度"
            disabled={false}
          />
        </div>

        {/* 自动提亮色彩开关（默认开；关闭后按原始去底结果） */}
        <button
          type="button"
          aria-pressed={brighten}
          aria-label="自动提亮色彩"
          title="给纸画增加一点色彩和对比，飞在蓝天上不发灰"
          data-testid="studio-cutout-brighten"
          onClick={onToggleBrighten}
          className={cx(
            'inline-flex h-11 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[14px] font-bold',
            'select-none touch-manipulation transition-transform duration-150 motion-reduce:transition-none active:scale-95',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
            brighten
              ? 'border-[color:var(--amber-line)] bg-[color:var(--amber-bg)] text-[color:var(--amber-fg)]'
              : 'border-[color:var(--paper-dot)] bg-[color:var(--paper)] text-[color:var(--ink-soft)]',
          )}
        >
          <BrightenIcon size={18} />
          <span className="hidden sm:inline">自动提亮</span>
        </button>

        <div className="flex shrink-0 items-center gap-1">
          <BigButton
            variant="primary"
            size="md"
            disabled={recalcing}
            ariaLabel="完成去底，把照片画进画纸"
            icon={
              recalcing ? (
                <Loader2 size={20} className="animate-spin motion-reduce:animate-none" />
              ) : undefined
            }
            onClick={onConfirm}
          >
            完成去底
          </BigButton>
          <IconButton ariaLabel="取消，不导入这张照片" onClick={onCancel}>
            <X size={20} />
          </IconButton>
        </div>
      </div>

      {/* 兜底入口：任何光线条件都能直接进校准发射 */}
      <div className="flex flex-wrap items-center justify-center gap-2">
        <span className="hidden text-[12px] leading-4 text-[color:var(--ink-faint)] sm:inline">
          抠不干净？也可以直接用原图起飞
        </span>
        <MiniButton
          label="不去底，直接裁剪起飞"
          tone="amber"
          disabled={recalcing}
          onClick={onFallbackDirectFly}
        />
      </div>
    </section>
  )
}

/* ========================================================================== */
/* 去底修补工具条（底部）                                                      */
/* ========================================================================== */

export function PhotoBrushBar({
  tool,
  brushSize,
  onTool,
  onBrushSize,
  undoDepth,
  onUndo,
  recalcing,
}: PhotoBrushBarProps) {
  const toolButton = (
    value: PhotoBrushTool,
    label: string,
    hint: string,
    icon: React.ReactNode,
  ) => {
    const active = tool === value
    return (
      <button
        type="button"
        aria-pressed={active}
        aria-label={`${label}：${hint}`}
        title={`${label}：${hint}`}
        data-testid={`studio-photo-tool-${value}`}
        onClick={() => onTool(active ? null : value)}
        className={cx(
          'inline-flex h-12 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[13px] font-bold',
          'select-none touch-manipulation transition-transform duration-150 motion-reduce:transition-none active:scale-95',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
          active
            ? 'border-[#7dd3fc] bg-[color:var(--accent-bg)] text-[color:var(--accent)] shadow-[var(--shadow-soft)]'
            : 'border-[color:var(--paper-dot)] bg-[color:var(--paper)] text-[color:var(--ink-soft)]',
        )}
      >
        <span aria-hidden="true" className="inline-flex shrink-0 items-center">
          {icon}
        </span>
        <span className="hidden sm:inline">{label}</span>
      </button>
    )
  }

  return (
    <section
      role="region"
      aria-label="去底修补工具"
      data-testid="studio-photo-brush-bar"
      className="glass-pill pointer-events-auto absolute bottom-2 left-1/2 z-30 flex w-[min(640px,calc(100%_-_16px))] -translate-x-1/2 flex-wrap items-center justify-center gap-x-2 gap-y-1 px-2 py-1.5"
    >
      <span className="hidden pl-1 text-[13px] font-bold text-[color:var(--ink-soft)] md:inline">
        去底修补
      </span>

      {toolButton('erase', '擦除笔', '涂掉台灯阴影和桌面杂物', <EraserIcon size={20} />)}
      {toolButton('restore', '还原笔', '把误抠掉的浅色机身刷回来', <RestoreBrushIcon size={20} />)}

      <span aria-hidden="true" className="h-7 w-px shrink-0 bg-[color:var(--paper-dot)]" />

      {/* 3 档画刷大小 */}
      <div role="group" aria-label="画刷大小" className="flex shrink-0 items-center gap-1">
        {BRUSH_SIZES.map((option) => {
          const active = brushSize === option.size
          return (
            <button
              key={option.size}
              type="button"
              aria-pressed={active}
              aria-label={`画刷${option.label}`}
              title={`画刷${option.label}`}
              data-testid={`studio-photo-size-${option.size}`}
              onClick={() => onBrushSize(option.size)}
              className={cx(
                'inline-grid size-11 shrink-0 place-items-center rounded-full border select-none touch-manipulation',
                'transition-transform duration-150 motion-reduce:transition-none active:scale-95',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
                active
                  ? 'border-[#7dd3fc] bg-[color:var(--accent-bg)]'
                  : 'border-[color:var(--paper-dot)] bg-[color:var(--paper)]',
              )}
            >
              <span
                aria-hidden="true"
                style={{ width: option.dot, height: option.dot }}
                className={cx(
                  'block rounded-full',
                  active ? 'bg-[color:var(--accent)]' : 'bg-[color:var(--ink-faint)]',
                )}
              />
            </button>
          )
        })}
      </div>

      <span aria-hidden="true" className="h-7 w-px shrink-0 bg-[color:var(--paper-dot)]" />

      {/* 独立撤销（只影响修补，不进绘画快照栈） */}
      <button
        type="button"
        aria-label="撤销修补上一步"
        data-testid="studio-photo-undo"
        disabled={undoDepth === 0 || recalcing}
        onClick={onUndo}
        className={cx(
          'inline-flex h-11 shrink-0 items-center gap-1.5 rounded-full px-3 text-[14px] font-bold',
          'select-none touch-manipulation transition-transform duration-150 motion-reduce:transition-none active:scale-95',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
          'disabled:cursor-not-allowed disabled:opacity-45 disabled:active:scale-100',
          'bg-transparent text-[color:var(--ink-soft)] hover:bg-[rgba(15,23,42,0.06)]',
        )}
      >
        <Undo2 size={20} />
        <span className="hidden sm:inline">撤销修补</span>
      </button>

      <span className="hidden text-[12px] leading-4 text-[color:var(--ink-faint)] lg:inline">
        {tool ? '在画纸上涂一涂' : '选一支笔开始修补'}
      </span>
    </section>
  )
}

export default CutoutPanel
