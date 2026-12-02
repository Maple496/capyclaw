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
import { getService } from '@capyclaw/foundation/service'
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

/*
 * 服务解析统一走基石层的唯一实现（@capyclaw/foundation/service）。
 *
 * 2026-11-27 收口：本模块曾自带一份 `ctx.get() → ctx[name]` 的副本。它有两个毛病——
 * ① 看不见 Cordis 的隔离分支（服务在别的隔离层里 provide 时取不到，于是 tools/logger
 * 静默缺席，file_* 工具一个都不注册，而 fileCenter 服务照旧健康，故障方向与消费者相反、
 * 极难排查）；② 它是对外发布「唯一通道」的那一份，自己却不走，等于示范了错误写法。
 * 不要再复制回来。
 */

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

  /* 字节层归属（2026-11-30 收敛）：asset-service 在就交给它的内容寻址仓库，
   * 中心只保留索引与引用；不在就照旧自持 blobs/（独立部署/测试形态）。 */
  const assets = getService(ctx, 'assets')
  const bytesBackend = assets && assets.store
    && typeof assets.store.put === 'function' && typeof assets.store.get === 'function'
    ? assets.store
    : null

  let store
  try {
    /* resolveExternal：让「只登记引用」的条目（聊天附件）读取时回到宿主附件仓取字节，不复制字节。 */
    store = createFileStore({
      root: resolveRoot(config),
      resolveExternal: resolveAttachmentPath,
      bytes: bytesBackend,
    })
  } catch (error) {
    log?.warn?.(`[file-center] 存储初始化失败：${error?.message || error}（文件中心未启用）`)
    return () => {}
  }

  const ingest = createIngest(store, { maxBytes: config.maxBytes })
  const routes = createRoutes({ store, ingest, log, jsonLimit: config.maxBytes })

  const webServer = getService(ctx, 'webServer')
  const serviceHost = getService(ctx, 'serviceHost')

  if (webServer && typeof webServer.register === 'function'
    && serviceHost && typeof serviceHost.createApp === 'function') {
    /* 统一走 service-host：前缀挂载、/healthz、/metrics、会话段剥离、跨源写防护、
     * 前缀被旧实例占用时的阶梯重试与降级补挂，全部由它一处实现——本包不再自带一份。 */
    const snapshot = () => store.stats()
    const app = serviceHost.createApp({
      id: 'file-center',
      title: 'CapyClaw 文件中心',
      version: '0.1.1',
      contractVersion: '1.0.0',
      publicBasePath: BASE,
      health: () => {
        const s = snapshot()
        return { root: s.root, entries: s.entries, bytesBackend: s.bytesBackend }
      },
      metrics: () => {
        const s = snapshot()
        return [
          ['capyclaw_file_center_entries', s.entries],
          ['capyclaw_file_center_bytes', s.entryBytes],
        ]
      },
    })
    /* service-host 的中间件语义：resolve 出 truthy 才算「已处理」，否则继续下一条路由、
     * 最后回 404 —— 而那时响应头可能已经发出去了。路由自己已经兜住异常并写好状态码，
     * 所以这里一律 resolve(true)，只负责把「这条前缀归我」表达清楚。 */
    const unuse = app.use((req, res, u) => {
      const task = isDownloadRequest(req, u)
        ? routes.download(req, res, u)
        : routes.handler(req, res, u)
      return Promise.resolve(task).then(() => true, () => true)
    })
    disposers.push(unuse)
    disposers.push(() => { try { app.close() } catch { /* 已关闭 */ } })
    void Promise.resolve(app.listen({ webServer }))
      .then((info) => {
        log?.info?.(`[file-center] HTTP 面已挂上 service-host ${info?.url || BASE}（根目录 ${store.root}，字节层 ${store.stats().bytesBackend}）`)
      })
      .catch((error) => {
        log?.warn?.(`[file-center] service-host 挂载失败：${error?.message || error}（工具面仍可用）`)
      })
  } else if (webServer && typeof webServer.register === 'function') {
    /* 没有 service-host 的宿主（独立运行/老 profile）：保留直接挂前缀的兜底。 */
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
    /* 字节层归属，消费者据此判断该去 ctx.assets 还是中心 blobs/ 找字节。 */
    bytesBackend: store.stats().bytesBackend,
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