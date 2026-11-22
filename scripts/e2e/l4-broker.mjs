/**
 * L4 broker 套件链路层：services.json（一字不改）→ dsh-service-broker → 真实进程。
 *
 * 2026-11-09 起承载形态反转：workbench 是宿主进程内插件（挂 `/capyclaw/<ns>`、
 * 工具进 `ctx.tools`），**不再**是 broker 拉起的独立端口进程。因此套件
 * services.json 里只剩「确实还是独立进程」的服务：
 *
 *   canvas / browser → `{ services: [] }`（broker 待命，不拉起任何工作台进程）
 *   ppt              → `dsh-skills`（skills-service，仍是独立端口服务）
 *
 * 这一层验证的是清单到进程的真实路径：`${PACKAGE_DIR}` 展开、`${PORT}` 展开、
 * healthPath 收编、discovery 写入、`/control/stop` 回收；同时反向断言 workbench
 * 不在清单里（防止有人把它加回 broker 口径）。
 */
import fs from 'node:fs'
import path from 'node:path'

import { ROOT, Recorder, getJson, makeJunction, portFree, removeJunction, startService, tempDir, waitFor } from './harness.mjs'

/** 控制面强制鉴权（control.mjs 已无“默认放行”档），e2e 用固定 token 起 broker。 */
const BROKER_TOKEN = 'e2e-l4-broker-token'

const SUITES = [
  {
    ns: 'browser',
    suiteDir: path.join(ROOT, 'A/projects/browser/artifacts/plugin/capyclaw-browser-suite'),
    linkPackages: [],
    services: [],
  },
  {
    ns: 'canvas',
    suiteDir: path.join(ROOT, 'A/projects/canvas/artifacts/plugin/capyclaw-canvas-suite'),
    linkPackages: [],
    services: [],
  },
  {
    ns: 'ppt',
    suiteDir: path.join(ROOT, 'A/projects/ppt/artifacts/plugin/capyclaw-ppt-suite'),
    linkPackages: [
      ['skills-service', path.join(ROOT, 'C/packages/capyclaw-skills-service')],
    ],
    services: [
      /* 端口交给 broker 分配（`'auto'`）：套件产物里不该出现写死的数字。 */
      { id: 'dsh-skills', port: 'auto', service: 'dsh-skills' },
    ],
  },
]

async function freePort(from = 30000, to = 39000) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const port = from + Math.floor(Math.random() * (to - from))
    if (await portFree(port)) return port
  }
  throw new Error('找不到空闲端口')
}

