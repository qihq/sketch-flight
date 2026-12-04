/**
 * Slider —— 白纸去底强度滑块（UI.md §3.11）
 *
 * props 来源：CONTRACT.md §B.13 未定义该组件（UI.md §3.0 将它列为 CutoutPanel 内部子组件），
 *   按 §3.11 规格推导。业务默认区间 UI.md 为 15–95（默认 42）；本组件默认 0–100，
 *   调用方可传 min/max 收窄，并用 unit 加数值后缀（如 '%'）。
 * 实现：原生 input[type=range] 透明覆盖整条 44px 热区（浏览器键盘 / role=slider 语义全保留）
 *   + 自绘轨道与滑块；拖拽中数值气泡跟随（§3.11）；整条命中高 44（≥44×44 硬门槛）。
 * 配色：已选段 #7c3aed（去底功能紫色系，§3.11），轨道 rgba(15,23,42,.12)。
 */
import { useEffect, useId, useState } from 'react';
import { cx } from './cx';

export interface SliderProps {
  value: number;
  onChange(v: number): void;
  min?: number;
  max?: number;
  /** 默认「白纸去底强度」 */
  label?: string;
  /** 步进，默认 1 */
  step?: number;
  disabled?: boolean;
  /** 数值后缀（如 '%'） */
  unit?: string;
  className?: string;
}

export function Slider({
  value,
  onChange,
  min = 0,
  max = 100,
  label = '白纸去底强度',
  step = 1,
  disabled = false,
  unit = '',
  className,
}: SliderProps) {
  const id = useId();
  const [dragging, setDragging] = useState(false);
  const [focused, setFocused] = useState(false);

  // 拖拽可能移出组件，统一在 window 收尾，避免气泡卡在拖拽态
  useEffect(() => {
    if (!dragging) return;
    const stop = () => setDragging(false);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    return () => {
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
    };
  }, [dragging]);

  const safeMin = Math.min(min, max);
  const safeMax = Math.max(min, max);
  const clamped = Number.isFinite(value) ? Math.min(safeMax, Math.max(safeMin, value)) : safeMin;
  const percent = safeMax === safeMin ? 0 : ((clamped - safeMin) / (safeMax - safeMin)) * 100;
  const display = Math.round(clamped);

  return (
    <div className={cx('flex flex-col gap-1', className)}>
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={id} className="text-[14px] leading-5 font-medium text-[color:var(--ink-soft)]">
          {label}
        </label>
        <span
          aria-hidden="true"
          className="text-[14px] leading-5 tabular-nums text-[color:var(--ink-soft)]"
        >
          {display}
          {unit}
        </span>
      </div>

      <div className="relative flex h-11 items-center">
        {/* 轨道 + 已选段：纯装饰，语义由原生 range 承担 */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-1/2 h-2 -translate-y-1/2 rounded-full bg-[rgba(15,23,42,.12)]"
        />
        <div
          aria-hidden="true"
          style={{ width: `${percent}%` }}
          className="pointer-events-none absolute left-0 top-1/2 h-2 -translate-y-1/2 rounded-full bg-[#7c3aed] transition-[width] duration-150 ease-out motion-reduce:transition-none"
        />

        {/* 滑块 + 拖拽数值气泡 */}
        <div
          aria-hidden="true"
          style={{ left: `${percent}%` }}
          className="pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2"
        >
          {dragging && (
            <span className="absolute -top-9 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-[#7c3aed] px-2 py-1 text-[14px] leading-5 tabular-nums text-white shadow-[var(--shadow-soft)]">
              {display}
              {unit}
            </span>
          )}
          <span
            className={cx(
              'block size-7 rounded-full border-2 border-[#7c3aed] bg-white shadow-[var(--shadow-soft)]',
              'transition-transform duration-150 ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
              dragging ? 'scale-110' : 'scale-100',
              focused && 'ring-2 ring-[color:var(--focus-ring)] ring-offset-2',
              disabled && 'opacity-45',
            )}
          />
        </div>

        {/* 原生 range：透明覆盖整条 44px 热区 */}
        <input
          id={id}
          type="range"
          role="slider"
          min={safeMin}
          max={safeMax}
          step={step}
          value={clamped}
          disabled={disabled}
          aria-label={label}
          aria-valuenow={display}
          aria-valuemin={safeMin}
          aria-valuemax={safeMax}
          aria-valuetext={`${display}${unit}（${safeMin} 到 ${safeMax}）`}
          onChange={(event) => onChange(Number(event.currentTarget.value))}
          onPointerDown={() => setDragging(true)}
          onPointerUp={() => setDragging(false)}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            setDragging(false);
          }}
          className="relative z-10 h-11 w-full cursor-pointer appearance-none bg-transparent opacity-0 disabled:cursor-not-allowed"
        />
      </div>
    </div>
  );
}

export default Slider;
