/**
 * engine/collectibles.ts —— 星星 / 彩虹圈收集物（T07；CONTRACT §B.12 逐字签名）
 *
 * 规则（FR-40 / BR-06）：
 * - 星星（star）命中 +1 分，彩虹圈（ring）命中 +3 分；
 * - 同一次碰撞只计一次 → 命中即进入 1.5s 冷却（respawnAt = now + 1500），期间不可见、不可撞；
 * - 冷却结束后在随机位置重生（不删对象，池内复用）；
 * - 只在驾驶模式绘制 / 判定（巡航不出现收集物）。
 *
 * 实现纪律：对象池固定 count（缺省 7 = 3 星 + 4 环），运行期零分配。
 */

/** 收集物种类（逐字对齐契约）。 */
export type CollectibleKind = 'star' | 'ring'

/** 单个收集物（字段逐字对齐契约）。 */
export interface Collectible {
  id: string
  kind: CollectibleKind
  x: number
  y: number
  radius: number
  /** 浮动相位（0..2π） */
  phase: number
  /** 重生时间戳（ms，与 nowMs 同源）；0 = 当前可用 */
  respawnAt: number
}

export interface CollectibleFieldOptions {
  width: number
  height: number
  /** 缺省 7（3 星 + 4 环，契约允许可调） */
  count?: number
}

/** 命中后冷却 1.5s（FR-40 / BR-06）。 */
export const COLLECTIBLE_RESPAWN_MS = 1500
/** 星星半径（MVP）。 */
const STAR_RADIUS = 22
/** 彩虹圈半径（MVP）。 */
const RING_RADIUS = 34

/** 星形路径（5 角；MVP 同款比例）。 */
function traceStar(ctx: CanvasRenderingContext2D, radius: number): void {
  ctx.beginPath()
  for (let i = 0; i < 5; i += 1) {
    const angle = (i * 4 * Math.PI) / 5 - Math.PI / 2
    const px = Math.cos(angle) * radius
    const py = Math.sin(angle) * radius
    if (i === 0) {
      ctx.moveTo(px, py)
    } else {
      ctx.lineTo(px, py)
    }
  }
  ctx.closePath()
}

export class CollectibleField {
  private width: number
  private height: number
  private readonly items: Collectible[] = []

  constructor(opts: CollectibleFieldOptions) {
    this.width = Math.max(1, opts.width)
    this.height = Math.max(1, opts.height)
    const requested = opts.count ?? 7
    const count = Math.max(1, Math.min(24, Math.floor(requested)))
    for (let i = 0; i < count; i += 1) {
      // 3 星 + 4 环（i < 3 为星，其余为环；count 可调时按 3/7 比例近似）
      const kind: CollectibleKind = i % 7 < 3 ? 'star' : 'ring'
      this.items.push({
        id: `c-${i}-${kind}`,
        kind,
        x: 0,
        y: 0,
        radius: kind === 'ring' ? RING_RADIUS : STAR_RADIUS,
        phase: Math.random() * Math.PI * 2,
        respawnAt: 0,
      })
    }
    this.relocateAll()
  }

  /** 视口变化：钳制已有位置并重新落点（避免越界）。 */
  resize(width: number, height: number): void {
    this.width = Math.max(1, width)
    this.height = Math.max(1, height)
    for (const item of this.items) {
      item.x = this.clampX(item.x)
      item.y = this.clampY(item.y)
    }
  }

  /** 推进重生（nowMs 与 rAF 时间戳同源）。 */
  update(nowMs: number): void {
    for (const item of this.items) {
      if (item.respawnAt > 0 && nowMs >= item.respawnAt) {
        item.respawnAt = 0
        item.x = this.randomX()
        item.y = this.randomY()
        item.phase = Math.random() * Math.PI * 2
        item.radius = item.kind === 'ring' ? RING_RADIUS : STAR_RADIUS
      }
    }
  }

  /** 绘制（只在驾驶模式由引擎调用）：浮动 + 星星自转 + 彩虹圈三色环。 */
  draw(ctx: CanvasRenderingContext2D, nowMs: number): void {
    const t = nowMs / 1000
    for (const item of this.items) {
      if (item.respawnAt > nowMs) {
        continue
      }
      const bob = Math.sin(t * 3 + item.phase) * 7
      const x = item.x
      const y = item.y + bob
      ctx.save()
      ctx.translate(x, y)
      if (item.kind === 'ring') {
        ctx.lineWidth = 7
        ctx.strokeStyle = '#fb7185'
        ctx.beginPath()
        ctx.arc(0, 0, item.radius, 0, Math.PI * 2)
        ctx.stroke()
        ctx.lineWidth = 4
        ctx.strokeStyle = '#fde047'
        ctx.beginPath()
        ctx.arc(0, 0, item.radius - 6, 0, Math.PI * 2)
        ctx.stroke()
        ctx.strokeStyle = '#38bdf8'
        ctx.beginPath()
        ctx.arc(0, 0, item.radius - 11, 0, Math.PI * 2)
        ctx.stroke()
      } else {
        ctx.rotate(Math.sin(t * 2 + item.phase) * 0.25)
        ctx.fillStyle = '#fde047'
        ctx.strokeStyle = '#f59e0b'
        ctx.lineWidth = 3
        traceStar(ctx, item.radius)
        ctx.fill()
        ctx.stroke()
      }
      ctx.restore()
    }
  }

  /**
   * 命中判定：返回被撞物与分值（star=1 / ring=3），命中后安排 1.5s 后重生。
   * 命中即写 respawnAt，因此同一次接触只会命中一次（BR-06）。
   */
  hitTest(
    x: number,
    y: number,
    planeRadius: number,
    nowMs: number,
  ): { kind: CollectibleKind; points: 1 | 3 } | null {
    for (const item of this.items) {
      if (item.respawnAt > nowMs) {
        continue
      }
      const dx = x - item.x
      const dy = y - (item.y + Math.sin(nowMs / 1000 * 3 + item.phase) * 7)
      if (Math.hypot(dx, dy) < item.radius + planeRadius) {
        item.respawnAt = nowMs + COLLECTIBLE_RESPAWN_MS
        return { kind: item.kind, points: item.kind === 'ring' ? 3 : 1 }
      }
    }
    return null
  }

  /** 全部重置（切档案 / destroy）：立刻重新落点、清冷却。 */
  reset(): void {
    for (const item of this.items) {
      item.respawnAt = 0
      item.x = this.randomX()
      item.y = this.randomY()
      item.phase = Math.random() * Math.PI * 2
    }
  }

  /** 当前可用收集物数量（测试/调试用）。 */
  get availableCount(): number {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    let count = 0
    for (const item of this.items) {
      if (item.respawnAt <= now) {
        count += 1
      }
    }
    return count
  }

  // --------------------------------------------------------------------------
  // 内部：落点
  // --------------------------------------------------------------------------
  private relocateAll(): void {
    for (const item of this.items) {
      item.x = this.randomX()
      item.y = this.randomY()
      item.respawnAt = 0
    }
  }

  private randomX(): number {
    // 留出 90px 边距，避免贴着边缘生成（MVP 同款）
    return 90 + Math.random() * Math.max(200, this.width - 180)
  }

  private randomY(): number {
    return 110 + Math.random() * Math.max(180, this.height - 260)
  }

  private clampX(value: number): number {
    return Math.min(Math.max(90, value), Math.max(90, this.width - 90))
  }

  private clampY(value: number): number {
    return Math.min(Math.max(110, value), Math.max(110, this.height - 150))
  }
}
