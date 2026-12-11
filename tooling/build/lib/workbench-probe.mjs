/**
 * 真实内核挂载探针的「内核起法」——与 scripts/test/app-scaffold.test.mjs 共用同一份。
 *
 * 做的事：一个假的 DSH 宿主上下文（只给内核经 ctx.get 取的那几个服务：toolHost / serviceHost /
 * webServer / tools / systemPrompt / logger / profileContext）→ foundation 内核 → 按 DSH 网页端口
 * 语义分发的 http server → 把**真实插件入口** apply 上去 → 取 `<mountPath>/__host__` → 干净释放。
 *
 * 为什么要有它（2026-12-08）：canvas/ppt 的 54 条能力描述符在运行中的宿主上被注册表整批拒收
 * （controlMode 词表不一致），但只体现在 `__host__` 与 warn 日志里——工具「注册成功」、单测全绿、
 * 准入闸没有 controlMode 检查。不依赖运行中的宿主、把真实入口挂进真实内核跑一遍，是唯一能
 * 在仓库里看见这类失败的自动化手段。
 *
 * 跑法：
 *   node tooling/build/check-workbench-conformance.mjs            # 闸（遍历 APPS，打逐面表）
 *   node --test --test-isolation=none scripts/test/workbench-conformance.test.mjs   # 正式测试
 * 两处共用本模块的 locateWorkbenchEntry + probeWorkbench，以及同一份逐 app 期望
 * （lib/workbench-expectations.mjs）——闸与测试对「哪个 app 该有几面」不会有第二种说法。
 *
 * probeWorkbench 除了原有的 __host__ 自检，还返回逐面结果 `faces`（routes / native / routing /
 * http / mcp / descriptors / release）：每个 app 按接入标准自检同样的几面，新 app 零改动复用。
 *
 * 沙箱提示：Windows 沙箱禁止带管道的子进程（EPERM），本模块不起子进程，不受影响。
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { createDshHost, createKernel } from '@capyclaw/foundation/runtime'
import { createServiceHost } from '@capyclaw/service-host/src'
import { createToolHost } from '@capyclaw/tool-host/src'

import { APPS, resolveSuiteDir } from '../apps.mjs'
import { REPO_ROOT } from '../base.mjs'
import { readSurfaceEntry, surfaceLiterals } from './app-shape.mjs'
import { expectFor } from './workbench-expectations.mjs'

const noop = () => undefined
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 轮询到 ready 为真或超时；返回布尔（不 assert，调用方决定怎么报）。 */
export async function pollUntil(ready, timeoutMs = 8000) {
  for (const deadline = Date.now() + timeoutMs; !ready() && Date.now() < deadline;) await pause(25)
  return ready()
}

/**
 * 假的 DSH 宿主上下文。路由与原生工具都记在 Map 里，便于断言「卸载后不留残留」。
 * @param {{ serviceHost?: object, services?: Record<string, unknown> }} [options]
 *   serviceHost：传给 createServiceHost 的选项（如 { hostDir }）；
 *   services：额外经 ctx.get 可取的宿主服务（如 profileContext: { dir }，unkernel 解析数据目录要用）。
 */
