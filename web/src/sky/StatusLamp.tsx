/**
 * sky/StatusLamp.tsx —— 联机 / 同步指示灯（T07；CONTRACT §B.13 `StatusLampProps`）
 *
 * 规格（UI.md §2.2 右胶囊 + §3.19）：
 * - 44×44 命中盒按钮；10px 圆点 + 可选「待同步 N」数字；
 * - 颜色：synced 绿 / syncing 琥珀（呼吸）/ offline、error 红；
 * - `aria-label` 用 C-08「已连接 / 未连接」语义（同步中/失败时补充状态词）；
 * - 点击 = 手动同步（`onClick` → `onManualSync`），不拦截事件冒泡以外的东西。
 */

import type * as React from 'react'
import type { SyncState } from '../types'
import { cx } from '../ui'

export interface StatusLampProps {
  state: SyncState
  pendingCount: number
  onClick(): void
}

export interface StatusLampExtraProps extends StatusLampProps {
  className?: string
}

interface LampAppearance {
  dotClass: string
  label: string
  pulse: boolean
}

function describe(state: SyncState, pendingCount: number): LampAppearance {
  const pendingSuffix = pendingCount > 0 ? `，待同步 ${pendingCount}` : ''
  switch (state) {
    case 'syncing':
      return { dotClass: 'bg-[#d97706]', label: `正在同步${pendingSuffix}`, pulse: true }
    case 'offline':
      return { dotClass: 'bg-[color:var(--off)]', label: `未连接${pendingSuffix}`, pulse: false }
    case 'error':
      return { dotClass: 'bg-[color:var(--off)]', label: `同步失败${pendingSuffix}`, pulse: false }
    case 'synced':
    default:
      return { dotClass: 'bg-[color:var(--ok)]', label: `已连接${pendingSuffix}`, pulse: false }
  }
}

export function StatusLamp({
  state,
  pendingCount,
  onClick,
  className,
}: StatusLampExtraProps): React.ReactElement {
  const appearance = describe(state, pendingCount)
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={appearance.label}
      title={appearance.label}
      style={{ minWidth: 44, minHeight: 44 }}
      className={cx(
        'relative inline-grid select-none touch-manipulation place-items-center rounded-full',
        'transition-transform duration-150 ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
        'hover:bg-[rgba(15,23,42,0.06)] active:scale-95',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cx(
          'block size-[10px] rounded-full ring-2 ring-white/70',
          appearance.dotClass,
          appearance.pulse && 'animate-pulse-soft',
        )}
      />
      {pendingCount > 0 && (
        <span
          aria-hidden="true"
          className="absolute -right-0.5 -top-0.5 min-w-[18px] rounded-full bg-[color:var(--ink)] px-1 text-[11px] leading-[18px] font-extrabold text-white tabular-nums"
        >
          {pendingCount > 99 ? '99+' : pendingCount}
        </span>
      )}
    </button>
  )
}

export default StatusLamp
