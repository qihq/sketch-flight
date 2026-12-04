/**
 * screen/ScreenBadge.tsx —— `/screen` 右上角极简角标（T12；UI.md §2.6 / CONTRACT §A.1 `ScreenLamp` 语义）
 *
 * 规格（UI.md §2.6）：
 * - 单枚毛玻璃胶囊，高 52（UI 图标的 48 + 1px 描边余量），top/right = safe + 16；
 * - 主题 emoji + 名称（clamp/响应式字号）、联机灯、静音按钮；无其它文案；
 * - 断线：联机灯变红 + 「未连接」小字（`aria-live` 播报）；错误帧时红点闪 3s；
 * - 触控命中盒 ≥44（静音按钮复用 `IconButton` 的 44 命中盒）；
 * - 纯展示 + 一个静音按钮：无键盘陷阱（Tab 只停一次，Enter/Space 由原生 button 处理）。
 *
 * props 扩展了契约 `ScreenLampProps` 的三个字段（themeId / presence / errorFlash），
 * 但 `connected`、`muted`、`onToggleMuted` 逐字保留，属向后兼容的超集。
 */

import type * as React from 'react'
import type { SkyThemeId } from '../types'
import { IconButton, Pill, Volume2, VolumeX, cx } from '../ui'
import { getSkyTheme } from '../engine/skyEngine'

export interface ScreenBadgeProps {
  /** 当前天空主题（角标显示 emoji + 主题名） */
  themeId: SkyThemeId
  /** WS 是否已握手（hello → welcome） */
  connected: boolean
  /** 设备静音状态（大屏只读，不改设置持久层） */
  muted: boolean
  /** `presence` 帧：在线大屏/创作端数量；null = 尚未收到 */
  presence: { screens: number; creators: number } | null
  /** `error` 帧触发的短暂红点（由 ScreenView 维持 3s） */
  errorFlash?: boolean
  onToggleMuted(): void
}

/** 联机灯颜色：绿 = 已连接；红 = 断线（红点 + 「未连接」）。 */
const DOT_CONNECTED = 'bg-emerald-400'
const DOT_LOST = 'bg-red-500'
const DOT_ERROR = 'bg-red-500'

export function ScreenBadge(props: ScreenBadgeProps): React.ReactElement {
  const { themeId, connected, muted, presence, errorFlash = false, onToggleMuted } = props
  const theme = getSkyTheme(themeId)
  const onlineTotal = presence === null ? null : presence.screens + presence.creators
  const presenceLabel =
    presence === null ? '在线设备数未知' : `在线设备 ${onlineTotal}（大屏 ${presence.screens} / 创作 ${presence.creators}）`

  return (
    <div
      className="pointer-events-none fixed inset-x-0 top-0 z-30 flex justify-end"
      style={{
        paddingTop: 'calc(var(--safe-top) + 16px)',
        paddingRight: 'calc(var(--safe-right) + 16px)',
      }}
    >
      <Pill
        height={52}
        tone="glass"
        size="dense"
        className="pointer-events-auto gap-2 bg-[color:var(--glass-bg)] pl-3 pr-1"
      >
        {/* 主题：emoji + 主题名（UI.md §2.6「主题 emoji 20 + …」，4K 下不巨大） */}
        <span className="flex items-center gap-1.5" title={`天空主题：${theme.name}`}>
          <span aria-hidden="true" className="text-[20px] leading-none">
            {theme.icon}
          </span>
          <span className="whitespace-nowrap text-[clamp(13px,1.1vw,16px)] font-extrabold text-[color:var(--ink)]">
            {theme.name}
          </span>
        </span>

        {/* 联机灯 + 在线数 / 未连接（aria-live：断线恢复可播报） */}
        <span
          role="status"
          aria-live="polite"
          className="flex items-center gap-1.5"
          title={connected ? presenceLabel : '与服务器的联动已断开，正在自动重连'}
        >
          <span
            aria-hidden="true"
            className={cx(
              'size-2.5 shrink-0 rounded-full',
              connected ? DOT_CONNECTED : DOT_LOST,
              !connected && 'animate-pulse motion-reduce:animate-none',
            )}
          />
          {connected ? (
            onlineTotal !== null && (
              <span className="whitespace-nowrap text-[clamp(12px,1vw,14px)] font-bold tabular-nums text-[color:var(--ink-soft)]">
                在线 {onlineTotal}
              </span>
            )
          ) : (
            <span className="whitespace-nowrap text-[clamp(12px,1vw,14px)] font-bold text-[color:var(--danger-fg)]">
              未连接
            </span>
          )}
        </span>

        {/* error 帧：短促红点（大屏不弹窗，UI.md §2.6 隐藏约束） */}
        {errorFlash && (
          <span
            aria-hidden="true"
            title="最近一次服务端错误"
            className={cx('size-2 shrink-0 rounded-full', DOT_ERROR)}
          />
        )}

        {/* 静音：44 命中盒 + aria-label（宽高由 IconButton 保证） */}
        <IconButton onClick={onToggleMuted} ariaLabel={muted ? '取消静音' : '静音'} active={!muted}>
          {muted ? <VolumeX size={20} /> : <Volume2 size={20} />}
        </IconButton>
      </Pill>
    </div>
  )
}

export default ScreenBadge
