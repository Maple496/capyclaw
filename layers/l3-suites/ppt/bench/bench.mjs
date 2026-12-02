/**
 * PPT 套件运行时基准 harness（纯 node，不起真浏览器）。
 *
 * 直接 import src 的 core/mcp/server 业务模块（resolve-hook 只补构建期管道件），
 * 在进程内起一个仿 service-host 的 HTTP 服务（与 test/session-isolation.test.mjs 同一装配），
 * 工具级指标走真实 capability handler + bridge-client HTTP 回环。
 *
 * 跑法（workdir = layers/l3-suites/ppt）：
 *   node bench/bench.mjs                          → bench/metrics_before.json
 *   node bench/bench.mjs --out bench/metrics_after.json
 *   node bench/bench.mjs --iters 30 --warmup 3 --only edit
 *   node --prof bench/bench.mjs --out bench/metrics_profile.json   （profile 用）
 *
 * 每项 ≥20 次（默认 30 + 3 预热），报 median/p95/min/max/mean。
 * before/after 用同一份 harness、同一 fixture、同一迭代数，唯一变量是被测实现。
 */
import { register } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import http from 'node:http'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(here, '..')
register('./resolve-hook.mjs', import.meta.url)

/* ---- 参数 ---- */
const argv = process.argv.slice(2)
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] != null ? argv[i + 1] : d }
const OUT = path.resolve(ROOT, arg('--out', 'bench/metrics_before.json'))
const ITERS = Math.max(20, Number(arg('--iters', 30)) || 30)
const WARMUP = Number(arg('--warmup', 3)) || 3
const ONLY = arg('--only', '')

/* ---- src 业务模块（register 之后动态 import，钩子才生效）---- */
const { compileManuscript } = await import('../src/core/manuscript/compile.mjs')
const { applyBlockOps } = await import('../src/core/manuscript/edit.mjs')
const { deckDiffOps } = await import('../src/core/manuscript/sync.mjs')
const { sameStyle } = await import('../src/core/manuscript/compare.mjs')
const { auditDeck } = await import('../src/core/audit.js')
const { applyOp } = await import('../src/core/ops.js')
const { BASE_PATH, VIEW_OPS } = await import('../src/server/constants.mjs')
const { createJsonPptApp } = await import('../src/server/ppt-shim.mjs')
const { SessionStores, createSessionStoreFacade } = await import('../src/server/store/sessions.mjs')
const { BridgeStore } = await import('../src/server/store/index.mjs')
const { createBridgeRoutes } = await import('../src/server/routes/bridge.mjs')
const { createManuscriptRoutes } = await import('../src/server/routes/manuscript.mjs')
const { createSessionDispatch, runWithSession } = await import('../src/server/session-context.mjs')
const { getTuning } = await import('../src/server/tuning.mjs')

/* ---- fixture：10 页 / 25 页，含 bullets/two/table/stat/chart 版式 ---- */
const cover = (id) => `## 封面 {#${id} layout=cover}\ntitle: 智能办公平台年度汇报\nsubtitle: 2026 年度产品与运营数据\n`
const bullets = (id, i) => `## 要点 ${i} {#${id} layout=bullets}\ntitle: 关键结论 ${i}：效率与质量同步提升\n- 审批时长从 3 天缩短到 2 小时\n- 报表生成从 2 小时缩短到 5 分钟\n- 跨部门协同会议减少 ${30 + i}%\n- 员工满意度提升到 ${90 + (i % 8)}%\n`
const two = (id, i) => `## 对比 ${i} {#${id} layout=two}\ntitle: 优化前后对比（${i}）\n### 优化前\n- 审批 3 天\n- 报表 2 小时\n- 会议频繁\n### 优化后\n- 审批 2 小时\n- 报表 5 分钟\n- 异步协同\n`
const table = (id, i) => `## 区域表 ${i} {#${id} layout=table}\ntitle: 各区域目标达成（${i}）\n| 区域 | 目标 | 实际 | 达成率 |\n| --- | --- | --- | --- |\n| 华东 | 70 | ${68 + (i % 5)} | 97% |\n| 华南 | 66 | 64 | 97% |\n| 华北 | 58 | 57 | 98% |\n| 西部 | 49 | 48 | 98% |\n`
const stat = (id, i) => `## 指标 ${i} {#${id} layout=stat}\ntitle: 核心指标（${i}）\n| ${96 + (i % 4)}% | 客户满意度 |\n| ${40 + i} | 覆盖城市 |\n| ${120 + i * 3} | 企业客户（百家） |\n`
const chart = (id, i) => `## 图表 ${i} {#${id} layout=chart}\ntitle: 季度营收趋势（${i}）\n` + '```chart\n' + `type: column\nlabels: 华东,华南,华北,西部\nseries: ${70 + (i % 3)},66,58,49;62,${60 + (i % 4)},55,47\nlegends: 目标,实际\n` + '```\n'
const quote = (id) => `## 引言 {#${id} layout=quote}\n> 把复杂留给自己，把简单交给用户\n— 产品团队\n`
const end = (id) => `## 结束 {#${id} layout=end}\ntitle: 谢谢\nsubtitle: 让每一次协作都更快一步\n`

