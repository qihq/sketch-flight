/**
 * web/src/studio/DrawingBoard.tsx —— 4 层画板 + 混合快照撤销 / 重做 + 贴纸盖章 + 去底修补
 * （v2 · 文档 §2.1 / §2.2 / §2.3 / §2.4 / §2.6 + 模块二）
 *
 * 图层（自下而上叠在画纸上，全部由本组件持有）：
 *   Layer0  baseCanvasRef    纸画导入底图（去底后的 canvas，等比 contain 0.8 绘制）；**导出包含**
 *   Layer1  drawCanvasRef    绘画主层：笔迹 / 油漆桶填色 / 贴纸盖章（raster，设备像素，DPR ≤ 2）；**导出包含**
 *   Layer2  previewCanvasRef 实时预览层：正在落笔的笔迹 / 正在调整的贴纸（确认后光栅化合并进 Layer1）
 *   Layer3  GuideOverlay     临摹参考层（6 套模板的 DOM SVG + CSS opacity；天然不进 canvas，导出严格剔除）
 *
 * 撤销 / 重做（`history.ts` 混合快照栈，上限 20）：
 * - 抬笔 / 填色 / 清空 / 导入纸画 / 恢复草稿 / **贴纸盖章**后：把 Layer1 快照 + Layer0 引用 +
 *   笔迹矢量记录压栈，并清空 redo；undo / redo 把快照按比例 `drawImage` 回 Layer1
 *   （resize / 旋转屏后仍能还原），同时触发重绘与草稿保存；
 * - 快照按逻辑像素保存、超出上限立即 release（`snapshot.ts` 内存说明），组件卸载释放全部快照。
 *
 * 贴纸 / 印章（v2 · 文档 §2.4）：
 * - `beginStamp` 把贴纸画在 Layer2 中央；单指拖动改位置（不改坐标快照、不产生笔迹快照）；
 * - `setStampTransform` 调大小 / 角度；`commitStamp` 光栅化进 Layer1 + 压快照 + 触发草稿保存，
 *   `cancelStamp` 只清预览；撤销 / 重做 / 清空 / 换档案时自动取消未盖章的贴纸。
 *
 * 去底修补子模式（v2 · 模块二）：
 * - `beginPhotoEdit(去底结果, 原始裁剪图)` 进入修补子模式：工作副本 + 独立撤销栈（上限 6，不碰绘画快照栈）；
 * - 擦除笔在去底结果上 `destination-out`；还原笔按画刷区域从原始裁剪图 clip 后刷回像素；
 * - 笔刷坐标按最近一次 Layer0「等比 contain 0.8」的显示变换做 1:1 反向映射；
 * - `commitPhotoEdit` 返回修补后的工作副本，由 StudioOverlay 作为 Layer0 底图 `applyPhoto`。
 *
 * 不回退的既有能力：Apple Pencil 仅笔防误触（penOnly）、`touch-action:none`、DPR 上限 2、
 * 清空二次确认（StudioOverlay）、Alpha 裁边导出（`getCanvas()` 返回 Layer0+Layer1 合成画布）、
 * resize / 旋转屏不丢内容（三层按比例缩放，快照恢复时 drawImage 缩放）、草稿保存
 * （`strokes()` 仍返回 `DraftStroke[]`，纯笔迹落草稿；填色 / 贴纸属于快照内容、不进草稿结构）。
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from 'react'
import type * as React from 'react'
import type { DraftStroke, PhotoBrushSize, PhotoBrushTool, StudioState } from '../types'
import { uuidv4 } from '../lib/id'
import { createStrokePainter, strokeSeed } from './brushes'
import type { BrushStyle, StrokePainter } from './brushes'
import { createHistory, fromDraftStrokes, toDraftStrokes } from './history'
import type { SnapshotHistory, SnapshotNode, StrokeRecord } from './history'
import { captureSnapshotImage } from './snapshot'
import type { SnapshotImage } from './snapshot'
import { floodFill, hexToRgba } from './floodFill'
import { GuideOverlay } from './GuideOverlay'
import { drawSticker } from './stickers'
import type { StickerId } from './stickers'

/* ========================================================================== */
/* 契约 props / 对外句柄                                                      */
/* ========================================================================== */

/** 正在调整的贴纸状态（给 StudioOverlay 渲染调整浮条；null = 没有活动贴纸）。 */
export interface StampUiState {
  stickerId: StickerId
  /** 0.5 ~ 2 */
  scale: number
  /** -180 ~ 180（度） */
  rotation: number
}

export interface DrawingBoardProps {
  state: StudioState
  onStateChange(patch: Partial<StudioState>): void
  /** 画板就绪（参数 = Layer1 主绘画层 canvas；外部导出请用 `getCanvas()`）。 */
  onCanvasReady(canvas: HTMLCanvasElement): void
  /** 每笔结束 / 每次撤销重做 / 填色 / 清空 / 贴纸盖章 → 触发草稿保存（2s 防抖由 StudioOverlay 负责）。 */
  onStrokeCommit(): void
  /** 撤销 / 重做深度变化（v2：同时上报 redo 深度）。 */
  onHistoryChange(undoDepth: number, redoDepth: number): void
  /** 贴纸开始调整 / 盖章 / 取消时上报（begin 时给 UI 打开调整浮条，commit/cancel 时给 null）。 */
  onStampChange?(stamp: StampUiState | null): void
  /** 去底修补独立撤销栈深度变化（不进入绘画快照栈）。 */
  onPhotoEditChange?(undoDepth: number): void
}

/** 供 StudioOverlay 的命令式入口（撤销/重做/清空/去底回填/贴纸/修补/导出取画布）。 */
export interface DrawingBoardHandle {
  /** 撤销一步；返回剩余可撤销深度。 */
  undo(): number
  /** 重做一步；返回剩余可重做深度。 */
  redo(): number
  /** 清空画布（含已导入的底图）；v2：清空本身也压快照，可撤销。 */
  clear(): void
  /** 切档案等场景：清空画布并重置历史（不可撤销）。 */
  resetDocument(): void
  /** 导出用画布：**Layer0 + Layer1 合成**后的新 canvas（不含预览层 / 临摹线）。 */
  getCanvas(): HTMLCanvasElement | null
  /** 逻辑尺寸（CSS px）。 */
  getLogicalSize(): { width: number; height: number }
  /** 去底实时预览：非 null 时只显示预览图（隐藏笔画层），null 恢复文档。 */
  setPhotoPreview(canvas: HTMLCanvasElement | null): void
  /** 「完成去底」：把结果作为 Layer0 底图（清空旧笔画，孩子可继续补画）。 */
  applyPhoto(canvas: HTMLCanvasElement): void
  /** 恢复草稿（T10 草稿链就绪后由上层调用）。 */
  restore(strokes: readonly DraftStroke[]): void
  /** 是否有内容（笔画 / 底图 / 填色）。 */
  hasInk(): boolean
  /** 当前笔画（草稿持久化用，去掉内部字段）。 */
  strokes(): DraftStroke[]

  /* ---- v2 Step 1.4：贴纸 / 印章 ---- */
  /** 在画纸中央开始调整一枚贴纸（进入 Layer2 预览）；失败（画板未就绪 / 去底预览中）返回 false。 */
  beginStamp(stickerId: StickerId, options?: { scale?: number; rotation?: number }): boolean
  /** 调整贴纸大小 / 角度（只在 beginStamp 后有效）。 */
  setStampTransform(patch: { scale?: number; rotation?: number }): void
  /** 把贴纸移到画纸 CSS 坐标 (x, y)（用于外部定位；拖动在内部处理）。 */
  moveStampTo(x: number, y: number): void
  /** 盖章：光栅化合并进 Layer1 + 压入绘画快照栈 + 触发草稿保存；无活动贴纸返回 false。 */
  commitStamp(): boolean
  /** 取消：只清空 Layer2 预览，不产生任何快照。 */
  cancelStamp(): void
  /** 是否有未盖章的贴纸（准备起飞 / 切工具时用于提示）。 */
  isStamping(): boolean

