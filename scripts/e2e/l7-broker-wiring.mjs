/**
 * L7 套件接线层：**cordis.patch.yml 里的 broker 行** → broker 解析 `${SUITE_DIR}/services.json`
 * → 真实拉起 canvas relay → /mcp 工具可用。
 *
 * 为什么需要这一层：历史缺陷里，suite patch 只插了 mcp-client，谁都没插 broker；broker 的
 * manifest 也没人写，缺省读自己包内的空清单 → relay 永远不启动，MCP 客户端永久 disconnected。
 * L4 用 `--manifest <临时清单>` 手工喂清单，绕过了这条产品路径，所以必须单独覆盖。
 *
 * 断言与产品安装态一致：直接读 `A/artifacts/suites/canvas/package`（C 段拼装产物）的 patch，
 * 用其中 broker 行的 `config.manifest` 字符串启动，不改一个字符。
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { parse as parseYaml } from 'yaml'

import { ROOT, Recorder, getJson, mcpCaller, mcpText, portFree, startService, tempDir, waitFor } from './harness.mjs'

/** 控制面强制鉴权（control.mjs 已无“默认放行”档），e2e 用固定 token 起 broker。 */
const BROKER_TOKEN = 'e2e-l7-broker-token'

const SUITE_PKG = process.env.L7_SUITE
  ? path.resolve(process.env.L7_SUITE)
  : path.join(ROOT, 'A/artifacts/suites/canvas/package')
const PORT = 39313

async function freePort(from = 24000, to = 29000) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const port = from + Math.floor(Math.random() * (to - from))
    if (await portFree(port)) return port
  }
  throw new Error('找不到空闲端口')
}

