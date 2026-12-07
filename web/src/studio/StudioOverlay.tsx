/**
 * web/src/studio/StudioOverlay.tsx —— 画室全屏覆盖层（T08 · CONTRACT §B.13 `StudioOverlayProps`）
 *
 * 三段式（FR-09 / UI.md §2.3）：顶栏（64/108）+ 画纸舞台（flex:1，4:3 / 手机 3:4）+ 底部工具坞（88/176）。
 * 职责：
 * - StudioState 唯一持有者（types.ts 的 `StudioState` 直接用），向下传 props、向上抛回调；
 * - 草稿：`onStrokeCommit` → 2s 防抖调用可选的 `onSaveDraft`（T10 `lib/db.ts` 就绪后由 App 注入；
 *   本任务不直接碰 IndexedDB —— CONTRACT §B.0 规定 `lib/db.ts` 是唯一直接触碰 IDB 的模块）；
 * - 照片：导入 ≤1400 → 预览 ≤1024 实时去底（滑杆 60ms 节流）→「完成去底」在高清图上重算并回填画板；
 * - 起飞：裁透明边 → buildSprite（≤512 PNG，超 128KB 自动降采样一次）→ `onRequestLaunch`（T09 接校准）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { BigButton, CRAYON_COLORS, Modal, pushToast } from '../ui'
import type {
  BrushKind,
  DraftStroke,
  GuideTemplateId,
  PhotoBrushSize,
  PhotoBrushTool,
  StudioState,
  StudioTool,
} from '../types'
import {
  CUTOUT_THRESHOLD_DEFAULT,
  PHOTO_CUTOUT_MAX_EDGE,
  PHOTO_PREVIEW_MAX_EDGE,
  SPRITE_MAX_EDGE,
  brightenCutout,
  buildSprite,
  cutoutCanvas,
  downscaleToMax,
  loadImageFile,
  softenEdgeAlpha,
} from '../lib/image'
import { DrawingBoard } from './DrawingBoard'
import type { DrawingBoardHandle, StampUiState } from './DrawingBoard'
import { StudioTopBar } from './StudioTopBar'
import { ToolDock } from './ToolDock'
import { CutoutPanel, PhotoBrushBar } from './CutoutPanel'
import { GuideTemplateBar } from './GuideTemplateBar'
import { StickerPicker } from './StickerPicker'
import { StampPanel } from './StampPanel'
import { getGuideTemplate } from './guideTemplates'
import { getSticker, type StickerId } from './stickers'

/* ========================================================================== */
/* 契约 props                                                                 */
/* ========================================================================== */

export interface StudioOverlayProps {
  profileId: string
  open: boolean
  /** 保留草稿，不打断。 */
  onClose(): void
  onRequestLaunch(art: { canvas: HTMLCanvasElement; spriteBlob: Blob; source: 'draw' | 'photo' }): void
  /**
   * 契约外可选扩展（向后兼容）：草稿保存回调。
   * T10 的 `lib/db.ts`/`studio/draft.ts` 就绪后由 App 注入 `(strokes) => saveDraft(profileId, strokes)`。
   */
  onSaveDraft?(strokes: DraftStroke[]): void
  /** 契约外可选扩展：打开时恢复的草稿笔画（T10；本任务只约定入口，不读 IDB）。 */
  initialStrokes?: readonly DraftStroke[]
}

/* ========================================================================== */
/* 常量 / 小 hooks                                                            */
/* ========================================================================== */

const PAPER_MAX_WIDTH = 1120
const PORTRAIT_QUERY = '(max-width: 767.98px) and (orientation: portrait)'
const DRAFT_SAVE_DEBOUNCE_MS = 2000
const CUTOUT_RECALC_THROTTLE_MS = 60

interface RefLike<T> {
  current: T | null
}

/** 手机竖屏 → 3:4 竖纸；其余 → 4:3 横纸（UI.md §2.3）。 */
function usePortraitPaper(): boolean {
  const [portrait, setPortrait] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    return window.matchMedia(PORTRAIT_QUERY).matches
  })
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia(PORTRAIT_QUERY)
    setPortrait(mql.matches)
    const onChange = (event: MediaQueryListEvent): void => setPortrait(event.matches)
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [])
  return portrait
}

