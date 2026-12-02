/**
 * L7 套件宿主接线层：**cordis.patch.yml 的 workbench 行** → 宿主内嵌插件
 * → `/capyclaw/<ns>` 路由 + `ctx.tools` 工具注册 → dispose 清场。
 *
 * 背景：workbench 曾经是独立端口进程（broker 按 services.json 拉起 relay，
 * mcp-client 再连回端口）；那一版的守卫是「patch 里有 broker 行 + mcp 行」。
 * 现在承载形态反过来：插件 inject ['webServer']，编辑器/桥/健康挂宿主前缀，
 * 工具直接注册进宿主工具表，patch 里只剩 workbench 与 skill 行。
 *
 * 这一层用「真 HTTP + 真路由前缀 + 真工具注册表」模拟宿主，逐个套件验证：
 *   1. patch 只有 `workbench` + skill 行，没有 broker / mcp-* / 其它基建行；
 *   2. workbench 是成员包（dsh.member: true，不自己出 patch）；
 *   3. apply 后 `/healthz`、编辑器页、`/__host__` 都通；
 *   4. `__host__` 报的工具数 == capabilities.json 的工具总数，errors 为空；
 *   5. 真调一次只读工具（`<ns>_capabilities`）能拿到契约版本；
 *   6. dispose 后路由与工具注册全部清零。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

import { parse as parseYaml } from 'yaml'

import { ROOT, Recorder, waitFor } from './harness.mjs'
import { BRIDGES } from '../../tooling/build/bridges.mjs'

/** 公共基建行只允许由 @capyclaw/core 声明；套件 patch 出现任意一条都是回退。 */
const INFRA_ROWS = new Set([
  'capyclaw-foundation', 'tool-host', 'service-host', 'asset-service', 'service-broker', 'editor-host',
])

/** 套件包：优先用拼装产物（用户实际安装的那份），没有才退回构建产物。 */
function suiteDirOf(bridge) {
  const assembled = path.join(ROOT, 'artifacts/suites', bridge.id, 'package')
  if (fs.existsSync(path.join(assembled, 'cordis.patch.yml'))) return assembled
  return path.join(ROOT, 'layers/l3-suites', bridge.dir, 'artifacts', 'plugin', bridge.suite)
}

function expectedTools(suiteDir, ns) {
  const file = path.join(suiteDir, 'node_modules', '@capyclaw', `${ns}-workbench`, 'capabilities.json')
  const meta = JSON.parse(fs.readFileSync(file, 'utf8'))
  return (meta.capabilities || []).flatMap((cap) => cap.provides?.tools || [])
}

const KERNEL_CACHE = new Map()
/** 内核从拼装产物里取（与该套件运行时同一份 foundation，底座依赖可解析），
 * 而不是从源码目录 import：源码目录没有 node_modules，`@capyclaw/plugin-kit` 之类
 * 的底座依赖解析不到。 */
async function loadFoundationKernel(suiteDir) {
  if (KERNEL_CACHE.has(suiteDir)) return KERNEL_CACHE.get(suiteDir)
  const entry = path.join(suiteDir, 'node_modules', '@capyclaw', 'foundation', 'lib', 'kernel.mjs')
  const module = await import(pathToFileURL(entry).href)
  KERNEL_CACHE.set(suiteDir, module.createKernel)
  return module.createKernel
}

