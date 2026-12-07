/**
 * web/src/studio/snapshot.ts —— 图层快照（ImageBitmap 优先，降级 canvas）
 *
 * 撤销栈每一步都保存一层 Layer1 的位图快照。内存策略（iPad 上 20 步不能爆内存）：
 * - 快照按**逻辑像素**（CSS px）保存：iPad Pro 纸面约 1120×840 ⇒ 单张 ≈ 3.8MB，20 步 ≈ 75MB；
 *   若按设备像素（DPR 2）保存会变成 ~300MB，Safari 容易整页白屏 / 被系统回收。
 * - 优先 `createImageBitmap`（浏览器可放在 GPU 纹理，比 canvas backing store 省内存）；
 *   转码是异步的，因此先同步用临时 canvas 兜底，完成后再无感替换。
 * - 超出上限 / 清栈 / 组件卸载时必须调 `release()`：ImageBitmap 要 `close()` 主动归还，
 *   等 GC 的话 iPad 内存峰值会翻倍。
 * - 恢复时按目标图层像素尺寸 `drawImage` 缩放：resize / 横竖屏切换后快照依然能还原
 *   （与旧实现「按比例缩放笔画坐标再重绘」的语义一致）。
 */

export interface SnapshotImage {
  /** 快照像素宽（逻辑像素）。 */
  readonly width: number
  /** 快照像素高（逻辑像素）。 */
  readonly height: number
  /** 当前底层形态：`bitmap` = createImageBitmap 已完成；`canvas` = 降级临时画布。 */
  readonly kind: 'bitmap' | 'canvas'
  /** 把快照缩放到目标尺寸绘制（目标 ctx 为设备像素坐标系时传画布像素宽高）。 */
  paint(context: CanvasRenderingContext2D, width: number, height: number): void
  /** 释放内存（幂等；ImageBitmap 必须 close）。 */
  release(): void
}

/**
 * 从图层 canvas 抓一张逻辑像素快照。
 *
 * @param layer  源图层（设备像素）
 * @param width  快照宽（逻辑像素）
 * @param height 快照高（逻辑像素）
 */
export function captureSnapshotImage(
  layer: HTMLCanvasElement,
  width: number,
  height: number,
): SnapshotImage {
  const snapshotWidth = Math.max(1, Math.round(width))
  const snapshotHeight = Math.max(1, Math.round(height))
  const buffer = document.createElement('canvas')
  buffer.width = snapshotWidth
  buffer.height = snapshotHeight
  const context = buffer.getContext('2d')
  if (context) {
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'
    context.drawImage(layer, 0, 0, layer.width, layer.height, 0, 0, snapshotWidth, snapshotHeight)
  }

  let source: CanvasImageSource = buffer
  let form: 'bitmap' | 'canvas' = 'canvas'
  let bitmap: ImageBitmap | null = null
  let released = false

  // ImageBitmap 优先：异步转码，失败则保留 canvas 兜底（浏览器/环境不支持时同样兜底）
  if (typeof createImageBitmap === 'function') {
    void createImageBitmap(buffer)
      .then((created) => {
        if (released) {
          // 快照已被释放：刚转码出来的 bitmap 必须立刻关闭，否则泄漏
          created.close()
          return
        }
        bitmap = created
        source = created
        form = 'bitmap'
      })
      .catch(() => {
        // 转码失败：继续用 canvas 快照，不影响撤销
      })
  }

  return {
    width: snapshotWidth,
    height: snapshotHeight,
    get kind(): 'bitmap' | 'canvas' {
      return form
    },
    paint(target: CanvasRenderingContext2D, targetWidth: number, targetHeight: number): void {
      if (released) return
      target.drawImage(source, 0, 0, snapshotWidth, snapshotHeight, 0, 0, targetWidth, targetHeight)
    },
    release(): void {
      if (released) return
      released = true
      if (bitmap) {
        bitmap.close()
        bitmap = null
      }
    },
  }
}
