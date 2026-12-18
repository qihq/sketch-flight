/**
 * lib/pull.ts —— 服务端 → 本地（下行同步）v2.2
 *
 * 背景：此前只有 outbox 上行（本机 → 服务器），没有任何「把服务器上的飞机拉回本地」的路径。
 * 于是两台设备（iPad / 电脑）各自只看到自己 IndexedDB 里的机库；服务器 / `/screen` 却是全集。
 *
 * 做法：按档案拉一次 `GET /api/planes?include_deleted=true&with_assets=true`（分页），
 * 逐架与本地 IndexedDB 合并：
 * - 本地没有 → 落库（`syncState` = `synced` / 墓碑 `deleted`），并下载 sprite / audio 素材 blob
 *   （离线也能显示 / 出声）；
 * - 本地已有 → 用与 sync.ts 相同的 LWW 规则（`pickLwwWinner` / `mergePlane`）——
 *   只有服务端更新（updatedAt / version）才覆盖，且**保留** rotation / flipH / muted / isSample；
 * - 本地该飞机还有 pending / inflight 的 outbox 操作 → 跳过（等上行先落定，避免互相踩）；
 * - 本地-only 的示例机（isSample）/ 还没上传的本地飞机 → 保留（不动）。
 *
 * 限流：`/api/*` 60 请求/分钟。因此素材随列表一起取（`with_assets=true`，1 次请求），
 * 不从 /media 以外再逐架调详情。`/media` 与静态资源不限流。
 */

import { listPlanes } from './api'
import * as db from './db'
import { assetKey } from './id'
import { mergePlane, pickLwwWinner } from './sync'
import type { LocalPlane, Plane, PlaneAsset } from '../types'

const PAGE_LIMIT = 100
const MAX_PAGES = 50

export interface PullSummary {
  /** 新落到本地的飞机数（含墓碑） */
  added: number
  /** 因服务端更新而改写的本地飞机数 */
  updated: number
  /** 新下载的素材 blob 数 */
  assets: number
}

/** 拉取本档案的全部服务端飞机（分页；`with_assets` 让列表直接带 assets）。 */
async function fetchAllRemote(profileId: string): Promise<Plane[]> {
  const collected: Plane[] = []
  let cursor: string | null = null
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await listPlanes(profileId, {
      includeDeleted: true,
      withAssets: true,
      limit: PAGE_LIMIT,
      cursor,
    })
    collected.push(...result.items)
    cursor = result.nextCursor
    if (cursor === null) break
  }
  return collected
}

/** 远端记录 → 本地 LocalPlane 的初始值（新插入时用；本地派生字段取默认）。 */
function localFromRemote(remote: Plane, profileId: string): LocalPlane {
  return {
    id: remote.id,
    clientId: remote.clientId || remote.id,
    profileId: remote.profileId || profileId,
    name: remote.name,
    trailColor: remote.trailColor,
    soundKind: remote.soundKind,
    flightStyle: remote.flightStyle,
    contrailColor: remote.contrailColor,
    isActive: remote.isActive,
    isSample: false,
    createdAt: remote.createdAt,
    updatedAt: remote.updatedAt,
    deletedAt: remote.deletedAt,
    version: remote.version,
    spriteUrl: null,
    audioUrl: null,
    rotation: 0,
    flipH: false,
    muted: false,
    syncState: remote.deletedAt !== null ? 'deleted' : 'synced',
  }
}

/** 把随列表带回来的素材下载到 IndexedDB（缺哪补哪；单个失败不阻断）。 */
async function hydrateAssets(remote: Plane): Promise<number> {
  const assets: PlaneAsset[] = remote.assets ?? []
  let downloaded = 0
  for (const asset of assets) {
    if (asset.deletedAt !== null) continue
    if (asset.kind !== 'sprite' && asset.kind !== 'audio') continue
    if (asset.url.length === 0) continue
    const existing = await db.getAsset(remote.id, asset.kind)
    if (existing !== undefined) continue
    try {
      const response = await fetch(asset.url)
      if (!response.ok) continue
      const blob = await response.blob()
      await db.putAsset({
        key: assetKey(remote.id, asset.kind),
        planeId: remote.id,
        kind: asset.kind,
        blob,
        mime: asset.mime.length > 0 ? asset.mime : blob.type || 'application/octet-stream',
        bytes: blob.size,
        sha256: asset.sha256,
        createdAt: asset.createdAt,
      })
      downloaded += 1
    } catch {
      // 网络抖动 / 单张 404：下次 pull 再补，不影响其他飞机
    }
  }
  return downloaded
}

/** 该飞机是否还有未完成的上行操作（pending / inflight）。有则本轮跳过它。 */
async function hasOpenOutbox(planeId: string): Promise<boolean> {
  const ops = await db.listOutboxByPlane(planeId)
  return ops.some((op) => op.state === 'pending' || op.state === 'inflight')
}

/**
 * 拉取并合并本档案的服务端飞机到本地 IndexedDB。
 * 失败（离线 / 4xx / 5xx）直接抛出，由调用方决定是否提示；本地数据不受影响。
 */
export async function pullProfilePlanes(profileId: string): Promise<PullSummary> {
  const remote = await fetchAllRemote(profileId)
  const localRows = await db.listPlanesByProfile(profileId, { includeDeleted: true })
  const localById = new Map(localRows.map((plane) => [plane.id, plane]))

  const summary: PullSummary = { added: 0, updated: 0, assets: 0 }

  for (const rp of remote) {
    if (rp.isSample) continue // 示例机只存在本地（BR-15）
    const local = localById.get(rp.id)

    if (local === undefined) {
      await db.putPlane(localFromRemote(rp, profileId))
      summary.added += 1
      if (rp.deletedAt === null) summary.assets += await hydrateAssets(rp)
      continue
    }

    // 本地还有未完成的上行操作：先让 outbox 落定（下轮再合并），避免互相覆盖
    if (await hasOpenOutbox(rp.id)) continue

    if (pickLwwWinner(local, rp) === 'server') {
      const changed =
        local.updatedAt !== rp.updatedAt ||
        local.version !== rp.version ||
        local.deletedAt !== rp.deletedAt
      if (changed) {
        const merged = mergePlane(local, rp)
        delete merged.assets // 响应里附带的 assets 不写回 IndexedDB
        await db.putPlane(merged)
        summary.updated += 1
      }
    }

    // 老记录可能缺素材 blob（例如上次下载失败）→ 补下载
    if (rp.deletedAt === null) summary.assets += await hydrateAssets(rp)
  }

  return summary
}
