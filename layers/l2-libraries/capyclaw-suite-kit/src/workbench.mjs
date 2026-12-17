/**
 * 工作台 relay 的运行时骨架（唯一实现）。
 *
 * 2026-11-30 收敛：这份实现原先在 tooling/build/framework/workbench-framework.mjs，由
 * build/bridge-build.mjs 原样拷进每个工作台包的 server/workbench-framework.mjs
 * （8 份副本，改一处要记得改 8 处）。现在只有这一份，住在 @capyclaw/suite-kit；
 * 每个工作台包里的 server/workbench-framework.mjs 退化成构建生成的「包身份适配」
 * 薄壳——它用 import.meta.url 算出自己所在包根，注入 packageDir 并整体转出本模块。
 *
 * A 段（projects/<id>/src）只写业务钩子，不再自己拼 HTTP/MCP/锁/发现/独立入口。
 *
 * 框架职责（A 不再考虑）：
 *   - serviceHost / 内置 createServiceApp 的选择与降级
 *   - 端口复用、单实例锁、优雅关闭、请求超时
 *   - embedded 挂载前缀冲突探测（与骨架 A host.mjs 同款：被占即 bail——回收资源、
 *     写 bail-prefix-taken 台账、抛 code 'prefix-taken'）
 *   - MCP Streamable HTTP handler 装配（registry 形态，与骨架 A mcp.mjs 同形）与契约拒绝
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
 * 窗口不在这里：桌面窗口是基建能力（@capyclaw/portal-hud 主区舞台）。workbench
 * 只提供页面，就绪时把编辑地址记进活动台账；开不开窗由舞台的内容闸与链接拦截决定。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { appendLedger, ledgerFileFor } from '@capyclaw/plugin-kit/ledger'

import { guardRegistry } from './mcp.mjs'

/* 2026-11-30 收敛：本模块的原实现是 tooling/build/framework/workbench-framework.mjs，
 * 由构建脚本原样拷进每个工作台包（8 份副本）。现在它只存在于本包，工作台侧由
 * 构建生成 6 行「包身份适配」薄壳：薄壳用 import.meta.url 算出自己所在包根，
 * 传给 createWorkbench({ packageDir })。运行时逻辑全在这里，不再有副本。 */
const PKG_ROOT_HINT = 'createWorkbench 需要 spec.packageDir（工作台包根目录）；' +
  '不要依赖本模块的 import.meta.url 反推包路径——本模块属于 @capyclaw/suite-kit。'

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
function requirePackageDir(spec) {
  const dir = spec && spec.packageDir
  if (!dir) {
    throw Object.assign(new Error(`[workbench] 缺少 packageDir：${PKG_ROOT_HINT}`), { code: 'E_PACKAGE_DIR' })
  }
  return path.resolve(dir)
}

