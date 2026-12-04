/**
 * web/src/studio/DrawingBoard.tsx —— 画板（T08 · CONTRACT §B.13 `DrawingBoardProps`）
 *
 * 能力：
 * - perfect-freehand 压感笔迹：Apple Pencil 用真实压力（`simulatePressure:false`），
 *   手指/触控用速度模拟压力（`simulatePressure:true`）；每点记 `{x,y,pressure}`（扁平数组）。
 * - 橡皮：destination-out 涂抹（笔宽 ×1.8）。
 * - 撤销：矢量笔画栈（`studio/history.ts`，上限 20 步），撤销 = 弹栈 + 整幅重绘。
 * - DPR 上限 2；`ResizeObserver` 变化时按比例缩放笔画坐标并重绘（内容不丢）。
 * - 点阵纸纹由外层容器 CSS 提供；画布本体透明，导出天然带透明通道。
 * - 临摹线由 `GuideOverlay` 垫在画布**下面**，不进 canvas ⇒ 导出/Png 不含虚线（AC-06）。
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from 'react'
import type * as React from 'react'
import { getStroke } from 'perfect-freehand'
import type { DraftStroke, StudioState } from '../types'
import { uuidv4 } from '../lib/id'
import { createHistory, fromDraftStrokes, toDraftStrokes } from './history'
import type { StrokeHistory, StrokeRecord } from './history'
import { GuideOverlay } from './GuideOverlay'

/* ========================================================================== */
/* 契约 props / 对外句柄                                                      */
/* ========================================================================== */

export interface DrawingBoardProps {
  state: StudioState
  onStateChange(patch: Partial<StudioState>): void
  onCanvasReady(canvas: HTMLCanvasElement): void
  /** 每笔结束 → 触发草稿保存（2s 防抖由 StudioOverlay 负责）。 */
  onStrokeCommit(): void
  onHistoryChange(depth: number): void
}

/** 供 StudioOverlay 的命令式入口（撤销/清空/去底回填/导出取画布）。 */
export interface DrawingBoardHandle {
  /** 撤销一笔；返回剩余可撤销深度。 */
  undo(): number
  /** 清空画布（含已导入的底图）。 */
  clear(): void
  /** 主画布（设备像素；导出时交给 `lib/image`）。 */
  getCanvas(): HTMLCanvasElement | null
  /** 逻辑尺寸（CSS px）。 */
  getLogicalSize(): { width: number; height: number }
  /** 去底实时预览：非 null 时只显示预览图（不显示笔画），null 恢复文档。 */
  setPhotoPreview(canvas: HTMLCanvasElement | null): void
  /** 「完成去底」：把结果作为底图画进主画板（清空旧笔画，孩子可继续补画）。 */
  applyPhoto(canvas: HTMLCanvasElement): void
  /** 恢复草稿（T10 草稿链就绪后由上层调用）。 */
  restore(strokes: readonly DraftStroke[]): void
  /** 是否有内容（笔画或底图）。 */
  hasInk(): boolean
  /** 当前笔画（草稿持久化用，去掉内部字段）。 */
  strokes(): DraftStroke[]
}

/* ========================================================================== */
/* 内部常量 / 工具                                                            */
/* ========================================================================== */

const DPR_MAX = 2
const ERASER_WIDTH_FACTOR = 1.8
/** 照片预览/底图在纸面上的占比（MVP `renderImportedPhotoWithCutout` 的 0.8）。 */
const PHOTO_FIT = 0.8
/** 相邻采样点最小距离（CSS px），滤掉抖动噪点。 */
const MIN_POINT_DIST_SQ = 0.16

interface LogicalSize {
  width: number
  height: number
  dpr: number
}

interface ActiveStroke {
  pointerId: number
  record: StrokeRecord
}

function scalePoints(points: number[], sx: number, sy: number): void {
  for (let i = 0; i + 1 < points.length; i += 2) {
    points[i] *= sx
    points[i + 1] *= sy
  }
}

/** `[x,y,pressure,...]` → perfect-freehand 的输入点。 */
function toStrokeInput(points: readonly number[]): Array<[number, number, number]> {
  const out: Array<[number, number, number]> = []
  for (let i = 0; i + 2 < points.length; i += 3) {
    out.push([points[i], points[i + 1], points[i + 2]])
  }
  return out
}

