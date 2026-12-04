/**
 * sky/BottomDock.tsx —— 底部主操作坞（T07；CONTRACT §B.13 `BottomDockProps`）
 *
 * 规格（UI.md §3.7 / §2.2）：
 * - 毛玻璃胶囊容器（高 72，padding 8）+ 主按钮（h56 pill 橙粉渐变）+ 次按钮（h56）+ 计数徽章；
 * - 主按钮「画一架新飞机」（C-10）→ 打开画室；次按钮「机库」（C-13）→ 打开机库；
 * - 次按钮徽章：`#4f46e5` 白字 14/800、min-w 22、圆角 pill，数字变化 `score-pop`；
 * - `disabled`：画室加载中 / 无当前档案（主按钮 `aria-label="画一架新飞机，打开画室"`）；
 * - 手机折叠：次按钮只留图标 + 徽章（`aria-label` 补全），主按钮文字常驻。
 */

import type * as React from 'react'
import { BigButton, Brush, Warehouse, cx } from '../ui'

export interface BottomDockProps {
  planeCount: number
  disabled: boolean
  onOpenStudio(): void
  onOpenHangar(): void
}

export interface BottomDockExtraProps extends BottomDockProps {
  className?: string
}

export function BottomDock({
  planeCount,
  disabled,
  onOpenStudio,
  onOpenHangar,
  className,
}: BottomDockExtraProps): React.ReactElement {
  return (
    <div
      className={cx(
        'pointer-events-none absolute inset-x-0 z-20 flex justify-center px-3',
        'bottom-[calc(var(--safe-bottom)+12px)] sm:bottom-[calc(var(--safe-bottom)+20px)]',
        className,
      )}
    >
      <div
        className={cx(
          'pointer-events-auto flex items-center gap-2 rounded-pill p-2',
          'border border-[color:var(--glass-border)] bg-[color:var(--glass-bg)] shadow-[var(--glass-shadow)]',
          'backdrop-blur-[var(--glass-blur)]',
        )}
      >
        <BigButton
          variant="primary"
          size="lg"
          shape="pill"
          disabled={disabled}
          onClick={onOpenStudio}
          icon={<Brush size={20} />}
          ariaLabel="画一架新飞机，打开画室"
        >
          画一架新飞机
        </BigButton>

        <BigButton
          variant="secondary"
          size="lg"
          shape="pill"
          disabled={disabled}
          onClick={onOpenHangar}
          icon={<Warehouse size={20} />}
          ariaLabel={`机库，共 ${planeCount} 架飞机`}
        >
          {/* 手机折叠：只留图标 + 徽章（UI.md §2.2 折叠顺序②） */}
          <span className="hidden sm:inline">机库</span>
          <span
            key={planeCount}
            aria-hidden="true"
            className="ml-1 inline-grid min-w-[22px] place-items-center rounded-pill bg-[#4f46e5] px-1 text-meta font-extrabold tabular-nums text-white animate-score-pop"
          >
            {planeCount}
          </span>
        </BigButton>
      </div>
    </div>
  )
}

export default BottomDock
