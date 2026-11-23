/**
 * @capyclaw/offline-ddr0：foundation ABI 入口。
 *
 * 把 port-8223（离线版 ddr0：零登录、单文件前端、快照回放 API）挂到共享宿主，
 * 不自己 createServer/listen：
 * - http-router 托管 static/index.html（同步自 port-8223 的打包产物），SPA 深链
 *   回落到同一份 index.html；
 * - /api/*、/config.json、/media/* 由 lib/proxy.mjs 反代到离线镜像后端，
 *   /config.json 的 apiBaseUrl 在回程里改写成本次请求的公共前缀，避免前端把
 *   接口前缀打回主站子路径。
 *
 * 公共前缀（浏览器看到的那一段）不写死：service-host 只把 mount 之后的部分交给
 * 这里，所以每次请求用 `req.url`（原始全路径）减掉 `url.pathname`（已剥前缀）
 * 现算。宿主把插件挂在 /offline-ddr0 就得到 /offline-ddr0，挂在
 * /plugins/xxx/offline-ddr0 就得到那一段，前端注入与 config.json 改写跟着走。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { clientPanel, createPlugin, httpRouter, lifecycleHook } from '@capyclaw/foundation/abi'
import { createProxyHandler } from './lib/proxy.mjs'
import { createMirror } from './lib/mirror.mjs'
import { createMirrorIndex } from './lib/mirror-index.mjs'
import { resolveLocalRepository } from './lib/repository.mjs'
import { createWorkStoreSource, mergeLocalItems } from './lib/workstore.mjs'
import { createSync } from './lib/sync.mjs'
import { syncButtonShim } from './lib/sync-ui.mjs'
import { createRemoteClient } from './lib/remote.mjs'
import { createMediaStore, createMediaHandler, resolveMediaStore } from './lib/media.mjs'
import { attachPrefixTolerantSurface, registerWorksSurface, unregisterWorksSurface } from './lib/surface.mjs'
import { sendCached } from './lib/http-cache.mjs'
import { writeFileAtomic } from './lib/atomic.mjs'

const MOUNT = '/offline-ddr0'
const DEFAULT_BACKEND = 'https://ddr0.com/apps/works/3904'
// foundation 的共享宿主默认挂在这个前缀下，浏览器里看到的站点地址就是
// `${DEFAULT_SITE_PATH}/`。宿主换过 http.basePath 时用 config.sitePath 覆盖。
const DEFAULT_SITE_PATH = '/plugins/foundation-shared/offline-ddr0'

// 打包器 D 相注入的 history.pushState 前缀；同步前端后这一行必须还在。
const SUB_MARKER = "var SUB = '/offline-ddr0';"

// routes() 里起的轮询/句柄由 lifecycleHook.onStop 统一回收（V2-4 谁开谁关）。
// http-router 适配器只 unmount 不清理 routes 内部资源，故在此显式登记。
let cleanup = null

function resolveConfig(config = {}) {
  // storage：'workstore'（缺省，唯一真源 SQLite）| 'json'（回滚开关，保留一个发布周期）。
  // env DSH_OFFLINE_DDR0_STORAGE 可覆盖；非法值回落 workstore 并告警在装配处。
  const raw = String(config.storage || process.env.DSH_OFFLINE_DDR0_STORAGE || 'workstore').toLowerCase()
  const storage = raw === 'json' ? 'json' : 'workstore'
  // standalone：显式声明离线单装（无宿主 workStore 服务）才允许画廊桥自开单实例（V2-1）。
  // 缺省 false=宿主内，一律消费注入的共享服务；服务缺席时降级为空，不私开第二实例。
  // env DSH_OFFLINE_DDR0_STANDALONE=1/true/yes 可覆盖。
  const standalone = config.standalone === true
    || /^(1|true|yes)$/i.test(String(process.env.DSH_OFFLINE_DDR0_STANDALONE || ''))
  // 主站同步（手动触发，离线优先）：源站直连参数 + 可选会话令牌。
  const syncCfg = (config && typeof config.sync === 'object' && config.sync) || {}
  const sync = {
    originIp: String(syncCfg.originIp || process.env.DDR0_ORIGIN_IP || '162.251.95.51'),
    originHost: String(syncCfg.originHost || process.env.DDR0_ORIGIN_HOST || 'ddr0.com'),
    token: String(syncCfg.token || process.env.DSH_DDR0_SESSION || ''),
    includeNew: syncCfg.includeNew !== false,
  }
  return {
    backendUrl: String(
      config.backendUrl || process.env.DSH_OFFLINE_DDR0_BACKEND_URL || DEFAULT_BACKEND,
    ).replace(/\/+$/, ''),
    sitePath: String(config.sitePath || DEFAULT_SITE_PATH).replace(/\/+$/, ''),
    storage,
    standalone,
    sync,
  }
}

// 本地作品库落在 profile 级 plugin-data：升级/重装插件不丢已入库的内容。
function resolveStoreDir() {
  const profileDir = process.env.DSH_PROFILE_DIR
    || path.join(os.homedir(), '.dsh', 'profiles', process.env.DSH_PROFILE || 'desktop')
  return path.join(profileDir, 'plugin-data', 'offline-ddr0')
}

/** 浏览器可见前缀：原始请求路径去掉 mount 之后的部分。 */
function splitMount(req, url) {
  const pathname = url?.pathname || '/'
  let original = pathname
  try {
    original = new URL(req.url || '/', 'http://127.0.0.1').pathname
  } catch { /* 保留 pathname */ }

  // service-host 剥前缀时用 `new URL(req.url)` 现算，子 app 可能看到三种形态：
  //   a) '/api/x'                    已剥干净 → 公共前缀 = 原始路径减去它
  //   b) '/offline-ddr0/api/x'       只剥了外层 → 前缀 = mount 之前那一段
  //   c) '/<外层>/offline-ddr0/api/x' 什么都没剥 → 同上
  let rest = pathname
  const at = pathname.indexOf(MOUNT + '/')
  if (pathname === MOUNT) rest = '/'
  else if (at >= 0) rest = pathname.slice(at + MOUNT.length)

  // rest 始终是原始路径的后缀，公共前缀 = 原始路径减掉 rest（含 mount 那一段）。
  const prefix = original.endsWith(rest) ? original.slice(0, original.length - rest.length) : ''
  return { rest: rest || '/', prefix: prefix.replace(/\/+$/, '') }
}