/** 用 perfect-freehand 生成填充多边形 Path2D。 */
function buildOutlinePath(
  points: readonly number[],
  size: number,
  simulatePressure: boolean,
): Path2D {
  const path = new Path2D()
  const input = toStrokeInput(points)
  if (input.length === 0) return path
  const outline = getStroke(input, {
    size,
    thinning: 0.55,
    smoothing: 0.5,
    streamline: 0.45,
    simulatePressure,
    start: { cap: true, taper: 0 },
    end: { cap: true, taper: 0 },
  })
  const first = outline[0]
  if (!first) return path
  path.moveTo(first[0], first[1])
  for (let i = 1; i < outline.length; i += 1) {
    const point = outline[i]
    path.lineTo(point[0], point[1])
  }
  path.closePath()
  return path
}

/** 等比 contain 居中绘制（照片预览/底图用）。 */
function drawContained(
  ctx: CanvasRenderingContext2D,
  source: HTMLCanvasElement,
  width: number,
  height: number,
  fit: number,
): void {
  const sw = Math.max(1, source.width)
  const sh = Math.max(1, source.height)
  const scale = Math.min((width * fit) / sw, (height * fit) / sh)
  const dw = sw * scale
  const dh = sh * scale
  ctx.drawImage(source, (width - dw) / 2, (height - dh) / 2, dw, dh)
}

/* ========================================================================== */
/* 组件                                                                       */
/* ========================================================================== */

