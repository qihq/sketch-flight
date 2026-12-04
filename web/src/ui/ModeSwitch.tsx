/**
 * ModeSwitch —— 巡航 / 驾驶 分段器（UI.md §3.3）
 *
 * props 权威：CONTRACT.md §B.13 `ModeSwitchProps`（逐字照抄，mode 类型取 `../types` 的 SkyMode）。
 * 无障碍：容器 role="radiogroup" aria-label="飞行模式"；按钮 role="radio" aria-checked；
 *         ←/→/↑/↓ 移动并选中、Home/End 跳首尾（roving tabindex）。
 * 文案：C-04「巡航」/ C-05「驾驶」，组件内不做业务拦截（0 架飞机的 Toast 由业务层负责）。
 */
import { useRef } from 'react';
import type * as React from 'react';
import type { SkyMode } from '../types';
import { cx } from './cx';
import { ScoreBadge } from './ScoreBadge';

export interface ModeSwitchProps {
  mode: SkyMode;
  onChange(mode: SkyMode): void;
  score: number;
  showScore: boolean;
}

export interface ExtendedModeSwitchProps extends ModeSwitchProps {
  className?: string;
  /** 默认「飞行模式」 */
  ariaLabel?: string;
  /** 指向画布容器 id（UI.md §3.3 aria-controls） */
  ariaControls?: string;
}

const OPTIONS: readonly { value: SkyMode; label: string }[] = [
  { value: 'cruise', label: '巡航' },
  { value: 'pilot', label: '驾驶' },
] as const;

export function ModeSwitch({
  mode,
  onChange,
  score,
  showScore,
  className,
  ariaLabel = '飞行模式',
  ariaControls,
}: ExtendedModeSwitchProps) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const index = OPTIONS.findIndex((option) => option.value === mode);
    let next = index;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowUp':
        next = (index - 1 + OPTIONS.length) % OPTIONS.length;
        break;
      case 'ArrowRight':
      case 'ArrowDown':
        next = (index + 1) % OPTIONS.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = OPTIONS.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const option = OPTIONS[next];
    if (!option) return;
    onChange(option.value);
    buttonRefs.current[next]?.focus();
  };

  return (
    <div className={cx('relative inline-flex shrink-0', className)}>
      <div
        role="radiogroup"
        aria-label={ariaLabel}
        aria-controls={ariaControls}
        onKeyDown={handleKeyDown}
        className={cx(
          'relative inline-flex h-[52px] items-center rounded-full p-1 select-none',
          'bg-[color:var(--glass-bg)] border border-[color:var(--glass-border)]',
          'backdrop-blur-[var(--glass-blur)] shadow-[var(--glass-shadow)]',
        )}
      >
        {/* 滑动指示器：只做 translateX，240ms spring */}
        <span
          aria-hidden="true"
          className={cx(
            'pointer-events-none absolute left-1 top-1 h-11 w-[88px] rounded-full',
            'transition-transform duration-[240ms] ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
            mode === 'pilot'
              ? 'translate-x-[88px] bg-[#b45309]'
              : 'translate-x-0 bg-[color:var(--accent)]',
          )}
        />
        {OPTIONS.map((option, index) => {
          const selected = option.value === mode;
          return (
            <button
              key={option.value}
              ref={(node) => {
                buttonRefs.current[index] = node;
              }}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              onClick={() => onChange(option.value)}
              className={cx(
                'relative z-10 inline-flex h-11 w-[88px] items-center justify-center rounded-full',
                'text-[18px] font-bold select-none touch-manipulation',
                'transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
                'active:scale-95',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
                selected ? 'text-white' : 'text-[color:var(--ink-soft)] hover:bg-[rgba(15,23,42,0.05)]',
              )}
            >
              {option.label}
            </button>
          );
        })}
      </div>

      {/* 计分徽章：绝对定位在中胶囊右侧外 8px（UI.md §3.5）；用 wrapper 包住 breeze hidden 语义 */}
      {showScore && (
        <span className="absolute left-full top-1/2 ml-2 -translate-y-1/2">
          <ScoreBadge score={score} visible={showScore} />
        </span>
      )}
    </div>
  );
}

export default ModeSwitch;