  /* ---- v2 模块二：去底修补子模式（独立撤销，不碰绘画快照栈） ---- */
  /** 进入修补子模式：`result` = 去底结果（会克隆成工作副本），`original` = 还原数据源（原始裁剪图）。 */
  beginPhotoEdit(result: HTMLCanvasElement, original: HTMLCanvasElement): void
  /** 选择修补笔（null = 暂时不涂抹）与画刷大小（CSS px 直径）。 */
  setPhotoEditTool(tool: PhotoBrushTool | null, brushSize?: PhotoBrushSize): void
  /** 撤销一次修补；返回是否真的撤销了。 */
  undoPhotoEdit(): boolean
  /** 完成修补：返回修补后的工作副本并退出子模式（由调用方 applyPhoto）。 */
  commitPhotoEdit(): HTMLCanvasElement | null
  /** 只读取当前修补结果（不退出子模式）。 */
  getPhotoEditedCanvas(): HTMLCanvasElement | null
  /** 放弃修补：退出子模式并清理独立撤销栈。 */
  cancelPhotoEdit(): void
}

/* ========================================================================== */
/* 常量                                                                       */
/* ========================================================================== */

const DPR_MAX = 2
/** 照片预览/底图在纸面上的占比（MVP `renderImportedPhotoWithCutout` 的 0.8）。 */
const PHOTO_FIT = 0.8
/** 相邻采样点最小距离（CSS px），滤掉抖动噪点。 */
const MIN_POINT_DIST_SQ = 0.16
/** 油漆桶容差（文档 §2.3）。 */
const FILL_TOLERANCE = 32
/** 油漆桶防白边扩张像素。 */
const FILL_EXPAND = 1
/** 填色计算的最大长边（填充分辨率，文档 §2.3：长边 ≤1024 保证 iPad 单次 <30ms）。 */
const FILL_MAX_EDGE = 1024
/** 马克笔预览层的不透明度（Layer2 用 CSS opacity 表达叠色）。 */
const MARKER_PREVIEW_ALPHA = 0.45
/** 判定「有内容」的 alpha 阈值。 */
const INK_ALPHA_THRESHOLD = 18
/** 贴纸基准边长 = 画纸短边 × 该比例（scale=1 时的大小，童趣大贴纸）。 */
const STAMP_BASE_RATIO = 0.26
/** 贴纸基准边长夹取范围（CSS px）：小屏不至于太小、iPad 不至于占满整张纸。 */
const STAMP_BASE_MIN = 64
const STAMP_BASE_MAX = 280
/** 贴纸缩放 / 旋转范围（与 StampPanel 滑杆一致）。 */
const STAMP_SCALE_MIN = 0.5
const STAMP_SCALE_MAX = 2
/** 去底修补独立撤销步数上限（每步一张 ≤1024 长边画布，上限 6 控制 iPad 内存）。 */
const PHOTO_EDIT_UNDO_LIMIT = 6

/* ========================================================================== */
/* 内部类型 / 纯工具                                                          */
/* ========================================================================== */

interface LogicalSize {
  width: number
  height: number
  dpr: number
}

/** 等比 contain 的显示变换（纸面 CSS 坐标 ↔ 源图设备像素互转）。 */
interface ContainTransform {
  /** 源图 → 纸面的缩放系数。 */
  scale: number
  offsetX: number
  offsetY: number
}

/** 正在调整的贴纸（Layer2 预览的状态机）。 */
interface ActiveStamp {
  stickerId: StickerId
  /** 贴纸中心（纸面 CSS px）。 */
  x: number
  y: number
  scale: number
  /** 角度（度，-180..180）。 */
  rotation: number
  /** 正在拖动的手指针；null = 未拖动。 */
  pointerId: number | null
  /** 按下点相对贴纸中心的偏移（拖动时贴纸不会「跳」到手指下）。 */
  grabOffsetX: number
  grabOffsetY: number
}

/** 去底修补子模式状态。 */
interface PhotoEditState {
  /** 工作副本（去底结果 + 修补），也是 Layer0 预览的数据源。 */
  work: HTMLCanvasElement
  workCtx: CanvasRenderingContext2D
  /** 还原数据源（原始裁剪图；已按当前提亮开关预处理过，避免反复增强累积）。 */
  original: HTMLCanvasElement
  tool: PhotoBrushTool | null
  /** 画刷直径（CSS px）。 */
  brushSize: PhotoBrushSize
  /** 独立撤销栈（画布快照，上限 PHOTO_EDIT_UNDO_LIMIT）。 */
  undo: HTMLCanvasElement[]
  pointerId: number | null
  /** 上一次涂抹点（源图像素坐标）。 */
  lastX: number
  lastY: number
  painting: boolean
}

/** 快照节点 payload：Layer1 位图 + Layer0 源图引用 + 笔迹矢量记录（草稿用）。 */
interface BoardSnapshotPayload {
  image: SnapshotImage
  base: HTMLCanvasElement | null
  strokes: readonly StrokeRecord[]
}

type BoardSnapshotNode = SnapshotNode<BoardSnapshotPayload>

interface ActiveStroke {
  pointerId: number
  record: StrokeRecord
  /** 增量渲染器；上下文拿不到时为 null（这一笔不画，但不崩）。 */
  painter: StrokePainter | null
  erasing: boolean
}

function clampPressure(pressure: number): number {
  if (!Number.isFinite(pressure) || pressure <= 0) return 0.5
  return Math.min(1, Math.max(0.05, pressure))
}

