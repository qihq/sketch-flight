/**
 * sky/useSkyRuntime.ts —— 引擎 ↔ React 的**唯一同步点**（T07；CONTRACT §A.1 / §B.15）
 *
 * 设计（PLAN.md 的「引擎不进 React」铁律）：
 * - 引擎实例只创建一次（`useRef` 持有），rAF 与内部状态**不进入 React**；
 * - React 只在「事件到达」时改少量状态（fps / degraded / score），
 *   或把 props 变化**推**进引擎（planes / themeId / mode / pilotPlaneId / paused）；
 * - 事件回调统一走 `cbRef`（最新 props），因此父组件换回调不会重建引擎。
 *
 * 另提供 `useSkySprites()`：把 `LocalPlane[]` 转成引擎需要的 `SkyPlane[]`
 * （解码后的 HTMLImageElement + 兜底 SVG 精灵），属纯展示层数据整理，不碰网络/IndexedDB。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MutableRefObject, RefObject } from 'react'
import type { LocalPlane, SkyMode, SkyThemeId } from '../types'
import { SkyEngine } from '../engine/skyEngine'
import type { SkyEngineOptions, SkyPlane } from '../engine/skyEngine'

// ============================================================================
// 兜底精灵（无 sprite 时也要能看见一架飞机：橙色涂鸦小飞机 SVG）
// ============================================================================

const FALLBACK_SPRITE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="96" viewBox="0 0 160 96">' +
  '<g fill="none" stroke="#c2410c" stroke-width="6" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M22 52 L118 30 L146 46 L118 54 L96 82 L80 78 L90 56 L44 66 L30 80 L20 74 Z"/>' +
  '<circle cx="128" cy="42" r="5" fill="#be123c" stroke="none"/>' +
  '</g></svg>'

const FALLBACK_SPRITE_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(FALLBACK_SPRITE_SVG)}`

/** 模块级单例：整屏所有无贴图飞机共用一张兜底图（省内存）。 */
let fallbackSprite: HTMLImageElement | null = null

function getFallbackSprite(): HTMLImageElement {
  if (fallbackSprite === null) {
    const image = new Image()
    image.decoding = 'async'
    image.src = FALLBACK_SPRITE_URL
    fallbackSprite = image
  }
  return fallbackSprite
}

// ============================================================================
// useSkySprites：LocalPlane[] → SkyPlane[]
// ============================================================================

/**
 * 把档案里的飞机转成引擎可绘制的 `SkyPlane[]`。
 *
 * - 按 `spriteUrl` 缓存 `HTMLImageElement`（同一 URL 只建一次；30 架同图不重复解码）；
 * - 无 sprite（刚画完未落盘 / 离线）→ 兜底矢量小飞机；
 * - 载入完成会 bump 一次 version 触发重算（引擎侧 `sprite.complete` 也会兜底，双保险）。
 */
export function useSkySprites(planes: readonly LocalPlane[]): SkyPlane[] {
  const cacheRef = useRef<Map<string, HTMLImageElement>>(new Map())
  const [version, setVersion] = useState(0)
  const bump = useCallback(() => {
    setVersion((value) => value + 1)
  }, [])

  return useMemo(() => {
    const cache = cacheRef.current
    return planes.map((plane) => {
      const url = plane.spriteUrl
      const key = url ?? '__fallback__'
      let sprite = cache.get(key)
      if (sprite === undefined) {
        if (url === null) {
          sprite = getFallbackSprite()
        } else {
          sprite = new Image()
          sprite.decoding = 'async'
          sprite.onload = () => bump()
          sprite.onerror = () => {
            // 贴图 404 / 被回收：回落兜底精灵，避免天空里出现隐形飞机
            sprite!.src = FALLBACK_SPRITE_URL
            bump()
          }
          sprite.src = url
        }
        cache.set(key, sprite)
      }
      const skyPlane: SkyPlane = {
        id: plane.id,
        name: plane.name,
        sprite,
        spriteUrl: url ?? FALLBACK_SPRITE_URL,
        trailColor: plane.trailColor,
        soundKind: plane.soundKind,
        audioUrl: plane.audioUrl,
        profileId: plane.profileId,
        active: plane.isActive ? 1 : 0,
        // v2：飞行风格 + 拉烟主色（引擎内部对非法值/空串做兜底）
        flightStyle: plane.flightStyle,
        contrailColor: plane.contrailColor,
      }
      return skyPlane
    })
    // version 仅用于「图片加载完成」后重算；planes 变化也重算
  }, [planes, version, bump])
}

