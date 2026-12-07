/**
 * web/src/studio/StudioTopBar.tsx —— 画室顶栏（T08 · CONTRACT §B.13 `StudioTopBarProps`）
 *
 * 三段（UI.md §2.3）：
 *   左「返回蓝天」｜中「临摹线 / 仅笔防误触 / 拍照去白底」横向可滚动 chip｜右「准备起飞」主按钮。
 * 手机：拆两行（row1 返回 + 准备起飞；row2 工具组横向滚动）。
 * 文案：C-15/C-16/C-17/C-18/C-19（UI.md §5）。
 *
 * 契约差异：§B.13 的 `StudioTopBarProps` 未含「返回蓝天」回调，但 FR-09/FR-10 要求左上角
 *   返回按钮；这里以**可选** `onBack?` 扩展（向后兼容，契约既有用法不受影响），
 *   由 StudioOverlay 注入 `onClose`。已在 IMPL-FE-STUDIO.md 登记。
 */
import { useRef } from 'react'
import type * as React from 'react'
import { BigButton, Brush, Camera, Rocket, Sparkles } from '../ui'

export interface StudioTopBarProps {
  showGuide: boolean
  /** 临摹模板选择条是否展开（v2 Step 1.4：chip 点开模板条）。 */
  guidePanelOpen: boolean
  penOnly: boolean
  /** 点「临摹线」chip：打开 / 收起模板选择条（showGuide 的开关在模板条内）。 */
  onOpenGuidePanel(): void
  onTogglePenOnly(): void
  onPhotoImport(file: File): void
  onPrepareLaunch(): void
  busy: boolean
  /** 契约外可选扩展：左上「返回蓝天」（保留草稿，不打断）。 */
  onBack?(): void
}

interface ToolChipProps {
  active: boolean
  onClick(): void
  ariaLabel: string
  children: React.ReactNode
}

/** 顶栏工具 chip（UI.md §3.10 `ToolToggle`：aria-pressed + 颜色/边框双通道）。 */
function ToolChip({ active, onClick, ariaLabel, children }: ToolChipProps) {
  return (
    <button
      type="button"
      aria-pressed={active}
      aria-label={ariaLabel}
      onClick={onClick}
      className={[
        'inline-flex h-11 shrink-0 snap-start items-center gap-1.5 rounded-full border px-3.5 text-[16px] font-bold select-none touch-manipulation',
        'transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none active:scale-95',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
        active
          ? 'border-[#7dd3fc] bg-[color:var(--accent-bg)] text-[color:var(--accent)]'
          : 'border-[color:var(--paper-dot)] bg-[color:var(--paper)] text-[color:var(--ink-soft)]',
      ].join(' ')}
    >
      <span aria-hidden="true" className="inline-flex shrink-0 items-center">
        {children}
      </span>
    </button>
  )
}

export function StudioTopBar({
  showGuide,
  guidePanelOpen,
  penOnly,
  onOpenGuidePanel,
  onTogglePenOnly,
  onPhotoImport,
  onPrepareLaunch,
  busy,
  onBack,
}: StudioTopBarProps) {
  const fileRef = useRef<HTMLInputElement | null>(null)

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const file = event.currentTarget.files?.[0]
    // 先清空 value：允许连续导入同一张照片
    event.currentTarget.value = ''
    if (file) onPhotoImport(file)
  }

  return (
    <header
      role="toolbar"
      aria-label="画室工具栏"
      style={{ paddingTop: 'var(--safe-top)' }}
      className="relative z-20 flex flex-wrap items-center gap-2 border-b border-[color:var(--paper-dot)] bg-[color:var(--glass-bg-strong)] px-4 py-2 md:h-16 md:flex-nowrap md:gap-3 md:py-0"
    >
      {/* 左：返回蓝天（C-15） */}
      <div className="order-1 shrink-0">
        <BigButton
          variant="secondary"
          size="md"
          ariaLabel="返回蓝天，作品会保留为草稿"
          icon={<span aria-hidden="true" className="text-[20px] leading-none">←</span>}
          onClick={() => onBack?.()}
        >
          返回蓝天
        </BigButton>
      </div>

      {/* 右：准备起飞（C-19）；手机上排到第一行最右 */}
      <div className="order-2 ml-auto shrink-0 md:order-3 md:ml-0">
        <BigButton
          variant="success"
          size="md"
          loading={busy}
          ariaLabel="准备起飞，进入校准"
          icon={<Rocket size={20} />}
          onClick={onPrepareLaunch}
        >
          准备起飞
        </BigButton>
      </div>

      {/* 中：工具组横向滚动（<620 时滚动；第一屏必须完整露出「临摹线」） */}
      <div
        className={[
          'order-3 -mx-1 flex w-full items-center gap-2 overflow-x-auto px-1 pb-0.5',
          'snap-x snap-proximity overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
          'md:order-2 md:mx-0 md:w-auto md:flex-1 md:justify-center md:overflow-visible md:px-0 md:pb-0',
        ].join(' ')}
      >
        <ToolChip
          active={guidePanelOpen || showGuide}
          onClick={onOpenGuidePanel}
          ariaLabel={guidePanelOpen ? '收起临摹线模板选择' : '打开临摹线模板选择'}
        >
          <Sparkles size={18} />
          <span>临摹线</span>
        </ToolChip>

        <ToolChip
          active={penOnly}
          onClick={onTogglePenOnly}
          ariaLabel={penOnly ? '仅笔防误触，已开启' : '仅笔防误触，已关闭'}
        >
          <Brush size={18} />
          <span className="md:hidden">仅笔</span>
          <span className="hidden md:inline">仅笔防误触</span>
        </ToolChip>

        <ToolChip active={false} onClick={() => fileRef.current?.click()} ariaLabel="拍照或从相册导入，去除白纸背景">
          <Camera size={18} />
          <span>拍照去白底</span>
        </ToolChip>
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        capture="environment"
        aria-hidden="true"
        tabIndex={-1}
        className="hidden"
        onChange={handleFileChange}
      />
    </header>
  )
}

export default StudioTopBar