function buildSrc(n) {
  const kinds = n === 10
    ? [cover, bullets, two, table, stat, chart, bullets, two, quote, end]
    : [cover, ...Array.from({ length: 4 }, () => [bullets, two, table, stat, chart]).flat(), bullets, two, table, end]
  if (kinds.length !== n) throw new Error(`fixture 页数不对：${kinds.length} != ${n}`)
  const body = kinds.map((fn, i) => fn(`p${i + 1}`, i + 1)).join('\n')
  return `---\ntitle: 运行时基准 ${n} 页\npreset: clean\n---\n${body}`
}
const SRC = { 10: buildSrc(10), 25: buildSrc(25) }
/* ppt_write 每轮微变封面副标题（避免 noop 补丁）；ppt_edit 每轮改 p3（two 版式）。 */
const writeSrc = (n, i) => SRC[n].replace('subtitle: 2026 年度产品与运营数据', `subtitle: 2026 年度产品与运营数据（基准第 ${i} 轮）`)
const editText = (i) => `title: 优化前后对比（第 ${i} 轮）\n### 优化前\n- 审批 3 天\n- 报表 2 小时\n- 会议频繁\n### 优化后\n- 审批 2 小时\n- 报表 5 分钟\n- 异步协同\n`

/* ---- 进程内 HTTP 服务（仿 service-host：剥挂载前缀 + 会话段）---- */
const MOUNT = '/capyclaw/ppt'
const SESSION_PATH = /^\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/
const SID = 'bench-session-0001'
const SID_WATCH = 'bench-watch-0001'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-bench-'))
const stores = new SessionStores({ hostDir: home })
const store = createSessionStoreFacade(stores)
const jsonP = createJsonPptApp(store)
const many = (v) => (Array.isArray(v) ? v : [v])
const handlers = [
  createManuscriptRoutes({ store, stores, jsonP, applyOp, hostDir: home, assetStore: null, publicBase: MOUNT + BASE_PATH }),
  ...many(createBridgeRoutes({ store, jsonP, applyOp, editorAvailable: false })),
]
const dispatch = createSessionDispatch(handlers, stores)
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1')
  if (u.pathname.startsWith(MOUNT + '/')) u.pathname = u.pathname.slice(MOUNT.length) || '/'
  const m = SESSION_PATH.exec(u.pathname)
  if (m) { req.sessionId = m[1]; u.sessionId = m[1]; u.pathname = u.pathname.slice(m[0].length) || '/' }
  let handled = false
  try { handled = await dispatch(req, res, u) } catch (e) {
    res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(e && e.message || e) })); return
  }
  if (!handled) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"ok":false,"error":"not found"}') }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const origin = 'http://127.0.0.1:' + server.address().port
/* bridge-client 在 import 时读 PPT_BRIDGE_URL：必须先设 env 再装工具端口。 */
process.env.PPT_BRIDGE_URL = origin + MOUNT + BASE_PATH
const { createKernelPorts } = await import('../src/mcp/tools/kernel/ports.mjs')
const { manuscriptCapability } = await import('../src/mcp/tools/capabilities/manuscript.mjs')
const { push } = await import('../src/mcp/bridge-client.mjs')
const ctx = createKernelPorts()
const tools = new Map(manuscriptCapability.tools.map((t) => [t.name, t]))
const call = (name, args, sid = SID) => runWithSession(sid, () => tools.get(name).handler(args, ctx))
const msUrl = (sid, sub = '/ms') => `${origin}${MOUNT}/s/${sid}${BASE_PATH}${sub}`

