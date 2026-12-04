/**
 * ProgressRing —— 环形进度（录音倒计时用，UI.md §3.15 Recorder 的倒计时环）
 *
 * props 来源：CONTRACT.md §B.13 未定义，按任务书 props 实现；value 归一化到 0~1
 *   （录音 3s 倒计时 = 剩余秒数 / 3 的镜像值），children 放中心内容（如「3」或 Mic 图标）。
 * 无障碍：role="progressbar" aria-valuenow/valuemin/valuemax（0~100 百分比）+ aria-valuetext；
 *   SVG 装饰 aria-hidden，中心文本由调用方保证可读。
 * 动效：dashoffset 150ms 过渡，reduced-motion 关闭；不自动播放任何动画。
 */
import type * as React from 'react';
import { cx } from './cx';

export interface ProgressRingProps {
  /** 进度 0~1（越界自动裁剪） */
  value: number;
  /** 直径，默认 96 */
  size?: number;
  /** 环宽，默认 8 */
  stroke?: number;
  /** 进度色，默认 var(--accent) */
  color?: string;
  /** 环心内容（倒计时数字 / 图标等） */
  children?: React.ReactNode;
  className?: string;
  /** 默认「进度」 */
  ariaLabel?: string;
}

export function ProgressRing({
  value,
  size = 96,
  stroke = 8,
  color = 'var(--accent)',
  children,
  className,
  ariaLabel = '进度',
}: ProgressRingProps) {
  const safeValue = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
  const radius = Math.max(0, (size - stroke) / 2);
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - safeValue);
  const percent = Math.round(safeValue * 100);
  const center = size / 2;

  return (
    <div
      role="progressbar"
      aria-label={ariaLabel}
      aria-valuenow={percent}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuetext={`${percent}%`}
      className={cx('relative inline-grid place-items-center select-none', className)}
      style={{ width: size, height: size }}
    >
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        aria-hidden="true"
        focusable="false"
        className="-rotate-90"
      >
        {/* 底环 */}
        <circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke="rgba(15,23,42,0.10)"
          strokeWidth={stroke}
        />
        {/* 进度环：dashoffset 从整圈减少 */}
        <circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke={color}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          className="transition-[stroke-dashoffset] duration-150 ease-out motion-reduce:transition-none"
        />
      </svg>

      {children ? (
        <span className="pointer-events-none absolute inset-0 grid place-items-center">
          {children}
        </span>
      ) : null}
    </div>
  );
}

export default ProgressRing;
