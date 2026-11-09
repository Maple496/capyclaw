/**
 * B 段提供的运行时框架：工作台 relay 的骨架。
 *
 * 这个文件由 build/bridge-build.mjs 从本目录拷进每个包的 server/workbench-framework.mjs。
 * A 段（projects/<id>/src）只写业务钩子，不再自己拼 HTTP/MCP/锁/发现/独立入口。
 *
 * 框架职责（A 不再考虑）：
 *   - serviceHost / 内置 createServiceApp 的选择与降级
 *   - 端口复用、单实例锁、优雅关闭、请求超时
 *   - MCP Streamable HTTP handler 装配与契约拒绝
 *   - 对象仓库（/assets）兜底
 *   - bridge.json 发现文件写入与清理
 *   - 独立运行入口（node server/relay.mjs --port --dir）
 *
 * A 段职责（全部是业务决策）：
 *   prepare / createStore / routes / health / metrics / tools / instructions / getTuning
 *
 * 两种承载形态，都由框架决定，A 段不选端口：
 *   embedded（默认，DSH 宿主进程内）—— 传 `webServer`，应用挂到宿主 HTTP 路由的
 *     前缀下（默认 `/capyclaw/<id>`），**不监听任何端口**，生命周期随 DSH。
 *   standalone（仅开发/测试）—— 没传 `webServer` 时按 `port` 自己监听 loopback。
 *
 * 窗口不在这里：桌面小窗是基建能力（@capyclaw/portal），由 broker / MCP 桥在
 * 服务就绪那一刻按 services.json 的 `window` 声明开窗，workbench 只提供页面。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 返回与历史签名兼容的 startRelay。
 *
 * spec:
 *   id / title / packageVersion / contractVersion
 *   port / basePath / homeEnv / defaultHome
 *   getTuning()                   调优参数（A 的业务模块；缺省用框架默认值）
 *   contract                      { version, inspect(dir, version), describe(state) }
 *   createStore({ hostDir, backend, packageDir }) => store
 *   createAssetStore({ hostDir }) => assetStore | null
 *   prepare(ctx)                  => 额外业务资源（例如浏览器引擎），合并进 ctx
 *   routes(ctx)                   => route[]（业务路由，按声明顺序挂载）
 *   health(ctx) / metrics(ctx)    业务健康与指标
 *   tools(ctx)                    => { TOOLS, TOOL_IMPL, CAPABILITIES, exemptTool? }
 *   instructions(ctx)             => string
 *   onListening(ctx, info, url)   监听后、装载工具前（设 URL 环境变量、崩溃恢复）
 *   resultExtras(ctx)             追加进返回对象的字段（历史形状兼容）
 *   beforeStop(ctx)               停服前的业务清理（例如关浏览器）
 */