export function createFakeDsh({ serviceHost = {}, services: extra = {} } = {}) {
  const toolHost = createToolHost({})
  const serviceHostInstance = createServiceHost(serviceHost)
  const routes = new Map()
  const nativeTools = new Map()
  const services = {
    toolHost,
    serviceHost: serviceHostInstance,
    webServer: {
      register(route) {
        const key = `${route.kind} ${route.path}`
        if (routes.has(key)) throw new Error(`duplicate route ${key}`)
        routes.set(key, route)
        return () => { routes.delete(key) }
      },
    },
    tools: {
      register(tool) {
        nativeTools.set(tool.name, tool)
        return () => { nativeTools.delete(tool.name) }
      },
    },
    systemPrompt: { section: () => noop },
    logger: { debug: noop, info: noop, warn: noop, error: noop },
    ...extra,
  }
  /* 插件 apply 拿到的是 Cordis ctx：内核经 ctx.get 探测宿主服务、os 挂在 ctx 上、副作用经 ctx.effect 登记。 */
  const disposers = []
  const track = (value) => {
    if (typeof value === 'function') disposers.push(value)
    else if (value?.then) return value.then(track)
    return undefined
  }
  const ctx = {
    get: (name) => services[name] || undefined,
    effect: (register) => track(register()),
  }
  const dsh = createDshHost(ctx)
  return {
    ctx,
    track,
    disposePlugin: () => disposers.splice(0).reverse().forEach((off) => { try { off() } catch { /* 已释放 */ } }),
    toolHost,
    serviceHost: serviceHostInstance,
    routes,
    nativeTools,
    /* 活动台账走 portal：不装真门户，免得内核兜底去扫用户真实的 profile。 */
    host: { ...dsh, workbench: () => ({ ...dsh.workbench(), portal: { recordActivity: () => true } }) },
  }
}

/** 按 DSH 网页端口的语义分发：exact 路由优先，其次最长前缀；前缀路由自己剥前缀。 */
export function startDispatch(routes) {
  const rank = (route) => (route.kind === 'exact' ? Number.MAX_SAFE_INTEGER : route.path.length)
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://capyclaw.local')
    const route = [...routes.values()]
      .filter((item) => (item.kind === 'exact'
        ? item.path === pathname
        : pathname === item.path || pathname.startsWith(`${item.path}/`)))
      .sort((a, b) => rank(b) - rank(a))[0]
    if (!route) {
      res.writeHead(404)
      res.end('no route')
      return
    }
    Promise.resolve().then(() => route.handler(req, res)).catch((error) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`${error?.message || error}`)
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(server)
    })
  })
}

export function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    if (!server.listening) return resolve()
    server.close(() => resolve())
  })
}

/**
 * 把真实插件入口经内核挂上：apply 的返回值只是 disposer，拿不到启动结果；这里包一层 os.mount
 * 截住内核句柄，调用方可 `await handle.result()` 拿 { ok, status, error }（失败原因在这里，
 * `kernel.os.report()` 只有状态）。
 * @returns {{ handle: Promise<object> }} handle 在 apply 真正 mount 后 resolve。
 */