/* ---- 统计 ---- */
const now = () => Number(process.hrtime.bigint()) / 1e6
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function stats(samples) {
  const s = samples.slice().sort((a, b) => a - b)
  const n = s.length
  const q = (p) => s[Math.min(n - 1, Math.ceil(p * n) - 1)]
  const round = (x) => Math.round(x * 1000) / 1000
  return {
    median: round(q(0.5)), p95: round(q(0.95)), min: round(s[0]), max: round(s[n - 1]),
    mean: round(s.reduce((a, b) => a + b, 0) / n),
  }
}
const metrics = {}
const want = (name) => !ONLY || name.includes(ONLY)
async function measure(name, fn, opts = {}) {
  if (!want(name)) return
  const iters = opts.iters ?? ITERS
  for (let i = 0; i < WARMUP; i++) await fn(i)
  const samples = []
  const bytesSamples = []
  for (let i = 0; i < iters; i++) {
    const t0 = now()
    const r = await fn(i)
    samples.push(now() - t0)
    if (r && typeof r.bytes === 'number') bytesSamples.push(r.bytes)
  }
  metrics[name] = { n: samples.length, unit: 'ms', ...stats(samples) }
  if (bytesSamples.length) metrics[name].bytes = stats(bytesSamples).median
  console.log(`${name.padEnd(24)} med=${String(metrics[name].median).padStart(9)}ms p95=${String(metrics[name].p95).padStart(9)}ms${metrics[name].bytes != null ? ` bytes=${metrics[name].bytes}` : ''}`)
}

/* ---- 1. core 纯函数指标 ---- */
const compiled = { 10: compileManuscript(SRC[10]), 25: compileManuscript(SRC[25]) }
for (const n of [10, 25]) {
  if (!compiled[n].ok) throw new Error(`fixture ${n} 编译不过：` + JSON.stringify(compiled[n].findings.filter((f) => f.level === 'error')))
}
const deckA = { 10: compiled[10].deck, 25: compiled[25].deck }
const deckB = {}
for (const n of [10, 25]) {
  deckB[n] = structuredClone(deckA[n])
  const el = deckB[n].slides[2].elements.find((e) => e.type === 'text')
  el.content = '<p>基准改动页</p>'
}
for (const n of [10, 25]) {
  await measure(`compile_core_${n}`, () => { compileManuscript(SRC[n]) })
  await measure(`edit_core_${n}`, (i) => { applyBlockOps(SRC[n], [{ op: 'replace', id: 'p3', text: editText(i) }]) })
  await measure(`diff_${n}`, () => { deckDiffOps(deckA[n], deckB[n]) })
  await measure(`samestyle_${n}`, () => { sameStyle(deckA[n], deckB[n]) })
  await measure(`audit_${n}`, () => { auditDeck(deckA[n]) })
}

/* ---- 2. deck store 保存/加载（src/server/store，文件后端）---- */
for (const n of [10, 25]) {
  const dir = path.join(home, `store-${n}`)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'state.json')
  const s = new BridgeStore(file)
  const jp = createJsonPptApp(s)
  await s.runBatch({ cmds: [{ op: 'load', deck: structuredClone(deckA[n]) }], title: '保存基准', apply: (c) => applyOp(jp, c), isViewOp: (c) => VIEW_OPS.has(c.op) })
  await measure(`store_save_${n}`, async (i) => {
    const slide = structuredClone(deckA[n].slides[2])
    slide.elements.find((e) => e.type === 'text').content = `<p>第 ${i} 轮保存基准</p>`
    await s.runBatch({ cmds: [{ op: 'update-slide', index: 2, slide }], title: '保存基准', apply: (c) => applyOp(jp, c), isViewOp: (c) => VIEW_OPS.has(c.op) })
  })
  await measure(`store_load_${n}`, () => {
    const cold = new BridgeStore(file)
    const doc = cold.get()
    if (!doc.deck || doc.deck.slides.length !== n) throw new Error('冷加载页数不对')
  })
}