export function createWorkbench(spec) {
  return async function startRelay(options = {}) {
    const {
      port = spec.port,
      /* embedded 形态：宿主（DSH）把 HTTP 路由借给我们，不监听端口。 */
      webServer = null,
      mountPrefix = spec.mountPrefix || `/capyclaw/${spec.id}`,
      hostDir: hostDirOption = null,
      packageDir = requirePackageDir(spec),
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

    const { createServiceApp } = await import('@capyclaw/service-host/src')

    const contractState = spec.contract
      ? spec.contract.inspect(packageDir, spec.contract.version)
      : { ok: true, checked: 0 }
    if (!contractState.ok) {
      console.error(`[${spec.id}] 契约快照不一致，工具调用将被拒绝:`, spec.contract.describe?.(contractState) || '')
    }

    /* embedded：宿主借了路由就是「进程内嵌入」（作品落 $DSH_HOME/<suite>-sessions），
     * 否则是独立端口形态（落 hostDir/sessions）。2026-12-01 起显式下发，不再让
     * 业务侧去推断「有没有 workspace 后端」——那个后端已随作品底座一起拆掉。 */
    const embedded = !!webServer
    const store = await spec.createStore({ hostDir, backend, packageDir, embedded })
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

    /* 资源闭合：createStore/createAssetStore/prepare 都发生在 listen 之前。任何
     * 「没进入正常服务」的路径（prepare 失败、listen 抛错、复用命中）都必须回收
     * 已创建的资源——否则引擎/仓库泄漏在仍存活的进程里（reused 分支的 stop 是
     * no-op，不会有人替它清理）。外部传入的 assetStore 不归本框架关。 */
    let app
    /* 资产仓库周期 GC：默认只清孤儿临时文件（安全——内容寻址资产被稿件引用，
     * 按龄/LRU 淘汰会毁掉旧稿渲染，必须经 tuning 显式 opt-in）。定时器 unref，
     * 不拖住进程退出；所有关闭路径都要清掉它。 */
    let assetGcTimer = null
    const stopAssetGc = () => { if (assetGcTimer) { clearInterval(assetGcTimer); assetGcTimer = null } }
    let beforeStopRan = false
    const runBeforeStop = async (why) => {
      if (beforeStopRan || !spec.beforeStop) return
      beforeStopRan = true
      try { await spec.beforeStop(ctx) } catch (error) { console.error(`[${spec.id}] ${why}：beforeStop 失败`, error?.message || error) }
    }
    /* 只关资源，不重复 beforeStop / 不碰监听（stop 路径里由调用方决定顺序）。 */
    const closeResourceSet = async (why) => {
      stopAssetGc()
      try { if (!givenAssetStore) await assetStore?.close?.() } catch (error) { console.error(`[${spec.id}] ${why}：assetStore 关闭失败`, error?.message || error) }
      try { await store?.close?.() } catch (error) { console.error(`[${spec.id}] ${why}：store 关闭失败`, error?.message || error) }
      try { await app?.close?.() } catch (error) { console.error(`[${spec.id}] ${why}：app 关闭失败`, error?.message || error) }
    }
    const closeCreatedResources = async (why) => {
      await runBeforeStop(why)
      await closeResourceSet(why)
    }

    /* 业务资源准备（例如浏览器引擎、进程内 session 注入）：失败即启动失败。 */
    if (spec.prepare) {
      try {
        Object.assign(ctx, (await spec.prepare(ctx)) || {})
      } catch (error) {
        await closeCreatedResources('prepare 失败')
        throw error
      }
    }

    const createApp = serviceHost?.createApp ? (opts) => serviceHost.createApp(opts) : createServiceApp
    /* 桥声明（来自 foundation declareBridge）：对外暴露成 bridgeInfo，
     * 供 suite 清单校验与巡检对齐「声明 vs 运行时」。 */
    const bridgeInfo = spec.bridge
      ? { id: spec.bridge.id, protocol: spec.bridge.protocol, model: spec.bridge.model || null, editor: spec.bridge.editor || 'required' }
      : null
    app = createApp({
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
    /* 挂载前缀必须在 route 工厂**之前**可见：稿件/图片路由会把给浏览器的媒体地址
     * 拼成 `<mountPath><basePath>/media/<sha>`；embedded 下晚一步设，就会漏掉
     * `/capyclaw/<ns>`，编辑器和导出取图全部 404（2026-11-10 实测）。 */
    const embeddable = !!(webServer && typeof webServer.register === 'function')
    ctx.mountPath = embeddable ? mountPrefix : ''
    for (const route of spec.routes(ctx) || []) app.use(route)

    const tuning = spec.getTuning ? spec.getTuning() : {}

    /* 前缀冲突与骨架 A（host.mjs）同款探测：先占一下 mountPrefix 再立即释放，被占即 bail。
     * service-host 的 listen 自带「重复前缀 → 降级挂载 + 重试」的阶梯，但那是给「旧实例
     * 正在释放」准备的；前缀真被别的插件占了时，悄悄降级挂载只会让本套件的路由全部 404
     * 而 healthz 照样绿——与骨架 A 一样选择不挂载、写台账、明确报错。 */
    if (embeddable && !probeMountPrefix(webServer, mountPrefix)) {
      await closeCreatedResources('路由前缀被占用')
      const message = `${spec.id}: 路由前缀 ${mountPrefix} 已被占用，本条目不挂载（不影响其它插件）`
      appendLedger({
        source: 'suite-kit',
        name: spec.id,
        phase: 'activate',
        action: 'bail-prefix-taken',
        ok: false,
        mountPath: mountPrefix,
        code: 'prefix-taken',
        message: `路由前缀 ${mountPrefix} 已被占用`,
      }, { file: ledgerFileFor(ctx.profileContext?.dir || process.env.DSH_PROFILE_DIR || null) })
      console.error(`[${spec.id}] ${message}`)
      const error = new Error(message)
      error.code = 'prefix-taken'
      throw error
    }

    let info
    try {
      info = embeddable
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
    } catch (error) {
      /* listen 抛错（端口冲突/锁失败等）同样要回收已建的 store/引擎，
       * 这里在下方 try 之外，旧代码会让它们永久泄漏。 */
      await closeCreatedResources('listen 失败')
      throw error
    }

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
      /* 复用命中：本进程不提供服务，必须回收已创建的 store/引擎等资源，
       * 否则它们泄漏在仍存活的进程里（下面的 stop 是 no-op，无人清理）。 */
      await closeCreatedResources('复用既有实例')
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

    /* 只有真正提供服务的形态才起周期 GC（reused 形态已回收资源，不起定时器）。
     * tuning.assetGcIntervalMs<=0 可整体关闭；maxAgeMs/maxBytes 缺省 0=不按龄/量淘汰。 */
    if (assetStore && typeof assetStore.gc === 'function') {
      const gcIntervalMs = Number(tuning.assetGcIntervalMs ?? 3600000)
      if (gcIntervalMs > 0) {
        const gcOptions = {
          maxAgeMs: Number(tuning.assetGcMaxAgeMs) || 0,
          maxBytes: Number(tuning.assetGcMaxBytes) || 0,
        }
        const runGc = async () => {
          try {
            const result = await assetStore.gc(gcOptions)
            if (result?.removed || result?.orphanTmpRemoved) {
              console.log(`[${spec.id}] 资产 GC：清理 ${result.removed || 0} 项、孤儿临时文件 ${result.orphanTmpRemoved || 0} 个，释放 ${result.freedBytes || 0} 字节`)
            }
          } catch (error) {
            console.error(`[${spec.id}] 资产 GC 失败（下轮再试）:`, error?.message || error)
          }
        }
        assetGcTimer = setInterval(runGc, gcIntervalMs)
        assetGcTimer.unref?.()
        /* 启动即跑一轮：清掉上次进程崩溃留下的孤儿 tmp，不必等第一个周期。 */
        runGc()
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
        /* MCP 装配与骨架 A（mcp.mjs createWorkbenchMcp）同形：registry 形态（活引用），
         * 不再手写 { tools, callTool } 分发。契约守卫套在 registry 的 TOOL_IMPL 视图上：
         * registerTool 之后 tools/list 立刻可见，且守卫对每条调用路径都生效
         * （含宿主 toolHost 自己的 callTool）。工具实现会收到第二个参数 context（{ req }）。 */
        const guarded = guardRegistry(registry, (name) => {
          if (!contractState.ok && !registry.exemptTool?.(name)) {
            throw new Error(
              `契约快照与运行时 major 不一致，已拒绝 ${name}：` +
                `${spec.contract.describe?.(contractState) || ''}。请重装/升级对应 suite 后重试。`,
            )
          }
        })
        const mcpHandler = await assembleMcpHandler(ctx.toolHost, guarded, {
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
        stop: (() => {
          let stopping = null
          return () => {
            if (stopping) return stopping
            stopping = (async () => {
              stopAssetGc()
              if (!ctx.embedded) removeDiscovery(hostDir)
              await runBeforeStop('停止')
              try { await info.stop() } catch (error) { console.error(`[${spec.id}] 停止：info.stop 失败`, error?.message || error) }
              /* 正常停服同样回收 store/assetStore/app——此前只有失败/复用路径关，
               * 正常卸载会泄漏句柄与锁文件（Windows 上还会锁住升级）。 */
              await closeResourceSet('停止')
            })()
            return stopping
          }
        })(),
      }
    } catch (error) {
      try { if (!ctx.embedded) removeDiscovery(hostDir) } catch { /* 忽略 */ }
      await runBeforeStop('启动失败')
      try { await info.stop() } catch { /* 忽略 */ }
      await closeResourceSet('启动失败')
      throw error
    }
  }
}

/**
 * MCP 装配（桥骨架里唯一一处判断）。
 * 宿主注入的 toolHost 带 createMcpHandler → 走它（registry 形态，与骨架 A 同一条路）；
 * 否则降级到 plugin-kit 的底层 createMcpHandler，用「tools 活引用 + callTool 读 TOOL_IMPL」
 * 表达同一份 registry——这正是 @capyclaw/tool-host 的 createMcpHandler 对 plugin-kit 的包装
 * （其实现即 tools = () => registry.TOOLS、按 registry.TOOL_IMPL[name] 分发），所以是同义
 * 降级而不是第二套语义。本包 package.json 未声明 @capyclaw/tool-host 依赖，不直接 import 它。
 */
async function assembleMcpHandler(toolHost, registry, { serverInfo, instructions, maxBodyBytes, maxBatch }) {
  if (toolHost && typeof toolHost.createMcpHandler === 'function') {
    return toolHost.createMcpHandler({ registry, serverInfo, instructions, maxBodyBytes, maxBatch })
  }
  const { createMcpHandler } = await import('@capyclaw/plugin-kit/service/mcp-http')
  return createMcpHandler({
    tools: () => registry.TOOLS,
    callTool: (name, args, context) => {
      const fn = registry.TOOL_IMPL[name]
      if (!fn) throw new Error(`未知工具: ${name}`)
      return fn(args, context)
    },
    serverInfo,
    instructions,
    maxBodyBytes,
    maxBatch,
  })
}

/**
 * 探测挂载前缀是否空闲（与 host.mjs 骨架 A 同款）：register 返回释放函数就立即调用释放。
 * 返回 true = 空闲；register 抛错 = 已被占用。随后 app.listen 同步重新注册同一前缀。
 */
function probeMountPrefix(webServer, mountPrefix) {
  try {
    const release = webServer.register({ kind: 'prefix', path: mountPrefix, handler: () => {} })
    if (typeof release === 'function') release()
    return true
  } catch {
    return false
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
