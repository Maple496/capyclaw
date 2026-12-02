#!/usr/bin/env node
/**
 * L8 单端口会话界面层：把「组件协同 / 每会话一个界面 / 状态跨重启 / 不再端口混乱」
 * 放在**一个真 HTTP 端口**上一次性验完。
 *
 * 这一层和其它层的分工：
 *   L7 证明「套件 workbench 挂到宿主前缀、工具进宿主表」（一个套件一个假宿主）；
 *   L8 证明「几套基建同时在场时仍然只有那一个端口」，且会话是**一级地址**：
 *     1. foundation 内核 + service-host + own-server@1 挂到宿主端口前缀（不新起端口）；
 *     2. tool-provider@1 的工具落进同一张宿主工具表；
 *     3. gateway 插件挂到同一宿主：`/s/<会话id>/` 是会话界面，
 *        两个会话发布会同名产物互不覆盖，删一个不动另一个；
 *     4. 会话状态写在会话 id 上：换进程重新读盘，状态与产物都还在；
 *     5. 地址里永远没有端口；关掉插件后路由与工具注册清零、监听句柄数回到基线；
 *     6. 去重是**运行时事实**：gateway 用的 mimeFor/escapeHtml 与 plugin-kit 是同一个函数。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

import { ROOT, Recorder } from './harness.mjs'

const {
  BASE, CONTROL, describeSession, escapeHtml: gatewayEscapeHtml,
} = await import(pathToFileURL(path.join(ROOT, 'layers/l1-drivers/capyclaw-gateway/lib/index.mjs')).href)
/* MIME 表由 paths.mjs 从 plugin-kit 再导出：拿它写 content-type，等于顺手验一次去重。 */
const { mimeFor: gatewayMimeFor } = await import(
  pathToFileURL(path.join(ROOT, 'layers/l1-drivers/capyclaw-gateway/lib/paths.mjs')).href
)
const { mimeFor: kitMimeFor, escapeHtml: kitEscapeHtml } = await import(
  pathToFileURL(path.join(ROOT, 'layers/l0-foundation/capyclaw-plugin-kit/src/util/http.mjs')).href
)
const { createKernel } = await import(pathToFileURL(path.join(ROOT, 'layers/l0-foundation/capyclaw-foundation/lib/kernel.mjs')).href)
const { createPlugin, ownServer, toolProvider } = await import(
  pathToFileURL(path.join(ROOT, 'layers/l0-foundation/capyclaw-foundation/abi/index.mjs')).href
)
const { createServiceHost } = await import(pathToFileURL(path.join(ROOT, 'layers/l1-drivers/capyclaw-service-host/src/index.mjs')).href)

/** 进程里正在 listen 的 http server 数量——「又偷偷起了一个端口」最直接的证据。 */
function listeningServers() {
  return process._getActiveHandles()
    .filter((handle) => handle && handle.constructor && handle.constructor.name === 'Server' && handle.listening)
    .length
}

function createToolService() {
  const tools = new Map()
  return {
    registered: tools,
    get: (name) => tools.get(name),
    register(target, options = {}) {
      if (target && Array.isArray(target.TOOLS)) {
        const prefix = options.namespace ? `${options.namespace}_` : ''
        const impls = target.TOOL_IMPL || {}
        /* 真实 tool-host 用 TOOL_IMPL 给每个工具生成 execute（tool-provider 只声明元数据）；
           gateway 2026-12-02 从 raw 迁到标准接口后走的就是这条注册路径。 */
        const added = target.TOOLS.map((tool) => {
          const name = `${prefix}${tool.name}`
          const impl = impls[tool.name]
          tools.set(name, typeof impl === 'function'
            ? { ...tool, execute: (args, exec) => impl(args, exec) }
            : tool)
          return name
        })
        return () => {
          for (const name of added) tools.delete(name)
        }
      }
      if (target && typeof target.name === 'string') {
        tools.set(target.name, target)
        return () => tools.delete(target.name)
      }
      throw new Error('tools.register：只认单个工具或 { TOOLS } 注册表')
    },
  }
}