export async function runLayer() {
  const rec = new Recorder('L7 套件 broker 接线')
  rec.section('cordis.patch.yml → broker → relay → MCP')

  /* 安装态里 suite 目录可能是指向 drop 的符号链接：解析成真实目录，cpSync 才能按目录复制。 */
  const suiteDir = fs.realpathSync(SUITE_PKG)
  const patchFile = path.join(suiteDir, 'cordis.patch.yml')
  const rows = parseYaml(fs.readFileSync(patchFile, 'utf8')).flatMap((op) => op.insert || [])
  const brokerRow = rows.find((row) => row.id === 'service-broker')
  const mcpRow = rows.find((row) => row.id === 'mcp-canvas')
  rec.check('patch 里有 service-broker 行', Boolean(brokerRow), JSON.stringify(rows.map((r) => r.id)))
  rec.check('broker 行带 `${SUITE_DIR}/services.json`',
    brokerRow?.config?.manifest === '${SUITE_DIR}/services.json', JSON.stringify(brokerRow?.config))
  rec.check('broker 先于 mcp-client 加载', rows.indexOf(brokerRow) < rows.indexOf(mcpRow))

  const stage = tempDir('l7-canvas-suite')
  let broker = null
  let browser = null
  try {
    fs.cpSync(suiteDir, stage, { recursive: true })

    /* 端口重映射：开发机常驻 39313，固定端口断言会变成环境依赖（同 L4 策略）。 */
    const servicesFile = path.join(stage, 'services.json')
    const manifestText = fs.readFileSync(servicesFile, 'utf8')
    const port = await freePort()
    const remapped = manifestText.replace(new RegExp(`("main"\\s*:\\s*)${PORT}\\b`, 'g'), `$1${port}`)
    fs.writeFileSync(servicesFile, remapped)
    rec.check(`端口重映射 39313 → ${port}`, remapped !== manifestText)

    /* broker 包自带清单是空的：服务能被拉起 ⇒ 走的确实是套件根清单。 */
    const ownManifest = JSON.parse(fs.readFileSync(
      path.join(stage, 'node_modules/@capyclaw/service-broker/services.json'), 'utf8'))
    rec.check('broker 包自带 services.json 为空（空转陷阱的前提）',
      Array.isArray(ownManifest.services) && ownManifest.services.length === 0)

    /* 安装态解析：用拼装产物里的 broker 代码，验证 patch 里那串 token 解析到套件根。 */
    const manifestModule = await import(
      pathToFileURL(path.join(stage, 'node_modules/@capyclaw/service-broker/lib/manifest.mjs')).href)
    const resolved = manifestModule.resolveManifestPath(brokerRow.config.manifest)
    rec.check('`${SUITE_DIR}` 解析到套件根 services.json',
      path.resolve(resolved) === path.resolve(servicesFile), resolved)
    const services = manifestModule.loadManifest(brokerRow.config.manifest)
    rec.check('清单展开出 canvas-workbench 且 cmd 指向真实 relay',
      services.length === 1 && services[0].id === 'canvas-workbench'
      && fs.existsSync(services[0].cmd[1]), services[0]?.cmd?.[1] || 'no cmd')

    /* 真启动：broker 用自己的 server.mjs，--manifest 用 patch 里的原字符串。 */
    const brokerPort = await freePort(20000, 23000)
    const discovery = path.join(stage, 'discovery', 'services.json')
    broker = await startService(process.execPath, [
      path.join(stage, 'node_modules/@capyclaw/service-broker/server.mjs'),
      '--port', String(brokerPort),
      '--manifest', brokerRow.config.manifest,
      '--discovery', discovery,
    ], {
      logFile: path.join(stage, 'broker.log'),
      timeoutMs: 60000,
      // 控制面强制鉴权：控制面已没有“默认放行”档，e2e 固定 token。
      env: { DSH_BROKER_TOKEN: BROKER_TOKEN },
      readyFn: async () => {
        const health = await getJson(`http://127.0.0.1:${brokerPort}/healthz`, 3000).catch(() => null)
        return health?.ok ? health : null
      },
    })

    const relay = await waitFor(async () => getJson(`http://127.0.0.1:${port}/healthz`, 3000).catch(() => null), {
      timeoutMs: 60000,
      label: `broker 拉起 canvas-workbench（:${port}）`,
    })
    rec.check('relay 由 broker 拉起且 /healthz 自报 pid',
      relay.ok === true && typeof relay.pid === 'number', JSON.stringify({ ok: relay.ok, pid: relay.pid }))
    rec.check('relay 契约自检通过（contractsOk）', relay.contractsOk === true && relay.bridge === 'canvas-workbench')
    rec.check('relay 数据目录落在套件根 .host', fs.existsSync(path.join(stage, '.host')))

    const found = JSON.parse(fs.readFileSync(discovery, 'utf8')).services?.['canvas-workbench']
    rec.check('discovery 登记 canvas-workbench（pid 与实际一致）',
      Boolean(found) && found.pid === relay.pid, JSON.stringify(found || {}))

    const list = await getJson(`http://127.0.0.1:${brokerPort}/control/list`, 5000, { 'x-broker-token': BROKER_TOKEN })
    rec.check('broker /control/list 收编 canvas-workbench',
      (list.services || []).some((item) => item.id === 'canvas-workbench'))

    /* 编辑器权威桥：写操作要求有页面 claim 所有权，否则工具会如实拒绝。
     * 这里用真浏览器打开编辑器，走与用户完全一致的路径。 */
    const { chromium } = await import('playwright')
    browser = await chromium.launch({ headless: true })
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => window.CanvasApp && window.CanvasApp.isMounted(), { timeout: 30000 })
    await page.waitForFunction(async (bridgeUrl) => {
      const status = await fetch(`${bridgeUrl}/status`).then((r) => r.json()).catch(() => null)
      return Boolean(status?.owner && status.owner.age <= 10)
    }, `http://127.0.0.1:${port}/api/desktop/works/canvas-bridge`, { timeout: 30000 })
    rec.check('真浏览器打开编辑器并 claim 所有权', true)

    /* MCP 全链路：tools/list → 写文档 → 读回 → 导出。 */
    const rpc = mcpCaller(port)
    const tools = await rpc('tools/list')
    const names = (tools.result?.tools || []).map((tool) => tool.name)
    rec.check(`MCP tools/list 暴露 ${names.length} 个 canvas_* 工具（≥ 20）`,
      names.length >= 20 && names.includes('canvas_capabilities') && names.includes('canvas_write_document'),
      names.slice(0, 6).join(', '))

    const caps = mcpText(await rpc('tools/call', { name: 'canvas_capabilities', arguments: {} }))
    rec.check('canvas_capabilities 可调用', /canvas/i.test(caps), caps.slice(0, 80))

    const written = mcpText(await rpc('tools/call', {
      name: 'canvas_write_document',
      arguments: {
        title: 'l7-e2e 建稿',
        blocks: [
          { type: 'heading', text: '离职信', level: 1 },
          { type: 'paragraph', text: '此致 敬礼。' },
          { type: 'bullet', text: '交接：项目资料已归档。' },
        ],
      },
    }))
    rec.check('canvas_write_document 落稿成功（一次成稿）', /已|写入|blocks|字/i.test(written), written.slice(0, 100))

    const readBack = mcpText(await rpc('tools/call', { name: 'canvas_read', arguments: { mode: 'text' } }))
    rec.check('canvas_read 读回正文', readBack.includes('离职信') && readBack.includes('敬礼'), readBack.slice(0, 80))

    const exported = mcpText(await rpc('tools/call', { name: 'canvas_export', arguments: { name: 'l7-e2e' } }))
    const exportFile = path.join(stage, '.host', 'exports', 'l7-e2e.html')
    rec.check('canvas_export 落盘 html', fs.existsSync(exportFile), exported.slice(0, 100))

    /* 回收：/control/stop 必须真的把 relay 停掉、端口释放。 */
    const stop = await fetch(`http://127.0.0.1:${brokerPort}/control/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-broker-token': BROKER_TOKEN },
      body: JSON.stringify({ id: 'canvas-workbench' }),
      signal: AbortSignal.timeout(20000),
    })
    const stopJson = await stop.json().catch(() => ({}))
    await waitFor(async () => (await portFree(port)), { timeoutMs: 20000, label: 'relay 端口释放' })
    rec.check('/control/stop 回收 relay（端口已释放）', stopJson.stopped !== false, JSON.stringify(stopJson).slice(0, 120))
  } catch (error) {
    rec.check('L7 套件 broker 接线链路', false, error.message)
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (broker) await broker.stop()
    await new Promise((resolve) => setTimeout(resolve, 300))
    fs.rmSync(stage, { recursive: true, force: true })
  }
  return rec.summary()
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const summary = await runLayer()
  process.exit(summary.fail ? 1 : 0)
}
