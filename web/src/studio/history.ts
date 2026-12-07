/**
 * web/src/studio/history.ts —— 混合快照撤销 / 重做栈（v2 · 文档 §2.6）
 *
 * 与 v1 的「矢量笔画栈」不同：v2 的 Layer1 是位图（笔迹 + 油漆桶填色 + 后续贴纸），
 * 所以撤销改为**混合快照栈**：每次「抬笔 / 填色 / 清空 / 导入纸画」后把 Layer1 快照压栈，
 * 并清空 redo 栈；undo = 回退到上一个快照，redo = 再前进一个（标准编辑器语义）。
 *
 * 语义（照文档 §2.6）：
 * - `stack[0]` = 文档初始状态，`stack[last]` = 当前状态；撤销深度 = `stack.length - 1`；
 * - 上限 `UNDO_LIMIT = 20` 步：超出时丢弃最旧快照并 `release()`（ImageBitmap.close），
 *   避免 iPad 内存随画作变复杂而暴涨；
 * - 撤销后压入新快照：redo 链上的全部快照 `release()`；
 * - 纯逻辑模块：只管理节点生命周期，不碰 canvas / DOM（快照本体见 snapshot.ts），
 *   因此可以直接单测。
 */
import type { BrushKind, BrushSize, DraftStroke } from '../types'

/** 撤销 / 重做步数上限（AC-06：撤销栈 ≥20）。 */
export const UNDO_LIMIT = 20

/**
 * 画板内部笔画记录 = `DraftStroke`（types.ts 权威结构）+ v2 运行时字段：
 * - `brushKind`：草稿结构不含笔刷种类，恢复草稿时统一按蜡笔重绘；
 * - `simulatePressure`：手指/触控笔迹（恢复时压力由点间距模拟）。
 */
export interface StrokeRecord {
  id: string
  /** #RRGGBB */
  color: string
  size: BrushSize
  /** 扁平 [x, y, pressure, ...]，CSS px */
  points: number[]
  createdAt: string
  /** v2：笔刷种类 */
  brushKind: BrushKind
  /** true = 手指/触控（压力模拟） */
  simulatePressure: boolean
}

/** 撤销 / 重做深度（两者都 ≤ UNDO_LIMIT）。 */
export interface HistoryDepth {
  undo: number
  redo: number
}

/** 栈节点：payload 是业务数据，release 由调用方提供（释放位图等）。 */
export interface SnapshotNode<TPayload> {
  payload: TPayload
  release(): void
}

export interface SnapshotHistory<TPayload> {
  /** 清空历史并以当前状态作为新的初始快照（切档案 / 恢复草稿用）。 */
  reset(node: SnapshotNode<TPayload>): void
  /** 提交新快照：清空 redo，超出上限时丢弃最旧快照。 */
  push(node: SnapshotNode<TPayload>): HistoryDepth
  /** 撤销一步；返回新的当前快照（无可撤销时返回 null）。 */
  undo(): SnapshotNode<TPayload> | null
  /** 重做一步；返回新的当前快照（无可重做时返回 null）。 */
  redo(): SnapshotNode<TPayload> | null
  /** 当前快照（画板用来导出 / 落草稿）。 */
  current(): SnapshotNode<TPayload> | null
  depth(): HistoryDepth
  /** 组件卸载：释放全部快照。 */
  dispose(): void
}

export function createHistory<TPayload>(limit: number = UNDO_LIMIT): SnapshotHistory<TPayload> {
  const safeLimit = Math.max(1, Math.trunc(limit))
  const undoStack: SnapshotNode<TPayload>[] = []
  const redoStack: SnapshotNode<TPayload>[] = []

  const depth = (): HistoryDepth => ({
    undo: Math.max(0, undoStack.length - 1),
    redo: redoStack.length,
  })

  const releaseAll = (nodes: SnapshotNode<TPayload>[]): void => {
    for (const node of nodes) node.release()
    nodes.length = 0
  }

  return {
    reset(node) {
      releaseAll(undoStack)
      releaseAll(redoStack)
      undoStack.push(node)
    },
    push(node) {
      undoStack.push(node)
      // 新分支：redo 链作废并立即释放
      releaseAll(redoStack)
      // 初始态 + limit 步可撤销 = 最多 limit+1 个节点
      while (undoStack.length > safeLimit + 1) {
        const oldest = undoStack.shift()
        oldest?.release()
      }
      return depth()
    },
    undo() {
      if (undoStack.length <= 1) return null
      const current = undoStack.pop()
      if (!current) return null
      redoStack.push(current)
      return undoStack[undoStack.length - 1] ?? null
    },
    redo() {
      const next = redoStack.pop()
      if (!next) return null
      undoStack.push(next)
      return next
    },
    current() {
      return undoStack[undoStack.length - 1] ?? null
    },
    depth,
    dispose() {
      releaseAll(undoStack)
      releaseAll(redoStack)
    },
  }
}

/* ========================================================================== */
/* 草稿（DraftStroke[]）互转：草稿结构不动，只丢 / 补运行时字段               */
/* ========================================================================== */

/** 压力是否全部为 0.5（旧实现用 0.5 标记「触控模拟压力」）。 */
function wasSimulatedPressure(stroke: DraftStroke): boolean {
  for (let i = 2; i < stroke.points.length; i += 3) {
    if (stroke.points[i] !== 0.5) return false
  }
  return true
}

/** 草稿 `DraftStroke[]` → 内部记录（草稿没有笔刷种类，统一按蜡笔恢复）。 */
export function fromDraftStrokes(strokes: readonly DraftStroke[]): StrokeRecord[] {
  return strokes.map((stroke) => ({
    id: stroke.id,
    color: stroke.color,
    size: stroke.size,
    points: [...stroke.points],
    createdAt: stroke.createdAt,
    brushKind: 'crayon',
    simulatePressure: wasSimulatedPressure(stroke),
  }))
}

/** 内部记录 → 可落草稿的 `DraftStroke[]`（去掉运行时字段，db 结构不变）。 */
export function toDraftStrokes(strokes: readonly StrokeRecord[]): DraftStroke[] {
  return strokes.map(({ id, color, size, points, createdAt }) => ({
    id,
    color,
    size,
    points,
    createdAt,
  }))
}
