/**
 * MCP 线验收闸（gate:mcp）——「一个共享内核 + 两条契约面」里的 MCP 面。
 *
 * 断言的不变量（MCP 产品可独立发版的充分条件）：
 *   1. headless 可用：不装 editor 包，工作台照常起桥、契约不漂移、工具全链路可跑；
 *   2. 契约稳定：healthz.contractsOk（快照 major 与运行时一致）+ editor 在场时静态 major 对账
 *      + 基线 diff（对已提交基线，捕获同 major 内的工具改名/参数/文案漂移）；
 *   3. 工具语义正确：写稿 → 体检 → 导出 的真实 MCP 调用链（headless 下跑通）。
 *
 * 与 gate:ui 互不阻塞：MCP 线不依赖 UI 线验收，反之亦然。两条闸各自独立退出码。
 *
 * 约定（流程约束，非机械闸）：契约 major 变更必须附显式迁移说明（见 README.suite.md）。
 * 本闸只断言「无漂移」；major 升级的迁移说明由发版流程把关。
 *
 * 机制通用：遍历 tooling/build/bridges.mjs 的 BRIDGES；每个 bridge 的深流程是声明式数据表
 * （FLOWS），不为任何单一 bridge 单开接口。新增 bridge 只需在 FLOWS 里加一条声明。
 * 当前只有 ppt 声明了 editor 拆包，故 headless 双场景目前只对 ppt 生效——但判定靠
 * 「拼装产物里有没有 @capyclaw/<id>-editor」，不写死 ppt。
 *
 * 运行对象是拼装产物 artifacts/suites/<id>/package（真实可安装形态，bundled deps 齐全）。
 * 缺拼装产物时先 `npm run assemble`。headless 场景用「临时移走 editor 兄弟包」模拟未安装，
 * finally 还原；DSH_HOME 指空临时目录，避免 profile 扫描泄漏本机真实安装。
 */
import fs from 'node:fs'
import path from 'node:path'
import { BRIDGES } from '../../tooling/build/bridges.mjs'
import { ROOT, Recorder, randomPort, run, startService, tempDir, getJson, mcpCaller, mcpText } from '../e2e/harness.mjs'
import { contractSurface, diffSurface } from './contract-surface.mjs'

/** 每个 bridge 的 MCP 面声明：能力工具、工具数、可选深流程。数据表，不是特例接口。 */
const FLOWS = {
  ppt: {
    capTool: 'ppt_capabilities',
    toolCount: 32,
    editorFiles: ['/index.html', '/app.js', '/ppt-full-app.js'],
    /* headless 深流程：写稿 → 体检 → 导出，全部经 MCP tools/call（与 agent 同路径）。 */
    async deepFlow(call, rec, { stateDir }) {
      const src = '---\ntitle: 验收闸\npreset: clean\n---\n\n'
        + '## 封面 {#p1 layout=cover}\nkicker: headless\n\n'
        + '## 要点 {#p2 layout=bullets}\n- 甲\n- 乙\n\n'
        + '## 结束 {#p3 layout=end}\n'
      const w = await call('ppt_write', { src })
      rec.check('headless ppt_write 成稿（>=3 页）', !w.isError && w.json?.ok === true && w.json?.wrote === true && w.json?.pages >= 3,
        w.isError ? w.text : JSON.stringify({ ok: w.json?.ok, pages: w.json?.pages }))

      const ins = await call('ppt_inspect', {})
      rec.check('headless ppt_inspect 有返回', !ins.isError && ins.text.length > 0, ins.isError ? ins.text : '')

      const outPath = path.join(stateDir, 'gate.pptx')
      const ex = await call('ppt_export_pptx', { path: outPath, overwrite: true })
      const fileOk = fs.existsSync(outPath) && fs.statSync(outPath).size > 0
      rec.check('headless ppt_export_pptx 落盘（bytes>0）', !ex.isError && ex.json?.ok === true && ex.json?.bytes > 0 && fileOk,
        ex.isError ? ex.text : JSON.stringify({ ok: ex.json?.ok, bytes: ex.json?.bytes, fileOk }))
    },
  },
  canvas: { capTool: 'canvas_capabilities', toolCount: 22, editorFiles: ['/index.html', '/app.js', '/canvas-full-app.js'] },
  browser: { capTool: 'browser_capabilities', toolCount: 18, editorFiles: ['/index.html', '/app.js', '/style.css'] },
}

const suitePackageDir = (id) => path.join(ROOT, 'artifacts/suites', id, 'package')
const workbenchDir = (id) => path.join(suitePackageDir(id), 'node_modules/@capyclaw', `${id}-workbench`)
const editorDir = (id) => path.join(suitePackageDir(id), 'node_modules/@capyclaw', `${id}-editor`)
const major = (v) => String(v || '').split('.')[0]

