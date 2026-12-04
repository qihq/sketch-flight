/**
 * ToggleSwitch —— 开关（临摹线 / 仅笔防误触等布尔设置）
 *
 * props 来源：CONTRACT.md §B.13 未单独定义（§3.10 的 `ToolToggle` 是 aria-pressed 按钮）；
 *   本组件按任务书 props 实现为 iOS 风格开关，语义用 role="switch" + aria-checked，
 *   业务侧可将其用于「临摹线」「仅笔防误触」等设置项。
 * 视觉：轨道 52×28，滑块 20 白色；开态 = accent 底色 + accent 边框 + 白色对勾（双通道，
 *   灰度截图仍可辨，满足 UI.md F-22）；关态 = 灰底 + 灰边框。
 * 无障碍：role="switch" aria-checked aria-label；整行命中高 44（≥44×44）；Enter/Space 由原生 button 触发。
 * 动效：按压 150ms spring 缩放，reduced-motion 关闭。
 */
import { cx } from './cx';
import { Check } from './icons';

export interface ToggleSwitchProps {
  checked: boolean;
  onChange(v: boolean): void;
  label: string;
  disabled?: boolean;
  className?: string;
}

export function ToggleSwitch({
  checked,
  onChange,
  label,
  disabled = false,
  className,
}: ToggleSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        'inline-flex min-h-11 items-center gap-3 rounded-full px-1 select-none touch-manipulation',
        'transition-transform duration-150 ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
        'active:scale-95 disabled:opacity-45 disabled:cursor-not-allowed disabled:active:scale-100',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
        className,
      )}
    >
      <span className="text-[15px] leading-5 font-medium text-[color:var(--ink)]">{label}</span>

      {/* 轨道：开 = accent + 边框；关 = 灰 + 边框 */}
      <span
        aria-hidden="true"
        className={cx(
          'relative inline-flex h-7 w-[52px] shrink-0 items-center rounded-full border-2 p-0.5',
          'transition-colors duration-150 motion-reduce:transition-none',
          checked
            ? 'border-[color:var(--accent)] bg-[color:var(--accent)]'
            : 'border-[#cbd5e1] bg-[#e2e8f0]',
        )}
      >
        <span
          className={cx(
            'grid size-5 place-items-center rounded-full bg-white shadow-[var(--shadow-soft)]',
            'transition-transform duration-150 ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
            // 轨道内宽 44，滑块 20 → 最大位移 24px
            checked ? 'translate-x-6' : 'translate-x-0',
          )}
        >
          {checked ? <Check size={12} className="text-[color:var(--accent)]" /> : null}
        </span>
      </span>
    </button>
  );
}

export default ToggleSwitch;