/** 真宿主端口：一个 http server + 真路由表（exact 优先、prefix 取最长）。 */
async function createHost() {
  const routes = []
  const webServer = {
    port: 0,
    register(route) {
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index >= 0) routes.splice(index, 1)
      }
    },
  }
  const server = createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    const exact = routes.find((route) => route.kind === 'exact' && route.path === pathname)
    if (exact) return exact.handler(req, res)
    const prefix = routes
      .filter((route) => route.kind === 'prefix' && (pathname === route.path || pathname.startsWith(`${route.path}/`)))
      .sort((a, b) => b.path.length - a.path.length)[0]
    if (prefix) return prefix.handler(req, res)
    res.statusCode = 404
    res.end('host: no route')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  webServer.port = server.address().port
  /* 真宿主（dsh）会给 getOrigin；网关用它算「能直接点开的 open」，但落盘只存相对 url。 */
  webServer.getOrigin = () => `http://127.0.0.1:${webServer.port}`
  return {
    origin: `http://127.0.0.1:${webServer.port}`,
    port: webServer.port,
    routes,
    webServer,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

const logger = { debug() {}, info() {}, warn() {}, error() {} }

async function getText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) })
  return { status: response.status, type: response.headers.get('content-type') || '', text: await response.text() }
}

export async function runLayer() {
  const rec = new Recorder('L8 单端口会话界面')
  rec.section('一个宿主端口：foundation / service-host / own-server / tool-provider / gateway 同时在场')

  const homes = []
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'l8-home-'))
  homes.push(home)
  process.env.DSH_HOME = home
  delete process.env.DSH_SESSION_ID

  let host = null
  let kernel = null
  let gatewayDispose = null
  try {
    host = await createHost()
    const baseline = listeningServers()
    const tools = createToolService()
    const ctx = {
      webServer: host.webServer,
      tools,
      get: (name) => (name === 'webServer' ? host.webServer : name === 'tools' ? tools : undefined),
      logger,
    }

    /* 1. foundation 内核拿到的是一个「有 web()」的宿主：os.net 应当内嵌，不该自己 listen。 */
    const hostAdapter = {
      kind: 'dsh',
      version: '1.0.0',
      capabilities: () => ({ 'os.web': '1.0.0', 'os.net': '1.0.0', 'os.tools': '1.0.0' }),
      log: () => logger,
      skills: () => undefined,
      tools: () => tools,
      web: () => host.webServer,
      http: () => createServiceHost({}),
      proc: () => undefined,
      ui: () => undefined,
    }
    kernel = createKernel(null, {}, { host: hostAdapter })
    ctx.os = kernel.os
    rec.check('foundation 内核认得出宿主的网页端口（os.web 可用）',
      kernel.os.caps.has('os.web') && kernel.os.caps.version('os.web') === '1.0.0',
      JSON.stringify(kernel.os.caps.list()))

    /* 2. own-server@1：一个真插件，挂到 `/plugins/l8-demo`，handler 自己写 content-type。 */
    let ownServerInfo = null
    const demo = createPlugin({
      name: 'l8-demo',
      implements: [
        ownServer({
          id: 'l8-demo',
          mount: '/plugins/l8-demo',
          handler(req, res, api) {
            res.writeHead(200, { 'content-type': gatewayMimeFor('index.html'), 'cache-control': 'no-store' })
            res.end(`<h1>demo</h1><p>embedded=${api.embedded} mount=${api.mount}</p><p>port=${host.port}</p>`)
          },
          start({ info }) {
            ownServerInfo = info
          },
        }),
        toolProvider({
          namespace: 'l8',
          provide: () => ({
            TOOLS: [{
              name: 'echo',
              description: '回一句话，用来确认工具真的进了宿主工具表',
              parameters: { type: 'object', properties: { text: { type: 'string' } } },
              execute: ({ text }) => ({ content: [{ type: 'text', text: `echo:${text ?? ''}` }] }),
            }],
          }),
        }),
      ],
    }, import.meta.url)
    await demo.apply(ctx)
    await kernel.os.net.ready()

    rec.check('own-server 挂到宿主前缀，没有自己起端口',
      ownServerInfo?.mode === 'embedded' && ownServerInfo?.port === host.port,
      JSON.stringify(ownServerInfo || {}))
    rec.check('路由是宿主上的一个 prefix（/plugins/l8-demo）',
      host.routes.some((route) => route.kind === 'prefix' && route.path === '/plugins/l8-demo'),
      host.routes.map((route) => `${route.kind}:${route.path}`).join(', '))

    const demoPage = await getText(`${host.origin}/plugins/l8-demo/hello`)
    rec.check('插件页面能从宿主端口取到，且 content-type 走共享 MIME 表',
      demoPage.status === 200 && demoPage.type === 'text/html; charset=utf-8' && /embedded=true/.test(demoPage.text),
      `${demoPage.status} ${demoPage.type} ${demoPage.text.slice(0, 60)}`)

    rec.check('tool-provider 的工具落进同一张宿主工具表（带命名空间）',
      typeof tools.get('l8_echo')?.execute === 'function',
      [...tools.registered.keys()].join(', '))
    const echoed = await tools.get('l8_echo').execute({ text: 'hi' })
    rec.check('工具真能调通', echoed?.content?.[0]?.text === 'echo:hi', JSON.stringify(echoed).slice(0, 80))

    rec.check('挂完 own-server 仍然只有那一个监听端口',
      listeningServers() === baseline, `${baseline} → ${listeningServers()}`)

    /* 3. gateway 插件：同一宿主、同一工具表，会话是一级地址。 */
    const gateway = await import(pathToFileURL(path.join(ROOT, 'layers/l1-drivers/capyclaw-gateway/plugin.mjs')).href)
    gatewayDispose = await gateway.apply(ctx, {})

    rec.check('gateway 把 /s 与 /__gateway__ 挂在同一端口',
      host.routes.some((route) => route.path === BASE) && host.routes.some((route) => route.path === CONTROL),
      host.routes.map((route) => `${route.kind}:${route.path}`).join(', '))
    rec.check('gateway 的 4 个工具都进了宿主表',
      ['gateway_publish', 'gateway_list', 'gateway_unpublish', 'gateway_session'].every((name) => tools.get(name)),
      [...tools.registered.keys()].filter((name) => name.startsWith('gateway_')).join(', '))

    const publish = (sid, name, body) => {
      const file = path.join(home, `${sid}-${name}`)
      fs.writeFileSync(file, body, 'utf8')
      return tools.get('gateway_publish').execute({ path: file, name }, { agent: { session: { id: sid } } })
    }

    const sidA = 'session-aaaa'
    const sidB = 'session-bbbb'
    const outA = await publish(sidA, 'report.html', '<h1>A 会话的稿子</h1>')
    const outB = await publish(sidB, 'report.html', '<h1>B 会话的稿子</h1>')
    const urlA = JSON.parse(outA.content[0].text).url
    const urlB = JSON.parse(outB.content[0].text).url

    rec.check('两个会话拿到各自的地址，且地址里没有端口',
      urlA === `${BASE}/${sidA}/f/report.html` && urlB === `${BASE}/${sidB}/f/report.html`
        && !/:\d+/.test(urlA) && !/:\d+/.test(urlB),
      `${urlA} | ${urlB}`)

    const openA = JSON.parse(outA.content[0].text).open
    rec.check('发布结果同时给出能直接点开的 open（用宿主 origin，不是写死的 10170）',
      openA === `${host.origin}${urlA}`, String(openA))

    const pageA = await getText(`${host.origin}${urlA}`)
    const pageB = await getText(`${host.origin}${urlB}`)
    rec.check('同名产物在会话之间彼此独立（各读各的字节）',
      pageA.status === 200 && pageB.status === 200
        && /A 会话的稿子/.test(pageA.text) && /B 会话的稿子/.test(pageB.text),
      `${pageA.status}/${pageB.status} ${pageA.text.slice(0, 30)}`)

    /* 4. 会话状态：写在会话 id 上，页面能看见。 */
    const landed = await fetch(`${host.origin}${BASE}/${sidA}/`, { signal: AbortSignal.timeout(5000) })
    const sessionHtml = await landed.text()
    rec.check('每个会话都有自己的界面（哪怕只有状态没有产物）',
      landed.status === 200 && sessionHtml.includes(`${BASE}/${sidA}/`),
      `${landed.status} len=${sessionHtml.length}`)

    await tools.get('gateway_session').execute(
      { action: 'record', label: 'A 会话：改稿', state: { deck: urlA, page: 3 } },
      { agent: { session: { id: sidA } } },
    )
    const sessionA = describeSession(sidA)
    rec.check('会话状态按会话 id 落盘，且能读回来',
      sessionA?.state?.page === 3 && sessionA?.state?.deck === urlA && sessionA?.label === 'A 会话：改稿',
      JSON.stringify(sessionA?.state || {}))
    rec.check('会话 id ↔ 地址是绑定关系（url 由 sid 决定，和端口无关）',
      sessionA.url === `${BASE}/${sidA}/`,
      sessionA.url)

    const shown = await tools.get('gateway_session').execute(
      { action: 'show' },
      { agent: { session: { id: sidA } } },
    )
    const shownBody = JSON.parse(shown.content[0].text)
    rec.check('show 回来的 open 是当前完整地址，url 仍是相对会话 id 的稳定地址',
      shownBody.open === `${host.origin}${BASE}/${sidA}/` && shownBody.session.url === `${BASE}/${sidA}/`
        && !/:\d+/.test(shownBody.session.url),
      `${shownBody.open} | ${shownBody.session?.url}`)

    /* 5. 关掉再打开：另一个进程重新读同一份 DSH_HOME。 */
    const probe = path.join(home, 'probe.mjs')
    fs.writeFileSync(probe, `
      const { describeSession } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'layers/l1-drivers/capyclaw-gateway/lib/index.mjs')).href)})
      process.stdout.write(JSON.stringify(describeSession(${JSON.stringify(sidA)})))
    `, 'utf8')
    const revived = JSON.parse(execFileSync(process.execPath, [probe], {
      env: { ...process.env, DSH_HOME: home },
      encoding: 'utf8',
    }))
    rec.check('换一个进程重新打开：状态还在（关掉再打开能接着走）',
      revived?.state?.page === 3 && revived?.state?.deck === urlA, JSON.stringify(revived?.state || {}))
    rec.check('换一个进程重新打开：产物地址仍然可用',
      revived?.items?.some((item) => item.url === urlA) === true,
      JSON.stringify((revived?.items || []).map((item) => item.url)))

    /* 6. 删一个会话不动另一个。 */
    const delA = await fetch(`${host.origin}${CONTROL}/s/${sidA}`, {
      method: 'DELETE',
      headers: { 'x-gateway-token': fs.readFileSync(path.join(home, 'gateway-token'), 'utf8').trim() },
      signal: AbortSignal.timeout(5000),
    })
    rec.check('撤掉 A 会话后，A 的地址 404、B 的地址照旧',
      delA.status === 200
        && (await getText(`${host.origin}${urlA}`)).status === 404
        && (await getText(`${host.origin}${urlB}`)).status === 200,
      `delete=${delA.status}`)

    /* 7. 去重是运行时事实，不是文档承诺。 */
    rec.check('gateway 用的 mimeFor 与 plugin-kit 是同一个函数',
      gatewayMimeFor === kitMimeFor, String(gatewayMimeFor === kitMimeFor))
    rec.check('gateway 用的 escapeHtml 与 plugin-kit 是同一个函数',
      gatewayEscapeHtml === kitEscapeHtml, String(gatewayEscapeHtml === kitEscapeHtml))

    /* 8. 收场：插件关掉之后不许留路由、留工具、留端口。 */
    await gatewayDispose()
    gatewayDispose = null
    rec.check('gateway 卸载后 /s 与 /__gateway__ 路由清零',
      !host.routes.some((route) => route.path === BASE || route.path === CONTROL),
      host.routes.map((route) => route.path).join(', '))
    rec.check('gateway 卸载后 gateway_* 工具清零',
      ![...tools.registered.keys()].some((name) => name.startsWith('gateway_')),
      [...tools.registered.keys()].join(', '))

    await kernel.dispose()
    kernel = null
    await new Promise((resolve) => setTimeout(resolve, 50))
    rec.check('内核关闭后监听句柄回到基线（没有留下野端口）',
      listeningServers() === baseline, `${baseline} → ${listeningServers()}`)
  } catch (error) {
    rec.check('L8 单端口协同链路', false, error.stack || error.message)
  } finally {
    if (gatewayDispose) { try { await gatewayDispose() } catch { /* 已失败 */ } }
    if (kernel) { try { await kernel.dispose() } catch { /* 已失败 */ } }
    if (host) await host.close().catch(() => {})
    for (const dir of homes) fs.rmSync(dir, { recursive: true, force: true })
  }

  return rec.summary()
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const summary = await runLayer()
  process.exit(summary.fail ? 1 : 0)
}