/** 假宿主：一个真 HTTP server + 真路由表 + 真工具表，形状与 DSH 的 webServer/tools 一致。 */
async function mountHost() {
  const routes = []
  const tools = new Map()
  const descriptors = new Map()
  const toolsService = {
    register(tool) {
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    },
  }
  /* tool-host 面：workbench@1 适配器的工具面与描述符面只经这两个方法落到宿主表。
   * 真宿主里是 @capyclaw/tool-host；这里最小实现，保留「注册即可调用」语义。
   * `api` 是公共服务契约：browser 宿主用 assertServiceApi 校验 major，
   * 缺了会 E_ADAPTER_THREW（与真宿主 tool-host 的 createServiceApi('toolHost', ...) 一致）。 */
  const toolHost = {
    api: Object.freeze({ name: 'toolHost', version: '1.0.0', capabilities: Object.freeze([]) }),
    registerWithDsh({ tools: table } = {}, registry = {}, options = {}) {
      /* 真 registerWithDsh 的 registry.TOOLS 是对象数组（每项有 name/description/inputSchema），
       * 实现从 registry.TOOL_IMPL[name] 取；返回值是**释放函数**（面装配会把它 push 进
       * disposer 栈，dispose 时调用；返回对象会导致工具残留）。 */
      const meta = Array.isArray(registry?.TOOLS) ? registry.TOOLS : []
      const names = meta.map((tool) => (typeof tool === 'string' ? tool : tool?.name)).filter(Boolean)
      const errors = []
      const disposers = []
      for (const name of names) {
        const impl = registry?.TOOL_IMPL?.[name]
        if (typeof impl !== 'function' || !table || typeof table.register !== 'function') {
          errors.push(name)
          continue
        }
        const tool = meta.find((item) => (typeof item === 'string' ? item : item?.name) === name)
        const dispose = table.register({
          name,
          description: (tool && typeof tool === 'object' && tool.description) || name,
          parameters: (tool && typeof tool === 'object' && tool.inputSchema) || {},
          output: { schema: { type: 'object', additionalProperties: true }, render: (value) => value },
          execute: async (args, exec) => impl(args, exec),
        })
        if (typeof dispose === 'function') disposers.push(dispose)
      }
      return () => { for (const dispose of disposers) { try { dispose() } catch { /* 已释放 */ } } }
    },
    registerCapabilityDescriptor(descriptor, options = {}) {
      const name = descriptor?.name || descriptor?.tool || ''
      descriptors.set(name, { ...descriptor, baseUrl: options?.baseUrl || '' })
      return { ok: true, name }
    },
    unregisterCapabilityDescriptor(name) {
      return descriptors.delete(name)
    },
  }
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
  const ctx = {
    /* 宿主服务查找走 reflect.get：没在 inject 里的服务（assets/editorHost…）返回
     * undefined，而不是像 ctx.get 那样抛错。 */
    reflect: {
      get(name) {
        if (name === 'webServer') return webServer
        if (name === 'tools') return toolsService
        if (name === 'toolHost') return toolHost
        return undefined
      },
    },
  }

  const server = createServer((req, res) => {
    const url = req.url || '/'
    /* 与宿主一致：exact 路由优先于 prefix。否则 `/capyclaw/<ns>/__host__`
     * 会先被 relay 的 prefix 处理器吃掉，变成 relay 自己的 404。 */
    const exact = routes.find((route) => route.kind === 'exact' && route.path === url)
    if (exact) return exact.handler(req, res)
    const prefix = routes.find((route) => route.kind === 'prefix' && url.startsWith(route.path))
    if (prefix) return prefix.handler(req, res)
    res.statusCode = 404
    res.end('host: no route')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  webServer.port = server.address().port
  return {
    origin: `http://127.0.0.1:${webServer.port}`,
    routes,
    tools,
    ctx,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) })
  return { status: response.status, json: await response.json().catch(() => null) }
}