/** tools/call 包装：返回 { isError, text, json }，工具失败不抛错（交给 check 断言）。 */
function makeCall(rpc) {
  return async function call(name, args) {
    const res = await rpc('tools/call', { name, arguments: args })
    const isError = res?.result?.isError === true
    const text = isError ? (res?.result?.content?.[0]?.text || '') : mcpText(res)
    let json = null
    if (!isError) { try { json = JSON.parse(text) } catch { /* 非 JSON 返回（如 inspect 文本） */ } }
    return { isError, text, json }
  }
}

async function startRelay({ id, stateDir, env, label }) {
  const port = randomPort()
  const relay = path.join(workbenchDir(id), 'server/relay.mjs')
  const svc = await startService(process.execPath, [relay, '--port', String(port), '--dir', stateDir], {
    logFile: path.join(stateDir, `${label}.log`),
    timeoutMs: 30000,
    env,
    readyFn: async () => {
      const h = await getJson(`http://127.0.0.1:${port}/healthz`, 3000).catch(() => null)
      return h?.ok === true ? h : null
    },
  })
  return { port, svc, rpc: mcpCaller(port), call: makeCall(mcpCaller(port)) }
}

/** 静态契约对账：workbench 与 editor 快照的 major 必须一致（editor 在场时）。 */
function checkEditorContractMajor(rec, id) {
  const wbContract = path.join(workbenchDir(id), 'contract', `${id}-contract.json`)
  const edContract = path.join(editorDir(id), 'contract', `${id}-contract.json`)
  if (!fs.existsSync(wbContract) || !fs.existsSync(edContract)) {
    rec.check(`${id} editor/workbench 契约快照齐全`, false, '缺契约快照文件')
    return
  }
  const wb = JSON.parse(fs.readFileSync(wbContract, 'utf8'))
  const ed = JSON.parse(fs.readFileSync(edContract, 'utf8'))
  rec.check(`${id} editor 契约 major == workbench 契约 major`, major(wb.contractVersion) === major(ed.contractVersion),
    `workbench=${wb.contractVersion} editor=${ed.contractVersion}`)
}

async function gateBridge(rec, bridge) {
  const id = bridge.id
  const flow = FLOWS[id]
  if (!flow) { rec.skip(`${id} MCP 闸`, 'FLOWS 未声明'); return }
  if (!fs.existsSync(path.join(workbenchDir(id), 'server/relay.mjs'))) {
    rec.skip(`${id} MCP 闸`, '拼装产物缺 workbench（先 npm run assemble）')
    return
  }
  const hasEditor = fs.existsSync(path.join(editorDir(id), 'package.json'))
  const cleanups = []
  const freshState = (label) => { const d = tempDir(`gate-mcp-${id}-${label}`); cleanups.push(d); return d }
  const emptyDshHome = () => { const d = tempDir(`gate-mcp-${id}-dsh`); cleanups.push(d); return d }

  rec.section(`${id} · editor 在场`)
  {
    const stateDir = freshState('present')
    const { port, svc, call } = await startRelay({ id, stateDir, env: { DSH_HOME: emptyDshHome() }, label: 'present' })
    try {
      const h = await getJson(`http://127.0.0.1:${port}/healthz`)
      rec.check(`${id} healthz ok + contractsOk`, h.ok === true && h.contractsOk === true,
        JSON.stringify({ ok: h.ok, contractsOk: h.contractsOk }))
      const cap = await call(flow.capTool, {})
      rec.check(`${id} ${flow.capTool} contractVersion + toolCount=${flow.toolCount}`,
        !cap.isError && typeof cap.json?.contractVersion === 'string' && cap.json?.toolCount === flow.toolCount,
        cap.isError ? cap.text : JSON.stringify({ contractVersion: cap.json?.contractVersion, toolCount: cap.json?.toolCount }))
      if (hasEditor) {
        rec.check(`${id} editor 在场 editorAvailable=true`, cap.json?.editorAvailable === true, JSON.stringify(cap.json?.editorAvailable))
        checkEditorContractMajor(rec, id)
        for (const file of flow.editorFiles) {
          const r = await fetch(`http://127.0.0.1:${port}${file}`, { signal: AbortSignal.timeout(8000) })
          rec.check(`${id} 编辑器静态 ${file}`, r.status === 200, `HTTP ${r.status}`)
        }
      }
    } finally {
      await svc.stop()
    }
  }

  if (hasEditor) {
    rec.section(`${id} · headless（移走 editor 包）`)
    const hidden = editorDir(id) + '.gate-hidden'
    fs.renameSync(editorDir(id), hidden)
    try {
      const stateDir = freshState('headless')
      const { port, svc, rpc, call } = await startRelay({ id, stateDir, env: { DSH_HOME: emptyDshHome() }, label: 'headless' })
      try {
        const h = await getJson(`http://127.0.0.1:${port}/healthz`)
        rec.check(`${id} headless healthz contractsOk（editor 缺席不拦契约）`, h.ok === true && h.contractsOk === true,
          JSON.stringify({ ok: h.ok, contractsOk: h.contractsOk }))
        rec.check(`${id} headless editorAvailable=false`, h.editorAvailable === false, JSON.stringify(h.editorAvailable))

        const listed = await rpc('tools/list')
        const names = (listed?.result?.tools || []).map((t) => t.name)
        rec.check(`${id} headless tools/list 仍 ${flow.toolCount} 个（MCP 产品存活）`, names.length === flow.toolCount, `实际 ${names.length}`)

        const cap = await call(flow.capTool, {})
        rec.check(`${id} headless capabilities editorAvailable=false + editorUrl 空`,
          !cap.isError && cap.json?.editorAvailable === false && cap.json?.editorUrl === '',
          cap.isError ? cap.text : JSON.stringify({ editorAvailable: cap.json?.editorAvailable, editorUrl: cap.json?.editorUrl }))

        const r404 = await fetch(`http://127.0.0.1:${port}/index.html`, { signal: AbortSignal.timeout(8000) })
        rec.check(`${id} headless 编辑器路由 404`, r404.status === 404, `HTTP ${r404.status}`)

        if (flow.deepFlow) await flow.deepFlow(call, rec, { stateDir, port })
      } finally {
        await svc.stop()
      }
    } finally {
      fs.renameSync(hidden, editorDir(id))
    }
  }

  for (const d of cleanups) fs.rmSync(d, { recursive: true, force: true })
}

