/**
 * @capyclaw/ink-capture —— 墨板取图插件（DSH 宿主半，foundation ABI 入口）。
 *
 * 两个接口，都挂在宿主自带的东西上，谁也不新起端口：
 *   own-server@1     HTTP 面挂到宿主网页端口的前缀下（默认 `/plugins/ink-capture-board`）
 *                      /          墨板页面（人手写画）
 *                      /healthz   健康检查
 *   tool-provider@1  把 ink_screenshot / ink_transcribe / ink_status 直接注册进 DSH 工具表，
 *                    不再需要一个固定端口的 MCP 客户端 row（挂前缀后那个 URL 就不成立了）。
 *
 * 监听、前缀与关闭全部归宿主，本插件只提供 handler、工具实现与启停钩子；不自建 http server，
 * 也不往 DSH 页面注入 UI、不修改墨板内容。宿主没有网页端口（`os.web`）时，
 * foundation 会退回 service-host 的独立 loopback origin，此时 /mcp 仍在，旧配置照样能用。
 */
import { createPlugin, ownServer, toolProvider } from '@capyclaw/foundation/abi'

import { INK_TOOLS, startInkService, DEFAULT_PORT } from './lib/server.mjs'

/** 挂在宿主网页端口上的前缀（与 foundation own-server 的默认值一致，显式写出来便于阅读）。 */
const MOUNT = '/plugins/ink-capture-board'

const services = new WeakMap()
let fallbackService
/* own-server 的 start/handler 拿得到宿主信息（挂载前缀、日志、配置），tool-provider 的
 * provide() 在更早的编译期调用，拿不到。同一个插件实例只有一个 config 对象，用最近一次
 * 宿主信息兜住这条时序差。 */
let hostApi = null

function resolveConfig(config) {
  const port = Number(config && config.port)
  return {
    port: Number.isInteger(port) && port >= 0 ? port : DEFAULT_PORT,
    home: (config && config.hostDir) || undefined,
  }
}

/** 每个 config 对象一份服务状态（Cordis 热重载会带同一 config 重新 apply）。 */
function ensure(api) {
  if (api) hostApi = api
  const source = api || hostApi
  const key = source?.config && typeof source.config === 'object' ? source.config : null
  const make = () => {
    const { port, home } = resolveConfig(source?.config)
    const holder = { service: null, starting: null }
    /* 挂到宿主前缀下时对外地址由宿主决定（api.info.url），这里只给 attach 模式一个基准 */
    const baseUrl = source?.embedded && source?.info?.url ? source.info.url : null
    holder.starting = startInkService({
      port,
      home,
      attach: true,
      baseUrl,
      logger: source?.log || console,
    })
      .then((service) => {
        holder.service = service
        return service
      })
      .catch((error) => {
        ;(source?.log || console).error?.(
          '[ink-capture] 墨板服务启动失败:',
          (error && error.message) || error,
        )
        return null
      })
    return holder
  }
  /* stop() 会把 holder.service/starting 置 null（见 ownServer.stop）。Cordis 热重载/
   * 禁用→启用会以同一 config 对象再次 start()，此时必须重建 holder，否则缓存里只剩
   * 一个已停的空壳，服务永久「未就绪」。fresh holder 的 starting 是 promise（非 null），
   * 不会被误判为已停。 */
  const isStopped = (holder) => holder && holder.service === null && holder.starting === null
  if (key) {
    let holder = services.get(key)
    if (!holder || isStopped(holder)) {
      holder = make()
      services.set(key, holder)
    }
    return holder
  }
  if (!fallbackService || isStopped(fallbackService)) fallbackService = make()
  return fallbackService
}

async function ready(api) {
  return ensure(api).starting
}

const handler = async (req, res, api) => {
  const service = await ready(api)
  if (!service) {
    res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: 'ink-capture 未就绪' }))
    return
  }
  /* api.url 是宿主（service-host）已经裁掉挂载前缀的 URL —— 挂在前缀下时 req.url
   * 仍带前缀，必须用裁剪后的这份，否则路由匹配不到。 */
  return service.handler(req, res, api?.url)
}

/** 工具实现：与 HTTP 面共用同一份服务实例，所以墨板页面开着就能取图。 */
async function callTool(name, args) {
  const service = await ready(null)
  if (!service) throw new Error('ink-capture 未就绪：墨板服务没有启动成功')
  return service.callTool(name, args)
}

const TOOL_IMPL = {
  ink_screenshot: (args) => callTool('ink_screenshot', args),
  ink_transcribe: (args) => callTool('ink_transcribe', args),
  ink_status: (args) => callTool('ink_status', args),
}

export const { name, inject, apply, spec } = createPlugin({
  name: 'ink-capture',
  requires: ['os.net@^1', 'os.tools@^1'],
  implements: [
    ownServer({
      id: 'ink-capture-board',
      /* 宿主有网页端口时挂在这个前缀下（不新起端口）；没有时退回独立 origin，
       * 端口由 config.port 决定。 */
      mount: MOUNT,
      port: ({ config }) => resolveConfig(config).port,
      handler,
      start: (api) => ready(api),
      stop: async (api) => {
        /* 直接取缓存 holder（不经 ensure，避免把已停的空壳重新 make 出来）；
         * 已停则幂等返回，不复活服务。 */
        if (api) hostApi = api
        const source = api || hostApi
        const key = source?.config && typeof source.config === 'object' ? source.config : null
        const holder = key ? services.get(key) : fallbackService
        if (!holder) return
        const service = holder.service || (await holder.starting)
        await (service && service.close ? service.close() : undefined)
        holder.service = null
        holder.starting = null
      },
    }),
    toolProvider({
      /* 工具名已经自带 ink_ 前缀，别再叠一层命名空间。 */
      namespace: 'ink-capture',
      prefixNamespace: false,
      provide: () => ({ TOOLS: INK_TOOLS, TOOL_IMPL }),
      instructions: '墨板画面工具：取人会写在画板上的笔迹图形。工具只读取图，不改画面。',
    }),
  ],
}, import.meta.url)