async function suiteViaBroker(rec, { ns, suiteDir, linkPackages, services }) {
  const stage = tempDir(`l4-${ns}`)
  const junctions = []
  const targets = services.map((service) => ({ ...service }))
  let broker = null
  const brokerPort = await freePort(24000, 29000)
  try {
    /* 0. 清单口径：workbench 不在 services.json；声明项与预期逐项一致。 */
    const manifestText0 = fs.readFileSync(path.join(suiteDir, 'services.json'), 'utf8')
    const declared = (JSON.parse(manifestText0).services || []).map((service) => service.id)
    rec.check(`${ns}: services.json 不声明工作台进程（宿主内嵌）`,
      !declared.some((id) => id === `${ns}-workbench`), declared.join(', ') || '（空）')
    rec.check(`${ns}: services.json 声明项 = ${services.map((s) => s.id).join(' + ') || '（无）'}`,
      JSON.stringify(declared) === JSON.stringify(services.map((s) => s.id)), JSON.stringify(declared))

    /* 1. 端口：产物里不许写死数字——`'auto'`（或不声明）交给 broker 现分配。
     *    写死端口会让多套件/多实例互抢，也会把用户和文档绑在一个数字上。 */
    const manifestText = manifestText0
    const declaredSpecs = JSON.parse(manifestText).services || []
    for (const target of targets) {
      const main = (declaredSpecs.find((s) => s.id === target.id) || {}).ports?.main
      rec.check(`${ns}: ${target.id} 端口交给 broker 分配（产物 ${JSON.stringify(main)}）`,
        main === 'auto' || main === undefined || main === null, String(main))
    }

    /* 2. 伪造安装态套件根：services.json + node_modules junction（${PACKAGE_DIR} 展开基准）。 */
    fs.writeFileSync(path.join(stage, 'services.json'), manifestText)
    for (const [pkg, target] of linkPackages) {
      const link = path.join(stage, 'node_modules', '@capyclaw', pkg)
      makeJunction(link, target)
      junctions.push([link, target])
    }
    rec.check(`${ns}: 安装态套件根就绪（${linkPackages.length} 个 junction）`, junctions.length === linkPackages.length)

    /* 3. broker 按清单启动。 */
    const discovery = path.join(stage, 'discovery', 'services.json')
    broker = await startService(process.execPath, [
      path.join(ROOT, 'C/packages/capyclaw-service-broker/server.mjs'),
      '--port', String(brokerPort),
      '--manifest', path.join(stage, 'services.json'),
      '--discovery', discovery,
    ], {
      logFile: path.join(stage, 'broker.log'),
      timeoutMs: 60000,
      env: { DSH_BROKER_TOKEN: BROKER_TOKEN },
      readyFn: async () => {
        const h = await getJson(`http://127.0.0.1:${brokerPort}/healthz`, 3000).catch(() => null)
        return h?.ok ? h : null
      },
    })

    if (targets.length === 0) {
      /* 空清单 = 待命：控制面必须空，且不得偷偷拉起任何进程。 */
      const list = await getJson(`http://127.0.0.1:${brokerPort}/control/list`, 5000, { 'x-broker-token': BROKER_TOKEN })
      rec.check(`${ns}: 空清单下 broker 待命（/control/list 为空）`,
        Array.isArray(list.services) && list.services.length === 0, JSON.stringify(list).slice(0, 120))
      rec.check(`${ns}: 空清单不写 discovery`, !fs.existsSync(discovery))
    } else {
      /* 4. 逐服务断言：healthz（pid + 服务名）+ discovery 收编。
       *    端口由 broker 现分配，真实端口从 discovery 读回，不信清单里的声明。 */
      await waitFor(async () => (fs.existsSync(discovery) ? true : null), {
        timeoutMs: 45000,
        label: `${ns} discovery 写出`,
      })
      const rows = JSON.parse(fs.readFileSync(discovery, 'utf8')).services || {}
      const portOf = (id) => rows[id]?.ports?.main
      for (const [id, row] of Object.entries(rows)) {
        rec.check(`${ns}: ${id} 的端口由 broker 分配（${row.ports?.main}）`,
          Number.isInteger(row.ports?.main) && row.ports.main > 0, String(row.ports?.main))
      }
      for (const s of targets) {
        const port = portOf(s.id)
        rec.check(`${ns}: ${s.id} 进 discovery 且端口非空`, Number.isInteger(port), String(port))
        if (!Number.isInteger(port)) continue
        const h = await waitFor(async () => getJson(`http://127.0.0.1:${port}/healthz`, 3000).catch(() => null), {
          timeoutMs: 45000,
          label: `${ns} ${s.id} 被 broker 拉起`,
        })
        rec.check(`${ns}: ${s.id} 被 broker 拉起且 /healthz 报 pid`,
          h.ok === true && typeof h.pid === 'number',
          JSON.stringify({ ok: h.ok, pid: h.pid, service: h.service || h.bridge }))
        if (s.service) {
          rec.check(`${ns}: ${s.id} service 自报 = ${s.service}`, (h.service || '') === s.service, h.service)
        }
      }
      const list = await getJson(`http://127.0.0.1:${brokerPort}/control/list`, 5000, { 'x-broker-token': BROKER_TOKEN })
      const listed = (list.services || []).map((x) => x.id || x.service?.id).filter(Boolean)
      rec.check(`${ns}: broker /control/list 收编全部服务（${targets.map((s) => s.id).join(' + ')}）`,
        targets.every((s) => listed.includes(s.id)), JSON.stringify(listed))
      const discoveryWritten = fs.existsSync(discovery)
        && fs.readFileSync(discovery, 'utf8').includes(targets[0].id)
      rec.check(`${ns}: discovery 文件写入 ${targets[0].id}`, discoveryWritten)

      /* 5. /control/stop 回收 + 端口释放。 */
      const first = targets[0]
      const firstPort = portOf(first.id)
      const stop = await fetch(`http://127.0.0.1:${brokerPort}/control/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-broker-token': BROKER_TOKEN },
        body: JSON.stringify({ id: first.id }),
        signal: AbortSignal.timeout(20000),
      })
      const stopJson = await stop.json().catch(() => ({}))
      await waitFor(async () => (Number.isInteger(firstPort) && await portFree(firstPort)) ? true : null, { timeoutMs: 20000, label: `${first.id} 端口释放` })
      rec.check(`${ns}: /control/stop 回收 ${first.id}（端口已释放）`, stopJson.stopped !== false, JSON.stringify(stopJson).slice(0, 120))
    }
  } catch (error) {
    rec.check(`${ns}: broker 套件链路`, false, error.message)
  } finally {
    if (broker) await broker.stop()
    for (const [link] of junctions) removeJunction(link)
    /* junction 移除后目标必须完好（防误删真实包内容） */
    for (const [, target] of linkPackages) {
      if (!fs.existsSync(path.join(target, 'package.json'))) console.error(`✗ 严重：junction 目标损坏 ${target}`)
    }
    await new Promise((r) => setTimeout(r, 300))
    fs.rmSync(stage, { recursive: true, force: true })
  }
}

export async function runLayer() {
  const rec = new Recorder('L4 broker 套件链路层')
  rec.section('services.json（只剩独立进程服务）经 broker 全链路消费')
  for (const suite of SUITES) await suiteViaBroker(rec, suite)
  return rec.summary()
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const summary = await runLayer()
  process.exit(summary.fail ? 1 : 0)
}