const rec = new Recorder('gate:mcp')

/* 拼装产物缺失先 assemble（真实可安装形态是闸的运行对象）。 */
const missing = BRIDGES.filter((b) => !fs.existsSync(path.join(workbenchDir(b.id), 'server/relay.mjs')))
if (missing.length) {
  rec.section(`拼装产物缺失（${missing.map((b) => b.id).join(', ')}），先 assemble`)
  const r = run('npm', ['run', 'assemble'], { capture: false })
  rec.check('npm run assemble 成功', r.status === 0, `exit ${r.status}`)
}

/* 契约基线对账：toolCount + major 太粗，同 major 内的工具改名/参数漂移靠这份
 * 已提交基线捕获。基线剥离 packageVersion/contractVersion（纯版本 bump 不算漂移）；
 * 有意的契约变更评审后跑 `npm run contract:baseline` 更新基线并提交。 */
rec.section('契约基线对账（相对已提交基线，捕获未评审漂移）')
for (const bridge of BRIDGES) {
  const id = bridge.id
  const contractFile = path.join(workbenchDir(id), 'contract', `${id}-contract.json`)
  const baselineFile = path.join(ROOT, 'scripts', 'gates', 'contract-baseline', `${id}.json`)
  if (!fs.existsSync(contractFile)) { rec.skip(`${id} 契约基线`, '缺拼装契约快照（先 npm run assemble）'); continue }
  if (!fs.existsSync(baselineFile)) {
    rec.check(`${id} 契约基线存在`, false, '缺已提交基线：跑 npm run contract:baseline 生成并提交')
    continue
  }
  const current = contractSurface(JSON.parse(fs.readFileSync(contractFile, 'utf8')))
  const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'))
  const drifts = diffSurface(baseline, current)
  rec.check(`${id} 契约面与基线一致（无未评审漂移）`, drifts.length === 0,
    drifts.slice(0, 6).join('；') + (drifts.length > 6 ? ` …共 ${drifts.length} 处` : ''))
}

for (const bridge of BRIDGES) {
  try {
    await gateBridge(rec, bridge)
  } catch (error) {
    rec.check(`${bridge.id} MCP 闸异常`, false, String(error?.message || error))
  }
}

/* 工具语义单测（MCP 线的契约/版本/语义回归）：各 bridge 项目测试。 */
rec.section('工具语义单测（各项目 npm test）')
for (const bridge of BRIDGES) {
  const r = run('npm', ['--prefix', `layers/l3-suites/${bridge.dir}`, 'test'], { capture: true })
  rec.check(`${bridge.id} 项目单测通过`, r.status === 0, (r.stderr || r.stdout).split('\n').slice(-3).join(' '))
}

const summary = rec.summary()
process.exit(summary.fail ? 1 : 0)