export async function runLayer() {
  const rec = new Recorder('L7 套件宿主接线')
  rec.section('cordis.patch.yml → workbench 宿主插件 → /capyclaw/<ns>')

  for (const bridge of BRIDGES) {
    const ns = bridge.id
    const suiteDir = suiteDirOf(bridge)
    const label = `[${ns}]`

    if (!fs.existsSync(path.join(suiteDir, 'cordis.patch.yml'))) {
      rec.skip(`${label} 套件 patch`, `${suiteDir} 不存在（先跑 npm run assemble）`)
      continue
    }

    let host = null
    let dispose = null
    const homes = []
    try {
      /* 1. patch 只认 workbench + skill 行。 */
      const rows = parseYaml(fs.readFileSync(path.join(suiteDir, 'cordis.patch.yml'), 'utf8'))
        .flatMap((op) => op.insert || [])
      const workbenchRow = rows.find((row) => row.id === `${ns}-workbench`)
      rec.check(`${label} patch 有 ${ns}-workbench 行且带挂载前缀`,
        Boolean(workbenchRow) && workbenchRow.config?.mountPath === `/capyclaw/${ns}`,
        JSON.stringify(rows.map((row) => row.id)))
      rec.check(`${label} workbench 行排在最前（先于 skill 行）`, rows[0]?.id === `${ns}-workbench`, rows[0]?.id)
      rec.check(`${label} 不再声明 mcp-* 行`,
        rows.every((row) => !String(row.id).startsWith('mcp-')), rows.map((row) => row.id).join(', '))
      const infra = rows.filter((row) => INFRA_ROWS.has(row.id)).map((row) => row.id)
      rec.check(`${label} 不再声明公共基建行（归 @capyclaw/core）`, infra.length === 0, infra.join(', '))

      /* 2. workbench 是成员包：只随套件分发，自己不出 patch。 */
      const workbenchDir = path.join(suiteDir, 'node_modules', '@capyclaw', `${ns}-workbench`)
      const pkg = JSON.parse(fs.readFileSync(path.join(workbenchDir, 'package.json'), 'utf8'))
      rec.check(`${label} workbench 是成员包（member: true，无 bundle.patch）`,
        pkg.dsh?.member === true && !pkg.dsh?.bundle?.patch, JSON.stringify(pkg.dsh || {}))

      /* 3. 真挂载：模块 + 假宿主。 */
      for (const name of [`${ns.toUpperCase()}_BRIDGE_HOME`, 'DSH_HOME']) {
        const dir = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMP || ROOT, `l7-${ns}-`))
        homes.push(dir)
        process.env[name] = dir
      }
      host = await mountHost()
      /* 2026-12-02 起工作台是 workbench@1 标准插件：入口 apply 只认内核（ctx.os），
       * 面装配由内核适配器完成。这里用拼装产物里的真 foundation 内核 + 假宿主服务
       * 走真实 mount 链路，校验 /capyclaw/<ns> 前缀、工具注册、__host__ 与 dispose。 */
      const createKernel = await loadFoundationKernel(suiteDir)
      host.kernel = createKernel(host.ctx)
      host.ctx.os = host.kernel.os
      const mod = await import(pathToFileURL(path.join(workbenchDir, 'plugin.mjs')).href)
      const entrySource = fs.readFileSync(path.join(workbenchDir, 'plugin.mjs'), 'utf8')
      rec.check(`${label} 入口是 workbench@1 标准插件`,
        Array.isArray(mod.inject) && mod.inject.includes('os')
          && typeof mod.apply === 'function' && /workbench\(\s*\{/.test(entrySource),
        JSON.stringify({ inject: mod.inject, workbench: /workbench\(\s*\{/.test(entrySource) }))
      rec.check(`${label} 插件声明 os.workbench 能力依赖`,
        Boolean(pkg.dsh?.requires?.capabilities?.['os.workbench']) && /os\.workbench@\^1/.test(entrySource),
        JSON.stringify(pkg.dsh?.requires?.capabilities || {}))

      dispose = await mod.apply(host.ctx, {})
      /* 内核挂载是异步的：apply 只返回 disposer，start（setup → relay 启动 → 面装配）
       * 在后台结算。等前缀路由出现再断言，否则会读到空路由/空工具表——
       * 真宿主同样要等 ready（loader 的 handle.ready）。 */
      await waitFor(() => host.routes.some((route) => route.kind === 'prefix'), {
        timeoutMs: 20000, label: `${label} 工作台启动`,
      }).catch(() => {})
      const mount = `/capyclaw/${ns}`
      const prefixRoutes = host.routes.filter((route) => route.kind === 'prefix')
      rec.check(`${label} 编辑器挂到 ${mount}（prefix 路由）`,
        prefixRoutes.some((route) => route.path === mount), host.routes.map((route) => `${route.kind}:${route.path}`).join(', '))

      /* 4. 健康、编辑器页、自检端点。 */
      const health = await getJson(`${host.origin}${mount}/healthz`)
      rec.check(`${label} ${mount}/healthz 200 且 contractsOk`,
        health.status === 200 && health.json?.ok === true && health.json?.contractsOk === true,
        JSON.stringify(health.json || {}).slice(0, 120))

      const page = await fetch(`${host.origin}${mount}/`, { signal: AbortSignal.timeout(5000) })
      const html = await page.text()
      rec.check(`${label} 编辑器页 200 且是 HTML`,
        page.status === 200 && /<html/i.test(html) && String(page.headers.get('content-type')).includes('text/html'),
        `${page.status} ${page.headers.get('content-type')}`)

      const expected = expectedTools(suiteDir, ns)
      const selfCheck = await getJson(`${host.origin}${mount}/__host__`)
      const registered = selfCheck.json?.tools?.registered || []
      rec.check(`${label} __host__ 报 mode=embedded`,
        selfCheck.json?.mode === 'embedded' && selfCheck.json?.mountPath === mount, JSON.stringify(selfCheck.json || {}).slice(0, 100))
      /* 零工具套件（wall：主区空态选择器，`bridges.mjs` 里 hasTools=false）不注册工具，
       * 断言改成「挂载成功且没有注册失败」，不再要求 capabilities.json 里有工具。 */
      const zeroTool = bridge.hasTools === false
      if (zeroTool) {
        rec.check(`${label} 零工具套件：工具表为空且 0 失败`,
          registered.length === 0 && expected.length === 0 && (selfCheck.json?.tools?.errors || []).length === 0,
          JSON.stringify(selfCheck.json?.tools || {}).slice(0, 160))
      } else {
        rec.check(`${label} 工具注册 ${registered.length}/${expected.length}，0 失败`,
          expected.length > 0 && registered.length === expected.length && (selfCheck.json?.tools?.errors || []).length === 0,
          JSON.stringify(selfCheck.json?.tools?.errors || []).slice(0, 160))
        rec.check(`${label} 注册名与 capabilities.json 完全一致`,
          expected.every((name) => registered.includes(name)), expected.filter((name) => !registered.includes(name)).join(', '))
      }

      /* 5. 真调一个只读工具：契约探测（不需要编辑器页面）。零工具套件没有这个工具。 */
      const capTool = zeroTool ? null : host.tools.get(`${ns}_capabilities`)
      if (!zeroTool) rec.check(`${label} 宿主工具表里有 ${ns}_capabilities`, Boolean(capTool))
      if (capTool) {
        const result = await capTool.execute({})
        /* 工具实现可能直接返回对象，也可能返回 { text } / { content:[text] }
         * （与宿主 output.render 的归一语义一致）；统一取文本再解析。 */
        const text = typeof result === 'string'
          ? result
          : typeof result?.text === 'string'
            ? result.text
            : Array.isArray(result?.content)
              ? result.content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n')
              : JSON.stringify(result)
        let parsed = null
        try { parsed = JSON.parse(text) } catch { /* 下面按文本判 */ }
        rec.check(`${label} ${ns}_capabilities 可调用且 toolCount=${expected.length}`,
          Boolean(parsed) && typeof parsed.contractVersion === 'string' && parsed.toolCount === expected.length,
          String(text).slice(0, 120))
      }

      /* 5.5 媒体地址回归（ppt）：稿件图片必须带挂载前缀，否则编辑器与导出都 404。
       * 2026-11-10 实测：routes() 早于 ctx.mountPath 赋值时，src 会漏掉 /capyclaw/ppt。 */
      if (ns === 'ppt') {
        const pngFile = path.join(homes[0], 'dot.png')
        fs.writeFileSync(pngFile, Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          'base64',
        ))
        const writeTool = host.tools.get('ppt_write')
        rec.check(`${label} 宿主工具表里有 ppt_write`, Boolean(writeTool))
        if (writeTool) {
          const wrote = await writeTool.execute({
            src: `---\ntitle: l7\npreset: clean\n---\n\n## 一页 {#p1 layout=bullets}\n\n- 一项\n\n![点](${pngFile.replace(/\\/g, '/')})\n`,
          })
          const wroteText = typeof wrote === 'string' ? wrote : wrote?.text ?? JSON.stringify(wrote)
          rec.check(`${label} 稿件写入成功`, /"wrote":true|已写入/.test(wroteText), String(wroteText).slice(0, 120))

          const deckResponse = await fetch(`${host.origin}${mount}/api/desktop/works/ppt-bridge`, { signal: AbortSignal.timeout(5000) })
          const deck = await deckResponse.json()
          const imgSrc = String((deck.deck?.slides || [])
            .flatMap((slide) => (slide.elements || []).filter((el) => el.type === 'image').map((el) => el.src))[0] || '')
          rec.check(`${label} 稿件图片 src 带挂载前缀`, imgSrc.startsWith(`${mount}/`), imgSrc.slice(0, 120))
          if (imgSrc) {
            const imageResponse = await fetch(new URL(imgSrc, host.origin), { signal: AbortSignal.timeout(5000) })
            rec.check(`${label} 图片地址可取（${imgSrc.slice(mount.length)}）`,
              imageResponse.status === 200 && String(imageResponse.headers.get('content-type')).startsWith('image/'),
              `${imageResponse.status} ${imageResponse.headers.get('content-type')}`)
          }
        }
      }

      /* 6. dispose 清场：路由与工具都不许残留。 */
      await dispose()
      dispose = null
      rec.check(`${label} dispose 后路由清零`, host.routes.length === 0, `${host.routes.length} 条残留`)
      rec.check(`${label} dispose 后工具注册清零`, host.tools.size === 0, `${host.tools.size} 个残留`)
    } catch (error) {
      rec.check(`${label} 宿主接线链路`, false, error.message)
    } finally {
      if (dispose) {
        try { await dispose() } catch { /* 已失败，忽略清理错误 */ }
      }
      if (host?.kernel) {
        try { await host.kernel.dispose() } catch { /* 内核释放尽力而为 */ }
      }
      if (host) await host.close().catch(() => {})
      for (const dir of homes) fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  return rec.summary()
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const summary = await runLayer()
  process.exit(summary.fail ? 1 : 0)
}
