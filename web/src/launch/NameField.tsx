/**
 * NameField —— 飞机命名输入（T09 · UI.md §2.4 / C-36/C-37）
 *
 * props 权威：CONTRACT.md §B.13 `NameFieldProps`（逐字）；下列额外 props 全部可选，
 * 用于把 UI.md 的 label / 回车行为补齐，不改变契约必填项。
 *
 * 规则（FR-23 / §2.4）：
 * - 大字号输入框（h56 / 18/700 / 圆角 chip 14），`maxlength=16`（按 Array.from 字符计，emoji 不截半）；
 * - `autocomplete=off`；回车不提交表单（只把焦点交给 `onEnter`，没有 onEnter 时什么也不做）。
 */
import { useId } from 'react'

export interface NameFieldProps {
  value: string
  onChange(v: string): void
  placeholder: string
  maxLength: number
  /* ---------- 可选扩展（UI.md §2.4 推导，非契约必填） ---------- */
  /** 输入框标签，默认「给飞机起个名字」（C-36） */
  label?: string
  /** 外部指定 id（默认内部 useId） */
  id?: string
  disabled?: boolean
  /** 回车回调（不触发 form submit） */
  onEnter?(): void
}

/** 按「字符」（Array.from）截断，避免把 emoji / 生僻字截成半个码元。 */
function truncateChars(value: string, maxLength: number): string {
  const chars = Array.from(value)
  return chars.length <= maxLength ? value : chars.slice(0, maxLength).join('')
}

export function NameField({
  value,
  onChange,
  placeholder,
  maxLength,
  label = '给飞机起个名字',
  id,
  disabled = false,
  onEnter,
}: NameFieldProps) {
  const autoId = useId()
  const inputId = id ?? autoId
  const safeMax = Math.max(1, Math.trunc(maxLength) || 1)

  return (
    <div>
      <label htmlFor={inputId} className="block text-[16px] leading-6 font-bold text-ink">
        {label}
      </label>
      <input
        id={inputId}
        type="text"
        value={value}
        maxLength={safeMax}
        placeholder={placeholder}
        disabled={disabled}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        enterKeyHint="done"
        aria-label={label}
        onChange={(event) => onChange(truncateChars(event.target.value, safeMax))}
        onKeyDown={(event) => {
          // 回车不提交表单：只回调（弹窗里没有 <form>，这里仍防御式拦截）
          if (event.key === 'Enter') {
            event.preventDefault()
            onEnter?.()
          }
        }}
        className={[
          'mt-2 block h-14 w-full rounded-chip border-2 border-[#e2e8f0] bg-white px-4',
          'text-[18px] leading-6 font-bold text-ink placeholder:font-medium placeholder:text-[color:var(--ink-faint)]',
          'outline-none transition-colors duration-fast focus:border-[color:var(--accent)]',
          'disabled:cursor-not-allowed disabled:opacity-60',
        ].join(' ')}
      />
    </div>
  )
}

export default NameField