export const DrawingBoard = forwardRef<DrawingBoardHandle, DrawingBoardProps>(
  function DrawingBoard({ state, onCanvasReady, onStrokeCommit, onHistoryChange }, ref) {
    const wrapRef = useRef<HTMLDivElement | null>(null)
    const canvasRef = useRef<HTMLCanvasElement | null>(null)
    /** 已提交内容（底图 + 全部笔画）的离屏缓存，绘制中只重绘当前笔画。 */
    const committedRef = useRef<HTMLCanvasElement | null>(null)
    const baseRef = useRef<HTMLCanvasElement | null>(null)
    const previewRef = useRef<HTMLCanvasElement | null>(null)
    const sizeRef = useRef<LogicalSize>({ width: 0, height: 0, dpr: 1 })
    const activeRef = useRef<ActiveStroke | null>(null)
    const pathCacheRef = useRef<Map<string, Path2D>>(new Map())
    const rafRef = useRef<number | null>(null)
    const readyRef = useRef(false)

    const historyRef = useRef<StrokeHistory | null>(null)
    if (historyRef.current === null) historyRef.current = createHistory()

    // 最新 state / 回调放 ref：事件处理与 ResizeObserver 回调不因重建而丢最新值
    const stateRef = useRef(state)
    stateRef.current = state
    const callbacksRef = useRef({ onCanvasReady, onStrokeCommit, onHistoryChange })
    callbacksRef.current = { onCanvasReady, onStrokeCommit, onHistoryChange }

    /* ---------------------------- 绘制原语 ---------------------------- */

    const pathFor = useCallback((record: StrokeRecord): Path2D => {
      const cache = pathCacheRef.current
      const cached = cache.get(record.id)
      if (cached) return cached
      const width = record.tool === 'eraser' ? record.size * ERASER_WIDTH_FACTOR : record.size
      const path = buildOutlinePath(record.points, width, record.simulatePressure)
      cache.set(record.id, path)
      return path
    }, [])

    const paintPath = useCallback(
      (ctx: CanvasRenderingContext2D, record: StrokeRecord, path: Path2D): void => {
        ctx.save()
        if (record.tool === 'eraser') {
          ctx.globalCompositeOperation = 'destination-out'
          ctx.fillStyle = '#000000'
        } else {
          ctx.globalCompositeOperation = 'source-over'
          ctx.fillStyle = record.color
        }
        ctx.fill(path)
        ctx.restore()
      },
      [],
    )

    const paintRecord = useCallback(
      (ctx: CanvasRenderingContext2D, record: StrokeRecord): void => {
        paintPath(ctx, record, pathFor(record))
      },
      [paintPath, pathFor],
    )

    const renderFrame = useCallback(() => {
      const canvas = canvasRef.current
      if (!canvas) return
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      const { width, height, dpr } = sizeRef.current
      if (width <= 0 || height <= 0) return
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.globalCompositeOperation = 'source-over'
      ctx.clearRect(0, 0, width, height)

      const preview = previewRef.current
      if (preview) {
        drawContained(ctx, preview, width, height, PHOTO_FIT)
        return
      }
      const committed = committedRef.current
      if (committed) ctx.drawImage(committed, 0, 0, width, height)

      const active = activeRef.current
      if (active) {
        const record = active.record
        const size = record.tool === 'eraser' ? record.size * ERASER_WIDTH_FACTOR : record.size
        paintPath(ctx, record, buildOutlinePath(record.points, size, record.simulatePressure))
      }
    }, [paintPath])

    const scheduleRender = useCallback(() => {
      if (rafRef.current !== null) return
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null
        renderFrame()
      })
    }, [renderFrame])

    const rebuildCommitted = useCallback(() => {
      const { width, height, dpr } = sizeRef.current
      if (width <= 0 || height <= 0) return
      let committed = committedRef.current
      if (!committed) {
        committed = document.createElement('canvas')
        committedRef.current = committed
      }
      const pw = Math.max(1, Math.round(width * dpr))
      const ph = Math.max(1, Math.round(height * dpr))
      if (committed.width !== pw || committed.height !== ph) {
        committed.width = pw
        committed.height = ph
      }
      const ctx = committed.getContext('2d')
      if (!ctx) return
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, pw, ph)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      if (baseRef.current) drawContained(ctx, baseRef.current, width, height, PHOTO_FIT)
      for (const record of historyRef.current?.strokes() ?? []) paintRecord(ctx, record)
    }, [paintRecord])

    const redrawAll = useCallback(() => {
      rebuildCommitted()
      renderFrame()
    }, [rebuildCommitted, renderFrame])

    /* ---------------------------- 尺寸 / DPR ---------------------------- */

    const resize = useCallback(() => {
      const wrap = wrapRef.current
      const canvas = canvasRef.current
      if (!wrap || !canvas) return
      const rect = wrap.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) return
      const width = Math.max(1, Math.floor(rect.width))
      const height = Math.max(1, Math.floor(rect.height))
      const dpr = Math.min(DPR_MAX, Math.max(1, globalThis.devicePixelRatio || 1))
      const prev = sizeRef.current
      if (prev.width === width && prev.height === height && prev.dpr === dpr) {
        if (!readyRef.current) {
          readyRef.current = true
          callbacksRef.current.onCanvasReady(canvas)
        }
        return
      }

      // resize 保内容：笔画坐标按比例缩放，再整幅重绘（草稿/旋转屏不丢笔迹）
      if (prev.width > 0 && prev.height > 0) {
        const sx = width / prev.width
        const sy = height / prev.height
        if (sx !== 1 || sy !== 1) {
          for (const record of historyRef.current?.strokes() ?? []) {
            scalePoints(record.points, sx, sy)
          }
          const active = activeRef.current
          if (active) scalePoints(active.record.points, sx, sy)
          pathCacheRef.current.clear()
        }
      }

      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      sizeRef.current = { width, height, dpr }
      redrawAll()
      if (!readyRef.current) {
        readyRef.current = true
        callbacksRef.current.onCanvasReady(canvas)
      }
    }, [redrawAll])

    useEffect(() => {
      const wrap = wrapRef.current
      if (!wrap) return
      resize()
      const observer = new ResizeObserver(() => resize())
      observer.observe(wrap)
      const handleWindowResize = (): void => resize()
      window.addEventListener('resize', handleWindowResize)
      return () => {
        observer.disconnect()
        window.removeEventListener('resize', handleWindowResize)
        if (rafRef.current !== null) {
          window.cancelAnimationFrame(rafRef.current)
          rafRef.current = null
        }
      }
    }, [resize])

    /* ---------------------------- 指针输入 ---------------------------- */

    const pointFromEvent = (
      canvas: HTMLCanvasElement,
      clientX: number,
      clientY: number,
      pressure: number,
      pointerType: string,
    ): { x: number; y: number; pressure: number } => {
      const rect = canvas.getBoundingClientRect()
      const p =
        pointerType === 'pen'
          ? Math.min(1, Math.max(0.05, pressure > 0 ? pressure : 0.5))
          : 0.5
      return { x: clientX - rect.left, y: clientY - rect.top, pressure: p }
    }

    const handlePointerDown = useCallback(
      (event: React.PointerEvent<HTMLCanvasElement>) => {
        const canvas = event.currentTarget
        event.preventDefault()
        const current = stateRef.current
        // 仅笔防误触：开启时手掌/手指按下直接忽略（FR-13）
        if (current.penOnly && event.pointerType !== 'pen') return
        // 单指画：已有活动笔画时忽略第二次按下
        if (activeRef.current !== null) return
        const point = pointFromEvent(
          canvas,
          event.clientX,
          event.clientY,
          event.pressure,
          event.pointerType,
        )
        try {
          canvas.setPointerCapture(event.pointerId)
        } catch {
          // 部分环境不支持 pointer capture，不影响主流程
        }
        activeRef.current = {
          pointerId: event.pointerId,
          record: {
            id: uuidv4(),
            color: current.color,
            size: current.brushSize,
            points: [point.x, point.y, point.pressure],
            createdAt: new Date().toISOString(),
            tool: current.tool,
            simulatePressure: event.pointerType !== 'pen',
          },
        }
        scheduleRender()
      },
      [scheduleRender],
    )

    const handlePointerMove = useCallback(
      (event: React.PointerEvent<HTMLCanvasElement>) => {
        const active = activeRef.current
        if (!active || active.pointerId !== event.pointerId) return
        event.preventDefault()
        const canvas = event.currentTarget
        const rect = canvas.getBoundingClientRect()
        const pointerType = event.pointerType
        const points = active.record.points

        const appendPoint = (clientX: number, clientY: number, pressure: number): void => {
          const x = clientX - rect.left
          const y = clientY - rect.top
          const last = points.length - 3
          if (last >= 0) {
            const dx = x - points[last]
            const dy = y - points[last + 1]
            if (dx * dx + dy * dy < MIN_POINT_DIST_SQ) return
          }
          const p =
            pointerType === 'pen'
              ? Math.min(1, Math.max(0.05, pressure > 0 ? pressure : 0.5))
              : 0.5
          points.push(x, y, p)
        }

        const native = event.nativeEvent
        const coalesced =
          typeof native.getCoalescedEvents === 'function' ? native.getCoalescedEvents() : []
        if (coalesced.length > 0) {
          for (const coalescedEvent of coalesced) {
            appendPoint(coalescedEvent.clientX, coalescedEvent.clientY, coalescedEvent.pressure)
          }
        } else {
          appendPoint(event.clientX, event.clientY, event.pressure)
        }
        scheduleRender()
      },
      [scheduleRender],
    )

    const finishStroke = useCallback(
      (event: React.PointerEvent<HTMLCanvasElement>) => {
        const active = activeRef.current
        if (!active || active.pointerId !== event.pointerId) return
        activeRef.current = null
        try {
          event.currentTarget.releasePointerCapture(event.pointerId)
        } catch {
          // ignore
        }
        const depth = historyRef.current?.push(active.record) ?? 0
        redrawAll()
        callbacksRef.current.onHistoryChange(depth)
        callbacksRef.current.onStrokeCommit()
      },
      [redrawAll],
    )

    /* ---------------------------- 命令式句柄 ---------------------------- */

    useImperativeHandle(
      ref,
      () => ({
        undo() {
          const history = historyRef.current
          if (!history) return 0
          const removed = history.undo()
          if (removed) pathCacheRef.current.delete(removed.id)
          redrawAll()
          const depth = history.depth()
          callbacksRef.current.onHistoryChange(depth)
          if (removed) callbacksRef.current.onStrokeCommit()
          return depth
        },
        clear() {
          historyRef.current?.clear()
          pathCacheRef.current.clear()
          baseRef.current = null
          previewRef.current = null
          redrawAll()
          callbacksRef.current.onHistoryChange(0)
          callbacksRef.current.onStrokeCommit()
        },
        getCanvas() {
          return canvasRef.current
        },
        getLogicalSize() {
          return { width: sizeRef.current.width, height: sizeRef.current.height }
        },
        setPhotoPreview(canvas) {
          previewRef.current = canvas
          scheduleRender()
        },
        applyPhoto(canvas) {
          previewRef.current = null
          baseRef.current = canvas
          historyRef.current?.clear()
          pathCacheRef.current.clear()
          redrawAll()
          callbacksRef.current.onHistoryChange(0)
          callbacksRef.current.onStrokeCommit()
        },
        restore(strokes) {
          historyRef.current?.replace(fromDraftStrokes(strokes))
          pathCacheRef.current.clear()
          redrawAll()
          callbacksRef.current.onHistoryChange(historyRef.current?.depth() ?? 0)
        },
        hasInk() {
          return Boolean(baseRef.current) || (historyRef.current?.strokes().length ?? 0) > 0
        },
        strokes() {
          return toDraftStrokes(historyRef.current?.strokes() ?? [])
        },
      }),
      [redrawAll, scheduleRender],
    )

    /* ---------------------------- 结构 ---------------------------- */

    return (
      <div ref={wrapRef} className="relative h-full w-full overflow-hidden">
        {/* 临摹线在画布下层（画布透明 ⇒ 能看到虚线；导出只取 canvas ⇒ 不含虚线） */}
        <GuideOverlay visible={state.showGuide} />
        <canvas
          ref={canvasRef}
          data-testid="studio-drawing-board"
          aria-label="画纸，用手指或 Apple Pencil 画画"
          className="absolute inset-0 z-10 block h-full w-full touch-none select-none"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishStroke}
          onPointerCancel={finishStroke}
        />
      </div>
    )
  },
)

export default DrawingBoard
