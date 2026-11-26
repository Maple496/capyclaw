/**
 * 宿主半：把文件中心挂到共享 webServer 上，并向其它插件暴露 `files` 服务。
 *
 * 为什么是 raw@1 而不是标准接口：一次 apply 里要同时装 HTTP 面、工具面、
 * 并 provide 一个服务，三者共享同一个 store 实例；拆成 HTTP-router + tool-provider
 * 两个标准插件会让 store 变成跨接口契约（还得决定谁 owns 生命周期）。
 *
 * 根目录缺省 $DSH_HOME/files —— 全机器一份，所有会话、所有套件、所有 agent 共享。
 */
import os from 'node:os'
import path from 'node:path'
import { createFileStore } from '../src/store.mjs'
import { createIngest, resolveAttachmentPath } from '../src/ingest.mjs'
import { BASE, createRoutes, isDownloadRequest } from '../src/routes.mjs'
import { createTools } from '../src/tools.mjs'

export const name = 'capyclaw-file-center'
export const inject = ['webServer']

/**
 * 提供给其它插件的服务名。取 camelCase 与仓内既有服务（workStore/assets/toolHost）一致，
 * 也避开宿主可能自带的泛名 `files`。
 */
export const SERVICE = 'fileCenter'

/** Cordis 的 ctx 是 Proxy：没 inject 的服务只能用 ctx.get() 读。 */
function getService(ctx, serviceName) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') {
    try {
      const service = ctx.get(serviceName)
      if (service !== undefined) return service
    } catch { /* 未提供 */ }
  }
  const direct = ctx[serviceName]
  return direct === undefined ? undefined : direct
}

export function resolveRoot(config = {}) {
  if (config.dir) return path.resolve(String(config.dir))
  if (process.env.DSH_FILE_CENTER_DIR) return path.resolve(process.env.DSH_FILE_CENTER_DIR)
  const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || os.homedir(), '.dsh')
  return path.join(home, 'files')
}

/** 取 logger 时不要因为 Proxy 严格而炸掉整个装配。 */
function resolveLogger(ctx) {
  const fromService = getService(ctx, 'logger')
  if (fromService) return fromService
  try {
    if (ctx && ctx.logger) return ctx.logger
  } catch { /* 严格 Proxy 可能抛，忽略 */ }
  return console
}

export function apply(ctx, config = {}) {
  const log = resolveLogger(ctx)
  const disposers = []

  let store
  try {
    /* resolveExternal：让「只登记引用」的条目（聊天附件）读取时回到宿主附件仓取字节，不复制字节。 */
    store = createFileStore({ root: resolveRoot(config), resolveExternal: resolveAttachmentPath })
  } catch (error) {
    log?.warn?.(`[file-center] 存储初始化失败：${error?.message || error}（文件中心未启用）`)
    return () => {}
  }

  const ingest = createIngest(store, { maxBytes: config.maxBytes })
  const routes = createRoutes({ store, ingest, log, jsonLimit: config.maxBytes })

  const webServer = getService(ctx, 'webServer')
  if (webServer && typeof webServer.register === 'function') {
    const off = webServer.register({
      kind: 'prefix',
      path: BASE,
      handler: (req, res) => (isDownloadRequest(req) ? routes.download(req, res) : routes.handler(req, res)),
    })
    if (typeof off === 'function') disposers.push(off)
    log?.info?.(`[file-center] HTTP 面已挂载 ${BASE}（根目录 ${store.root}）`)
  } else {
    log?.warn?.('[file-center] 缺少 webServer：HTTP 面未注册（工具面仍可用）')
  }

  const tools = getService(ctx, 'tools')
  if (tools && typeof tools.register === 'function') {
    for (const tool of createTools({ store, ingest })) {
      try {
        const off = tools.register(tool)
        if (typeof off === 'function') disposers.push(off)
      } catch (error) {
        log?.warn?.(`[file-center] 工具 ${tool.name} 注册失败：${error?.message || error}`)
      }
    }
    log?.info?.('[file-center] 工具面已就绪：file_put/file_list/file_stat/file_path/file_update/file_delete/file_gc')
  } else {
    log?.warn?.('[file-center] 缺少 tools 服务：file_* 工具未注册（HTTP 面仍可用）')
  }

  /* 给其它插件用：ctx.get('fileCenter')。缺席时消费者应降级，不得自己再造一份目录标准。 */
  const service = {
    root: store.root,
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
  if (typeof ctx.provide === 'function') {
    try {
      const dispose = ctx.provide(SERVICE, service)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      /* 服务名被占（宿主自带同名服务）：不抛，工具面与 HTTP 面照常工作。 */
      log?.warn?.(`[file-center] 服务名 ${SERVICE} 已被占用，未能 provide：${error?.message || error}`)
    }
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        if (typeof dispose === 'function') dispose()
      } catch (error) {
        log?.warn?.(`[file-center] 卸载失败：${error?.message || error}`)
      }
    }
    store.close()
  }
}