export function createWorkbench(spec) {
  return async function startRelay(options = {}) {
    const {
      port = spec.port,
      /* embedded 形态：宿主（DSH）把 HTTP 路由借给我们，不监听端口。 */
      webServer = null,
      mountPrefix = spec.mountPrefix || `/capyclaw/${spec.id}`,
      hostDir: hostDirOption = null,
      packageDir = spec.packageDir || PKG_ROOT,
      scanLimit = 50,
      lockFile,
      strictPort = false,
      allowReuse = true,
      backend = null,
      assetStore: givenAssetStore = null,
      assetService = null,
      capabilities = null,
      serviceHost = null,
      toolHost = null,
      editorHost = null,
      ...extra
    } = options

    /* 承载形态决定状态目录：embedded 归 DSH 的 `~/.dsh/workbenches/<id>`，
     * standalone（开发/测试）沿用历史 `~/.dsh-<id>-bridge` 之类的位置。 */
    const hostDir = hostDirOption
      || (spec.homeEnv && process.env[spec.homeEnv])
      || (webServer
        ? path.join(os.homedir(), '.dsh', 'workbenches', spec.id)
        : path.join(os.homedir(), spec.defaultHome || `.dsh-${spec.id}`))

    const { createServiceApp } = await import('./shared/service-host.mjs')
    const { createMcpHandler } = await import('./shared/kit/service/mcp-http.mjs')

    const contractState = spec.contract
      ? spec.contract.inspect(packageDir, spec.contract.version)
      : { ok: true, checked: 0 }
    if (!contractState.ok) {
      console.error(`[${spec.id}] 契约快照不一致，工具调用将被拒绝:`, spec.contract.describe?.(contractState) || '')
    }

    const store = await spec.createStore({ hostDir, backend, packageDir })
    let assetStore = givenAssetStore
    if (!assetStore && !assetService && spec.createAssetStore) {
      try {
        assetStore = spec.createAssetStore({ hostDir })
      } catch (error) {
        console.error(`[${spec.id}] 对象仓库不可用（/assets 将返回 503）:`, error.message)
      }
    }

    const ctx = {
      id: spec.id, hostDir, store, capabilities, contractState, packageDir,
      serviceHost, toolHost, editorHost, assetService, ...extra,
    }
    Object.defineProperty(ctx, 'assetStore', { get: () => assetStore, enumerable: true })

    /* 业务资源准备（例如浏览器引擎、进程内 session 注入）：失败即启动失败。 */
    if (spec.prepare) Object.assign(ctx, (await spec.prepare(ctx)) || {})

    const createApp = serviceHost?.createApp ? (opts) => serviceHost.createApp(opts) : createServiceApp
    /* 桥声明（来自 foundation declareBridge）：对外暴露成 bridgeInfo，
     * 供 suite 清单校验与巡检对齐「声明 vs 运行时」。 */
    const bridgeInfo = spec.bridge
      ? { id: spec.bridge.id, protocol: spec.bridge.protocol, model: spec.bridge.model || null, editor: spec.bridge.editor || 'required' }
      : null
    const app = createApp({
      id: spec.id,
      title: spec.title,
      version: spec.packageVersion,
      contractVersion: spec.contractVersion,
      health: () => ({
        ...(bridgeInfo ? { bridgeInfo } : {}),
        ...(spec.health ? spec.health(ctx) : {}),
        contractsOk: contractState.ok,
        contractsChecked: contractState.checked,
      }),
      metrics: () => (spec.metrics ? spec.metrics(ctx) : []),
    })

    /* routes 里可能要用 app 本身（例如公共 asset-service 的 mount）。 */
    ctx.app = app
    for (const route of spec.routes(ctx) || []) app.use(route)

    const tuning = spec.getTuning ? spec.getTuning() : {}
    const embeddable = webServer && typeof webServer.register === 'function'
    const info = embeddable
      ? await app.listen({
          webServer,
          basePath: mountPrefix,
          requestTimeoutMs: Number(tuning.httpRequestTimeoutMs) || 30000,
          headersTimeoutMs: Number(tuning.httpHeadersTimeoutMs) || 10000,
          keepAliveTimeoutMs: Number(tuning.httpKeepAliveTimeoutMs) || 5000,
        })
      : await app.listen({
          port,
          hostDir,
          scanLimit,
          lockFile: lockFile || path.join(hostDir, '.relay-instance.lock'),
          strictPort,
          allowReuse,
          discoveryFile: '',
          requestTimeoutMs: Number(tuning.httpRequestTimeoutMs) || 30000,
          headersTimeoutMs: Number(tuning.httpHeadersTimeoutMs) || 10000,
          keepAliveTimeoutMs: Number(tuning.httpKeepAliveTimeoutMs) || 5000,
        })

    /* info.url 在 embedded 下已经是「origin + 挂载前缀」，standalone 下是 origin。
     * 业务只认 ctx.editorUrl / ctx.url（接口基址），不需要知道端口或前缀。 */
    const base = info.url
    const url = `${base}${spec.basePath || ''}`
    ctx.port = info.port
    ctx.embedded = info.mode === 'embedded'
    ctx.origin = info.mode === 'embedded' ? `http://127.0.0.1:${info.port}` : info.url
    ctx.mountPath = info.mode === 'embedded' ? new URL(base).pathname.replace(/\/$/, '') : ''
    ctx.editorUrl = `${base}/`
    ctx.url = url

    if (info.reused) {
      return {
        url,
        editorUrl: ctx.editorUrl,
        port: info.port,
        mode: info.mode || 'standalone',
        reused: true,
        ...(spec.resultExtras ? spec.resultExtras(ctx) : {}),
        stop: async () => {},
      }
    }

    try {
      /* 业务钩子：设置 URL 环境变量、崩溃恢复等（必须在工具装载之前）。 */
      if (spec.onListening) await spec.onListening(ctx, info, url)

      if (spec.tools) {
        const registry = (await spec.tools(ctx)) || {}
        const TOOLS = registry.TOOLS || []
        ctx.tools = TOOLS
        ctx.toolsRegistry = registry
        const mcpHandler = createMcpHandler({
          tools: TOOLS,
          callTool: (name, args) => {
            if (!contractState.ok && !registry.exemptTool?.(name)) {
              throw new Error(
                `契约快照与运行时 major 不一致，已拒绝 ${name}：` +
                  `${spec.contract.describe?.(contractState) || ''}。请重装/升级对应 suite 后重试。`,
              )
            }
            const impl = registry.TOOL_IMPL[name]
            if (!impl) throw new Error('未知工具: ' + name)
            return impl(args)
          },
          serverInfo: { name: spec.id, version: spec.packageVersion },
          instructions: spec.instructions ? spec.instructions(ctx) : undefined,
          maxBodyBytes: Number(tuning.bodyLimitBytes) || 12 * 1024 * 1024,
          maxBatch: Number(tuning.mcpBatchLimit) || 100,
        })
        ctx.getMcpHandler = () => mcpHandler
      }

      spec.onStarted?.({ url, port: info.port, hostDir, store, ctx })
      /* 独立端口形态才写发现文件；embedded 的生命周期由宿主 ctx.effect 管。 */
      if (!ctx.embedded) writeDiscovery(hostDir, spec.id, url, info.port)
      return {
        url,
        editorUrl: ctx.editorUrl,
        port: info.port,
        mode: info.mode || 'standalone',
        reused: false,
        tools: ctx.toolsRegistry || null,
        ...(spec.resultExtras ? spec.resultExtras(ctx) : {}),
        stop: async () => {
          if (!ctx.embedded) removeDiscovery(hostDir)
          if (spec.beforeStop) await spec.beforeStop(ctx)
          await info.stop()
        },
      }
    } catch (error) {
      try { if (!ctx.embedded) removeDiscovery(hostDir) } catch { /* 忽略 */ }
      try { if (spec.beforeStop) await spec.beforeStop(ctx) } catch { /* 忽略 */ }
      try { await info.stop() } catch { /* 忽略 */ }
      throw error
    }
  }
}