export const { name, inject, apply } = createPlugin({
  name: 'offline-ddr0',
  // workStore.store：workstore 模式的唯一真源底座（声明依赖；非 os.* 能力不硬门禁，
  // 服务不在场时装配层降级 JSON 库并告警，迁移推迟到服务可用的下次启动）。
  requires: ['os.net@^1', 'workStore.store@^1'],
  implements: [
    // 浏览器半要的只有一段站点地址：入口图标挂在左侧全局面板区，主区域用
    // 同源 iframe 打开它。地址由宿主半给，浏览器半再按请求探测兜底。
    clientPanel({
      // 站点地址优先问共享宿主：嵌入宿主网页端口时给相对前缀（同源，
      // /plugins/foundation-shared/offline-ddr0）；一旦共享宿主退化到独立端口
      // （宿主没有网页端口、或 webserver 比 foundation 晚 settle），就给绝对地址，
      // 浏览器半的探测和 iframe 都照这个地址走——插件已发 CORS 头，跨源也能用。
      bootGlobals({ config = {}, os }) {
        const { sitePath } = resolveConfig(config)
        let site = sitePath
        try {
          const net = os?.net
          const info = typeof net?.describe === 'function' ? net.describe() : null
          const origin = String(info?.origin || '').replace(/\/+$/, '')
          if (info && !info.embedded && origin) site = origin + MOUNT
        } catch { /* 拿不到宿主信息就按配置里的默认前缀 */ }
        return { __DSH_OFFLINE_DDR0__: { site } }
      },
    }),
    httpRouter({
      mount: MOUNT,
      routes(app, { config, log, os, service }) {
        const staticDir = fileURLToPath(new URL('./static', import.meta.url))
        const indexFile = path.join(staticDir, 'index.html')
        const proxy = createProxyHandler({
          backendUrl: resolveConfig(config).backendUrl,
          mount: MOUNT,
          log,
        })
        // 断网可用的关键：mirror/ 里是 ddr0.com 真源站的接口快照与作品代码，
        // 命中即由宿主半直出，一个字节都不出网；目录不存在时退回反代。
        // manifest 索引整份只解析一次，mirror 与 work-store 桥共读（单一索引知识）。
        const mirrorDir = fileURLToPath(new URL('./mirror', import.meta.url))
        const mirrorIndex = createMirrorIndex(mirrorDir, { log })
        // 本地作品库（其它会话投递的内容）持久化在 profile plugin-data。
        // 装配层只面向 LocalWorkRepository 契约（lib/repository.mjs），JSON↔work-store 切换零改路由。
        const { storage, standalone } = resolveConfig(config)
        const storeDir = resolveStoreDir()
        // work-store 公共服务（workStore）：跨隔离安全探测；不在场给 null。
        let workStoreService = null
        try { workStoreService = (typeof service === 'function' && service('workStore')) || null } catch { /* 服务不在场 */ }
        // asset-service 公共服务（assets）：媒体仓优先接共享池/共享工厂；不在场给 null（私有仓兜底）。
        let assetsService = null
        try { assetsService = (typeof service === 'function' && service('assets')) || null } catch { /* 服务不在场 */ }

        // 上墙注册（呈现面单一真源）：向 tool-host 登记一条「只带 surface、不带 tool」的能力描述符，
        // portal-hud 的 listSurfaces 会把它自动投影成展示墙工作台行（与 ppt/capyclaw 同等地位）。
        // 绝不 registerTool → 零 agent 工具接口；描述符仅是 GUI/编排元数据。同名幂等覆盖，热重载安全。
        // 服务不在场（离线独立）时静默跳过，不影响站点本身。
        let toolHostService = null
        try { toolHostService = (typeof service === 'function' && service('toolHost')) || null } catch { /* 服务不在场 */ }
        registerWorksSurface(toolHostService, { embedPath: resolveConfig(config).sitePath, log })

        // 装配决策（迁移/降级/回滚）在 lib/repository.mjs，可独立单测。
        const { repo } = resolveLocalRepository({ storage, workStoreService, dir: storeDir, log })
        // 本地 work-store（SQLite）作品源：只读、免登录，把 PPT 等本地生成物按 ddr0
        // 作品契约并进画廊。宿主内注入共享服务（不自开句柄、不负责 close，V2-1）；
        // 服务缺席时降级为空，仅显式 standalone（离线单装）才自开只读单实例。
        const wsSource = createWorkStoreSource({
          dir: repo.dir,
          mirrorDir,
          log,
          index: mirrorIndex,
          store: workStoreService || undefined,
          standalone,
        })
        const mirror = createMirror(mirrorDir, {
          log,
          index: mirrorIndex,
          transform(pathname, body, search) {
            // 按真实门类分组：分区列表只前置「属于该频道」的本地作品（装饰器/标签推导），
            // 收藏/搜索/总表前置全部；仅第一页前置，深翻页不重复。
            return mergeLocalItems(pathname, body, search, [...wsSource.listItems(), ...repo.list()])
          },
        })

        // 本地媒体资产仓（内容寻址，sha256 去重）：同步时把外部/源站媒体物化进来，
        // 本地直出路由先于 mirror——外部源失效不影响离线放映。两种存储模式都可用。
        // 套件化复用公共基建：优先共享 assets 服务（store/工厂），无服务时私有仓兜底（离线优先）。
        const mediaStore = resolveMediaStore({ assets: assetsService, dir: path.join(storeDir, 'media-assets'), log })
        const mediaHandler = createMediaHandler({ store: mediaStore, log })

        // 主站同步（手动触发，离线优先）：仅 workstore 模式可用（台账/版本落 SQLite）。
        // remote 是唯一出网模块，只在 POST /api/local/sync 时调用；serving 不依赖它。
        let sync = null
        if (storage === 'workstore' && workStoreService) {
          const { sync: syncCfg } = resolveConfig(config)
          const remote = createRemoteClient({
            originIp: syncCfg.originIp,
            originHost: syncCfg.originHost,
            token: syncCfg.token,
            log,
          })
          sync = createSync({ store: workStoreService, remote, mirrorDir, wsSource, mediaStore, log })
        }
        async function syncApi(req, res) {
          if (!sync) {
            return sendJson(req, res, 501, {
              status: 'error',
              detail: '主站同步仅在 workstore 模式且 workStore 服务在场时可用（当前为 JSON 回滚/降级）',
            })
          }
          if (req.method === 'GET' || req.method === 'HEAD') {
            return sendJson(req, res, 200, { status: 'ok', ...sync.status() })
          }
          if (req.method === 'POST') {
            const opts = (await readJsonBody(req, 8 * 1024)) || {}
            const { sync: syncCfg } = resolveConfig(config)
            const includeNew = opts.includeNew !== undefined ? Boolean(opts.includeNew) : syncCfg.includeNew
            try {
              const report = await sync.run({ force: Boolean(opts.force), includeNew })
              return sendJson(req, res, 200, report)
            } catch (error) {
              const status = error?.code === 'E_SYNC_BUSY' ? 409 : 500
              return sendJson(req, res, status, { status: 'error', detail: error?.message || String(error) })
            }
          }
          return sendJson(req, res, 405, { status: 'error', detail: 'method not allowed' })
        }

        // 跨会话发现文件：别的会话读它就知道往哪 POST / 往哪个目录丢文件。
        const endpointFile = path.join(repo.dir, 'endpoint.json')
        function endpointInfo(prefix) {
          let net = null
          try {
            net = typeof os?.net?.describe === 'function' ? os.net.describe() : null
          } catch { /* 宿主信息拿不到就给相对前缀 */ }
          const origin = String(net?.origin || '').replace(/\/+$/, '')
          const absolute = origin ? origin + MOUNT : ''
          const base = absolute || prefix || resolveConfig(config).sitePath
          return {
            base,
            absolute,
            port: Number(net?.port) || 0,
            mode: net?.mode || '',
            inbox: repo.inboxDir,
            store: repo.dir,
            count: repo.count,
            api: {
              list: `${base}/api/local/works`,
              create: `${base}/api/local/works`,
              code: `${base}/api/local/works/{id}/code`,
            },
          }
        }

        // inbox 投递口轮询 + endpoint.json 维护（unref：不拖着进程不让退）。
        let lastEndpoint = ''
        const storePoll = setInterval(() => {
          try {
            repo.importInbox()
          } catch { /* 单个坏件不影响下一轮 */ }
          try {
            const info = endpointInfo('')
            if (!info.absolute) return
            const text = JSON.stringify(info, null, 2)
            if (text !== lastEndpoint) {
              lastEndpoint = text
              writeFileAtomic(endpointFile, text)
            }
          } catch { /* 写盘失败下轮再试 */ }
        }, 2000)
        storePoll.unref?.()

        // 卸载/停用时的统一清理：停轮询 + 关 work-store 只读句柄 + 摘掉上墙描述符（卸载即下墙）。
        cleanup = () => {
          clearInterval(storePoll)
          try { wsSource.close() } catch { /* ignore */ }
          try { unregisterWorksSurface(toolHostService) } catch { /* ignore */ }
        }

        function sendCode(req, res, buf) {
          return sendCached(req, res, {
            buf,
            type: 'application/javascript; charset=utf-8',
            cacheControl: 'private, no-cache',
            extra: { 'x-offline-mirror': '1' },
          })
        }

        function sendText(req, res, text) {
          return sendCached(req, res, {
            buf: Buffer.from(String(text), 'utf8'),
            type: 'text/plain; charset=utf-8',
            cacheControl: 'private, no-cache',
            extra: { 'x-offline-mirror': '1' },
          })
        }

        // 存储层错误 → HTTP：锁竞争 503（可重试）、输入不合法 400、磁盘等内部故障 500。
        // 写失败绝不回 200——调用方必须知道数据没落盘。
        function storeError(req, res, error) {
          const status = error?.code === 'E_LOCK_BUSY' ? 503
            : error?.code === 'E_NO_CODE' ? 400
            : 500
          return sendJson(req, res, status, { status: 'error', detail: error?.message || String(error) })
        }

        // 本地作品库 HTTP 接口：列表/搜索/入库/详情/更新/删除/代码/版本/会话/导出/导入。
        async function localApi(req, res, rest) {
          const url = new URL(req.url || '/', 'http://local')
          const q = url.searchParams.get('q') || ''
          const version = url.searchParams.get('version') || ''

          if (rest === '/api/local/export') {
            if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(req, res, 405, { status: 'error', detail: 'method not allowed' })
            return sendJson(req, res, 200, { status: 'ok', ...repo.exportAll() })
          }
          if (rest === '/api/local/import') {
            if (req.method !== 'POST') return sendJson(req, res, 405, { status: 'error', detail: 'method not allowed' })
            const body = await readJsonBody(req, 64 * 1024 * 1024)
            if (!body) return sendJson(req, res, 400, { status: 'error', detail: 'body 不是合法 JSON' })
            try {
              return sendJson(req, res, 200, { status: 'ok', imported: repo.importAll(body) })
            } catch (error) {
              return storeError(req, res, error)
            }
          }

          const m = /^\/api\/local\/works(?:\/(\d+)(\/code|\/versions|\/messages|\/session)?)?$/.exec(rest)
          if (!m) return sendJson(req, res, 404, { status: 'error', detail: 'unknown local path' })
          const id = m[1]
          const sub = m[2] || ''

          if (!id) {
            if (req.method === 'GET' || req.method === 'HEAD') {
              const items = q ? repo.search(q) : repo.list()
              return sendJson(req, res, 200, { status: 'ok', items, total: items.length, offline: true })
            }
            if (req.method === 'POST') {
              const body = await readJsonBody(req, 32 * 1024 * 1024)
              if (!body) return sendJson(req, res, 400, { status: 'error', detail: 'body 不是合法 JSON' })
              try {
                return sendJson(req, res, 200, { status: 'ok', item: repo.add(body) })
              } catch (error) {
                return storeError(req, res, error)
              }
            }
            return sendJson(req, res, 405, { status: 'error', detail: 'method not allowed' })
          }

          if (sub === '/code') {
            const buf = repo.get(id) && repo.code(id, version)
            if (!buf) return sendJson(req, res, 404, { status: 'error', detail: 'code not found' })
            return sendCode(req, res, buf)
          }
          if (sub === '/versions') {
            return sendJson(req, res, 200, { status: 'ok', versions: repo.versions(id) })
          }
          if (sub === '/session') {
            const session = repo.readSession(id)
            return session
              ? sendJson(req, res, 200, { status: 'ok', session })
              : sendJson(req, res, 404, { status: 'error', detail: 'not a session work' })
          }
          if (sub === '/messages') {
            if (req.method !== 'POST') return sendJson(req, res, 405, { status: 'error', detail: 'method not allowed' })
            const body = await readJsonBody(req, 8 * 1024 * 1024)
            if (!body) return sendJson(req, res, 400, { status: 'error', detail: 'body 不是合法 JSON' })
            let item
            try {
              item = repo.addMessages(id, body.messages || [])
            } catch (error) {
              return storeError(req, res, error)
            }
            return item
              ? sendJson(req, res, 200, { status: 'ok', item })
              : sendJson(req, res, 404, { status: 'error', detail: 'not found' })
          }

          const item = repo.get(id)
          if (req.method === 'GET' || req.method === 'HEAD') {
            return item
              ? sendJson(req, res, 200, { status: 'ok', item })
              : sendJson(req, res, 404, { status: 'error', detail: 'not found' })
          }
          if (req.method === 'PUT' || req.method === 'PATCH') {
            const body = await readJsonBody(req, 32 * 1024 * 1024)
            if (!body) return sendJson(req, res, 400, { status: 'error', detail: 'body 不是合法 JSON' })
            let updated
            try {
              updated = repo.update(id, body)
            } catch (error) {
              return storeError(req, res, error)
            }
            return updated
              ? sendJson(req, res, 200, { status: 'ok', item: updated })
              : sendJson(req, res, 404, { status: 'error', detail: 'not found' })
          }
          if (req.method === 'DELETE') {
            try {
              return sendJson(req, res, 200, { status: 'ok', removed: repo.remove(id) })
            } catch (error) {
              return storeError(req, res, error)
            }
          }
          return sendJson(req, res, 405, { status: 'error', detail: 'method not allowed' })
        }

        // 单文件前端：实时读盘 + 按前缀缓存改写结果，换掉 static/index.html 即生效。
        let cache = { mtime: -1, prefix: null, body: null }

        // 站点是给「挂在根上的 port-8223」写的：bootstrap/gate/列表都是根绝对路径
        // （`/api/...`、`/config.json`、`/media/...`），挂在子前缀下会 404。这里在
        // 所有站点脚本之前插一段 shim，把根绝对路径补上本次请求的公共前缀。
        function prefixShim(prefix) {
          // 父页面（DSH 浏览器半）跨源也能让站点打开某个作品：postMessage 桥。
          const bridge =
            'window.addEventListener("message",function(ev){var d=ev.data;' +
            'if(!d||d.type!=="offline-ddr0-open")return;' +
            'try{if(window.ItemViewOrchestrator&&typeof window.ItemViewOrchestrator.resolveAndOpen==="function")' +
            'window.ItemViewOrchestrator.resolveAndOpen(d.itemType||"works",d.id)}catch(e){}});'
          if (!prefix) return `<script>(function(){${bridge}})()</script>`
          const literal = JSON.stringify(prefix)
          return (
            '<script>(function(){' +
            `var P=${literal};` +
            'if(!P)return;' +
            "function fx(u){if(typeof u!=='string'||!u)return u;" +
            "if(u.charAt(0)!=='/')return u;" +
            "if(u.indexOf('//')===0)return u;" +
            "if(u===P||u.indexOf(P+'/')===0)return u;" +
            "return /^\\/(api(\\/|$|\\?)|config\\.json|media\\/)/.test(u)?P+u:u}" +
            'var f=window.fetch;if(f)window.fetch=function(i,o){try{' +
            "if(typeof i==='string')i=fx(i);" +
            'else if(i&&typeof i.url==="string"){var u=fx(i.url);if(u!==i.url)i=new Request(u,i)}' +
            '}catch(e){}return f.call(this,i,o)};' +
            'var o=XMLHttpRequest.prototype.open;' +
            'XMLHttpRequest.prototype.open=function(m,u){try{' +
            "arguments[1]=fx(String(u))}catch(e){}return o.apply(this,arguments)};" +
            bridge +
            '})()</script>'
          )
        }

        function renderIndex(prefix) {
          const stat = fs.statSync(indexFile)
          if (cache.mtime !== stat.mtimeMs || cache.prefix !== prefix) {
            const raw = fs.readFileSync(indexFile, 'utf8')
            let html = raw.includes(SUB_MARKER)
              ? raw.split(SUB_MARKER).join(`var SUB = ${JSON.stringify(prefix)};`)
              : raw
            const shim = prefixShim(prefix) + syncButtonShim(prefix)
            if (shim) {
              const head = /<head[^>]*>/i.exec(html)
              html = head
                ? html.slice(0, head.index + head[0].length) + shim + html.slice(head.index + head[0].length)
                : shim + html
            }
            cache = { mtime: stat.mtimeMs, prefix, body: Buffer.from(html, 'utf8') }
          }
          return cache.body
        }

        function serveIndex(req, res, prefix) {
          let data
          try {
            data = renderIndex(prefix)
          } catch (error) {
            log?.error?.(`offline-ddr0: 读取 index.html 失败: ${error.message}`)
            res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
            res.end('offline-ddr0: static/index.html missing')
            return true
          }
          return sendCached(req, res, {
            buf: data,
            type: 'text/html; charset=utf-8',
            cacheControl: 'no-cache',
            extra: { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' },
          })
        }

        function jsonNotFound(req, res, pathname) {
          const payload = Buffer.from(
            JSON.stringify({ ok: false, error: 'not found', path: pathname }),
            'utf8',
          )
          res.writeHead(404, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': payload.length,
          })
          res.end(req.method === 'HEAD' ? undefined : payload)
          return true
        }

        function sendJson(req, res, status, value) {
          const payload = Buffer.from(JSON.stringify(value), 'utf8')
          // GET/HEAD 的成功响应走 ETag 协商：列表/详情未变时 304，切分区不重传几百 KB。
          if (status === 200 && (req.method === 'GET' || req.method === 'HEAD')) {
            return sendCached(req, res, { buf: payload, type: 'application/json; charset=utf-8', cacheControl: 'no-cache' })
          }
          res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': payload.length,
            'cache-control': 'no-store',
          })
          res.end(req.method === 'HEAD' ? undefined : payload)
          return true
        }

        function readJsonBody(req, maxBytes = 64 * 1024) {
          return new Promise((resolve) => {
            const chunks = []
            let size = 0
            req.on('data', (chunk) => {
              size += chunk.length
              if (size > maxBytes) {
                resolve(null)
                req.destroy()
                return
              }
              chunks.push(chunk)
            })
            req.on('end', () => {
              try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
              } catch {
                resolve(null)
              }
            })
            req.on('error', () => resolve(null))
          })
        }

        // 离线站新版的「外部主题」契约：前端开着 followExt 时每 10s 拉一次
        // /api/theme/sync，只认 light/dark 两值；控制方（DSH 浏览器半）用 POST
        // 把当前明暗推上来。后端镜像没有这个端点，所以由宿主半接管、不反代。
        let externalThemeMode = null

        async function themeSync(req, res) {
          if (req.method === 'GET' || req.method === 'HEAD') {
            return sendJson(req, res, 200, { mode: externalThemeMode })
          }
          if (req.method === 'POST' || req.method === 'PUT') {
            const body = await readJsonBody(req)
            const mode = body && body.mode
            if (mode === 'light' || mode === 'dark') externalThemeMode = mode
            return sendJson(req, res, 200, { ok: true, mode: externalThemeMode })
          }
          return sendJson(req, res, 405, { ok: false, error: 'method not allowed' })
        }

        // 套件统一呈现面（与 capyclaw/conductor 工作台一致）：GET /embed.js + GET /api/surface
        // 嵌入握手。共享宿主只剥 foundation 公共前缀、不剥插件 mount（/offline-ddr0），
        // attachSurface 的精确 app.get(path) 在共享宿主下匹配不到；attachPrefixTolerantSurface
        // 按 splitMount 的 rest 匹配，剥不剥 mount 都正确。先于下面的大 app.use 注册，精确短路。
        attachPrefixTolerantSurface(app, {
          suite: 'capyclaw-works-suite',
          embedPath: resolveConfig(config).sitePath,
          restOf: (req, u) => splitMount(req, u).rest,
        })

        // 前缀已由 service-host 剥掉，这里的 pathname 就是挂载点内的路径。
        app.use((req, res, url) => {
          res.setHeader('Access-Control-Allow-Origin', '*')
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Session-Token')
          if (req.method === 'OPTIONS') {
            res.writeHead(200)
            res.end()
            return true
          }

          const { rest, prefix } = splitMount(req, url)
          if (rest === '/' || rest === '/index.html') return serveIndex(req, res, prefix)
          if (rest === '/api/theme/sync') return themeSync(req, res)

          // 本地作品库：先于镜像/反代，保证本地内容永远可用（不依赖上游）。
          if (rest === '/api/local/endpoint') return sendJson(req, res, 200, endpointInfo(prefix))
          if (rest === '/api/local/sync') return syncApi(req, res)
          if (rest.startsWith('/api/local/')) {
            return localApi(req, res, rest)
          }
          const localDetail = /^\/api\/works\/(\d+)$/.exec(rest)
          if (localDetail) {
            const item = repo.get(localDetail[1]) || wsSource.getItem(localDetail[1])
            if (item) return sendJson(req, res, 200, { status: 'ok', item })
          }
          const localBundle = /^\/api\/works\/works\/(\d+)\/version\/\d+\/js$/.exec(rest)
          if (localBundle) {
            if (repo.get(localBundle[1])) return sendCode(req, res, repo.code(localBundle[1]))
            if (wsSource.has(localBundle[1])) return sendCode(req, res, wsSource.getCode(localBundle[1]))
          }
          // work-store 作品的 PPT 放映面：装饰器代码 / viewSource（幻灯片数据）/ .works 包。
          const wsDecorator = /^\/api\/works\/works\/(\d+)\/version\/\d+\/decorator\.js$/.exec(rest)
          if (wsDecorator && wsSource.has(wsDecorator[1])) {
            const code = wsSource.getDecoratorCode(wsDecorator[1])
            return sendCode(req, res, code || Buffer.from('// 装饰器代码缺失（mirror 未打包）\n', 'utf8'))
          }
          const wsViewSource = /^\/api\/works\/works\/(\d+)\/description-md$/.exec(rest)
          if (wsViewSource && wsSource.has(wsViewSource[1])) {
            return sendJson(req, res, 200, { view_source: wsSource.getViewSource(wsViewSource[1]), description_md: '' })
          }
          const wsBundle = /^\/api\/works\/(\d+)\/bundle$/.exec(rest)
          if (wsBundle && req.method === 'GET' && wsSource.has(wsBundle[1])) {
            return sendText(req, res, wsSource.getBundle(wsBundle[1]) || '')
          }

          // 本地媒体直出（物化进资产仓的图/视频/音频，带 Range 分片）：先于 mirror，
          // 命中即本地字节，外部源失效不影响；仓里没有则交回 mirror/反代。
          if (mediaHandler(req, res, rest)) return true

          // 离线镜像优先：命中即直出，未命中给空载荷；只有镜像目录不存在时
          // （mirror.serve 返回 false）才落到反代。
          const fromMirror = () =>
            mirror.serve(req, res, { pathname: rest, search: url?.search || '', mount: prefix })

          if (rest === '/config.json' || rest === '/api' || rest.startsWith('/api/') || rest.startsWith('/media/')) {
            if (fromMirror()) return true
            return proxy(req, res, url, { mount: prefix, pathname: rest })
          }
          // 离线站不做执行器/LLM，别再让这些路径掉进 SPA 兜底拿到 200 HTML。
          if (rest === '/v1' || rest.startsWith('/v1/')) return jsonNotFound(req, res, rest)
          // 带扩展名的静态资源（favicon 等）：镜像里有就直出，没有再问上游。
          if (path.posix.extname(rest)) {
            if (fromMirror()) return true
            return proxy(req, res, url, { mount: prefix, pathname: rest })
          }
          return serveIndex(req, res, prefix)
        })
      },
    }),
    // 卸载/停用回收 routes() 内部资源（轮询 + SQLite 句柄）。
    // lifecycle-hook 的 start 由 loader 保证执行，onStop 随之登记生效。
    lifecycleHook({
      onStop() {
        const fn = cleanup
        cleanup = null
        try { fn?.() } catch { /* ignore */ }
      },
    }),
  ],
}, import.meta.url)
