/**
 * engine/particles.ts —— 粒子池（T07；CONTRACT §B.12 逐字签名）
 *
 * 用途：
 * - 飞机尾迹拉烟（spawnTrail）：每帧 1 颗，短寿命 0.65s，缓慢漂散；
 * - 筋斗 / 收集物 / 发射的爆发粒子（spawnBurst）：环形扩散 + 5 色童趣调色板。
 *
 * 实现纪律（SPEC §性能与容量预算）：
 * - **对象池**：构造时一次性分配 max 个槽位，运行期零对象分配（避免 60fps 下的 GC 抖动）；
 * - max 缺省 240（契约），硬上限 300（派工上限），非法值钳制；
 * - 池满时按游标复用最旧槽位（尾迹不断流，不做 O(n) 找最旧）；
 * - 降载三级：0 正常 / 1 只保留尾迹（禁爆发、减尾迹密度）/ 2 完全关闭（FR-08 第一步：关粒子）。
 */

/** 单个粒子（字段逐字对齐 CONTRACT §B.12，不可增删）。 */
export interface Particle {
  x: number
  y: number
  vx: number
  vy: number
  r: number
  life: number
  maxLife: number
  color: string
}

export interface ParticleSystemOptions {
  /** 池容量上限，缺省 240（契约），硬上限 300 */
  max?: number
}

/** 池内槽位：契约字段 + 内部占用标记（不对外暴露）。 */
interface PoolSlot extends Particle {
  on: boolean
}

/** 爆发粒子的 5 色童趣调色板（MVP emitBurst 逐字）。 */
const BURST_PALETTE: readonly string[] = ['#fde047', '#ffffff', '#38bdf8', '#fb7185']

/** 池容量硬上限（派工要求 300）。 */
const HARD_MAX = 300
/** 契约缺省容量。 */
const DEFAULT_MAX = 240

function randomBetween(min: number, max: number): number {
  return min + Math.random() * (max - min)
}

export class ParticleSystem {
  private readonly capacity: number
  private readonly slots: PoolSlot[]
  /** 复用游标（池满时从最早的位置覆写） */
  private cursor = 0
  private alive = 0
  private quality: 0 | 1 | 2 = 0

  constructor(opts?: ParticleSystemOptions) {
    const requested = opts?.max ?? DEFAULT_MAX
    const max = Number.isFinite(requested) ? Math.floor(requested) : DEFAULT_MAX
    this.capacity = Math.min(HARD_MAX, Math.max(1, max))
    this.slots = []
    for (let i = 0; i < this.capacity; i += 1) {
      this.slots.push({ x: 0, y: 0, vx: 0, vy: 0, r: 0, life: 0, maxLife: 1, color: '#ffffff', on: false })
    }
  }

  /** 池容量（只读，便于测试/性能断言）。 */
  get maxSize(): number {
    return this.capacity
  }

  /** 存活粒子数（契约 `get activeCount`）。 */
  get activeCount(): number {
    return this.alive
  }

  /** 当前降载级别（只读）。 */
  get qualityLevel(): 0 | 1 | 2 {
    return this.quality
  }

  /**
   * 拉烟：单颗尾迹粒子（慢速漂散，0.65s 生命）。
   * r 缺省 5~11 随机（MVP 拉烟半径区间）。
   */
  spawnTrail(x: number, y: number, color: string, r?: number): void {
    if (this.quality >= 2) {
      return
    }
    // 降载 1：尾迹密度减半（每帧只保留一半，视觉上仍然连续）
    if (this.quality === 1 && Math.random() < 0.5) {
      return
    }
    const slot = this.claim()
    slot.x = x
    slot.y = y
    slot.vx = randomBetween(-15, 15)
    slot.vy = randomBetween(-15, 15)
    slot.r = r ?? randomBetween(5, 11)
    slot.maxLife = 0.65
    slot.life = 0.65
    slot.color = color
    slot.on = true
  }

  /**
   * 爆发：以 (x,y) 为中心的环形彩烟（筋斗 / 收集物 / 发射入场）。
   * count 缺省调用方决定；本方法不设内部上限，池容量自然封顶。
   */
  spawnBurst(x: number, y: number, color: string, count: number): void {
    if (this.quality >= 1) {
      return
    }
    const total = Math.max(0, Math.min(120, Math.floor(count)))
    for (let i = 0; i < total; i += 1) {
      const angle = (Math.PI * 2 * i) / total + Math.random() * 0.4
      const speed = randomBetween(45, 185)
      const slot = this.claim()
      slot.x = x
      slot.y = y
      slot.vx = Math.cos(angle) * speed
      slot.vy = Math.sin(angle) * speed
      slot.r = randomBetween(4, 10)
      slot.maxLife = randomBetween(0.7, 1.15)
      slot.life = slot.maxLife
      slot.color = i === 0 ? color : i % 5 === 0 ? color : BURST_PALETTE[(i - 1) % BURST_PALETTE.length]
      slot.on = true
    }
  }

  /** 推进：位移 + 生命衰减 + 回收（dt 由引擎钳制，这里再兜一层）。 */
  update(dt: number): void {
    const step = Math.min(Math.max(dt, 0), 0.05)
    if (step <= 0) {
      return
    }
    for (const slot of this.slots) {
      if (!slot.on) {
        continue
      }
      slot.x += slot.vx * step
      slot.y += slot.vy * step
      slot.life -= step
      if (slot.life <= 0) {
        slot.on = false
        this.alive -= 1
      }
    }
  }

  /** 绘制：单次遍历；alpha 与半径按剩余生命线性收缩（MVP 同款）。 */
  draw(ctx: CanvasRenderingContext2D): void {
    if (this.quality >= 2 || this.alive === 0) {
      return
    }
    ctx.save()
    for (const slot of this.slots) {
      if (!slot.on) {
        continue
      }
      const ratio = slot.maxLife > 0 ? Math.max(0, slot.life / slot.maxLife) : 0
      if (ratio <= 0) {
        continue
      }
      ctx.globalAlpha = ratio
      ctx.fillStyle = slot.color
      ctx.beginPath()
      ctx.arc(slot.x, slot.y, slot.r * ratio, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.restore()
  }

  /** 清池（destroy / 切主题等场景）。 */
  clear(): void {
    for (const slot of this.slots) {
      slot.on = false
    }
    this.alive = 0
    this.cursor = 0
  }

  /**
   * 降载：0 正常；1 只保留尾迹（禁爆发 + 尾迹减半）；2 完全关闭（清池且不再产生）。
   * 升级回 0（如降载恢复）也允许。
   */
  setQuality(level: 0 | 1 | 2): void {
    this.quality = level
    if (level >= 2) {
      this.clear()
    }
  }

  /** 取一个可用槽位：优先空位，池满则覆写游标处（保持流量、不分配）。 */
  private claim(): PoolSlot {
    const capacity = this.capacity
    for (let i = 0; i < capacity; i += 1) {
      const index = (this.cursor + i) % capacity
      const slot = this.slots[index]
      if (slot !== undefined && !slot.on) {
        this.cursor = (index + 1) % capacity
        this.alive += 1
        return slot
      }
    }
    // 池满：覆写游标（旧粒子被顶掉，alive 不变）
    const slot = this.slots[this.cursor]
    this.cursor = (this.cursor + 1) % capacity
    // 理论上 cursor 一定在范围内；兜底返回第一个槽，避免 undefined
    return slot ?? this.slots[0]
  }
}