/** 独立运行入口：node server/relay.mjs --port <n> --dir <hostDir>（符号链接安装下也判得准）。 */
export function runIfMain(moduleUrl, main) {
  if (!process.argv[1]) return false
  let isMain = false
  try {
    isMain = fs.realpathSync(path.resolve(process.argv[1])) === fileURLToPath(moduleUrl)
  } catch {
    isMain = path.resolve(process.argv[1]) === fileURLToPath(moduleUrl)
  }
  if (!isMain) return false
  const arg = (flag, fallback) => {
    const i = process.argv.indexOf(flag)
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
  }
  main({ port: Number(arg('--port', undefined)) || undefined, dir: arg('--dir', undefined) })
  return true
}

function writeDiscovery(hostDir, id, url, port) {
  try {
    fs.mkdirSync(hostDir, { recursive: true })
    fs.writeFileSync(path.join(hostDir, 'bridge.json'), JSON.stringify({
      bridge: id, url, port, pid: process.pid, updated: new Date().toISOString(),
    }, null, 2))
  } catch { /* 发现文件写失败不影响服务 */ }
}

function removeDiscovery(hostDir) {
  const file = path.join(hostDir, 'bridge.json')
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (data.pid === process.pid) fs.rmSync(file, { force: true })
  } catch { /* 不存在或不是本进程写的 */ }
}
