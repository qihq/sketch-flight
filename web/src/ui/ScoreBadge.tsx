/**
 * ScoreBadge —— 驾驶计分徽章（UI.md §3.5）
 *
 * props 由 UI.md §3.5 推导（CONTRACT §B.13 无独立 props；天空侧由 SkyHud 内联传入 score）。
 * 硬约束：展开/收起动画**只改 opacity / transform**（不触发布局），并尊重 reduced-motion。
 * 无障碍：role="status" aria-live="polite" aria-atomic，播报「得分 N」。
 */
import { useEffect, useRef, useState } from 'react';
import { cx } from './cx';
import { Star } from './icons';

export interface ScoreBadgeProps {
  /** 当前得分（整数） */
  score: number;
  /** 巡航时传 false（用 hidden 属性隐藏，见 UI.md §3.5） */
  visible?: boolean;
  className?: string;
}

export function ScoreBadge({ score, visible = true, className }: ScoreBadgeProps) {
  const [entered, setEntered] = useState(false);
  const [pop, setPop] = useState(false);
  const prevScore = useRef(score);

  /* hidden → visible：opacity 0→1 + scale .7→1 + translateX(8→0)，240ms spring */
  useEffect(() => {
    if (!visible) {
      setEntered(false);
      return;
    }
    const id = window.requestAnimationFrame(() => setEntered(true));
    return () => window.cancelAnimationFrame(id);
  }, [visible]);

  /* 分数 +1/+3：inner 层 score-pop（只改 transform） */
  useEffect(() => {
    if (score === prevScore.current) return;
    prevScore.current = score;
    setPop(true);
    const timer = window.setTimeout(() => setPop(false), 240);
    return () => window.clearTimeout(timer);
  }, [score]);

  return (
    <span
      hidden={!visible}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      aria-label={`得分 ${score}`}
      className={cx(
        'inline-flex select-none items-center justify-center',
        'transition-[opacity,transform] duration-[240ms] ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
        entered ? 'translate-x-0 scale-100 opacity-100' : 'translate-x-2 scale-[0.7] opacity-0',
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cx(
          'inline-flex h-9 min-w-[56px] items-center justify-center gap-1 rounded-full px-3',
          'bg-[color:var(--amber-bg)] text-[18px] font-extrabold tabular-nums text-[color:var(--amber-fg)]',
          'transition-transform duration-[240ms] ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
          pop ? 'scale-110' : 'scale-100',
        )}
      >
        <Star size={20} />
        <span>{score}</span>
      </span>
    </span>
  );
}

export default ScoreBadge;