/* ---- 3. 工具级（真 capability handler + bridge-client HTTP）---- */
for (const n of [10, 25]) {
  const seed = await call('ppt_write', { src: SRC[n], force: true })
  const seedJson = JSON.parse(seed.text)
  if (!seedJson.wrote) throw new Error(`种子写入失败：${seed.text.slice(0, 300)}`)
  await measure(`write_tool_${n}`, async (i) => {
    const r = await call('ppt_write', { src: writeSrc(n, i), force: true })
    const j = JSON.parse(r.text)
    if (!j.wrote) throw new Error(`write 失败：${r.text.slice(0, 300)}`)
  })
  await measure(`edit_tool_${n}`, async (i) => {
    const r = await call('ppt_edit', { ops: [{ op: 'replace', id: 'p3', text: editText(i) }] })
    const j = JSON.parse(r.text)
    if (!j.wrote) throw new Error(`edit 失败：${r.text.slice(0, 300)}`)
  })
  await measure(`outline_tool_${n}`, async () => {
    const r = await call('ppt_outline', { withSource: true })
    return { bytes: Buffer.byteLength(r.text, 'utf8') }
  })
  await measure(`route_get_ms_${n}`, async () => {
    const r = await fetch(msUrl(SID))
    const text = await r.text()
    if (r.status !== 200) throw new Error('GET /ms 失败：' + r.status)
    return { bytes: Buffer.byteLength(text, 'utf8') }
  })
}

/* ---- 4. relay watch 长轮询变更通知延迟 ---- */
async function watchLoop(n) {
  const seed = await call('ppt_write', { src: SRC[n], force: true }, SID_WATCH)
  if (!JSON.parse(seed.text).wrote) throw new Error('watch 种子写入失败')
  const wstore = stores.forSession(SID_WATCH)
  const e2e = []
  const notify = []
  const run = async (i) => {
    const seq0 = wstore.get().seq | 0
    let notifyAt = 0
    const unsub = wstore.subscribe(() => { if (!notifyAt) notifyAt = now() })
    const watchP = fetch(msUrl(SID_WATCH, `/watch?seq=${seq0}`)).then(async (r) => { const t = now(); await r.arrayBuffer(); return t })
    await sleep(30) /* 让长轮询先挂上 */
    const t0 = now()
    const color = '#' + (0x100000 + i * 7919).toString(16).padStart(6, '0')
    await runWithSession(SID_WATCH, () => push([{ op: 'set-background', color }], 'bench-watch'))
    const tResp = await watchP
    if (typeof unsub === 'function') unsub()
    e2e.push(tResp - t0)
    if (notifyAt) notify.push(tResp - notifyAt)
  }
  for (let i = 0; i < WARMUP; i++) await run(i)
  e2e.length = 0; notify.length = 0
  for (let i = 0; i < ITERS; i++) await run(i)
  if (want(`watch_e2e_${n}`)) {
    metrics[`watch_e2e_${n}`] = { n: e2e.length, unit: 'ms', ...stats(e2e) }
    metrics[`watch_notify_${n}`] = { n: notify.length, unit: 'ms', ...stats(notify) }
    console.log(`watch_e2e_${n}`.padEnd(24) + ` med=${metrics[`watch_e2e_${n}`].median}ms p95=${metrics[`watch_e2e_${n}`].p95}ms`)
    console.log(`watch_notify_${n}`.padEnd(24) + ` med=${metrics[`watch_notify_${n}`].median}ms p95=${metrics[`watch_notify_${n}`].p95}ms`)
  }
}
await watchLoop(10)
await watchLoop(25)

/* ---- 输出 ---- */
const payload = {
  meta: {
    at: new Date().toISOString(),
    node: process.version,
    platform: `${os.platform()} ${os.arch()}`,
    iters: ITERS,
    warmup: WARMUP,
    fixtureBytes: { 10: Buffer.byteLength(SRC[10]), 25: Buffer.byteLength(SRC[25]) },
    deckBytes: { 10: Buffer.byteLength(JSON.stringify(deckA[10])), 25: Buffer.byteLength(JSON.stringify(deckA[25])) },
    tuning: getTuning(),
    note: '纯 node 进程内 harness：src 业务模块 + 仿 service-host HTTP 回环；工具级走真 capability handler + bridge-client。',
  },
  metrics,
}
fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n', 'utf8')
console.log(`\n${Object.keys(metrics).length} 项指标 → ${path.relative(ROOT, OUT)}`)

stores.dispose()
await new Promise((r) => server.close(r))
fs.rmSync(home, { recursive: true, force: true })
delete process.env.PPT_BRIDGE_URL
