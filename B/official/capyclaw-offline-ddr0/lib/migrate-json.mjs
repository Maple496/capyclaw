/**
 * 一次性迁移：本地 JSON 作品库 → work-store（Phase 2，docs/STORAGE-MIGRATION.md §3）。
 *
 * 触发：plugin 装配层在 workstore 模式启动时调用（inbox 轮询尚未开始，天然暂停）。
 * 幂等：以 work_meta 'ddr0.migrated' 标志为准；已迁移直接返回。逐件再查 getWork(id)
 *       存在即跳过，崩溃重跑不重复入库。
 * 安全：迁移前冷备 JSON 目录（offline-ddr0.bak-<ts>）；逐件单事务（tx），坏件跳过并报告；
 *       JSON 目录迁后只读保留一个发布周期，供 storage:'json' 回滚。
 * 保真：meta.ddr0 = 原 wire item 原样；版本按 v1..v(latest) 序重建（current_version=latest）；
 *       highWater / ws-idmap 搬进 work_meta；历史 ingest_key 回填 journal 台账。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createStore } from './store.mjs'
import { LOCAL_SUITE } from './workstore-repository.mjs'

const workIdOf = (kind, num) => `${LOCAL_SUITE}:${kind}:${num}`
const tagsArr = (item) => String((item && item.tags) || '').split(/[,，\s]+/).filter(Boolean)

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

/**
 * @param {{ store: object, dir: string, log?: object }} opts
 * @returns {{ migrated:boolean, already?:boolean, count?:number, skipped?:Array, backupDir?:string }}
 */
export function migrateJsonToWorkStore({ store, dir, log } = {}) {
  const flag = store.getMeta('ddr0.migrated', null)
  if (flag && typeof flag === 'object') return { migrated: false, already: true, ...flag }

  const worksFile = path.join(dir, 'works.json')
  if (!fs.existsSync(worksFile)) {
    // 没有 JSON 库（全新 workstore 安装）：直接置标志，后续 add 走 work-store。
    store.setMeta('ddr0.migrated', { ts: Date.now(), count: 0, empty: true })
    return { migrated: true, count: 0, skipped: [] }
  }

  // 冷备源目录（只读快照，回滚/审计用）。失败不阻塞迁移，但记入报告。
  let backupDir = ''
  try {
    backupDir = `${dir}.bak-${Date.now()}`
    fs.cpSync(dir, backupDir, { recursive: true })
  } catch (error) {
    log?.warn?.(`offline-ddr0: 迁移冷备失败（继续迁移）：${error.message}`)
    backupDir = ''
  }

  // 复用 JSON 库的恢复/对账逻辑读出一致视图（锁在启动自愈后即释放）。
  const jsonStore = createStore({ dir, log })
  const items = jsonStore.list()
  const skipped = []
  let count = 0
  let maxNum = 0

  for (const item of items) {
    const num = Number(item.id)
    if (!Number.isFinite(num)) { skipped.push({ id: item.id, reason: '非法数字 id' }); continue }
    const kind = item.local_kind === 'session' ? 'session' : 'work'
    const id = workIdOf(kind, num)
    try {
      if (store.getWork(id)) { maxNum = Math.max(maxNum, num); continue } // 已迁过，跳过
      const latest = Math.max(1, Number(item.latest_version) || 1)
      const currentCode = (jsonStore.code(num) || Buffer.from('')).toString('utf8')
      const session = jsonStore.readSession(num)
      store.tx(() => {
        store.ensureWork({
          id, suite: LOCAL_SUITE, kind, sessionId: String(num),
          title: item.name, brief: item.brief, tags: tagsArr(item), status: 3,
          meta: { ddr0: item, ddr0_id: num },
        })
        store.writeState(id, { title: item.name, code: currentCode, session: session || undefined })
        // 按 v1..v(latest) 序重建不可变版本；saveVersion 自增并挪指针 → current_version=latest。
        for (let k = 1; k <= latest; k += 1) {
          const codeAtK = (jsonStore.code(num, k) || Buffer.from('')).toString('utf8')
          store.saveVersion(id, { code: codeAtK })
        }
        if (item.ingest_key) store.appendJournal(id, { type: 'ingest', ingest_key: item.ingest_key, migrated: true })
      })
      count += 1
      maxNum = Math.max(maxNum, num)
    } catch (error) {
      skipped.push({ id: num, reason: error.message })
      log?.warn?.(`offline-ddr0: 迁移作品 ${num} 失败（跳过）：${error.message}`)
    }
  }

  // highWater：取 JSON meta 与已迁最大 id 的较大者，保证 id 单调不回用。
  const jsonMeta = readJsonSafe(path.join(dir, 'meta.json')) || {}
  const highWater = Math.max(Number(jsonMeta.highWater) || 0, maxNum, 900000)
  store.setMeta('ddr0.highWater', highWater)

  // 桥接数字 id 映射搬进 work_meta（注入式桥接据此读取，不再依赖 ws-idmap.json）。
  const wsIdmap = readJsonSafe(path.join(dir, 'ws-idmap.json'))
  if (wsIdmap && typeof wsIdmap === 'object') store.setMeta('ddr0.wsIdmap', wsIdmap)

  const report = { ts: Date.now(), count, skipped, backupDir, highWater }
  store.setMeta('ddr0.migrated', report)
  log?.info?.(`offline-ddr0: JSON→work-store 迁移完成，入库 ${count} 件，跳过 ${skipped.length} 件`)
  return { migrated: true, count, skipped, backupDir }
}