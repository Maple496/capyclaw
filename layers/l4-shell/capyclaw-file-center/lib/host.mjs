/**
 * 文件中心宿主半（纯装配）：共享 store（字节 + 索引）、HTTP 路由、file_* 工具。
 *
 * 组合方式：入口 `plugin.mjs` 用标准接口声明三件事，三者共享同一个 core 实例——
 *   - `service-provider@1`：provide `fileCenter` 服务（store/ingest/put/... 给其它插件）；
 *   - `native-tools@1`：把 file_* 注册进 DSH 原生工具面（tools.register）；
 *   - `own-server@1`：把 HTTP 面挂到 `/capyclaw/files` 前缀（嵌宿主网页端口，不另起端口）。
 *
 * 本文件不直接接触宿主 ctx：宿主能力（资产字节仓）只从适配器传入的 `os` 读取，
 * 装配顺序、生命周期、路由挂载全部由 foundation 内核的接口适配器负责。
 *
 * 根目录缺省 `$DSH_HOME/files` —— 全机器一份，所有会话、所有套件、所有 agent 共享。
 */
import os from 'node:os'
import path from 'node:path'
import { createFileStore } from '../src/store.mjs'
import { createIngest, resolveAttachmentPath } from '../src/ingest.mjs'
import { BASE, createRoutes, isDownloadRequest } from '../src/routes.mjs'
import { createTools } from '../src/tools.mjs'

export const name = 'capyclaw-file-center'
export { BASE }

/**
 * 提供给其它插件的服务名。取 camelCase 与仓内既有服务（workStore/assets/toolHost）一致，
 * 也避开 dsh 自带的服务泛名 `files`。
 */
export const SERVICE = 'fileCenter'

export function resolveRoot(config = {}) {
  if (config.dir) return path.resolve(String(config.dir))
  if (process.env.DSH_FILE_CENTER_DIR) return path.resolve(process.env.DSH_FILE_CENTER_DIR)
  const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || os.homedir(), '.dsh')
  return path.join(home, 'files')
}

/** 资产字节仓：只认 `store`（put/get），没有就按中心自持 blobs/ 降级。 */
function resolveBytesBackend(assets) {
  return assets && assets.store
    && typeof assets.store.put === 'function' && typeof assets.store.get === 'function'
    ? assets.store
    : null
}

/**
 * 建 core：store/ingest/routes/tools/service/handler 一次装配好，三者共享同一实例。
 * @param {{ config?: object, log?: object, assets?: object }} input
 */
export function createFileCenterCore({ config = {}, log, assets } = {}) {
  const store = createFileStore({
    root: resolveRoot(config),
    resolveExternal: resolveAttachmentPath,
    bytes: resolveBytesBackend(assets),
  })
  const ingest = createIngest(store, {
    maxBytes: config.maxBytes,
    allowPrivateNetworks: config.allowPrivateNetworks === true,
    allowedPathRoots: Array.isArray(config.allowedPathRoots) ? config.allowedPathRoots : null,
  })
  const routes = createRoutes({ store, ingest, log, jsonLimit: config.maxBytes })
  const tools = createTools({ store, ingest })

  /* 周期 GC：否则 tmp 物化副本、孤儿 blob 与软删条目只在手动 file_gc 时才清。 */
  const gcIntervalMs = Number(config.gcIntervalMs ?? 3600_000)
  let gcTimer = null
  let gcBusy = false
  const runGc = () => {
    if (gcBusy) return
    gcBusy = true
    Promise.resolve()
      .then(() => store.gc({
        tmpMaxAgeMs: Number(config.gcTmpMaxAgeMs) || 24 * 3600 * 1000,
        purgeMaxAgeMs: Number(config.gcPurgeMaxAgeMs) || 7 * 24 * 3600 * 1000,
      }))
      .catch((error) => log?.warn?.(`[file-center] 周期 GC 失败（下轮再试）：${error?.message || error}`))
      .finally(() => { gcBusy = false })
  }
  if (gcIntervalMs > 0) {
    const kick = setTimeout(runGc, 0)
    kick.unref?.()
    gcTimer = setInterval(runGc, gcIntervalMs)
    gcTimer.unref?.()
  }

  const service = {
    root: store.root,
    bytesBackend: store.bytesBackend,
    store,
    ingest,
    put: (buffer, input) => store.put(buffer, input),
    link: (input) => store.link(input),
    get: (ref) => store.get(ref),
    list: (options) => store.list(options),
    update: (ref, patch) => store.update(ref, patch),
    remove: (ref, options) => store.remove(ref, options),
    materialize: (ref, options) => store.materialize(ref, options),
    stats: () => store.stats(),
    gc: (options) => store.gc(options),
  }

  return {
    store,
    ingest,
    routes,
    tools,
    service,
    /** 处理一次 HTTP 请求；u 是宿主已解析/已剥前缀的 URL（可选）。 */
    handle(req, res, u) {
      const task = isDownloadRequest(req, u)
        ? routes.download(req, res, u)
        : routes.handler(req, res, u)
      return Promise.resolve(task).then(() => true, (error) => {
        log?.warn?.(`[file-center] 路由处理失败：${error?.message || error}`)
        try {
          if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ ok: false, code: 'INTERNAL', error: String(error?.message || error) }))
          } else {
            res.destroy()
          }
        } catch { /* 连接已断开 */ }
        return true
      })
    },
    dispose() {
      if (gcTimer) { clearInterval(gcTimer); gcTimer = null }
      store.close()
    },
  }
}

/**
 * 标准插件入口用：从宿主 `os` 端口解析字节仓并建 core。
 * 没有资产字节仓时（独立部署/测试形态）仍可建中心，字节落中心自持 blobs/。
 * @param {{ config?: object, log?: object, os?: object }} input
 */
export function createFileCenterHost({ config = {}, log, os: hostOs } = {}) {
  return createFileCenterCore({ config, log, assets: hostOs?.assets })
}
