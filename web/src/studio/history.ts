/**
 * web/src/studio/history.ts —— 矢量笔画撤销栈（T08 · CONTRACT §A.1）
 *
 * 设计（IMPL-ADDENDUM / TASK）：**矢量笔画栈**，不是 ImageData/Canvas 快照（内存炸弹）。
 * - 文档 = `StrokeRecord[]`；撤销 = 弹掉最后一笔 + 整幅重绘（见 DrawingBoard）。
 * - 撤销步数上限 `UNDO_LIMIT = 20`：更早的笔画被「烘焙」（floor 前移），仍渲染但不可撤回，
 *   这样既有 20 步撤销保证（AC-06），又不会为了快照把内存撑爆。
 * - 纯逻辑、无 DOM 依赖，可直接单测（tests/web/studio.test.ts）。
 */
import type { DraftStroke, StudioTool } from '../types'

/** 撤销步数上限（AC-06：撤销栈 ≥20）。 */
export const UNDO_LIMIT = 20

/**
 * 画板内部笔画记录 = `DraftStroke`（types.ts 权威结构）+ 两个运行时字段：
 * - `tool`：橡皮必须与画笔区分（`DraftStroke` 契约未含 tool，内部扩展，落草稿时多余字段可忽略）；
 * - `simulatePressure`：`pointerType !== 'pen'` 时 perfect-freehand 用速度模拟压力（FR-13）。
 */
export interface StrokeRecord extends DraftStroke {
  tool: StudioTool
  simulatePressure: boolean
}

export interface StrokeHistory {
  /** 入栈一笔，返回当前可撤销深度（0..limit）。 */
  push(stroke: StrokeRecord): number
  /** 撤销最后一笔；无可撤销时返回 null。 */
  undo(): StrokeRecord | null
  /** 清空文档与撤销栈。 */
  clear(): void
  /** 当前可撤销步数（0..limit）。 */
  depth(): number
  canUndo(): boolean
  /** 全部笔画（只读视图；渲染用，包含已烘焙的旧笔画）。 */
  strokes(): readonly StrokeRecord[]
  /** 整批替换（草稿恢复用）。 */
  replace(strokes: readonly StrokeRecord[]): void
}

export function createHistory(limit: number = UNDO_LIMIT): StrokeHistory {
  const safeLimit = Math.max(1, Math.trunc(limit))
  const all: StrokeRecord[] = []
  /** 已烘焙笔画数：`all[0..floor)` 不可撤销（超过上限后最旧的笔画被固化）。 */
  let floor = 0

  const depth = (): number => all.length - floor

  return {
    push(stroke) {
      all.push(stroke)
      if (depth() > safeLimit) floor = all.length - safeLimit
      return depth()
    },
    undo() {
      if (depth() <= 0) return null
      const removed = all.pop()
      if (all.length < floor) floor = all.length
      return removed ?? null
    },
    clear() {
      all.length = 0
      floor = 0
    },
    depth,
    canUndo: () => depth() > 0,
    strokes: () => all,
    replace(next) {
      all.length = 0
      for (const stroke of next) all.push(stroke)
      floor = Math.max(0, all.length - safeLimit)
    },
  }
}

/** 判断一笔是否来自「手指/触控」（压力恒为 0.5 ⇒ 原实现用速度模拟压力）。 */
function wasSimulatedPressure(stroke: DraftStroke): boolean {
  for (let i = 2; i < stroke.points.length; i += 3) {
    if (stroke.points[i] !== 0.5) return false
  }
  return true
}

/** 从 types.ts 的 `DraftStroke[]`（草稿恢复）构造内部记录；缺失 tool 时按画笔处理。 */
export function fromDraftStrokes(strokes: readonly DraftStroke[]): StrokeRecord[] {
  return strokes.map((stroke) => ({
    ...stroke,
    tool: 'pen',
    simulatePressure: wasSimulatedPressure(stroke),
  }))
}

/** 去掉内部字段，得到可落草稿的 `DraftStroke[]`。 */
export function toDraftStrokes(strokes: readonly StrokeRecord[]): DraftStroke[] {
  return strokes.map(({ id, color, size, points, createdAt }) => ({
    id,
    color,
    size,
    points,
    createdAt,
  }))
}
