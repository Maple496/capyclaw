/**
 * LocalWorkRepository —— 本地作品库的稳定读写契约（STANDARD v2 / STORAGE-MIGRATION §1）。
 *
 * 目的：把「插件装配层用哪些存储能力」从「具体存储引擎怎么实现」里解耦出来。
 * 插件只面向这份契约编程；Phase 1 用 JSON 文件库实现（createJsonRepository），
 * Phase 2 换成 work-store SQLite 实现（createWorkStoreRepository），装配层一行不改。
 *
 * 契约（数字 id 段：本地 JSON 库 900000+；work-store 桥 700000+，互不撞）：
 *   目录属性：dir / inboxDir / count
 *   读：list() / search(q) / get(id) / code(id, version?) / versions(id) / readSession(id)
 *   写：add(input) / update(id, patch) / addMessages(id, msgs) / remove(id)
 *   批量：exportAll() / importAll(payload) / importInbox()
 *
 * 错误约定（装配层据此映射 HTTP）：
 *   E_LOCK_BUSY → 503（锁竞争，可重试）；E_NO_CODE → 400（缺代码）；其余 → 500。
 *   写失败必须向上抛，绝不静默吞掉让调用方以为已落盘。
 */

import { assertServiceApi } from '@capyclaw/plugin-kit/service/api'
import { createStore } from './store.mjs'
import { createWorkStoreRepository } from './workstore-repository.mjs'
import { migrateJsonToWorkStore } from './migrate-json.mjs'

/**
 * 装配决策工厂（Phase 2）：按 storage 配置与 workStore 服务在场情况选实现。
 *   workstore + 服务在场 → 校验契约 → 一次性迁移 JSON→SQLite → work-store 实现
 *   workstore + 服务缺席 → log.error + 降级 JSON（迁移推迟到服务可用的下次启动，数据不丢）
 *   json（回滚开关）     → log.warn + JSON 文件库（保留一个发布周期）
 * 返回 { repo, engine:'workstore'|'json', migration, degraded }。
 * 注：loader 只硬门禁 os.* requires，workStore.store 声明不保证加载序，
 * 故缺服务时降级而非抛错，避免离线画廊整体不可用。
 */
export function resolveLocalRepository({ storage = 'workstore', workStoreService = null, dir, log } = {}) {
  if (storage === 'workstore' && workStoreService) {
    assertServiceApi(workStoreService, { name: 'workStore', major: 1 })
    const migration = migrateJsonToWorkStore({ store: workStoreService, dir, log })
    const repo = createWorkStoreRepository({ store: workStoreService, dir, log })
    return { repo, engine: 'workstore', migration, degraded: false }
  }
  const degraded = storage === 'workstore'
  if (degraded) {
    log?.error?.('[offline-ddr0] workStore 服务不在场，降级 JSON 文件库（storage=workstore）。'
      + '数据不丢；服务可用的下次启动会自动完成迁移。请确认 work-store 插件已启用。')
  } else {
    log?.warn?.('[offline-ddr0] storage=json 回滚模式：使用 JSON 文件库（work-store 中的数据不会回写）。')
  }
  const repo = createJsonRepository(createStore({ dir, log }))
  return { repo, engine: 'json', migration: null, degraded }
}

/** Phase 1：把现有 JSON 文件库包成契约实现（薄委托，行为与 store 完全一致）。 */
export function createJsonRepository(store) {
  return {
    get dir() { return store.dir },
    get inboxDir() { return store.inboxDir },
    get count() { return store.count },
    list: () => store.list(),
    search: (q) => store.search(q),
    get: (id) => store.get(id),
    code: (id, version) => store.code(id, version),
    versions: (id) => store.versions(id),
    readSession: (id) => store.readSession(id),
    add: (input) => store.add(input),
    update: (id, patch) => store.update(id, patch),
    addMessages: (id, msgs) => store.addMessages(id, msgs),
    remove: (id) => store.remove(id),
    exportAll: () => store.exportAll(),
    importAll: (payload) => store.importAll(payload),
    importInbox: () => store.importInbox(),
  }
}
