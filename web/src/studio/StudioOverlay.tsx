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
import type { DraftStroke, StudioState } from '../types'
import {
  CUTOUT_THRESHOLD_DEFAULT,
  PHOTO_CUTOUT_MAX_EDGE,
  PHOTO_PREVIEW_MAX_EDGE,
  SPRITE_MAX_EDGE,
  buildSprite,
  cutoutCanvas,
  downscaleToMax,
  loadImageFile,
} from '../lib/image'
import { DrawingBoard } from './DrawingBoard'
import type { DrawingBoardHandle } from './DrawingBoard'
import { StudioTopBar } from './StudioTopBar'
import { ToolDock } from './ToolDock'
import { CutoutPanel } from './CutoutPanel'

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
    penOnly: false,
    showGuide: false,
    undoDepth: 0,
    photoMode: 'off',
    cutoutThreshold: CUTOUT_THRESHOLD_DEFAULT,
    busy: false,
  }))
  const [confirmClear, setConfirmClear] = useState(false)
  const [cutoutFailed, setCutoutFailed] = useState(false)
  const [recalcing, setRecalcing] = useState(false)

  const boardRef = useRef<DrawingBoardHandle | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const photoFullRef = useRef<HTMLCanvasElement | null>(null)
  const photoPreviewRef = useRef<HTMLCanvasElement | null>(null)
  const photoUsedRef = useRef(false)
  const recalcTimerRef = useRef<number | null>(null)
  const saveTimerRef = useRef<number | null>(null)
  const canvasReadyRef = useRef(false)
  const prevProfileRef = useRef(profileId)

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

  // 切换档案 = 换一张草稿纸（草稿恢复交给 T10）
  useEffect(() => {
    if (prevProfileRef.current === profileId) return
    prevProfileRef.current = profileId
    boardRef.current?.clear()
    photoFullRef.current = null
    photoPreviewRef.current = null
    photoUsedRef.current = false
    setCutoutFailed(false)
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
    (depth: number) => {
      patch({ undoDepth: depth })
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

  const handleToggleGuide = (): void => {
    const next = !state.showGuide
    patch({ showGuide: next })
    pushToast(next ? '临摹线已打开，照着虚线画一架吧！' : '临摹线已关闭', 'info')
  }

  const handleTogglePenOnly = (): void => {
    const next = !state.penOnly
    patch({ penOnly: next })
    pushToast(
      next ? '已开启：仅 Apple Pencil 可绘制' : '已关闭仅笔模式，手指也可以画',
      'info',
    )
  }

  const handleColor = useCallback(
    (color: string) => {
      patch({ color, tool: 'pen' })
    },
    [patch],
  )

  const handleSize = useCallback(
    (size: 6 | 14 | 26) => {
      patch({ brushSize: size })
    },
    [patch],
  )

  const handleTool = useCallback(
    (tool: StudioState['tool']) => {
      patch({ tool })
    },
    [patch],
  )

  const handleUndo = useCallback(() => {
    boardRef.current?.undo()
  }, [])

  const handleClear = useCallback(() => {
    setConfirmClear(true)
  }, [])

  const handleConfirmClear = useCallback(() => {
    boardRef.current?.clear()
    setConfirmClear(false)
    patch({ undoDepth: 0 })
    pushToast('画纸已经清空，重新画一架吧', 'info')
  }, [patch])

  /* ---------------------------- 白纸去底 ---------------------------- */

  /** 在预览分辨率上重算去底并回填画板预览；返回是否触发 fallback。 */
  const recomputePreview = useCallback((threshold: number): boolean => {
    const preview = photoPreviewRef.current
    if (!preview) return true
    const result = cutoutCanvas(preview, threshold)
    boardRef.current?.setPhotoPreview(result.canvas)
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

  const handlePhotoImport = useCallback(
    async (file: File) => {
      if (state.busy) return
      patch({ busy: true })
      try {
        const full = await loadImageFile(file, { maxEdge: PHOTO_CUTOUT_MAX_EDGE })
        const preview = downscaleToMax(full, PHOTO_PREVIEW_MAX_EDGE)
        photoFullRef.current = full
        photoPreviewRef.current = preview
        photoUsedRef.current = true
        const failed = recomputePreview(state.cutoutThreshold)
        setCutoutFailed(failed)
        setRecalcing(false)
        patch({ photoMode: 'adjust', busy: false })
        pushToast(
          failed
            ? '没找到白纸背景，可以继续手画，也可以换一张照片'
            : '已自动去除白纸背景，可用滑块微调！',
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
    photoFullRef.current = null
    photoPreviewRef.current = null
    photoUsedRef.current = false
    setCutoutFailed(false)
    setRecalcing(false)
    boardRef.current?.setPhotoPreview(null)
    patch({ photoMode: 'off' })
  }, [patch])

  const handleConfirmCutout = useCallback(() => {
    const full = photoFullRef.current
    if (!full) {
      handleCancelCutout()
      return
    }
    patch({ busy: true })
    // 在「完成」时用高清源图重算一次（预览 1024 → 最终 ≤1400 更细腻）
    const result = cutoutCanvas(full, state.cutoutThreshold)
    setCutoutFailed(result.fallback)
    boardRef.current?.applyPhoto(result.canvas)
    photoFullRef.current = null
    photoPreviewRef.current = null
    if (recalcTimerRef.current !== null) {
      window.clearTimeout(recalcTimerRef.current)
      recalcTimerRef.current = null
    }
    setRecalcing(false)
    patch({ photoMode: 'off', busy: false })
    pushToast(result.fallback ? '没有抠掉背景，可以直接继续画哦' : '去底完成，可以继续补画啦！', result.fallback ? 'warn' : 'success')
  }, [handleCancelCutout, patch, state.cutoutThreshold])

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

  /* ---------------------------- 准备起飞 ---------------------------- */

  const handlePrepareLaunch = useCallback(async () => {
    if (state.busy) return
    if (state.photoMode === 'adjust') {
      pushToast('先点「完成去底」再起飞哦', 'info')
      return
    }
    const board = boardRef.current
    const canvas = board?.getCanvas() ?? null
    if (!board || !canvas || !board.hasInk()) {
      pushToast('先画几笔，或者拍张照片吧', 'info')
      return
    }
    patch({ busy: true })
    try {
      const sprite = await buildSprite(canvas, { maxEdge: SPRITE_MAX_EDGE })
      onRequestLaunch({
        canvas: sprite.canvas,
        spriteBlob: sprite.blob,
        source: photoUsedRef.current ? 'photo' : 'draw',
      })
    } catch (error) {
      const code = error instanceof Error ? error.message : ''
      if (code === 'EMPTY_CANVAS') pushToast('画布还是空的，先画几笔吧', 'info')
      else if (code === 'SPRITE_TOO_LARGE') pushToast('图片太复杂，再画简单一点试试', 'error')
      else pushToast('导出失败，再试一次吧', 'error')
    } finally {
      patch({ busy: false })
    }
  }, [onRequestLaunch, patch, state.busy, state.photoMode])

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
        penOnly={state.penOnly}
        onToggleGuide={handleToggleGuide}
        onTogglePenOnly={handleTogglePenOnly}
        onPhotoImport={(file) => {
          void handlePhotoImport(file)
        }}
        onPrepareLaunch={() => {
          void handlePrepareLaunch()
        }}
        busy={state.busy}
        onBack={handleClose}
      />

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
          />
        ) : null}

        {state.photoMode === 'adjust' && cutoutFailed ? (
          <div
            role="status"
            className="glass-pill absolute left-1/2 top-[92px] z-30 flex -translate-x-1/2 items-center gap-2 border border-[color:var(--danger-line)] bg-[color:var(--danger-bg)] px-3 py-1.5 text-[14px] font-medium text-[color:var(--danger-fg)] max-md:top-[152px]"
          >
            <span>去底失败，可以继续手画。</span>
            <button
              type="button"
              onClick={handleRetryCutout}
              className="inline-flex h-8 items-center rounded-full bg-white px-3 text-[14px] font-bold text-[color:var(--danger-fg)]"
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
          />
          {state.photoMode === 'adjust' ? (
            // 去底预览期间禁止绘画：整张纸盖一层透明拦截层（预览图不可写）
            <div aria-hidden="true" className="absolute inset-0 z-20 touch-none" />
          ) : null}
        </div>
      </div>

      <ToolDock
        state={state}
        onColor={handleColor}
        onSize={handleSize}
        onTool={handleTool}
        onUndo={handleUndo}
        onClear={handleClear}
        canUndo={state.undoDepth > 0}
      />

      <Modal
        open={confirmClear}
        onClose={() => setConfirmClear(false)}
        title="要清空整张画纸吗？"
        variant="dialog"
        closeOnScrim={false}
      >
        <p className="text-[16px] leading-6 text-[color:var(--ink-soft)]">清空后不能撤销哦。</p>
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