// ============================================================================
// useSkyRuntime：引擎生命周期 + 事件 → React 状态
// ============================================================================

export interface SkyRuntimeOptions {
  /** 画布引用（SkyCanvas 里的 canvas） */
  canvasRef: RefObject<HTMLCanvasElement | null>
  /** 期望上天的飞机（引擎内部会按 active 过滤并保留运行态） */
  planes: readonly SkyPlane[]
  themeId: SkyThemeId
  mode: SkyMode
  pilotPlaneId: string | null
  /** 是否暂停渲染（弹窗打开时 true；引擎只停 rAF，不销毁） */
  paused?: boolean
  /** 传给引擎的构造选项（dprMax / maxFlying / autoQuality） */
  engineOptions?: SkyEngineOptions
  /** 供上层（LaunchFlow 等）直接调用 `launch()` 的可选外置 ref */
  engineRef?: MutableRefObject<SkyEngine | null>
  onPlaneTap?: (planeId: string) => void
  onScoreChange?: (score: number) => void
  onLaunchComplete?: (planeId: string) => void
  onFps?: (fps: number) => void
}

export interface SkyRuntimeApi {
  engineRef: MutableRefObject<SkyEngine | null>
  /** 最近 1s 平均帧率（0 = 尚未出首帧） */
  fps: number
  /** 当前降载级别（0 无降载） */
  degraded: 0 | 1 | 2 | 3
  /** 驾驶分数（会话级，FR-41） */
  score: number
  /** 手动归零（切档案 / 刷新时上层调用） */
  resetScore(): void
  /** 直接发射（上层拿到 SkyPlane 后调用；引擎内部做 ≤30 架停机坪处理） */
  launch(plane: SkyPlane): void
}

export function useSkyRuntime(options: SkyRuntimeOptions): SkyRuntimeApi {
  const internalRef = useRef<SkyEngine | null>(null)
  const engineRef = options.engineRef ?? internalRef
  const cbRef = useRef(options)
  const [fps, setFps] = useState(0)
  const [degraded, setDegraded] = useState<0 | 1 | 2 | 3>(0)
  const [score, setScore] = useState(0)

  // 最新 props/回调（避免换回调重建引擎）
  useEffect(() => {
    cbRef.current = options
  })

  // ---- 引擎创建 / 销毁（只做一次） ----
  useEffect(() => {
    const canvas = options.canvasRef.current
    if (canvas === null) {
      return
    }
    const engine = new SkyEngine(canvas, cbRef.current.engineOptions)
    engineRef.current = engine
    const offTap = engine.on('planeTap', (payload) => {
      cbRef.current.onPlaneTap?.(payload.planeId)
    })
    const offScore = engine.on('scoreChange', (payload) => {
      setScore(payload.score)
      cbRef.current.onScoreChange?.(payload.score)
    })
    const offLaunch = engine.on('launchComplete', (payload) => {
      cbRef.current.onLaunchComplete?.(payload.planeId)
    })
    const offFps = engine.on('fps', (payload) => {
      setFps(payload.fps)
      setDegraded(payload.degraded)
      cbRef.current.onFps?.(payload.fps)
    })
    engine.mount()
    return () => {
      offTap()
      offScore()
      offLaunch()
      offFps()
      engine.destroy()
      engineRef.current = null
    }
    // 引擎生命周期与画布元素绑定：只随挂载执行一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ---- props → 引擎（单向推送） ----
  useEffect(() => {
    engineRef.current?.syncPlanes([...options.planes])
  }, [options.planes, engineRef])

  useEffect(() => {
    engineRef.current?.setTheme(options.themeId)
  }, [options.themeId, engineRef])

  useEffect(() => {
    engineRef.current?.setMode(options.mode)
  }, [options.mode, engineRef])

  useEffect(() => {
    engineRef.current?.setPilotPlane(options.pilotPlaneId)
  }, [options.pilotPlaneId, engineRef])

  useEffect(() => {
    engineRef.current?.setPaused(options.paused ?? false)
  }, [options.paused, engineRef])

  const resetScore = useCallback(() => {
    engineRef.current?.resetScore()
    setScore(0)
  }, [engineRef])

  const launch = useCallback(
    (plane: SkyPlane) => {
      engineRef.current?.launch(plane)
    },
    [engineRef],
  )

  return { engineRef, fps, degraded, score, resetScore, launch }
}
