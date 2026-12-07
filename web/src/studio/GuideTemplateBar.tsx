/**
 * web/src/studio/GuideTemplateBar.tsx —— 临摹线稿模板选择条（v2 Step 1.4 · 文档 §2.5）
 *
 * 入口：顶栏「临摹线」chip（StudioTopBar）→ StudioOverlay 在顶栏下方**内联一行**渲染本组件。
 * 位置：处于正常文档流（顶栏与画纸舞台之间），不覆盖画纸 / 作画区；手机端整行横向滚动。
 * 内容：显示开关 + 6 套模板缩略按钮（每个 ≥44px 热区）+ 透明度 0% / 25% / 50% 三档 + 关闭。
 * 纯展示：状态与回调全部来自 StudioOverlay（StudioState 是唯一权威）。
 */
import type { GuideTemplateId } from '../types'
import { IconButton, X, cx } from '../ui'
import { GUIDE_TEMPLATES, GuideTemplateThumb } from './guideTemplates'

export interface GuideTemplateBarProps {
  template: GuideTemplateId
  opacity: number
  visible: boolean
  onTemplate(id: GuideTemplateId): void
  onOpacity(value: number): void
  onToggleVisible(): void
  onClose(): void
}

/** 透明度三档（0% / 25% / 50%）。 */
const OPACITY_OPTIONS: readonly { value: number; label: string }[] = [
  { value: 0, label: '0%' },
  { value: 0.25, label: '25%' },
  { value: 0.5, label: '50%' },
]

const TEMPLATE_BUTTON =
  'inline-flex h-12 shrink-0 snap-start items-center gap-1.5 rounded-2xl border px-1.5 select-none touch-manipulation'

export function GuideTemplateBar({
  template,
  opacity,
  visible,
  onTemplate,
  onOpacity,
  onToggleVisible,
  onClose,
}: GuideTemplateBarProps) {
  return (
    <section
      role="region"
      aria-label="临摹线稿设置"
      data-testid="studio-guide-panel"
      className="relative z-20 flex items-center gap-2 overflow-x-auto border-b border-[color:var(--paper-dot)] bg-[color:var(--glass-bg-strong)] px-2 py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {/* 显示 / 隐藏临摹层（showGuide 语义：关 = 隐藏，保留模板与透明度选择） */}
      <button
        type="button"
        aria-pressed={visible}
        aria-label={visible ? '隐藏临摹线' : '显示临摹线'}
        onClick={onToggleVisible}
        data-testid="studio-guide-visibility"
        className={cx(
          'inline-flex h-12 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[15px] font-bold select-none touch-manipulation',
          'transition-transform duration-150 motion-reduce:transition-none active:scale-95',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
          visible
            ? 'border-[#7dd3fc] bg-[color:var(--accent-bg)] text-[color:var(--accent)]'
            : 'border-[color:var(--paper-dot)] bg-[color:var(--paper)] text-[color:var(--ink-soft)]',
        )}
      >
        <span aria-hidden="true">{visible ? '👀' : '🙈'}</span>
        <span className="hidden sm:inline">{visible ? '显示中' : '已隐藏'}</span>
      </button>

      <span aria-hidden="true" className="h-7 w-px shrink-0 bg-[color:var(--paper-dot)]" />

      {/* 6 套模板缩略按钮 */}
      <div role="group" aria-label="临摹模板" className="flex shrink-0 items-center gap-1">
        {GUIDE_TEMPLATES.map((item) => {
          const active = item.id === template
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={active}
              aria-label={`临摹模板：${item.label}`}
              title={item.hint}
              data-testid={`studio-guide-template-${item.id}`}
              onClick={() => onTemplate(item.id)}
              className={cx(
                TEMPLATE_BUTTON,
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
                active
                  ? 'border-[#7dd3fc] bg-[color:var(--accent-bg)] text-[color:var(--accent)] shadow-[var(--shadow-soft)]'
                  : 'border-[color:var(--paper-dot)] bg-[color:var(--paper)] text-[color:var(--ink-soft)]',
              )}
            >
              <GuideTemplateThumb templateId={item.id} size={34} />
              <span className="hidden text-[13px] leading-4 font-bold md:inline">{item.label}</span>
            </button>
          )
        })}
      </div>

      <span aria-hidden="true" className="h-7 w-px shrink-0 bg-[color:var(--paper-dot)]" />

      {/* 透明度 3 档 */}
      <div role="group" aria-label="临摹线透明度" className="flex shrink-0 items-center gap-1">
        <span className="hidden pl-0.5 text-[13px] font-medium text-[color:var(--ink-faint)] sm:inline">
          透明度
        </span>
        {OPACITY_OPTIONS.map((option) => {
          const active = Math.abs(opacity - option.value) < 0.001
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={active}
              aria-label={`临摹线透明度 ${option.label}`}
              data-testid={`studio-guide-opacity-${Math.round(option.value * 100)}`}
              onClick={() => onOpacity(option.value)}
              className={cx(
                'inline-grid size-11 shrink-0 place-items-center rounded-full border text-[14px] font-bold tabular-nums select-none touch-manipulation',
                'transition-transform duration-150 motion-reduce:transition-none active:scale-95',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
                active
                  ? 'border-[#7dd3fc] bg-[color:var(--accent-bg)] text-[color:var(--accent)]'
                  : 'border-[color:var(--paper-dot)] bg-[color:var(--paper)] text-[color:var(--ink-soft)]',
              )}
            >
              {option.label}
            </button>
          )
        })}
      </div>

      <div className="ml-auto shrink-0 pl-1">
        <IconButton ariaLabel="收起临摹线设置" onClick={onClose}>
          <X size={20} />
        </IconButton>
      </div>
    </section>
  )
}

export default GuideTemplateBar