function scalePoints(points: number[], scaleX: number, scaleY: number): void {
  for (let i = 0; i + 1 < points.length; i += 2) {
    points[i] *= scaleX
    points[i + 1] *= scaleY
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * 等比 contain 的显示变换：与 `drawContained` 共用同一套公式，
 * 保证「画纸上看到的预览位置」与「笔刷在源图像素上落点」严格 1:1 对应。
 */
function containTransform(
  sourceWidth: number,
  sourceHeight: number,
  width: number,
  height: number,
  fit: number,
): ContainTransform {
  const sw = Math.max(1, sourceWidth)
  const sh = Math.max(1, sourceHeight)
  const scale = Math.min((width * fit) / sw, (height * fit) / sh)
  return {
    scale,
    offsetX: (width - sw * scale) / 2,
    offsetY: (height - sh * scale) / 2,
  }
}

/** 等比 contain 居中绘制（照片预览 / Layer0 底图用）。 */
function drawContained(
  context: CanvasRenderingContext2D,
  source: HTMLCanvasElement,
  width: number,
  height: number,
  fit: number,
): void {
  const sourceWidth = Math.max(1, source.width)
  const sourceHeight = Math.max(1, source.height)
  const { scale, offsetX, offsetY } = containTransform(sourceWidth, sourceHeight, width, height, fit)
  context.drawImage(source, offsetX, offsetY, sourceWidth * scale, sourceHeight * scale)
}

/** 复制一张 canvas（去底修补的独立撤销快照 / 工作副本）。 */
function cloneCanvas(source: HTMLCanvasElement): HTMLCanvasElement {
  const copy = document.createElement('canvas')
  copy.width = Math.max(1, source.width)
  copy.height = Math.max(1, source.height)
  const context = getLayerContext(copy)
  if (context) context.drawImage(source, 0, 0)
  return copy
}

/** 当前贴纸在纸面上的显示边长（CSS px）。 */
function stampDisplaySize(
  scale: number,
  width: number,
  height: number,
): number {
  const base = clamp(Math.min(width, height) * STAMP_BASE_RATIO, STAMP_BASE_MIN, STAMP_BASE_MAX)
  return base * clamp(scale, STAMP_SCALE_MIN, STAMP_SCALE_MAX)
}

/** 取图层 2D 上下文（同一个 canvas 只会创建一次上下文，选项仅首次生效）。 */
function getLayerContext(
  canvas: HTMLCanvasElement | null,
  readFrequently = false,
): CanvasRenderingContext2D | null {
  if (!canvas) return null
  return canvas.getContext('2d', readFrequently ? { willReadFrequently: true } : undefined)
}

/** 清空整个图层（设备像素，无变换）。 */
function clearLayer(canvas: HTMLCanvasElement | null): void {
  const context = getLayerContext(canvas)
  if (!canvas || !context) return
  context.setTransform(1, 0, 0, 1, 0, 0)
  context.clearRect(0, 0, canvas.width, canvas.height)
}

/* ========================================================================== */
/* 组件                                                                       */
/* ========================================================================== */

export const DrawingBoard = forwardRef<DrawingBoardHandle, DrawingBoardProps>(
  function DrawingBoard(
    {
      state,
      onCanvasReady,
      onStrokeCommit,
      onHistoryChange,
      onStampChange,
      onPhotoEditChange,
    },
    ref,
  ) {
    const wrapRef = useRef<HTMLDivElement | null>(null)
    /** Layer0：纸画导入底图。 */
    const baseCanvasRef = useRef<HTMLCanvasElement | null>(null)
    /** Layer1：绘画主层（笔迹 / 填色 / 贴纸）。 */
    const drawCanvasRef = useRef<HTMLCanvasElement | null>(null)
    /** Layer2：实时预览层。 */
    const previewCanvasRef = useRef<HTMLCanvasElement | null>(null)

    const sizeRef = useRef<LogicalSize>({ width: 0, height: 0, dpr: 1 })
    const readyRef = useRef(false)
    const historyRef = useRef<SnapshotHistory<BoardSnapshotPayload> | null>(null)
    const historyReadyRef = useRef(false)
    /** Layer0 源图（去底后的 canvas，天然可被多个快照共享引用）。 */
    const baseRef = useRef<HTMLCanvasElement | null>(null)
    /** 去底预览图（仅预览期间非 null，显示在 Layer0 上）。 */
    const photoPreviewRef = useRef<HTMLCanvasElement | null>(null)
    /** 笔迹矢量记录（只含画笔笔迹，用于草稿；橡皮 / 填色 / 贴纸是快照内容）。 */
    const strokesRef = useRef<StrokeRecord[]>([])
    const activeRef = useRef<ActiveStroke | null>(null)
    const rafRef = useRef<number | null>(null)
    /** 正在调整的贴纸（Layer2 预览，未盖章）。 */
    const stampRef = useRef<ActiveStamp | null>(null)
    const stampRafRef = useRef<number | null>(null)
    /** 去底修补子模式（工作副本 + 独立撤销栈，不进入绘画快照栈）。 */
    const photoEditRef = useRef<PhotoEditState | null>(null)
    const photoRafRef = useRef<number | null>(null)

    // 最新 state / 回调放 ref：事件处理与 ResizeObserver 回调不因重建而丢最新值
    const stateRef = useRef(state)
    stateRef.current = state
    const callbacksRef = useRef({
      onCanvasReady,
      onStrokeCommit,
      onHistoryChange,
      onStampChange,
      onPhotoEditChange,
    })
    callbacksRef.current = {
      onCanvasReady,
      onStrokeCommit,
      onHistoryChange,
      onStampChange,
      onPhotoEditChange,
    }

    /* ---------------------------- 基础图层操作 ---------------------------- */

    const notifyHistory = useCallback(() => {
      const depth = historyRef.current?.depth() ?? { undo: 0, redo: 0 }
      callbacksRef.current.onHistoryChange(depth.undo, depth.redo)
    }, [])

    /** 重绘 Layer0：去底预览优先，否则绘制已导入底图（没有就保持透明）。 */
    const repaintBaseLayer = useCallback(() => {
      const baseCanvas = baseCanvasRef.current
      const { width, height, dpr } = sizeRef.current
      if (!baseCanvas || width <= 0 || height <= 0) return
      const context = getLayerContext(baseCanvas)
      if (!context) return
      context.setTransform(1, 0, 0, 1, 0, 0)
      context.clearRect(0, 0, baseCanvas.width, baseCanvas.height)
      context.setTransform(dpr, 0, 0, dpr, 0, 0)
      const source = photoPreviewRef.current ?? baseRef.current
      if (source) drawContained(context, source, width, height, PHOTO_FIT)
    }, [])

    /** 清空 Layer2（预览层）。 */
    const clearPreviewLayer = useCallback(() => {
      clearLayer(previewCanvasRef.current)
    }, [])

    /** 去底预览期间隐藏 Layer1（预览图不允许叠加旧笔画）。 */
    const setDrawLayerVisible = useCallback((visible: boolean) => {
      const drawCanvas = drawCanvasRef.current
      if (drawCanvas) drawCanvas.style.visibility = visible ? '' : 'hidden'
    }, [])

    /** 中断当前笔画（撤销 / 清空 / 卸载时用）：丢弃增量渲染状态并还原预览层不透明度。 */
    const cancelActiveStroke = useCallback(() => {
      activeRef.current = null
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      const previewCanvas = previewCanvasRef.current
      if (previewCanvas) previewCanvas.style.opacity = '1'
    }, [])

    /* ---------------------------- 快照 / 撤销栈 ---------------------------- */

    /** 抓当前 Layer1 快照，连同 Layer0 引用与笔迹记录组成栈节点。 */
    const createSnapshotNode = useCallback((): BoardSnapshotNode | null => {
      const drawCanvas = drawCanvasRef.current
      const { width, height } = sizeRef.current
      if (!drawCanvas || width <= 0 || height <= 0) return null
      const image = captureSnapshotImage(drawCanvas, width, height)
      return {
        payload: { image, base: baseRef.current, strokes: strokesRef.current.slice() },
        release: () => image.release(),
      }
    }, [])

    /** 提交一个快照（撤销 +1，redo 清空），并可触发草稿保存。 */
    const commitSnapshot = useCallback(
      (saveDraft: boolean) => {
        const history = historyRef.current
        const node = createSnapshotNode()
        if (!history || !node) return
        const depth = history.push(node)
        callbacksRef.current.onHistoryChange(depth.undo, depth.redo)
        if (saveDraft) callbacksRef.current.onStrokeCommit()
      },
      [createSnapshotNode],
    )

    /** 把快照还原成当前文档（Layer0 + Layer1 + 笔迹记录）。 */
    const restoreSnapshot = useCallback(
      (node: BoardSnapshotNode) => {
        baseRef.current = node.payload.base
        strokesRef.current = [...node.payload.strokes]
        repaintBaseLayer()
        const drawCanvas = drawCanvasRef.current
        const context = getLayerContext(drawCanvas)
        if (drawCanvas && context) {
          context.setTransform(1, 0, 0, 1, 0, 0)
          context.clearRect(0, 0, drawCanvas.width, drawCanvas.height)
          context.imageSmoothingEnabled = true
          context.imageSmoothingQuality = 'high'
          node.payload.image.paint(context, drawCanvas.width, drawCanvas.height)
        }
        clearPreviewLayer()
      },
      [clearPreviewLayer, repaintBaseLayer],
    )

    /* ---------------------------- 贴纸 / 印章 ---------------------------- */

    /** 上报贴纸状态（StudioOverlay 据此显示 / 收起调整浮条）。 */
    const notifyStamp = useCallback((stamp: ActiveStamp | null) => {
      callbacksRef.current.onStampChange?.(
        stamp
          ? { stickerId: stamp.stickerId, scale: stamp.scale, rotation: stamp.rotation }
          : null,
      )
    }, [])

    /** 把贴纸整枚重绘到 Layer2（几何只有几笔 path，整层重绘成本可忽略）。 */
    const renderStampPreview = useCallback(() => {
      const previewCanvas = previewCanvasRef.current
      const { width, height, dpr } = sizeRef.current
      if (!previewCanvas) return
      const context = getLayerContext(previewCanvas)
      if (!context) return
      context.setTransform(1, 0, 0, 1, 0, 0)
      context.clearRect(0, 0, previewCanvas.width, previewCanvas.height)
      const stamp = stampRef.current
      if (!stamp || width <= 0 || height <= 0) return
      context.setTransform(dpr, 0, 0, dpr, 0, 0)
      drawSticker(context, stamp.stickerId, {
        x: stamp.x,
        y: stamp.y,
        size: stampDisplaySize(stamp.scale, width, height),
        rotation: stamp.rotation,
      })
    }, [])

    const scheduleStampRender = useCallback(() => {
      if (stampRafRef.current !== null) return
      stampRafRef.current = window.requestAnimationFrame(() => {
        stampRafRef.current = null
        renderStampPreview()
      })
    }, [renderStampPreview])

    /**
     * 内部取消贴纸：清预览层并结束状态机。
     * `notify=false` 用于卸载 / 静默场景（避免卸载时 setState）。
     */
    const cancelStampInternal = useCallback(
      (notify: boolean) => {
        const hadStamp = stampRef.current !== null
        stampRef.current = null
        if (stampRafRef.current !== null) {
          window.cancelAnimationFrame(stampRafRef.current)
          stampRafRef.current = null
        }
        clearPreviewLayer()
        const previewCanvas = previewCanvasRef.current
        if (previewCanvas) previewCanvas.style.opacity = '1'
        if (notify && hadStamp) notifyStamp(null)
      },
      [clearPreviewLayer, notifyStamp],
    )

    /** 贴纸中心夹在纸面范围内（可贴边，但不会丢到画纸外）。 */
    const clampStampPosition = useCallback((stamp: ActiveStamp): void => {
      const { width, height } = sizeRef.current
      stamp.x = clamp(stamp.x, 0, Math.max(0, width))
      stamp.y = clamp(stamp.y, 0, Math.max(0, height))
    }, [])

    const beginStamp = useCallback(
      (stickerId: StickerId, options: { scale?: number; rotation?: number } = {}) => {
        const { width, height } = sizeRef.current
        if (width <= 0 || height <= 0) return false
        // 去底预览期间不允许贴纸（预览图不可叠加）
        if (photoPreviewRef.current !== null) return false
        cancelActiveStroke()
        clearLayer(previewCanvasRef.current)
        const previewCanvas = previewCanvasRef.current
        if (previewCanvas) previewCanvas.style.opacity = '1'
        stampRef.current = {
          stickerId,
          x: width / 2,
          y: height / 2,
          scale: clamp(options.scale ?? 1, STAMP_SCALE_MIN, STAMP_SCALE_MAX),
          rotation: clamp(options.rotation ?? 0, -180, 180),
          pointerId: null,
          grabOffsetX: 0,
          grabOffsetY: 0,
        }
        renderStampPreview()
        notifyStamp(stampRef.current)
        return true
      },
      [cancelActiveStroke, notifyStamp, renderStampPreview],
    )

    const setStampTransform = useCallback(
      (patch: { scale?: number; rotation?: number }) => {
        const stamp = stampRef.current
        if (!stamp) return
        if (typeof patch.scale === 'number' && Number.isFinite(patch.scale)) {
          stamp.scale = clamp(patch.scale, STAMP_SCALE_MIN, STAMP_SCALE_MAX)
        }
        if (typeof patch.rotation === 'number' && Number.isFinite(patch.rotation)) {
          stamp.rotation = clamp(patch.rotation, -180, 180)
        }
        renderStampPreview()
      },
      [renderStampPreview],
    )

    const moveStampTo = useCallback(
      (x: number, y: number) => {
        const stamp = stampRef.current
        if (!stamp) return
        stamp.x = x
        stamp.y = y
        clampStampPosition(stamp)
        scheduleStampRender()
      },
      [clampStampPosition, scheduleStampRender],
    )

    /** 盖章：把 Layer2 的贴纸按当前位置 / 大小 / 角度光栅化进 Layer1，再压快照。 */
    const commitStamp = useCallback(() => {
      const stamp = stampRef.current
      const drawCanvas = drawCanvasRef.current
      const { width, height, dpr } = sizeRef.current
      if (!stamp || !drawCanvas || width <= 0 || height <= 0) return false
      if (stampRafRef.current !== null) {
        window.cancelAnimationFrame(stampRafRef.current)
        stampRafRef.current = null
      }
      const context = getLayerContext(drawCanvas, true)
      if (!context) return false
      context.save()
      context.setTransform(dpr, 0, 0, dpr, 0, 0)
      drawSticker(context, stamp.stickerId, {
        x: stamp.x,
        y: stamp.y,
        size: stampDisplaySize(stamp.scale, width, height),
        rotation: stamp.rotation,
      })
      context.restore()
      stampRef.current = null
      clearPreviewLayer()
      const previewCanvas = previewCanvasRef.current
      if (previewCanvas) previewCanvas.style.opacity = '1'
      notifyStamp(null)
      commitSnapshot(true)
      return true
    }, [clearPreviewLayer, commitSnapshot, notifyStamp])

    /** 取消盖章：只清空 Layer2 预览，不产生任何快照 / 草稿写入。 */
    const cancelStamp = useCallback(() => {
      cancelStampInternal(true)
    }, [cancelStampInternal])

    /* ---------------------------- 去底修补子模式 ---------------------------- */

    /** 上报独立修补撤销深度（0 = 不可撤销）。 */
    const notifyPhotoDepth = useCallback(() => {
      callbacksRef.current.onPhotoEditChange?.(photoEditRef.current?.undo.length ?? 0)
    }, [])

    /** 修补只改工作副本像素，显示层需要按帧重绘 Layer0（每帧一次 drawImage，代价很低）。 */
    const schedulePhotoRepaint = useCallback(() => {
      if (photoRafRef.current !== null) return
      photoRafRef.current = window.requestAnimationFrame(() => {
        photoRafRef.current = null
        repaintBaseLayer()
      })
    }, [repaintBaseLayer])

    /** 进入修补子模式：克隆去底结果作为工作副本，原始裁剪图作为还原数据源。 */
    const beginPhotoEdit = useCallback(
      (result: HTMLCanvasElement, original: HTMLCanvasElement) => {
        cancelStampInternal(true)
        cancelActiveStroke()
        if (photoRafRef.current !== null) {
          window.cancelAnimationFrame(photoRafRef.current)
          photoRafRef.current = null
        }
        const work = cloneCanvas(result)
        const workCtx = getLayerContext(work, true)
        if (!workCtx) return
        photoEditRef.current = {
          work,
          workCtx,
          original,
          tool: null,
          brushSize: 24,
          undo: [],
          pointerId: null,
          lastX: 0,
          lastY: 0,
          painting: false,
        }
        photoPreviewRef.current = work
        setDrawLayerVisible(false)
        repaintBaseLayer()
        notifyPhotoDepth()
      },
      [cancelActiveStroke, cancelStampInternal, notifyPhotoDepth, repaintBaseLayer, setDrawLayerVisible],
    )

    const setPhotoEditTool = useCallback(
      (tool: PhotoBrushTool | null, brushSize?: PhotoBrushSize) => {
        const photo = photoEditRef.current
        if (!photo) return
        photo.tool = tool
        if (brushSize) photo.brushSize = brushSize
      },
      [],
    )

    /** 涂抹一段（源图像素坐标）；`scaleDown` = 源图 → 纸面的显示缩放。 */
    const paintPhotoSegment = useCallback(
      (
        photo: PhotoEditState,
        scaleDown: number,
        fromX: number,
        fromY: number,
        toX: number,
        toY: number,
      ): void => {
        const radius = Math.max(1, photo.brushSize / 2 / Math.max(0.01, scaleDown))
        const context = photo.workCtx
        if (photo.tool === 'erase') {
          // 擦除笔：destination-out 圆头线段（与黑色蜡笔橡皮同款手感）
          context.save()
          context.globalCompositeOperation = 'destination-out'
          context.globalAlpha = 1
          context.lineCap = 'round'
          context.lineJoin = 'round'
          context.lineWidth = radius * 2
          context.strokeStyle = '#000000'
          context.fillStyle = '#000000'
          const dx = toX - fromX
          const dy = toY - fromY
          if (dx * dx + dy * dy < 0.25) {
            context.beginPath()
            context.arc(toX, toY, radius, 0, Math.PI * 2)
            context.fill()
          } else {
            context.beginPath()
            context.moveTo(fromX, fromY)
            context.lineTo(toX, toY)
            context.stroke()
          }
          context.restore()
          return
        }
        if (photo.tool !== 'restore') return
        // 还原笔：沿线段按半径采样圆形 clip，从原始裁剪图刷回像素（不整张贴回，避免冲掉其他修补）
        context.save()
        context.globalCompositeOperation = 'source-over'
        context.globalAlpha = 1
        const distance = Math.hypot(toX - fromX, toY - fromY)
        const steps = Math.max(1, Math.ceil(distance / Math.max(1, radius * 0.5)))
        for (let step = 1; step <= steps; step += 1) {
          const t = step / steps
          const cx = fromX + (toX - fromX) * t
          const cy = fromY + (toY - fromY) * t
          context.save()
          context.beginPath()
          context.arc(cx, cy, radius, 0, Math.PI * 2)
          context.clip()
          context.drawImage(photo.original, 0, 0)
          context.restore()
        }
        context.restore()
      },
      [],
    )

    /** 每笔修补开始前压一张独立撤销快照（上限 PHOTO_EDIT_UNDO_LIMIT）。 */
    const pushPhotoUndo = useCallback(() => {
      const photo = photoEditRef.current
      if (!photo) return
      photo.undo.push(cloneCanvas(photo.work))
      while (photo.undo.length > PHOTO_EDIT_UNDO_LIMIT) photo.undo.shift()
      notifyPhotoDepth()
    }, [notifyPhotoDepth])

    const undoPhotoEdit = useCallback(() => {
      const photo = photoEditRef.current
      if (!photo) return false
      const previous = photo.undo.pop()
      if (!previous) return false
      const context = getLayerContext(previous, true)
      if (!context) return false
      photo.work = previous
      photo.workCtx = context
      photoPreviewRef.current = previous
      if (photoRafRef.current !== null) {
        window.cancelAnimationFrame(photoRafRef.current)
        photoRafRef.current = null
      }
      repaintBaseLayer()
      notifyPhotoDepth()
      return true
    }, [notifyPhotoDepth, repaintBaseLayer])

    const commitPhotoEdit = useCallback(() => {
      const photo = photoEditRef.current
      if (!photo) return null
      photo.tool = null
      photo.painting = false
      photo.pointerId = null
      if (photoRafRef.current !== null) {
        window.cancelAnimationFrame(photoRafRef.current)
        photoRafRef.current = null
      }
      const canvas = photo.work
      photoEditRef.current = null
      notifyPhotoDepth()
      // 仍保持 photoPreviewRef = canvas：由调用方紧接着 applyPhoto(canvas) 落成 Layer0
      return canvas
    }, [notifyPhotoDepth])

    const cancelPhotoEdit = useCallback(() => {
      if (photoRafRef.current !== null) {
        window.cancelAnimationFrame(photoRafRef.current)
        photoRafRef.current = null
      }
      if (!photoEditRef.current) return
      photoEditRef.current = null
      notifyPhotoDepth()
    }, [notifyPhotoDepth])

    /* ---------------------------- 笔迹渲染 ---------------------------- */

    /**
     * 创建一笔的增量渲染器。
     * @param target `preview` = 画在 Layer2（抬笔后合并）；`layer` = 直接画在 Layer1（橡皮 / 草稿恢复）
     */
    const createPainter = useCallback(
      (
        record: StrokeRecord,
        erasing: boolean,
        target: 'preview' | 'layer' = erasing ? 'layer' : 'preview',
      ): StrokePainter | null => {
        const canvas = target === 'layer' ? drawCanvasRef.current : previewCanvasRef.current
        const context = getLayerContext(canvas)
        if (!context) return null
        const style: BrushStyle = {
          kind: erasing ? 'eraser' : record.brushKind,
          color: record.color,
          size: record.size,
          simulatePressure: record.simulatePressure,
          seed: strokeSeed(record.id),
        }
        return createStrokePainter(context, style)
      },
      [],
    )

    /** 把当前笔画「新增点」画到对应图层（每帧一次）。 */
    const drawActiveFrame = useCallback(() => {
      const active = activeRef.current
      if (!active || !active.painter) return
      const { dpr } = sizeRef.current
      const context = active.erasing
        ? getLayerContext(drawCanvasRef.current)
        : getLayerContext(previewCanvasRef.current)
      if (!context) return
      context.setTransform(dpr, 0, 0, dpr, 0, 0)
      active.painter.append(active.record.points)
    }, [])

    const scheduleRender = useCallback(() => {
      if (rafRef.current !== null) return
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null
        drawActiveFrame()
      })
    }, [drawActiveFrame])

    /** 抬笔 / 合并前强制把待绘制点画完（避免丢最后一小段）。 */
    const flushActiveFrame = useCallback(() => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      drawActiveFrame()
    }, [drawActiveFrame])

    /* ---------------------------- 油漆桶 ---------------------------- */

    /** 以当前选中色对 Layer1 做扫描线填色（填充分辨率长边 ≤1024，结果缩放到设备像素贴回）。 */
    const applyFill = useCallback(
      (x: number, y: number) => {
        const drawCanvas = drawCanvasRef.current
        const { width, height } = sizeRef.current
        if (!drawCanvas || width <= 0 || height <= 0) return
        const pixelWidth = drawCanvas.width
        const pixelHeight = drawCanvas.height
        const fillScale = Math.min(1, FILL_MAX_EDGE / Math.max(pixelWidth, pixelHeight))
        const fillWidth = Math.max(1, Math.round(pixelWidth * fillScale))
        const fillHeight = Math.max(1, Math.round(pixelHeight * fillScale))

        // 1. 把 Layer1 采样到填充分辨率
        const sampleCanvas = document.createElement('canvas')
        sampleCanvas.width = fillWidth
        sampleCanvas.height = fillHeight
        const sampleContext = sampleCanvas.getContext('2d', { willReadFrequently: true })
        if (!sampleContext) return
        sampleContext.imageSmoothingEnabled = true
        sampleContext.drawImage(
          drawCanvas,
          0,
          0,
          pixelWidth,
          pixelHeight,
          0,
          0,
          fillWidth,
          fillHeight,
        )
        const sampled = sampleContext.getImageData(0, 0, fillWidth, fillHeight)

        // 2. 逻辑坐标 → 填充分辨率坐标（越界由 floodFill 兜底为 out-of-bounds）
        const fillX = Math.floor((x * fillWidth) / width)
        const fillY = Math.floor((y * fillHeight) / height)
        const result = floodFill(
          { data: sampled.data, width: fillWidth, height: fillHeight },
          fillX,
          fillY,
          hexToRgba(stateRef.current.color),
          { tolerance: FILL_TOLERANCE, expand: FILL_EXPAND },
        )
        // 同色 / 越界：直接跳过，不产生撤销记录
        if (result.status !== 'filled' || !result.changed) return

        // 3. 只把「本次填充覆盖层」缩放贴回 Layer1（不整层降采样重绘，已有笔迹不会发糊）
        const maskCanvas = document.createElement('canvas')
        maskCanvas.width = fillWidth
        maskCanvas.height = fillHeight
        const maskContext = maskCanvas.getContext('2d')
        if (!maskContext) return
        // 用 createImageData 拷贝 mask（避免 Uint8ClampedArray<ArrayBufferLike> 的构造类型问题）
        const maskImage = maskContext.createImageData(fillWidth, fillHeight)
        maskImage.data.set(result.mask)
        maskContext.putImageData(maskImage, 0, 0)

        const drawContext = getLayerContext(drawCanvas, true)
        if (!drawContext) return
        drawContext.save()
        drawContext.setTransform(1, 0, 0, 1, 0, 0)
        drawContext.globalCompositeOperation = 'source-over'
        drawContext.imageSmoothingEnabled = true
        drawContext.imageSmoothingQuality = 'high'
        drawContext.drawImage(
          maskCanvas,
          0,
          0,
          fillWidth,
          fillHeight,
          0,
          0,
          pixelWidth,
          pixelHeight,
        )
        drawContext.restore()

        commitSnapshot(true)
      },
      [commitSnapshot],
    )

    /* ---------------------------- 尺寸 / DPR ---------------------------- */

    const resize = useCallback(() => {
      const wrap = wrapRef.current
      const baseCanvas = baseCanvasRef.current
      const drawCanvas = drawCanvasRef.current
      const previewCanvas = previewCanvasRef.current
      if (!wrap || !baseCanvas || !drawCanvas || !previewCanvas) return
      const rect = wrap.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) return
      const width = Math.max(1, Math.floor(rect.width))
      const height = Math.max(1, Math.floor(rect.height))
      const dpr = Math.min(DPR_MAX, Math.max(1, globalThis.devicePixelRatio || 1))
      const previous = sizeRef.current
      if (previous.width === width && previous.height === height && previous.dpr === dpr) {
        // 尺寸未变（含 React StrictMode 卸载重挂后的重复调用）：补建历史栈再返回
        if (!historyRef.current) {
          historyRef.current = createHistory<BoardSnapshotPayload>()
          const node = createSnapshotNode()
          if (node) {
            historyRef.current.reset(node)
            historyReadyRef.current = true
          }
          notifyHistory()
        }
        if (!readyRef.current) {
          readyRef.current = true
          callbacksRef.current.onCanvasReady(drawCanvas)
        }
        return
      }
      const pixelWidth = Math.max(1, Math.round(width * dpr))
      const pixelHeight = Math.max(1, Math.round(height * dpr))

      // 1) 改 canvas 尺寸会清空像素：先备份旧 Layer1 内容
      let carried: HTMLCanvasElement | null = null
      if (drawCanvas.width > 0 && drawCanvas.height > 0) {
        carried = document.createElement('canvas')
        carried.width = drawCanvas.width
        carried.height = drawCanvas.height
        const carryContext = carried.getContext('2d')
        if (carryContext) carryContext.drawImage(drawCanvas, 0, 0)
      }

      // 2) 活动笔迹 / 未盖章贴纸按比例缩放坐标（旋转屏 / 分屏后继续操作）
      const active = activeRef.current
      if (active && previous.width > 0 && previous.height > 0) {
        scalePoints(active.record.points, width / previous.width, height / previous.height)
      }
      const stamp = stampRef.current
      if (stamp && previous.width > 0 && previous.height > 0) {
        stamp.x *= width / previous.width
        stamp.y *= height / previous.height
        clampStampPosition(stamp)
      }

      // 3) 三层画布统一改尺寸
      for (const canvas of [baseCanvas, drawCanvas, previewCanvas]) {
        canvas.width = pixelWidth
        canvas.height = pixelHeight
      }
      sizeRef.current = { width, height, dpr }

      // 4) Layer0 按新尺寸重绘；Layer1 缩放回填（内容不丢）
      repaintBaseLayer()
      const drawContext = getLayerContext(drawCanvas, true)
      if (drawContext) {
        drawContext.setTransform(1, 0, 0, 1, 0, 0)
        drawContext.clearRect(0, 0, pixelWidth, pixelHeight)
        if (carried) {
          drawContext.imageSmoothingEnabled = true
          drawContext.imageSmoothingQuality = 'high'
          drawContext.drawImage(
            carried,
            0,
            0,
            carried.width,
            carried.height,
            0,
            0,
            pixelWidth,
            pixelHeight,
          )
        }
      }
      clearPreviewLayer()

      // 4.5) 未盖章的贴纸：按新尺寸重绘预览
      if (stampRef.current) scheduleStampRender()

      // 5) 活动笔迹：重建渲染器并按新尺寸从头重绘（橡皮重放幂等）
      if (active) {
        if (!active.erasing && previewCanvas) {
          previewCanvas.style.opacity =
            active.record.brushKind === 'marker' ? String(MARKER_PREVIEW_ALPHA) : '1'
        }
        active.painter = createPainter(active.record, active.erasing)
        scheduleRender()
      }

      // 6) 历史首次初始化：当前空画布作为初始快照（尺寸变化后的旧快照恢复时 drawImage 缩放）
      if (!historyRef.current) historyRef.current = createHistory<BoardSnapshotPayload>()
      if (!historyReadyRef.current) {
        const node = createSnapshotNode()
        if (node) {
          historyRef.current?.reset(node)
          historyReadyRef.current = true
          notifyHistory()
        }
      }

      if (!readyRef.current) {
        readyRef.current = true
        callbacksRef.current.onCanvasReady(drawCanvas)
      }
    }, [
      clearPreviewLayer,
      clampStampPosition,
      createPainter,
      createSnapshotNode,
      notifyHistory,
      repaintBaseLayer,
      scheduleRender,
      scheduleStampRender,
    ])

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
        if (stampRafRef.current !== null) {
          window.cancelAnimationFrame(stampRafRef.current)
          stampRafRef.current = null
        }
        if (photoRafRef.current !== null) {
          window.cancelAnimationFrame(photoRafRef.current)
          photoRafRef.current = null
        }
        activeRef.current = null
        stampRef.current = null
        photoEditRef.current = null
        // 卸载：释放全部快照（ImageBitmap.close），防 iPad 内存暴涨
        historyRef.current?.dispose()
        historyRef.current = null
        historyReadyRef.current = false
      }
    }, [resize])

    /* ---------------------------- 指针输入 ---------------------------- */

    /** 取指针在纸面 CSS 坐标系里的位置。 */
    const localPoint = (
      canvas: HTMLCanvasElement,
      clientX: number,
      clientY: number,
    ): { x: number; y: number } => {
      const rect = canvas.getBoundingClientRect()
      return { x: clientX - rect.left, y: clientY - rect.top }
    }

    /**
     * 纸面 CSS 坐标 → 去底修补工作副本的源图像素坐标。
     * 用与 Layer0 显示完全相同的 contain 变换反算（1:1 对应），越界返回 null（不涂抹）。
     */
    const photoPointFromPaper = (
      canvas: HTMLCanvasElement,
      clientX: number,
      clientY: number,
    ): { x: number; y: number; scale: number } | null => {
      const photo = photoEditRef.current
      if (!photo) return null
      const { width, height } = sizeRef.current
      if (width <= 0 || height <= 0) return null
      const point = localPoint(canvas, clientX, clientY)
      const transform = containTransform(
        photo.work.width,
        photo.work.height,
        width,
        height,
        PHOTO_FIT,
      )
      const sourceX = (point.x - transform.offsetX) / transform.scale
      const sourceY = (point.y - transform.offsetY) / transform.scale
      if (
        sourceX < 0 ||
        sourceY < 0 ||
        sourceX > photo.work.width ||
        sourceY > photo.work.height
      ) {
        return null
      }
      return { x: sourceX, y: sourceY, scale: transform.scale }
    }

    const handlePointerDown = useCallback(
      (event: React.PointerEvent<HTMLCanvasElement>) => {
        const canvas = event.currentTarget
        event.preventDefault()
        const current = stateRef.current

        // ---- 去底修补子模式：笔刷涂抹（优先于绘画；不受「仅笔」限制，手指也能修补） ----
        if (photoPreviewRef.current !== null) {
          const photo = photoEditRef.current
          if (!photo || !photo.tool || photo.pointerId !== null) return
          const point = photoPointFromPaper(canvas, event.clientX, event.clientY)
          if (!point) return
          pushPhotoUndo()
          photo.pointerId = event.pointerId
          photo.painting = true
          photo.lastX = point.x
          photo.lastY = point.y
          paintPhotoSegment(photo, point.scale, point.x, point.y, point.x, point.y)
          schedulePhotoRepaint()
          try {
            canvas.setPointerCapture(event.pointerId)
          } catch {
            // 部分环境不支持 pointer capture，不影响主流程
          }
          return
        }

        // ---- 贴纸工具：单指拖动贴纸位置；不产生笔迹、不压快照 ----
        if (current.tool === 'stamp') {
          const stamp = stampRef.current
          if (!stamp || stamp.pointerId !== null) return
          const { x, y } = localPoint(canvas, event.clientX, event.clientY)
          stamp.pointerId = event.pointerId
          const offsetX = x - stamp.x
          const offsetY = y - stamp.y
          const size = stampDisplaySize(stamp.scale, sizeRef.current.width, sizeRef.current.height)
          if (Math.hypot(offsetX, offsetY) <= Math.max(24, size / 2)) {
            // 按在贴纸上：带动它，贴纸不会「跳」到手指下
            stamp.grabOffsetX = offsetX
            stamp.grabOffsetY = offsetY
          } else {
            // 按在空白处：贴纸中心跟到手指位置（小屏更好操作）
            stamp.grabOffsetX = 0
            stamp.grabOffsetY = 0
            stamp.x = x
            stamp.y = y
            clampStampPosition(stamp)
          }
          scheduleStampRender()
          try {
            canvas.setPointerCapture(event.pointerId)
          } catch {
            // ignore
          }
          return
        }

        // 仅笔防误触：开启时手掌 / 手指按下直接忽略（FR-13）
        if (current.penOnly && event.pointerType !== 'pen') return
        // 单指画：已有活动笔画时忽略第二次按下
        if (activeRef.current !== null) return
        const { x, y } = localPoint(canvas, event.clientX, event.clientY)

        // 油漆桶：点一下直接填色，不进入笔画流程
        if (current.tool === 'fill') {
          applyFill(x, y)
          return
        }

        const pointerIsPen = event.pointerType === 'pen'
        const erasing = current.tool === 'eraser'
        const record: StrokeRecord = {
          id: uuidv4(),
          color: current.color,
          size: current.brushSize,
          points: [x, y, pointerIsPen ? clampPressure(event.pressure) : 0.5],
          createdAt: new Date().toISOString(),
          brushKind: current.brushKind,
          simulatePressure: !pointerIsPen,
        }
        const previewCanvas = previewCanvasRef.current
        if (previewCanvas && !erasing) {
          // 马克笔预览层用 CSS opacity 表达 45% 叠色（线段不透明 → 接头不会二次加深）
          previewCanvas.style.opacity =
            record.brushKind === 'marker' ? String(MARKER_PREVIEW_ALPHA) : '1'
        }
        activeRef.current = {
          pointerId: event.pointerId,
          record,
          painter: createPainter(record, erasing),
          erasing,
        }
        try {
          canvas.setPointerCapture(event.pointerId)
        } catch {
          // 部分环境不支持 pointer capture，不影响主流程
        }
        scheduleRender()
      },
      [
        applyFill,
        clampStampPosition,
        createPainter,
        paintPhotoSegment,
        photoPointFromPaper,
        pushPhotoUndo,
        schedulePhotoRepaint,
        scheduleRender,
        scheduleStampRender,
      ],
    )

    const handlePointerMove = useCallback(
      (event: React.PointerEvent<HTMLCanvasElement>) => {
        // 去底修补：连续涂抹（先改工作副本像素，再按帧重绘 Layer0 预览）
        const photo = photoEditRef.current
        if (photo && photo.painting && photo.pointerId === event.pointerId) {
          event.preventDefault()
          const point = photoPointFromPaper(event.currentTarget, event.clientX, event.clientY)
          if (!point) return
          paintPhotoSegment(photo, point.scale, photo.lastX, photo.lastY, point.x, point.y)
          photo.lastX = point.x
          photo.lastY = point.y
          schedulePhotoRepaint()
          return
        }

        // 贴纸拖动
        const stamp = stampRef.current
        if (stamp && stamp.pointerId === event.pointerId) {
          event.preventDefault()
          const { x, y } = localPoint(event.currentTarget, event.clientX, event.clientY)
          stamp.x = x - stamp.grabOffsetX
          stamp.y = y - stamp.grabOffsetY
          clampStampPosition(stamp)
          scheduleStampRender()
          return
        }

        const active = activeRef.current
        if (!active || active.pointerId !== event.pointerId) return
        event.preventDefault()
        const canvas = event.currentTarget
        const rect = canvas.getBoundingClientRect()
        const pointerIsPen = event.pointerType === 'pen'
        const points = active.record.points

        const appendPoint = (clientX: number, clientY: number, rawPressure: number): void => {
          const x = clientX - rect.left
          const y = clientY - rect.top
          const last = points.length - 3
          if (last >= 0) {
            const dx = x - points[last]
            const dy = y - points[last + 1]
            if (dx * dx + dy * dy < MIN_POINT_DIST_SQ) return
          }
          points.push(x, y, pointerIsPen ? clampPressure(rawPressure) : 0.5)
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
      [
        clampStampPosition,
        paintPhotoSegment,
        photoPointFromPaper,
        schedulePhotoRepaint,
        scheduleRender,
        scheduleStampRender,
      ],
    )

    const finishStroke = useCallback(
      (event: React.PointerEvent<HTMLCanvasElement>) => {
        // 去底修补：收笔（立即补一次重绘，避免最后一帧丢）
        const photo = photoEditRef.current
        if (photo && photo.painting && photo.pointerId === event.pointerId) {
          photo.painting = false
          photo.pointerId = null
          if (photoRafRef.current !== null) {
            window.cancelAnimationFrame(photoRafRef.current)
            photoRafRef.current = null
          }
          repaintBaseLayer()
          try {
            event.currentTarget.releasePointerCapture(event.pointerId)
          } catch {
            // ignore
          }
          return
        }

        // 贴纸拖动：收尾只结束拖动，贴纸仍留在预览层等待盖章 / 取消
        const stamp = stampRef.current
        if (stamp && stamp.pointerId === event.pointerId) {
          stamp.pointerId = null
          try {
            event.currentTarget.releasePointerCapture(event.pointerId)
          } catch {
            // ignore
          }
          return
        }

        const active = activeRef.current
        if (!active || active.pointerId !== event.pointerId) return
        flushActiveFrame()
        activeRef.current = null
        try {
          event.currentTarget.releasePointerCapture(event.pointerId)
        } catch {
          // ignore
        }
        const previewCanvas = previewCanvasRef.current
        const drawCanvas = drawCanvasRef.current
        if (!active.erasing) {
          // Layer2 → Layer1：抬笔后光栅化合并（马克笔按 45% 合成，其余 100%）
          if (drawCanvas && previewCanvas) {
            const context = getLayerContext(drawCanvas, true)
            if (context) {
              context.save()
              context.setTransform(1, 0, 0, 1, 0, 0)
              context.globalCompositeOperation = 'source-over'
              context.globalAlpha =
                active.record.brushKind === 'marker' ? MARKER_PREVIEW_ALPHA : 1
              context.drawImage(previewCanvas, 0, 0)
              context.restore()
            }
          }
          strokesRef.current.push(active.record)
        }
        if (previewCanvas) previewCanvas.style.opacity = '1'
        clearPreviewLayer()
        commitSnapshot(true)
      },
      [clearPreviewLayer, commitSnapshot, flushActiveFrame, repaintBaseLayer],
    )

    /* ---------------------------- 命令式句柄 ---------------------------- */

    useImperativeHandle(ref, () => ({
      undo() {
        const history = historyRef.current
        if (!history) return 0
        cancelActiveStroke()
        // 未盖章的贴纸随撤销一起取消（否则恢复快照后 Layer2 会残留预览）
        cancelStampInternal(true)
        const node = history.undo()
        if (node) {
          restoreSnapshot(node)
          const depth = history.depth()
          callbacksRef.current.onHistoryChange(depth.undo, depth.redo)
          callbacksRef.current.onStrokeCommit()
        }
        return history.depth().undo
      },
      redo() {
        const history = historyRef.current
        if (!history) return 0
        cancelActiveStroke()
        cancelStampInternal(true)
        const node = history.redo()
        if (node) {
          restoreSnapshot(node)
          const depth = history.depth()
          callbacksRef.current.onHistoryChange(depth.undo, depth.redo)
          callbacksRef.current.onStrokeCommit()
        }
        return history.depth().redo
      },
      clear() {
        cancelActiveStroke()
        cancelStampInternal(true)
        cancelPhotoEdit()
        clearLayer(drawCanvasRef.current)
        clearPreviewLayer()
        baseRef.current = null
        photoPreviewRef.current = null
        strokesRef.current = []
        setDrawLayerVisible(true)
        repaintBaseLayer()
        // v2：清空也压快照 → 孩子误触后可以撤销找回来
        commitSnapshot(true)
      },
      resetDocument() {
        cancelActiveStroke()
        cancelStampInternal(true)
        cancelPhotoEdit()
        clearLayer(drawCanvasRef.current)
        clearPreviewLayer()
        baseRef.current = null
        photoPreviewRef.current = null
        strokesRef.current = []
        setDrawLayerVisible(true)
        repaintBaseLayer()
        if (!historyRef.current) historyRef.current = createHistory<BoardSnapshotPayload>()
        const node = createSnapshotNode()
        if (node) {
          historyRef.current?.reset(node)
          historyReadyRef.current = true
        }
        notifyHistory()
      },
      getCanvas() {
        const drawCanvas = drawCanvasRef.current
        if (!drawCanvas) return null
        const output = document.createElement('canvas')
        output.width = drawCanvas.width
        output.height = drawCanvas.height
        const context = getLayerContext(output, true)
        if (!context) return null
        context.clearRect(0, 0, output.width, output.height)
        const baseCanvas = baseCanvasRef.current
        if (baseCanvas) context.drawImage(baseCanvas, 0, 0)
        context.drawImage(drawCanvas, 0, 0)
        return output
      },
      getLogicalSize() {
        return { width: sizeRef.current.width, height: sizeRef.current.height }
      },
      setPhotoPreview(canvas) {
        photoPreviewRef.current = canvas
        setDrawLayerVisible(canvas === null)
        repaintBaseLayer()
      },
      applyPhoto(canvas) {
        cancelActiveStroke()
        cancelStampInternal(true)
        cancelPhotoEdit()
        photoPreviewRef.current = null
        baseRef.current = canvas
        strokesRef.current = []
        setDrawLayerVisible(true)
        clearLayer(drawCanvasRef.current)
        clearPreviewLayer()
        repaintBaseLayer()
        commitSnapshot(true)
      },
      restore(strokes) {
        cancelActiveStroke()
        cancelStampInternal(true)
        const records = fromDraftStrokes(strokes)
        strokesRef.current = records
        const drawCanvas = drawCanvasRef.current
        const context = getLayerContext(drawCanvas, true)
        if (drawCanvas && context) {
          const { dpr } = sizeRef.current
          context.setTransform(1, 0, 0, 1, 0, 0)
          context.clearRect(0, 0, drawCanvas.width, drawCanvas.height)
          context.setTransform(dpr, 0, 0, dpr, 0, 0)
          for (const record of records) {
            const painter = createPainter(record, false, 'layer')
            if (!painter) continue
            painter.append(record.points)
            painter.finish(record.points)
          }
        }
        if (!historyRef.current) historyRef.current = createHistory<BoardSnapshotPayload>()
        const node = createSnapshotNode()
        if (node) {
          historyRef.current?.reset(node)
          historyReadyRef.current = true
        }
        notifyHistory()
        callbacksRef.current.onStrokeCommit()
      },
      hasInk() {
        if (baseRef.current !== null || strokesRef.current.length > 0) return true
        const drawCanvas = drawCanvasRef.current
        const context = getLayerContext(drawCanvas, true)
        if (!drawCanvas || !context) return false
        const { data } = context.getImageData(0, 0, drawCanvas.width, drawCanvas.height)
        for (let index = 3; index < data.length; index += 4) {
          if (data[index] > INK_ALPHA_THRESHOLD) return true
        }
        return false
      },
      strokes() {
        return toDraftStrokes(strokesRef.current)
      },
      /* ---- v2 Step 1.4：贴纸 / 印章 ---- */
      beginStamp(stickerId, options) {
        return beginStamp(stickerId, options)
      },
      setStampTransform(patch) {
        setStampTransform(patch)
      },
      moveStampTo(x, y) {
        moveStampTo(x, y)
      },
      commitStamp() {
        return commitStamp()
      },
      cancelStamp() {
        cancelStamp()
      },
      isStamping() {
        return stampRef.current !== null
      },
      /* ---- v2 模块二：去底修补子模式 ---- */
      beginPhotoEdit(result, original) {
        beginPhotoEdit(result, original)
      },
      setPhotoEditTool(tool, brushSize) {
        setPhotoEditTool(tool, brushSize)
      },
      undoPhotoEdit() {
        return undoPhotoEdit()
      },
      commitPhotoEdit() {
        return commitPhotoEdit()
      },
      getPhotoEditedCanvas() {
        return photoEditRef.current?.work ?? null
      },
      cancelPhotoEdit() {
        cancelPhotoEdit()
      },
    }))

    /* ---------------------------- 结构 ---------------------------- */

    return (
      <div ref={wrapRef} className="relative h-full w-full overflow-hidden">
        {/* Layer3：临摹参考层（DOM SVG，不进 canvas ⇒ 导出/Png 不含线稿，AC-06） */}
        <GuideOverlay
          visible={state.showGuide}
          template={state.guideTemplate}
          opacity={state.guideOpacity}
        />
        {/* Layer0：纸画导入底图（导出包含） */}
        <canvas
          ref={baseCanvasRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-[1] block h-full w-full"
        />
        {/* Layer1：绘画主层（导出包含） */}
        <canvas
          ref={drawCanvasRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-[2] block h-full w-full"
        />
        {/* Layer2：实时预览层 + 指针事件入口（导出不包含） */}
        <canvas
          ref={previewCanvasRef}
          data-testid="studio-drawing-board"
          aria-label="画纸，用手指或 Apple Pencil 画画"
          className="absolute inset-0 z-[3] block h-full w-full touch-none select-none"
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
