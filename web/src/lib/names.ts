/**
 * 彩绘飞翔 · 飞机名字池与命名规则（T06）
 *
 * 归属说明：CONTRACT §B.5 把 names.ts 归给 T09，但 Wave A 的 App/校准流程需要它，
 * 故由 T06 先落地最终接口，T09 直接 import，**不要重写本文件**。
 * 纯函数、无依赖，可用 `node --test` 直接单测。
 */

/** 名字最大长度（按 Array.from 计「字符」，避免切坏 emoji）。 */
export const NAME_MAX_LENGTH = 16

/** 记忆窗口：随机取名时尽量避开最近这 3 个。 */
export const RECENT_NAME_WINDOW = 3

/** 10 个童趣名字（逐字对齐 CONTRACT §B.5 / MVP CUTE_NAMES，不得增删改字）。 */
export const NAME_CANDIDATES: readonly string[] = Object.freeze([
  '彩虹闪电号',
  '棉花糖号',
  '蓝天小勇士',
  '星星号',
  '火箭涂鸦号',
  '小鲸鱼飞艇',
  '阳光号',
  '云朵冲浪手',
  '极光号',
  '泡泡机',
])

/**
 * 从候选池随机取 1 个，尽量避开 `recent`（最近 3 个）；全被占用时允许重复。
 *
 * @param recent 最近使用过的名字（按时间正序，末尾为最新；只看最后 3 个）
 * @param rand   随机源（0 ≤ rand() < 1），可注入便于确定性单测
 */
export function pickRandomName(recent: readonly string[] = [], rand: () => number = Math.random): string {
  const recentSet = new Set(recent.slice(-RECENT_NAME_WINDOW))
  const pool = NAME_CANDIDATES.filter((name) => !recentSet.has(name))
  const candidates = pool.length > 0 ? pool : NAME_CANDIDATES
  const r = clamp01(rand())
  // 保证 r=1 时不越界（floor(1 * len) === len）
  const index = Math.min(candidates.length - 1, Math.floor(r * candidates.length))
  return candidates[index]
}

/** `pickRandomName` 的别名（任务书里叫 randomName；语义相同）。 */
export const randomName = pickRandomName

/**
 * trim + 折叠内部连续空白 + 截断到 16 个「字符」（按 Array.from 计，避免切坏 emoji）；
 * 空串返回 fallback（fallback 同样会被归一化与截断）。
 */
export function normalizePlaneName(raw: string, fallback: string): string {
  const cleaned = collapseWhitespace(typeof raw === 'string' ? raw : '')
  if (cleaned.length > 0) {
    return truncateChars(cleaned, NAME_MAX_LENGTH)
  }
  const fallbackName = truncateChars(collapseWhitespace(fallback), NAME_MAX_LENGTH)
  return fallbackName.length > 0 ? fallbackName : '彩绘号'
}

/** 校验：1..16 字符且不含控制字符（先 trim 再判长度）。 */
export function isValidPlaneName(raw: string): boolean {
  if (typeof raw !== 'string') {
    return false
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    return false
  }
  const trimmed = raw.trim()
  const length = Array.from(trimmed).length
  return length >= 1 && length <= NAME_MAX_LENGTH
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function truncateChars(value: string, max: number): string {
  const chars = Array.from(value)
  return chars.length <= max ? value : chars.slice(0, max).join('').trim()
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    return 0
  }
  return value >= 1 ? 1 : value
}