export function applyThroughKernel(dsh, kernel, plugin, config) {
  let resolveHandle
  let rejectHandle
  const handle = new Promise((resolve, reject) => { resolveHandle = resolve; rejectHandle = reject })
  /* kernel.os 可能有 getter（report 等），用 Proxy 而不是展开。 */
  const os = new Proxy(kernel.os, {
    get(target, prop, receiver) {
      if (prop === 'mount') {
        return (...args) => {
          const mounted = target.mount(...args)
          resolveHandle(mounted)
          return mounted
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  dsh.ctx.os = os
  try {
    const applied = plugin.apply(dsh.ctx, config)
    if (applied?.then) {
      applied.catch((error) => rejectHandle(error))
    }
  } catch (error) {
    rejectHandle(error)
  }
  return { handle }
}

function describeError(error) {
  if (!error) return null
  if (typeof error === 'string') return error
  const message = error.message || String(error)
  /* AbiError 的 message 本身以 [code] 开头，不再套一层。 */
  return error.code && !message.startsWith(`[${error.code}]`) ? `[${error.code}] ${message}` : message
}

/** 探针期间截住插件自己 console 出来的行（browser 桥的「桥已就绪」等）：成功的 app 不刷屏，失败的 app 附在结果里。 */
function tapConsole(logs) {
  const original = { log: console.log, warn: console.warn, error: console.error }
  const tap = (level) => (...args) => { logs.push(`[${level}] ${args.map((item) => (item instanceof Error ? describeError(item) : String(item))).join(' ')}`) }
  console.log = tap('log')
  console.warn = tap('warn')
  console.error = tap('error')
  return () => Object.assign(console, original)
}

/**
 * 定位一个 app 的工作台入口（闸与测试共用的唯一解析规则）。
 *
 * @param {{ id: string, kind?: string, surface: string }} app 注册表条目（tooling/build/apps.mjs）
 * @returns {{ issue?: string, skip?: string, entryUrl?: string, entryFile?: string, mountPath?: string,
 *            domain?: string, suite?: string, controlMode?: string|null }}
 *   issue：应当修的缺口（产物缺失 / 清单缺表面 / 没有挂载路径）；
 *   skip：结构上不适用（表面入口不是 workbench，如 capyclaw 底座 own-server）。
 */
export function locateWorkbenchEntry(app) {
  const relp = (file) => path.relative(REPO_ROOT, file).replace(/\\/g, '/')
  const suiteDir = resolveSuiteDir(app)
  const manifestFile = path.join(suiteDir, 'dsh-suite.json')
  const hint = app.kind === 'bridge' ? `（先跑 npm run build:${app.id}）` : ''
  if (!fs.existsSync(manifestFile)) return { issue: `缺少 suite 清单 ${relp(manifestFile)}${hint}` }
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  const entry = manifest.packages?.[app.surface]
  if (!entry) return { issue: `清单里没有表面包 ${app.surface}` }
  const packageDir = path.resolve(suiteDir, entry.path || '.')
  if (!fs.existsSync(path.join(packageDir, 'package.json'))) {
    return { issue: `表面包目录不存在 ${relp(packageDir)}${hint}` }
  }
  const shape = readSurfaceEntry({ packageDir })
  if (!shape.abis.includes('workbench')) {
    return { skip: `表面入口是 ${shape.abis.join('/') || '未知接口'}，不是工作台（own-server 等）⇒ 不适用` }
  }
  const literals = surfaceLiterals(shape.text)
  const mountPath = literals.mountPath || manifest.rows?.find((row) => row?.config?.mountPath)?.config.mountPath
  if (!mountPath) return { issue: `入口没有 mountPath 字面量，清单里也没有挂载路径：${relp(shape.file)}` }
  return {
    entryUrl: shape.file,
    entryFile: relp(shape.file),
    mountPath,
    /* 领域名：优先入口字面量，其次 app id（路由卡、模式锁、工具归属都按它对齐）。 */
    domain: literals.domain || app.id,
    suite: literals.suite || app.id,
    controlMode: literals.controlMode || null,
  }
}

export const FACE_NAMES = Object.freeze(['routes', 'native', 'routing', 'http', 'mcp', 'descriptors', 'release'])

function blankFaces(reason) {
  const faces = {}
  for (const name of FACE_NAMES) faces[name] = { ok: false, ran: false, applicable: true, problems: [reason] }
  return faces
}

function face(extra = {}) {
  return { ok: false, ran: false, applicable: true, problems: [], ...extra }
}

/** 一面只有「（适用 + 已跑 + 没有问题）或（app 声明不适用）」才算 ok。 */
function seal(f) {
  f.ok = !f.applicable || (f.ran === true && f.problems.length === 0)
  return f
}

/** MCP Streamable HTTP 既可能回 JSON，也可能回 SSE（若干 data: 行）：都取最后一条消息。 */
async function rpcJson(response) {
  const text = await response.text()
  const line = text.trimStart().startsWith('{')
    ? text
    : text.split(/\r?\n/).filter((item) => item.startsWith('data:')).map((item) => item.slice(5).trim()).pop()
  if (!line) throw new Error(`HTTP ${response.status}，响应里没有 JSON-RPC 消息：${text.slice(0, 160)}`)
  return JSON.parse(line)
}

function textOf(result) {
  return (result?.content || []).map((item) => item?.text ?? '').filter(Boolean).join('\n')
}

/** MCP 面以「未知工具 / 路由不对」拒绝时的文案；业务校验失败（参数不合法、契约快照）不算路由问题。 */
const ROUTING_REJECTION = /未知工具|路由|no route|not found|unknown tool/i

const STANDARD = 'docs/APP-STANDARD.md'

/**
 * 探一个工作台：独立临时 hostDir / profileDir + 独立内核，挂载 → 取 __host__ → 逐面自检 → 释放 → 关内核。
 * 不碰用户真实的 ~/.dsh。失败不影响调用方继续探下一个。
 *
 * @param {{ id: string }} app
 * @param {{ entryUrl: string, mountPath: string, timeoutMs?: number, config?: object, services?: Record<string, unknown>,
 *          services?: Record<string, unknown> | ((ctx: { app: object, hostDir: string, profileDir: string }) => object | Promise<object>),
 *          domain?: string, suite?: string, expect?: { tools?: 'none'|number|'any', mcp?: boolean } }} options
 *   services：额外的宿主服务；是函数时在探针内调用（拿得到临时 hostDir / profileDir），抛错算该 app 挂载失败；
 *   domain / suite 缺省都取 app id（locateWorkbenchEntry 会从入口字面量取出来传进来）；
 *   expect 缺省取 lib/workbench-expectations.mjs 里该 app 的声明（没声明 = 至少 1 个工具、提供 MCP 面）。
 * @returns {Promise<{ app: string, ok: boolean, conformant: boolean, status: string, error: string|null,
 *            payload: object|null, tools: object, descriptors: object, faces: object, logs: string[] }>}
 *   ok：沿用旧语义（__host__ 200 且 ok === true）——现有调用方不受影响；
 *   conformant：faces 里每一面都 ok（app 声明为不适用的面不计）。
 */
export async function probeWorkbench(app, {
  entryUrl, mountPath, timeoutMs = 60_000, config = {}, services = {}, domain = app.id, suite = app.id, expect,
} = {}) {
  const expected = expectFor(app.id, expect, app)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `wb-probe-${app.id}-`))
  const hostDir = path.join(tmp, 'host')
  const profileDir = path.join(tmp, 'profile')
  fs.mkdirSync(hostDir)
  fs.mkdirSync(profileDir)
  const result = {
    app: app.id,
    mountPath,
    ok: false,
    conformant: false,
    status: 'pending',
    error: null,
    payload: null,
    tools: { registered: [], errors: [], path: 'none' },
    descriptors: { registered: 0, errors: [] },
    faces: blankFaces('没有挂载成功，逐面自检未执行'),
    logs: [],
  }
  const untap = tapConsole(result.logs)
  let dsh = null
  let kernel = null
  let server = null
  const deadline = new Promise((_, reject) => {
    setTimeout(() => reject(new Error(`探针超时（${timeoutMs}ms）：${app.id} 没有在期限内就绪`)), timeoutMs).unref?.()
  })
  try {
    /* services 可以是对象，也可以是工厂：工厂拿到本次探针的临时目录（每个 app 独立，不串数据）。 */
    const extraServices = typeof services === 'function' ? await services({ app, hostDir, profileDir }) : services
    dsh = createFakeDsh({ serviceHost: { hostDir }, services: { profileContext: { dir: profileDir }, ...extraServices } })
    kernel = createKernel(dsh.ctx, {}, { host: dsh.host })
    server = await startDispatch(dsh.routes)
    const origin = `http://127.0.0.1:${server.address().port}`
    const plugin = await import(pathToFileURL(entryUrl).href)
    const { handle } = applyThroughKernel(dsh, kernel, plugin, { hostDir, profileDir, ...config })
    const mounted = await Promise.race([handle, deadline])
    const settled = await Promise.race([mounted.result(), deadline])
    result.status = settled.status
    if (!settled.ok) {
      result.error = describeError(settled.error) || `插件 ${mounted.name} 未就绪（${settled.status}）`
      return result
    }
    const { faces } = result
    const get = async (routePath) => {
      const response = await Promise.race([fetch(`${origin}${routePath}`), deadline])
      return { status: response.status, text: await Promise.race([response.text(), deadline]) }
    }
    const parse = (text) => { try { return JSON.parse(text) } catch { return null } }
    const snippet = (text) => String(text).replace(/\s+/g, ' ').slice(0, 200)

    /* 面 1：路由。前缀路由承 HTTP 面；四条 exact 路由是内核替所有工作台统一装配的表面协议。 */
    {
      const f = face()
      const routeKeys = [
        `prefix ${mountPath}`,
        `exact ${mountPath}/__host__`,
        `exact ${mountPath}/embed.js`,
        `exact ${mountPath}/visibility.js`,
        `exact ${mountPath}/api/surface`,
      ]
      const keys = [...dsh.routes.keys()]
      const missing = routeKeys.filter((key) => !dsh.routes.has(key))
      const prefixCount = [...dsh.routes.values()].filter((route) => route.kind === 'prefix').length
      if (missing.length) f.problems.push(`缺路由 ${missing.join('，')}；实际注册：${keys.join(' | ') || '无'}。修法：入口经内核 os.workbench 挂载（workbench@1），前缀路由由工作台自己注册，见 ${STANDARD} §2 / docs/spec/plugin-abi.md §4.11`)
      if (prefixCount !== 1) f.problems.push(`前缀路由应恰好 1 条（${mountPath}），实际 ${prefixCount} 条`)
      faces.routes = seal({ ...f, ran: true, keys, expected: routeKeys, missing, prefixCount })
    }

    /* 面 2：原生工具面。期望来自 app 的声明（hasTools:false ⇒ 'none'；wall 退役前是唯一实例）。 */
    {
      const f = face()
      const names = [...dsh.nativeTools.keys()]
      if (expected.tools === 'none') {
        if (names.length) f.problems.push(`声明了 hasTools:false（不暴露工具面），却注册了原生工具：${names.join(', ')}`)
      } else if (typeof expected.tools === 'number') {
        if (names.length !== expected.tools) f.problems.push(`原生工具应 ${expected.tools} 个，实际 ${names.length} 个（${names.join(', ') || '无'}）`)
      } else if (!names.length) {
        f.problems.push(`没有注册任何原生工具，而 app 没有声明 hasTools:false；修法：要么注册工具面，要么在 capyclaw.app.json 写 "hasTools": false，见 ${STANDARD} §2`)
      }
      faces.native = seal({ ...f, ran: true, names, expected: expected.tools })
    }

    /* 面 3：路由卡。走 tool-host 领域的工具面必须有卡，领域要能被模式锁识别（docs/reference/capability-routing.md）。 */
    {
      const applicable = expected.tools !== 'none'
      const f = face({ applicable, domain, card: null, knownKind: false })
      if (applicable) {
        const list = typeof dsh.toolHost.routingList === 'function' ? dsh.toolHost.routingList() : []
        const card = list.find((entry) => entry.domain === domain) || null
        const knownKind = !!dsh.toolHost.modeGate?.knownKinds().includes(domain)
        if (!card) {
          f.problems.push(`路由表里没有领域 ${domain} 的卡；修法：注册工具面时声明 ROUTING——createRegistry(caps, { domain, routing }) 或 modeGate.declareRouting('${domain}', ROUTING)，见 docs/reference/capability-routing.md`)
        } else {
          const entryTools = card.entryTools || []
          const native = new Set(dsh.nativeTools.keys())
          const ghost = entryTools.filter((name) => !native.has(name))
          if (!entryTools.length) f.problems.push(`路由卡 ${domain} 的 entryTools 为空`)
          if (ghost.length) f.problems.push(`路由卡 ${domain} 的 entryTools 指向没注册的工具：${ghost.join(', ')}`)
          if (!card.skill) f.problems.push(`路由卡 ${domain} 没写 skill（先加载的技能）`)
          if (!card.notFor?.length) f.problems.push(`路由卡 ${domain} 没写 notFor（明确不适用项）`)
        }
        if (!knownKind) f.problems.push(`模式锁不认识领域 ${domain}（modeGate.knownKinds() 不含它）`)
        f.card = card ? { domain: card.domain, entryTools: card.entryTools, skill: card.skill, notFor: card.notFor } : null
        f.knownKind = knownKind
      }
      faces.routing = seal({ ...f, ran: true })
    }

    /* 面 4：HTTP。经真实 server 分发，走的是 DSH 网页端口的同一种路由语义。 */
    {
      const f = face({ checks: [] })
      const check = (name, ok, detail) => {
        f.checks.push({ name, ok: !!ok, detail })
        if (!ok) f.problems.push(`${name}：${detail}`)
      }
      const host = await get(`${mountPath}/__host__`)
      const payload = parse(host.text)
      check('__host__', host.status === 200 && payload?.ok === true, `HTTP ${host.status}，ok=${payload?.ok}，原文 ${snippet(host.text)}`)
      result.payload = payload
      result.status = host.status === 200 ? 'ready' : `http ${host.status}`
      result.tools = payload?.tools || result.tools
      result.descriptors = payload?.descriptors || result.descriptors
      result.ok = host.status === 200 && payload?.ok === true
      if (!result.ok && !result.error) {
        result.error = `__host__.ok=${payload?.ok}（tools.errors ${result.tools.errors?.length || 0}，descriptors.errors ${result.descriptors.errors?.length || 0}）`
      }

      const surface = await get(`${mountPath}/api/surface`)
      const handshake = parse(surface.text)
      const want = { suite, embeddable: true, embedPath: mountPath }
      const wrong = Object.entries(want).filter(([key, value]) => handshake?.[key] !== value)
      if (!handshake?.surfaceLifecycleVersion) wrong.push(['surfaceLifecycleVersion', '非空'])
      check('api/surface 握手', surface.status === 200 && !wrong.length, `HTTP ${surface.status}，期望 suite=${suite} / embeddable=true / embedPath=${mountPath} / surfaceLifecycleVersion 非空，不符：${wrong.map(([key]) => key).join('，') || '无'}；原文 ${snippet(surface.text)}`)

      const embed = await get(`${mountPath}/embed.js`)
      check('embed.js', embed.status === 200 && embed.text.includes('CapyclawEmbed'), `HTTP ${embed.status}，应含 CapyclawEmbed（内核那一份）`)
      const visibility = await get(`${mountPath}/visibility.js`)
      check('visibility.js', visibility.status === 200 && visibility.text.includes('CapyclawVisibility'), `HTTP ${visibility.status}，应含 CapyclawVisibility（内核那一份）；修法：direct 型 ui/index.html 接内核 visibility.js，见 ${STANDARD} §5`)
      const index = await get(`${mountPath}/`)
      check('首页', index.status === 200, `HTTP ${index.status}，${snippet(index.text)}`)
      faces.http = seal({ ...f, ran: true, surfaceLifecycleVersion: handshake?.surfaceLifecycleVersion ?? null })
    }

    /* 面 5：MCP。initialize → tools/list → 对第一个工具 tools/call（参数 {}）。 */
    {
      const applicable = expected.mcp !== false && expected.tools !== 'none'
      const f = face({ applicable, tool: null, isError: null, text: null })
      if (!applicable) {
        f.note = expected.mcp === false ? 'app 声明不提供 MCP 面' : '没有工具面 ⇒ 不提供 MCP 面'
      } else {
        const post = (payload, session = null) => fetch(`${origin}${mountPath}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...(session ? { 'mcp-session-id': session } : {}),
          },
          body: JSON.stringify({ jsonrpc: '2.0', ...payload }),
        })
        const init = await Promise.race([post({ id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'workbench-conformance', version: '0' } } }), deadline])
        if (init.status !== 200) {
          f.problems.push(`POST ${mountPath}/mcp initialize HTTP ${init.status}（${snippet(await init.text())}）：MCP 面没挂或路径不对；修法：经 suite-kit attachMcpRoute(app, handler, { guard }) 挂到 POST /mcp`)
        } else {
          const session = init.headers.get('mcp-session-id')
          let names = []
          try {
            names = ((await rpcJson(await Promise.race([post({ id: 1, method: 'tools/list' }, session), deadline]))).result?.tools || []).map((tool) => tool.name)
          } catch (error) {
            f.problems.push(`tools/list 失败：${describeError(error)}`)
          }
          f.tools = names
          if (init.status === 200 && !names.length && !f.problems.length) f.problems.push('tools/list 为空：MCP 面挂上了但没有工具')
          if (names.length) {
            f.tool = names[0]
            /* 工具实现可能真去起后端（unkernel 会起 wasm Linux）：单次调用另有上限，超时记为问题但不拖垮探针。 */
            const callLimit = Math.min(timeoutMs, 20_000)
            let timer
            try {
              const call = await Promise.race([
                post({ id: 2, method: 'tools/call', params: { name: names[0], arguments: {} } }, session),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`tools/call ${names[0]} 在 ${callLimit}ms 内没有返回（参数 {}）`)), callLimit) }),
              ])
              if (call.status !== 200) {
                f.problems.push(`tools/call HTTP ${call.status}（${snippet(await call.text())}）：路由不对`)
              } else {
                const parsed = await rpcJson(call)
                const outcome = parsed.result || null
                f.text = snippet(textOf(outcome))
                f.isError = outcome?.isError === true
                if (parsed.error) f.problems.push(`tools/call 返回 JSON-RPC error：${snippet(JSON.stringify(parsed.error))}`)
                if (!outcome) f.problems.push(`tools/call 没有返回 JSON-RPC result：${snippet(JSON.stringify(parsed))}`)
                if (f.isError && ROUTING_REJECTION.test(f.text)) f.problems.push(`tools/call ${names[0]} 被拒（路由不对）：${f.text}`)
              }
            } catch (error) {
              f.problems.push(`tools/call 失败：${describeError(error)}`)
            } finally {
              clearTimeout(timer)
            }
          }
        }
      }
      faces.mcp = seal({ ...f, ran: true })
    }

    /* 面 6：描述符。沿用 __host__.descriptors：注册数与被注册表拒收的条目。 */
    {
      const f = face({ registered: result.descriptors.registered ?? 0 })
      for (const message of result.tools.errors || []) f.problems.push(`工具注册错误：${snippet(message)}`)
      for (const message of result.descriptors.errors || []) f.problems.push(`描述符注册错误：${snippet(message)}`)
      faces.descriptors = seal({ ...f, ran: true })
    }

    result.conformant = FACE_NAMES.every((name) => faces[name].ok)
    return result
  } catch (error) {
    result.status = 'failed'
    result.error = describeError(error)
    return result
  } finally {
    untap()
    let dshBroken = false
    try { dsh?.disposePlugin() } catch { dshBroken = true }
    /* 桥型宿主在释放时会自己 console「桥已停止」等：探针表不该被这些行打断，吞掉再还给调用方。 */
    const late = []
    const untapLate = tapConsole(late)
    let released = true
    if (dsh) released = await pollUntil(() => dsh.routes.size === 0 && dsh.nativeTools.size === 0, 5000)
    if (dsh) {
      /* 释放面：一个 app 卸载后不留路由、不留原生工具。挂载本身就没成功的，这一面保持「未执行」。 */
      if (result.status !== 'pending' && result.status !== 'failed') {
        const f = face()
        const restRoutes = [...dsh.routes.keys()]
        const restTools = [...dsh.nativeTools.keys()]
        if (!released || dshBroken) {
          f.problems.push(`释放后仍有残留${dshBroken ? '（dispose 抛错）' : ''}：路由 ${restRoutes.join(' | ') || '无'}；原生工具 ${restTools.join(' | ') || '无'}；修法：所有副作用经 ctx.effect 登记 disposers，见 docs/spec/plugin-abi.md §五`)
        }
        result.faces.release = seal({ ...f, ran: true, routes: restRoutes, nativeTools: restTools })
        result.conformant = FACE_NAMES.every((name) => result.faces[name].ok)
      }
    }
    try { await kernel?.dispose?.() } catch { /* 内核释放失败不改变探针结论 */ }
    if (server) await closeServer(server)
    untapLate()
    if (!result.faces.release?.ok && late.length) result.logs.push(...late)
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}