/** 按舞台可用空间 + 纸面比例算画纸像素尺寸（4:3 / 3:4，桌面上限 1120 宽）。 */
function usePaperSize(
  stageRef: RefLike<HTMLDivElement>,
  portrait: boolean,
  open: boolean,
): { width: number; height: number } {
  const [size, setSize] = useState({ width: 0, height: 0 })
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const compute = (): void => {
      const rect = stage.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) return
      const padding = rect.width < 768 ? 24 : 32
      const availW = Math.max(160, rect.width - padding)
      const availH = Math.max(160, rect.height - padding)
      const rw = portrait ? 3 : 4
      const rh = portrait ? 4 : 3
      let width = availW
      let height = (width * rh) / rw
      if (height > availH) {
        height = availH
        width = (height * rw) / rh
      }
      const cap = Math.min(1, PAPER_MAX_WIDTH / width)
      setSize({ width: Math.round(width * cap), height: Math.round(height * cap) })
    }
    compute()
    const observer = new ResizeObserver(compute)
    observer.observe(stage)
    return () => observer.disconnect()
    // open 变化时舞台从 display:none 变为可见，需要重算
  }, [stageRef, portrait, open])
  return size
}

/* ========================================================================== */
/* 组件                                                                       */
/* ========================================================================== */

export function StudioOverlay({
  profileId,
  open,
  onClose,
  onRequestLaunch,
  onSaveDraft,
  initialStrokes,
}: StudioOverlayProps) {
  const [state, setState] = useState<StudioState>(() => ({
    open,
    color: CRAYON_COLORS[0] ?? '#ef4444',
    brushSize: 14,
    tool: 'pen',
    // v2：默认蜡笔；redoDepth 与 undoDepth 对称（混合快照栈）
    brushKind: 'crayon',
    penOnly: false,
    showGuide: false,
    // v2 Step 1.4：默认喷气机线稿 + 25% 不透明度（与 v1 单一临摹线视觉连续）
    guideTemplate: 'jet',
    guideOpacity: 0.25,
    undoDepth: 0,
    redoDepth: 0,
    photoMode: 'off',
    cutoutThreshold: CUTOUT_THRESHOLD_DEFAULT,
    busy: false,
  }))
  const [confirmClear, setConfirmClear] = useState(false)
  const [cutoutFailed, setCutoutFailed] = useState(false)
  const [recalcing, setRecalcing] = useState(false)
  /** 临摹模板选择条是否展开（不写入 StudioState：纯瞬时 UI）。 */
  const [guidePanelOpen, setGuidePanelOpen] = useState(false)
  /** 正在调整的贴纸（null = 选择条 / 普通绘画）。 */
  const [stamp, setStamp] = useState<StampUiState | null>(null)
  /** 自动提亮色彩（默认开，v2 模块二）。 */
  const [brighten, setBrighten] = useState(true)
  /** 去底修补笔与画刷大小（独立于绘画工具）。 */
  const [photoTool, setPhotoTool] = useState<PhotoBrushTool | null>(null)
  const [photoBrush, setPhotoBrush] = useState<PhotoBrushSize>(24)
  /** 去底修补独立撤销深度（与绘画 undoDepth 互不影响）。 */
  const [photoUndoDepth, setPhotoUndoDepth] = useState(0)

  const boardRef = useRef<DrawingBoardHandle | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const photoFullRef = useRef<HTMLCanvasElement | null>(null)
  const photoPreviewRef = useRef<HTMLCanvasElement | null>(null)
  /** 最近一次「去底 + 提亮 + 柔边」结果（commitPhotoEdit 异常时的兜底）。 */
  const lastCutoutRef = useRef<HTMLCanvasElement | null>(null)
  /** 最近一次去底是否触发守卫 fallback（决定完成时的 toast 文案）。 */
  const lastCutoutFallbackRef = useRef(false)
  const photoUsedRef = useRef(false)
  const recalcTimerRef = useRef<number | null>(null)
  const saveTimerRef = useRef<number | null>(null)
  const canvasReadyRef = useRef(false)
  const prevProfileRef = useRef(profileId)

  // 事件回调 / 定时器里要读最新值，避免闭包过期
  const brightenRef = useRef(brighten)
  brightenRef.current = brighten
  const photoToolRef = useRef(photoTool)
  photoToolRef.current = photoTool
  const photoBrushRef = useRef(photoBrush)
  photoBrushRef.current = photoBrush

  const onSaveDraftRef = useRef(onSaveDraft)
  onSaveDraftRef.current = onSaveDraft
  const initialStrokesRef = useRef(initialStrokes)
  initialStrokesRef.current = initialStrokes

  const portrait = usePortraitPaper()
  const paper = usePaperSize(stageRef, portrait, open)

  // 同步 open 到 StudioState（状态唯一权威是 types.ts 的 StudioState.open）
  useEffect(() => {
    setState((prev) => (prev.open === open ? prev : { ...prev, open }))
  }, [open])

  // 切换档案 = 换一张草稿纸（清空内容并重置撤销历史，互不串档）
  useEffect(() => {
    if (prevProfileRef.current === profileId) return
    prevProfileRef.current = profileId
    boardRef.current?.resetDocument()
    boardRef.current?.cancelStamp()
    boardRef.current?.cancelPhotoEdit()
    photoFullRef.current = null
    photoPreviewRef.current = null
    lastCutoutRef.current = null
    lastCutoutFallbackRef.current = false
    photoUsedRef.current = false
    setCutoutFailed(false)
    setStamp(null)
    setPhotoTool(null)
    setPhotoUndoDepth(0)
    setState((prev) => ({ ...prev, photoMode: 'off' }))
  }, [profileId])

  // 卸载清理定时器（StrictMode 双调用安全）
  useEffect(
    () => () => {
      if (recalcTimerRef.current !== null) window.clearTimeout(recalcTimerRef.current)
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current)
      recalcTimerRef.current = null
      saveTimerRef.current = null
    },
    [],
  )

  const patch = useCallback((next: Partial<StudioState>): void => {
    setState((prev) => ({ ...prev, ...next }))
  }, [])

  /* ---------------------------- 草稿（可选注入） ---------------------------- */

  const flushDraft = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const save = onSaveDraftRef.current
    const strokes = boardRef.current?.strokes()
    if (save && strokes) save(strokes)
  }, [])

  const handleStrokeCommit = useCallback(() => {
    if (!onSaveDraftRef.current) return
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current)
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null
      const save = onSaveDraftRef.current
      const strokes = boardRef.current?.strokes()
      if (save && strokes) save(strokes)
    }, DRAFT_SAVE_DEBOUNCE_MS)
  }, [])

  const handleHistoryChange = useCallback(
    (undoDepth: number, redoDepth: number) => {
      patch({ undoDepth, redoDepth })
    },
    [patch],
  )

  const handleCanvasReady = useCallback(() => {
    if (canvasReadyRef.current) return
    canvasReadyRef.current = true
    const strokes = initialStrokesRef.current
    if (strokes && strokes.length > 0) boardRef.current?.restore(strokes)
  }, [])

  const handleClose = useCallback(() => {
    flushDraft()
    onClose()
  }, [flushDraft, onClose])

  /* ---------------------------- 顶栏开关 ---------------------------- */

  /* ---------------------------- 临摹线稿模板（v2 Step 1.4） ---------------------------- */

  /** 顶栏「临摹线」chip：展开 / 收起模板选择条；首次展开时顺带打开临摹层。 */
  const handleGuideChip = useCallback(() => {
    if (guidePanelOpen) {
      setGuidePanelOpen(false)
      return
    }
    setGuidePanelOpen(true)
    if (!state.showGuide) {
      patch({ showGuide: true })
      pushToast('临摹线已打开，选一套线稿照着画吧！', 'info')
    }
  }, [guidePanelOpen, patch, state.showGuide])

  const handleToggleGuideVisible = useCallback(() => {
    const next = !state.showGuide
    patch({ showGuide: next })
    pushToast(next ? '临摹线已打开，照着虚线画一架吧！' : '临摹线已关闭', 'info')
  }, [patch, state.showGuide])

  const handleGuideTemplate = useCallback(
    (templateId: GuideTemplateId) => {
      // 选非空白模板自动打开临摹层；选空白保持当前开关（空白本身不画线）
      patch({
        guideTemplate: templateId,
        showGuide: templateId === 'blank' ? state.showGuide : true,
      })
      const template = getGuideTemplate(templateId)
      pushToast(
        templateId === 'blank' ? '空白画纸，自由发挥吧！' : `换成「${template.label}」线稿啦`,
        'info',
      )
    },
    [patch, state.showGuide],
  )

  const handleGuideOpacity = useCallback(
    (value: number) => {
      patch({ guideOpacity: value })
    },
    [patch],
  )

  const handleTogglePenOnly = (): void => {
    const next = !state.penOnly
    patch({ penOnly: next })
    pushToast(
      next ? '已开启：仅 Apple Pencil 可绘制' : '已关闭仅笔模式，手指也可以画',
      'info',
    )
  }

  const handleColor = useCallback((color: string) => {
    // 橡皮状态下选颜色 → 自动切回画笔（原行为）；油漆桶 / 贴纸状态下选颜色 → 保留当前工具
    setState((prev) => ({
      ...prev,
      color,
      tool: prev.tool === 'eraser' ? 'pen' : prev.tool,
    }))
  }, [])

  const handleSize = useCallback(
    (size: 6 | 14 | 26) => {
      patch({ brushSize: size })
    },
    [patch],
  )

  const handleTool = useCallback(
    (tool: StudioTool) => {
      // 离开贴纸工具 = 放弃未盖章的贴纸（避免预览层残留）
      if (tool !== 'stamp') boardRef.current?.cancelStamp()
      patch({ tool })
    },
    [patch],
  )

  const handleBrush = useCallback(
    (kind: BrushKind) => {
      // 选笔刷 = 切回画笔工具（从橡皮 / 油漆桶 / 贴纸回来）
      boardRef.current?.cancelStamp()
      patch({ brushKind: kind, tool: 'pen' })
    },
    [patch],
  )

  const handleUndo = useCallback(() => {
    if (state.photoMode === 'adjust') {
      pushToast('先完成去底，再撤销绘画哦', 'info')
      return
    }
    boardRef.current?.undo()
  }, [state.photoMode])

  const handleRedo = useCallback(() => {
    if (state.photoMode === 'adjust') {
      pushToast('先完成去底，再重做哦', 'info')
      return
    }
    boardRef.current?.redo()
  }, [state.photoMode])

  const handleClear = useCallback(() => {
    if (state.photoMode === 'adjust') {
      pushToast('先去底完成，再清空画纸哦', 'info')
      return
    }
    setConfirmClear(true)
  }, [state.photoMode])

  const handleConfirmClear = useCallback(() => {
    boardRef.current?.clear()
    setConfirmClear(false)
    // v2：清空本身进快照栈（可撤销），撤销/重做深度由 onHistoryChange 上报
    pushToast('画纸已经清空，可以用「撤销」找回来', 'info')
  }, [])

  /* ---------------------------- 贴纸 / 印章（v2 Step 1.4） ---------------------------- */

  const handleStampChange = useCallback((next: StampUiState | null) => {
    setStamp(next)
  }, [])

  const handlePhotoEditChange = useCallback((depth: number) => {
    setPhotoUndoDepth(depth)
  }, [])

  const handleStickerTool = useCallback(() => {
    patch({ tool: 'stamp' })
  }, [patch])

  const handlePickSticker = useCallback((stickerId: StickerId) => {
    const started = boardRef.current?.beginStamp(stickerId) ?? false
    if (!started) {
      pushToast('先在画纸上准备一下，再贴贴纸吧', 'info')
      return
    }
    pushToast(`选好「${getSticker(stickerId).label}」啦，拖动摆位置吧！`, 'info')
  }, [])

  const handleStampScale = useCallback((scale: number) => {
    setStamp((prev) => (prev ? { ...prev, scale } : prev))
    boardRef.current?.setStampTransform({ scale })
  }, [])

  const handleStampRotation = useCallback((rotation: number) => {
    setStamp((prev) => (prev ? { ...prev, rotation } : prev))
    boardRef.current?.setStampTransform({ rotation })
  }, [])

  const handleConfirmStamp = useCallback(() => {
    if (boardRef.current?.commitStamp()) pushToast('贴纸盖好啦！', 'success')
  }, [])

  const handleCancelStamp = useCallback(() => {
    boardRef.current?.cancelStamp()
    pushToast('贴纸取消啦', 'info')
  }, [])

  /* ---------------------------- 准备起飞 / 导出 ---------------------------- */

  /** 取 Layer0+Layer1 → 裁边 → ≤512 PNG → 交给校准流程。 */
  const exportArt = useCallback(async (): Promise<boolean> => {
    const board = boardRef.current
    const canvas = board?.getCanvas() ?? null
    if (!board || !canvas || !board.hasInk()) {
      pushToast('先画几笔，或者拍张照片吧', 'info')
      return false
    }
    patch({ busy: true })
    try {
      const sprite = await buildSprite(canvas, { maxEdge: SPRITE_MAX_EDGE })
      onRequestLaunch({
        canvas: sprite.canvas,
        spriteBlob: sprite.blob,
        source: photoUsedRef.current ? 'photo' : 'draw',
      })
      return true
    } catch (error) {
      const code = error instanceof Error ? error.message : ''
      if (code === 'EMPTY_CANVAS') pushToast('画布还是空的，先画几笔吧', 'info')
      else if (code === 'SPRITE_TOO_LARGE') pushToast('图片太复杂，再画简单一点试试', 'error')
      else pushToast('导出失败，再试一次吧', 'error')
      return false
    } finally {
      patch({ busy: false })
    }
  }, [onRequestLaunch, patch])

  /* ---------------------------- 白纸去底 + 修补 ---------------------------- */

  /**
   * 重算去底并进入修补子模式；返回是否触发 fallback 守卫。
   *
   * 观感增强只做一次：cutout →（可选）brightenCutout → softenEdgeAlpha；
   * 之后所有修补都作用在这份工作副本上（还原笔的数据源也已按同一提亮预处理过），
   * 因此不会出现「每调一次滑杆就再增强一遍」的累积。
   */
  const recomputePreview = useCallback((threshold: number): boolean => {
    const preview = photoPreviewRef.current
    if (!preview) return true
    const result = cutoutCanvas(preview, threshold)
    const brightened = brightenRef.current ? brightenCutout(result.canvas) : result.canvas
    const processed = softenEdgeAlpha(brightened)
    lastCutoutRef.current = processed
    lastCutoutFallbackRef.current = result.fallback
    const restoreSource = brightenRef.current ? brightenCutout(preview) : preview
    const board = boardRef.current
    board?.beginPhotoEdit(processed, restoreSource)
    board?.setPhotoEditTool(photoToolRef.current, photoBrushRef.current)
    return result.fallback
  }, [])

  const handleThreshold = useCallback(
    (value: number) => {
      patch({ cutoutThreshold: value })
      setRecalcing(true)
      if (recalcTimerRef.current !== null) window.clearTimeout(recalcTimerRef.current)
      recalcTimerRef.current = window.setTimeout(() => {
        recalcTimerRef.current = null
        const failed = recomputePreview(value)
        setCutoutFailed(failed)
        setRecalcing(false)
      }, CUTOUT_RECALC_THROTTLE_MS)
    },
    [patch, recomputePreview],
  )

  const handleToggleBrighten = useCallback(() => {
    const next = !brightenRef.current
    brightenRef.current = next
    setBrighten(next)
    if (photoPreviewRef.current) {
      // 重新生成工作副本（修补会被重置，这是「避免反复增强累积」的代价）
      setRecalcing(true)
      const failed = recomputePreview(state.cutoutThreshold)
      setCutoutFailed(failed)
      setRecalcing(false)
      pushToast(
        next ? '已自动提亮色彩，修补已重置' : '已关闭自动提亮，按原始去底结果',
        'info',
      )
    }
  }, [recomputePreview, state.cutoutThreshold])

  const handlePhotoTool = useCallback((tool: PhotoBrushTool | null) => {
    setPhotoTool(tool)
    photoToolRef.current = tool
    boardRef.current?.setPhotoEditTool(tool, photoBrushRef.current)
  }, [])

  const handlePhotoBrushSize = useCallback((size: PhotoBrushSize) => {
    setPhotoBrush(size)
    photoBrushRef.current = size
    boardRef.current?.setPhotoEditTool(photoToolRef.current, size)
  }, [])

  const handlePhotoUndo = useCallback(() => {
    boardRef.current?.undoPhotoEdit()
  }, [])

  const handlePhotoImport = useCallback(
    async (file: File) => {
      if (state.busy) return
      boardRef.current?.cancelStamp()
      patch({ busy: true })
      try {
        const full = await loadImageFile(file, { maxEdge: PHOTO_CUTOUT_MAX_EDGE })
        const preview = downscaleToMax(full, PHOTO_PREVIEW_MAX_EDGE)
        photoFullRef.current = full
        photoPreviewRef.current = preview
        photoUsedRef.current = true
        setPhotoTool(null)
        photoToolRef.current = null
        setPhotoUndoDepth(0)
        const failed = recomputePreview(state.cutoutThreshold)
        setCutoutFailed(failed)
        setRecalcing(false)
        patch({ photoMode: 'adjust', busy: false })
        pushToast(
          failed
            ? '没找到白纸背景，可以继续手画，也可以换一张照片'
            : '已自动去除白纸背景，可用滑块和修补笔微调！',
          failed ? 'warn' : 'success',
        )
      } catch {
        patch({ busy: false })
        pushToast('照片读取失败，换一张再试试', 'error')
      }
    },
    [patch, recomputePreview, state.busy, state.cutoutThreshold],
  )

  const handleCancelCutout = useCallback(() => {
    if (recalcTimerRef.current !== null) {
      window.clearTimeout(recalcTimerRef.current)
      recalcTimerRef.current = null
    }
    boardRef.current?.cancelPhotoEdit()
    photoFullRef.current = null
    photoPreviewRef.current = null
    lastCutoutRef.current = null
    lastCutoutFallbackRef.current = false
    photoUsedRef.current = false
    setCutoutFailed(false)
    setRecalcing(false)
    setPhotoTool(null)
    setPhotoUndoDepth(0)
    boardRef.current?.setPhotoPreview(null)
    patch({ photoMode: 'off' })
  }, [patch])

  const handleConfirmCutout = useCallback(() => {
    const board = boardRef.current
    // 用「修补后的预览结果」（≤1024 长边）作为 Layer0 底图；
    // 不再在 1400 全图上重跑 cutout，否则会冲掉擦除 / 还原的修补。
    const canvas = board?.commitPhotoEdit() ?? lastCutoutRef.current
    if (!canvas) {
      handleCancelCutout()
      return
    }
    board?.applyPhoto(canvas)
    photoFullRef.current = null
    photoPreviewRef.current = null
    lastCutoutRef.current = null
    if (recalcTimerRef.current !== null) {
      window.clearTimeout(recalcTimerRef.current)
      recalcTimerRef.current = null
    }
    setRecalcing(false)
    setPhotoTool(null)
    setPhotoUndoDepth(0)
    patch({ photoMode: 'off', busy: false })
    const fallback = lastCutoutFallbackRef.current
    pushToast(
      fallback ? '没有抠掉背景，可以直接继续画哦' : '去底完成，可以继续补画啦！',
      fallback ? 'warn' : 'success',
    )
  }, [handleCancelCutout, patch])

  /** 兜底：不去底，直接用原始裁剪图（同样应用提亮开关）→ 立即进发射流程。 */
  const handleFallbackDirectFly = useCallback(() => {
    if (state.busy) return
    const board = boardRef.current
    const full = photoFullRef.current ?? photoPreviewRef.current
    if (!board || !full) {
      handleCancelCutout()
      return
    }
    const source = brightenRef.current ? brightenCutout(full) : full
    board.cancelPhotoEdit()
    board.applyPhoto(source)
    photoUsedRef.current = true
    photoFullRef.current = null
    photoPreviewRef.current = null
    lastCutoutRef.current = null
    if (recalcTimerRef.current !== null) {
      window.clearTimeout(recalcTimerRef.current)
      recalcTimerRef.current = null
    }
    setCutoutFailed(false)
    setRecalcing(false)
    setPhotoTool(null)
    setPhotoUndoDepth(0)
    patch({ photoMode: 'off', busy: false })
    pushToast('没去底也没关系，直接用原图去校准啦！', 'success')
    void exportArt()
  }, [exportArt, handleCancelCutout, patch, state.busy])

  const handleRetryCutout = useCallback(() => {
    // C-81「重试」：以当前阈值为中心做一次小范围试探，成功即同步滑杆数值
    const base = state.cutoutThreshold
    const candidates = [base, Math.max(15, base - 12), Math.min(95, base + 12)]
    for (const threshold of candidates) {
      if (!recomputePreview(threshold)) {
        patch({ cutoutThreshold: threshold })
        setCutoutFailed(false)
        pushToast('去底成功，可以继续补画啦！', 'success')
        return
      }
    }
    setCutoutFailed(true)
    pushToast('这张照片还是抠不出来，换一张试试', 'warn')
  }, [patch, recomputePreview, state.cutoutThreshold])

  const handlePrepareLaunch = useCallback(() => {
    if (state.busy) return
    if (state.photoMode === 'adjust') {
      pushToast('先点「完成去底」再起飞哦', 'info')
      return
    }
    if (boardRef.current?.isStamping()) {
      pushToast('先把贴纸盖章确认或取消哦', 'info')
      return
    }
    void exportArt()
  }, [exportArt, state.busy, state.photoMode])

  /* ---------------------------- 结构 ---------------------------- */

  return (
    <div
      data-testid="studio-overlay"
      data-profile-id={profileId}
      role="dialog"
      aria-modal={open ? 'true' : undefined}
      aria-label="画室"
      className={open ? 'fixed inset-0 z-30 flex flex-col bg-[#f8fafc]' : 'hidden'}
    >
      <StudioTopBar
        showGuide={state.showGuide}
        guidePanelOpen={guidePanelOpen}
        penOnly={state.penOnly}
        onOpenGuidePanel={handleGuideChip}
        onTogglePenOnly={handleTogglePenOnly}
        onPhotoImport={(file) => {
          void handlePhotoImport(file)
        }}
        onPrepareLaunch={handlePrepareLaunch}
        busy={state.busy}
        onBack={handleClose}
      />

      {guidePanelOpen ? (
        <GuideTemplateBar
          template={state.guideTemplate}
          opacity={state.guideOpacity}
          visible={state.showGuide}
          onTemplate={handleGuideTemplate}
          onOpacity={handleGuideOpacity}
          onToggleVisible={handleToggleGuideVisible}
          onClose={() => setGuidePanelOpen(false)}
        />
      ) : null}

      <div
        ref={stageRef}
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden px-4 max-md:px-3"
      >
        {state.photoMode === 'adjust' ? (
          <CutoutPanel
            threshold={state.cutoutThreshold}
            onThreshold={handleThreshold}
            onConfirm={handleConfirmCutout}
            onCancel={handleCancelCutout}
            recalcing={recalcing}
            brighten={brighten}
            onToggleBrighten={handleToggleBrighten}
            onFallbackDirectFly={handleFallbackDirectFly}
          />
        ) : null}

        {state.photoMode === 'adjust' && cutoutFailed ? (
          <div
            role="status"
            className="glass-pill absolute left-1/2 top-[150px] z-30 flex -translate-x-1/2 items-center gap-2 border border-[color:var(--danger-line)] bg-[color:var(--danger-bg)] px-3 py-1.5 text-[14px] font-medium text-[color:var(--danger-fg)] max-md:top-[184px]"
          >
            <span>去底失败，可以继续手画。</span>
            <button
              type="button"
              onClick={handleRetryCutout}
              className="inline-flex h-11 items-center rounded-full bg-white px-3 text-[14px] font-bold text-[color:var(--danger-fg)]"
            >
              重试
            </button>
          </div>
        ) : null}

        <div
          data-testid="studio-paper"
          style={{
            width: paper.width > 0 ? `${paper.width}px` : undefined,
            height: paper.height > 0 ? `${paper.height}px` : undefined,
            backgroundImage:
              'radial-gradient(var(--paper-dot) 1.25px, transparent 1.25px)',
            backgroundSize: '22px 22px',
            backgroundColor: 'var(--paper)',
          }}
          className="relative overflow-hidden rounded-[28px] border-4 border-white shadow-[var(--shadow-card)]"
        >
          <DrawingBoard
            ref={boardRef}
            state={state}
            onStateChange={patch}
            onCanvasReady={handleCanvasReady}
            onStrokeCommit={handleStrokeCommit}
            onHistoryChange={handleHistoryChange}
            onStampChange={handleStampChange}
            onPhotoEditChange={handlePhotoEditChange}
          />
        </div>

        {/* 去底修补工具条（底部浮出；预览期间画纸可涂抹，因此不再盖透明拦截层） */}
        {state.photoMode === 'adjust' ? (
          <PhotoBrushBar
            tool={photoTool}
            brushSize={photoBrush}
            onTool={handlePhotoTool}
            onBrushSize={handlePhotoBrushSize}
            undoDepth={photoUndoDepth}
            onUndo={handlePhotoUndo}
            recalcing={recalcing}
          />
        ) : null}

        {/* 贴纸选择条（贴纸工具、尚未开始盖章时） */}
        {state.photoMode === 'off' && state.tool === 'stamp' && stamp === null ? (
          <StickerPicker
            onPick={handlePickSticker}
            onClose={() => {
              boardRef.current?.cancelStamp()
              patch({ tool: 'pen' })
            }}
            recentId={null}
          />
        ) : null}

        {/* 贴纸调整浮条（已点选贴纸，Layer2 预览 + 拖动中） */}
        {state.photoMode === 'off' && stamp !== null ? (
          <StampPanel
            stickerId={stamp.stickerId}
            scale={stamp.scale}
            rotation={stamp.rotation}
            onScale={handleStampScale}
            onRotation={handleStampRotation}
            onConfirm={handleConfirmStamp}
            onCancel={handleCancelStamp}
          />
        ) : null}
      </div>

      {/* 去底调整期间隐藏绘画工具坞：腾出舞台高度给预览 + 修补工具（绘画本就被禁用） */}
      {state.photoMode === 'off' ? (
        <ToolDock
          state={state}
          onColor={handleColor}
          onSize={handleSize}
          onTool={handleTool}
          onBrush={handleBrush}
          onSticker={handleStickerTool}
          onUndo={handleUndo}
          onRedo={handleRedo}
          onClear={handleClear}
          canUndo={state.undoDepth > 0}
          canRedo={state.redoDepth > 0}
        />
      ) : null}

      <Modal
        open={confirmClear}
        onClose={() => setConfirmClear(false)}
        title="要清空整张画纸吗？"
        variant="dialog"
        closeOnScrim={false}
      >
        <p className="text-[16px] leading-6 text-[color:var(--ink-soft)]">
          清空后还能用「撤销」找回来哦。
        </p>
        <div className="mt-5 flex justify-end gap-3">
          <BigButton variant="secondary" size="md" onClick={() => setConfirmClear(false)}>
            再想想
          </BigButton>
          <BigButton variant="danger" size="md" onClick={handleConfirmClear}>
            清空
          </BigButton>
        </div>
      </Modal>
    </div>
  )
}

export default StudioOverlay
