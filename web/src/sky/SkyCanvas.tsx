/**
 * sky/SkyCanvas.tsx —— 全屏 canvas 容器 + 引擎生命周期 + 指针/陀螺仪输入（T07）
 *
 * props 权威：CONTRACT §B.13 `SkyCanvasProps`（逐字；额外可选 props 见 SkyCanvasExtraProps）。
 *
 * 输入链路（单向）：
 *   pointerdown/move/up → 换算成 canvas 逻辑坐标 → `engine.setInput({ pointer })`
 *   deviceorientation → tilt → `engine.setInput({ tilt })`（权限 API 用 try/catch 降级）
 *   键盘 WASD/方向键 → **引擎自持**（mount 内监听 window，驾驶模式才生效）
 *
 * 铁律：
 * - `touch-action: none`（由 index.css 的 canvas 基础层 + 这里再兜一层）；
 * - 组件不 fetch / 不碰 IndexedDB：贴图解码在 `useSkySprites` 里做；
 * - 画布不因 React re-render 重建（引擎只创建一次，靠 ref 推 props）。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { SkyMode, SkyThemeId } from '../types'
import type { SkyEngine, SkyEngineOptions, SkyPlane } from '../engine/skyEngine'
import { cx } from '../ui'
import { useSkyRuntime } from './useSkyRuntime'

export interface SkyCanvasProps {
  planes: SkyPlane[]
  themeId: SkyThemeId
  mode: SkyMode
  pilotPlaneId: string | null
  paused: boolean
  onPlaneTap(planeId: string): void
  onScoreChange(score: number): void
  onLaunchComplete(planeId: string): void
  onFps?(fps: number): void
  /** 供 LaunchFlow 调 `engine.launch()` */
  engineRef?: React.MutableRefObject<SkyEngine | null>
}

export interface SkyCanvasExtraProps extends SkyCanvasProps {
  className?: string
  /** canvas 元素 id（HUD 的 aria-controls 指向它） */
  id?: string
  /**
   * v2：引擎构造选项（只在校内 mount 时读取一次）。
   * `/screen` 用 `{ maxFlying: 8 }` 限制同屏 8 架；创作端不传 = 契约默认 30。
   */
  engineOptions?: SkyEngineOptions
}

/** 指针快照（canvas 逻辑 CSS px） */
interface PointerSnapshot {
  x: number
  y: number
  active: boolean
}

interface TiltSnapshot {
  gamma: number
  beta: number
}

/** 空键盘集合（键盘由引擎自持，React 侧不重复维护） */
const EMPTY_KEYS: ReadonlySet<string> = new Set<string>()

/** iOS 13+ 的 DeviceOrientationEvent.requestPermission（lib.dom 未声明） */
interface OrientationPermissionEvent {
  requestPermission?: () => Promise<string>
}

export function SkyCanvas(props: SkyCanvasExtraProps): React.ReactElement {
  const {
    planes,
    themeId,
    mode,
    pilotPlaneId,
    paused,
    onPlaneTap,
    onScoreChange,
    onLaunchComplete,
    onFps,
    engineRef,
    engineOptions,
    className,
    id,
  } = props

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const pointerRef = useRef<PointerSnapshot | null>(null)
  const tiltRef = useRef<TiltSnapshot | null>(null)
  const gyroRequestedRef = useRef(false)
  const [hidden, setHidden] = useState<boolean>(() =>
    typeof document === 'undefined' ? false : document.hidden,
  )

  const runtime = useSkyRuntime({
    canvasRef,
    planes,
    themeId,
    mode,
    pilotPlaneId,
    paused: paused || hidden,
    engineOptions,
    engineRef,
    onPlaneTap,
    onScoreChange,
    onLaunchComplete,
    onFps,
  })

  const pushInput = useCallback(() => {
    const engine = runtime.engineRef.current
    if (engine === null) {
      return
    }
    engine.setInput({
      pointer: pointerRef.current,
      keys: EMPTY_KEYS,
      tilt: tiltRef.current,
    })
  }, [runtime.engineRef])

  // ---- 页面隐藏自动停 rAF（省电；不等于 destroy） ----
  useEffect(() => {
    const handleVisibility = (): void => setHidden(document.hidden)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => document.removeEventListener('visibilitychange', handleVisibility)
  }, [])

  // ---- 陀螺仪（可选输入；无权限 API 时静默降级） ----
  useEffect(() => {
    const handleOrientation = (event: DeviceOrientationEvent): void => {
      const gamma = event.gamma
      const beta = event.beta
      if (gamma === null && beta === null) {
        return
      }
      tiltRef.current = { gamma: gamma ?? 0, beta: beta ?? 0 }
      pushInput()
    }
    window.addEventListener('deviceorientation', handleOrientation)
    return () => window.removeEventListener('deviceorientation', handleOrientation)
  }, [pushInput])

  /** iOS 需用户手势后申请权限；Android/桌面无此 API，直接跳过。 */
  const requestOrientationOnce = useCallback(() => {
    if (gyroRequestedRef.current) {
      return
    }
    gyroRequestedRef.current = true
    try {
      const ctor = window.DeviceOrientationEvent as unknown as OrientationPermissionEvent | undefined
      if (typeof ctor?.requestPermission === 'function') {
        void ctor.requestPermission().catch(() => {
          // 拒绝授权：保留指针 + 键盘驾驶，不报错、不打扰
        })
      }
    } catch {
      // 环境不支持权限 API：监听器已就绪，静默降级
    }
  }, [])

  const toPoint = useCallback((event: React.PointerEvent<HTMLCanvasElement>): PointerSnapshot => {
    const rect = event.currentTarget.getBoundingClientRect()
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      active: true,
    }
  }, [])

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      // 触摸/笔：捕获指针，保证移出 canvas 仍能收到 move/up
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch {
        // 某些浏览器在 pointerdown 同步阶段拒绝 capture，忽略即可
      }
      pointerRef.current = toPoint(event)
      requestOrientationOnce()
      pushInput()
    },
    [pushInput, requestOrientationOnce, toPoint],
  )

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      if (pointerRef.current === null) {
        return
      }
      pointerRef.current = toPoint(event)
      pushInput()
    },
    [pushInput, toPoint],
  )

  const endPointer = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      const previous = pointerRef.current
      pointerRef.current = {
        x: previous?.x ?? 0,
        y: previous?.y ?? 0,
        active: false,
      }
      try {
        event.currentTarget.releasePointerCapture(event.pointerId)
      } catch {
        // 已释放 / 不支持：忽略
      }
      pushInput()
    },
    [pushInput],
  )

  return (
    <div className={cx('absolute inset-0 z-0 overflow-hidden touch-none', className)}>
      <canvas
        id={id}
        ref={canvasRef}
        className="absolute inset-0 block h-full w-full touch-none"
        style={{ touchAction: 'none' }}
        role="img"
        aria-label="天空画布：点击飞机可翻筋斗，驾驶模式可拖动飞行"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        onPointerLeave={endPointer}
        data-mode={mode}
      />
    </div>
  )
}

export default SkyCanvas
