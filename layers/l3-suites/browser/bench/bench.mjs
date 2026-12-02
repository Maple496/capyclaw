#!/usr/bin/env node
/**
 * bench.mjs — @capyclaw/browser-bridge 运行时内部实现基准（持久 harness）。
 *
 * 两种模式：
 *   --mode=real  真实无头 Chromium（playwright 在根 node_modules）+ 本地静态夹具 bench/www/。
 *                测量完整端到端：page.evaluate 渲染、click/fill 往返、screenshotBuffer 等。
 *                需要能拉起浏览器的环境（非受限沙箱）。
 *   --mode=node  注入假 playwright，驱动【真实 createBrowserEngine】的 node 侧热路径：
 *                takeSnapshot 的 remap/文本改写、resolveRef、status、tabs list、输出序列化。
 *                页内快照用与夹具同规模（715 元素）的逼真 payload 模拟；浏览器渲染/CDP 往返不计。
 *                用于受限沙箱（无法 spawn Chromium）里仍可量化 node 侧优化余量。
 *
 * 用法：
 *   node bench/bench.mjs --mode=real --out=bench/metrics_before.json
 *   node bench/bench.mjs --mode=node --out=bench/metrics_before.json
 *   每项默认 24 次（--n=），预热 3 次（--warmup=），取 p50/p95/min/max/mean。
 *
 * 安全：仅 http(s) 夹具；不触网；页面内容视为不可信。
 */
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import os from 'node:os'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createBrowserEngine, pageSnapshotFunction } from '../src/mcp/engine.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const argv = process.argv.slice(2)
const arg = (name, def) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : def
}
const MODE = arg('mode', 'real')
const N = Math.max(20, parseInt(arg('n', '24'), 10) || 24)
const WARMUP = Math.max(1, parseInt(arg('warmup', '3'), 10) || 3)
const OUT = path.resolve(ROOT, arg('out', `bench/metrics_${MODE}.json`))
const FIXTURE_TOTAL = 715
const FIXTURE_INTERACTIVE = 706

/* ---------- 统计 ---------- */
/* 口径与 node 模式完全一致：p50/p95/min/max/mean 由同一 summarize 计算。
   real 模式额外记录：samples（原始每样本 ms，供下游合并/复核）、retries/failures
   （样本级重试与最终失败；重试只计数，成功样本的耗时才算，失败耗时不进样本）。 */
function summarize(samples) {
  const s = [...samples].sort((a, b) => a - b)
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))]
  const r = (x) => Number(x.toFixed(6))
  return {
    n: s.length, p50: r(q(0.5)), p95: r(q(0.95)),
    min: r(s[0]), max: r(s[s.length - 1]),
    mean: r(s.reduce((a, b) => a + b, 0) / s.length),
  }
}
const MAX_ATTEMPTS = 3
async function timeOne(fn, tally) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const t0 = performance.now()
      const r = fn(); if (r && typeof r.then === 'function') await r
      return performance.now() - t0
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS) { tally.failures += 1; throw error }
      tally.retries += 1
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
}
async function measure(fn, n = N, warmup = WARMUP) {
  const tally = { retries: 0, failures: 0 }
  for (let i = 0; i < warmup; i += 1) await timeOne(fn, tally)
  const samples = []
  for (let i = 0; i < n; i += 1) samples.push(await timeOne(fn, tally))
  return { ...summarize(samples), samples, retries: tally.retries, failures: tally.failures }
}

/* ---------- 环境信息（写进 meta，供复现） ---------- */
function pkgVersion(name) {
  try {
    const require = createRequire(import.meta.url)
    let dir = path.dirname(require.resolve(name))
    for (let i = 0; i < 8; i += 1) {
      const file = path.join(dir, 'package.json')
      if (fs.existsSync(file)) {
        try {
          const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
          if (pkg.name === name) return pkg.version
        } catch { /* 继续向上找 */ }
      }
      const up = path.dirname(dir)
      if (up === dir) break
      dir = up
    }
  } catch { /* 解析不到就留空 */ }
  return ''
}
/** 临时起一个 Chromium 只为读版本号（不计时、不参与测量）；随后立刻关闭。 */
async function collectEnv(playwright) {
  const env = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    os: `${os.type()} ${os.release()}`,
    cpu: String(((os.cpus()[0] || {}).model || process.env.PROCESSOR_IDENTIFIER || '')).trim(),
    cpuCores: os.cpus().length,
    totalMemBytes: os.totalmem(),
    playwrightVersion: pkgVersion('playwright'),
  }
  if (playwright) {
    try { env.chromiumExecutable = playwright.chromium.executablePath() } catch { env.chromiumExecutable = '' }
    try {
      const probe = await playwright.chromium.launch({ headless: true })
      env.chromiumVersion = probe.version()
      try {
        /* 真实读一次 UA（不猜）：证明跑的就是无头 Chromium，也证明 headless 标记。 */
        const page = await probe.newPage()
        env.chromiumUA = await page.evaluate(() => navigator.userAgent)
        await page.close()
      } catch { env.chromiumUA = '' }
      await probe.close()
    } catch (error) {
      env.chromiumVersion = `(version probe failed: ${error && error.message ? error.message : error})`
    }
  }
  return env
}

/* ---------- node 模式：逼真快照 payload（与 bench/www/index.html 同规模） ---------- */
function buildTemplate() {
  const t = []
  const td = (r, c, tag) => `body > table > tbody > tr:nth-of-type(${r}) > td:nth-of-type(${c}) > ${tag}`
  for (let r = 1; r <= 150; r += 1) {
    t.push({ role: 'checkbox', name: `选择 ${r}`, css: td(r, 1, 'input'), indent: '      ' })
    t.push({ role: 'textbox', name: `数值 ${r}`, css: td(r, 2, 'input'), indent: '      ' })
    t.push({ role: 'button', name: `编辑 ${r}`, css: td(r, 4, 'button'), indent: '      ' })
    t.push({ role: 'link', name: `详情 ${r}`, css: td(r, 5, 'a'), indent: '      ' })
  }
  for (let i = 1; i <= 30; i += 1) t.push({ role: 'textbox', name: `字段 ${i}`, css: `#field-${i}`, indent: '  ' })
  for (let i = 1; i <= 10; i += 1) t.push({ role: 'combobox', name: `选项 ${i}`, css: `#select-${i}`, indent: '  ' })
  for (let i = 1; i <= 5; i += 1) t.push({ role: 'textbox', name: `备注 ${i}`, css: `#note-${i}`, indent: '  ' })
  t.push({ role: 'button', name: '提交', css: '#submit', indent: '  ' })
  for (let i = 1; i <= 60; i += 1) t.push({ role: 'button', name: `操作 ${i}`, css: `#act-${i}`, indent: '  ' })
  for (let i = 1; i <= 7; i += 1) t.push({ role: 'heading', name: `章节 ${i}`, css: `body > h2:nth-of-type(${i})`, indent: '' })
  for (let i = 1; i <= 2; i += 1) t.push({ role: 'img', name: `图 ${i}`, css: `#img-${i}`, indent: '  ' })
  return t
}
const TEMPLATE = buildTemplate()
function buildPayload(startRef) {
  const base = Number.isFinite(startRef) ? startRef : 0
  const entries = []
  const lines = []
  for (let i = 0; i < TEMPLATE.length; i += 1) {
    const it = TEMPLATE[i]
    const ref = `e${base + i + 1}`
    entries.push(`${ref}\u0001${it.role}\u0001${it.name}\u0001${it.css}`)
    lines.push(`${it.indent}- ${it.role} "${it.name}" [ref=${ref}]`)
  }
  return {
    url: 'http://127.0.0.1:9/index.html', title: 'bench heavy fixture',
    text: lines.join('\n'), entriesPacked: entries.join('\u0002'),
    total: TEMPLATE.length, interactive: FIXTURE_INTERACTIVE, refBase: base,
  }
}

/* ---------- node 模式：假 playwright（驱动真实引擎 node 侧路径） ---------- */
function fakePlaywright() {
  const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/140.0.0.0 Safari/537.36'
  function makeLocator() {
    const loc = {
      async count() { return 1 },
      async click() {}, async fill() {}, async press() {}, async focus() {},
      first() { return loc },
      async isVisible() { return true },
      async evaluate() { return { x: 10, y: 10, inViewport: true, hittable: true } },
      async scrollIntoViewIfNeeded() {},
    }
    return loc
  }
  function makePage(url = 'about:blank') {
    const handlers = {}
    return {
      _url: url, _closed: false,
      url() { return this._url },
      async goto(u) { this._url = u; return null },
      on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn) },
      once(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn) },
      async close() { this._closed = true; for (const f of [...(handlers.close || [])]) f() },
      async waitForLoadState() {}, async waitForTimeout() {},
      locator() { return makeLocator() },
      async evaluate(fn, a) {
        if (fn === pageSnapshotFunction) return buildPayload(a && a.startRef)
        const src = typeof fn === 'function' ? fn.toString() : String(fn)
        if (src.includes('INTERACTIVE')) return buildPayload(a && a.startRef)
        if (src.includes('MutationObserver') || src.includes('requestAnimationFrame')) return undefined
        if (src.includes('document.readyState')) return 'complete'
        if (src.includes('innerText')) return { ready: 'complete', text: 'x'.repeat(300) }
        if (src.includes('navigator.userAgent')) return UA
        return undefined
      },
      async screenshot() { return Buffer.alloc(20000, 7) },
    }
  }
  function makeContext() {
    const pages = [makePage()]
    const handlers = {}
    return {
      pages() { return pages.filter((p) => !p._closed) },
      on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn) },
      async newPage() { const p = makePage(); pages.push(p); for (const f of [...(handlers.page || [])]) f(p); return p },
      async close() { for (const p of pages) await p.close() },
    }
  }
  return { chromium: { async launchPersistentContext() { return makeContext() } } }
}
const noopOps = { platform: process.platform, selfPid: process.pid, list: async () => [], kill: async () => {} }

/* ---------- 公共：夹具 vault（让 status 的 loginVault 读盘可测） ---------- */
function setupVault(tmp) {
  const vaultDir = path.join(tmp, 'login-vault')
  fs.mkdirSync(vaultDir, { recursive: true })
  const cookies = Array.from({ length: 300 }, (_, i) => ({
    name: `c${i}`, domain: '.example.com', path: '/', value: 'v'.repeat(40),
    expires: Math.floor(Date.now() / 1000) + 86400, sameSite: 'Lax',
  }))
  fs.writeFileSync(path.join(vaultDir, 'cookies.json'), JSON.stringify({ version: 1, savedAt: new Date().toISOString(), cookies }))
}

const BASE_CFG = {
  headless: true, humanize: false, polite: false, stealth: false, loginVault: true,
  restoreTabs: false, reapOrphans: false, idleTimeoutMs: 0, maxRunningEngines: 0,
  navigationTimeoutMs: 20000, actionTimeoutMs: 10000,
}

function parseRef(text, role) {
  const m = text.match(new RegExp(`- ${role} "[^"]*" \\[ref=(e\\d+)\\]`))
  if (!m) throw new Error(`bench: 快照里找不到 role=${role} 的 ref`)
  return m[1]
}

/* ---------- 指标 ---------- */
async function runMetrics(engine, fixtureUrl, opts = {}) {
  await engine.navigate({ url: fixtureUrl })
  const metrics = {}

  const snap0 = await engine.snapshot({})
  metrics.snapshot_bytes = { value: Buffer.byteLength(snap0.text, 'utf8'), chars: snap0.text.length, elements: snap0.elements, interactive: snap0.interactive }
  metrics.snapshot_latency = await measure(() => engine.snapshot({}))

  // click/fill 往返：每次先（未计时）拍快照拿新 ref，再计时动作本身（含 settle+observe）。
  async function measureAction(role, act) {
    const tally = { retries: 0, failures: 0 }
    const prep = async () => parseRef((await engine.snapshot({})).text, role)
    for (let i = 0; i < WARMUP; i += 1) await act(await prep())
    const samples = []
    for (let i = 0; i < N; i += 1) {
      const ref = await prep()
      samples.push(await timeOne(() => act(ref), tally))
    }
    return { ...summarize(samples), samples, retries: tally.retries, failures: tally.failures }
  }
  metrics.click_roundtrip = await measureAction('button', (ref) => engine.click({ ref }))
  metrics.fill_roundtrip = await measureAction('textbox', (ref) => engine.fill({ ref, text: 'bench-value' }))

  // resolveRef 命中路径 = 外层 Map(tabId)→内层 Map(ref→entry) 的 .get；O(1)。
  // 无公开独立入口，这里按真实数据结构测单次查找（每样本 1000 次取均值）。
  {
    const inner = new Map()
    for (let i = 1; i <= FIXTURE_TOTAL; i += 1) inner.set(`e${i}`, { ref: `e${i}`, role: 'button', name: `n${i}`, css: `#c${i}` })
    const outer = new Map([['t1', inner]])
    const keys = [...inner.keys()]
    const BATCH = 1000
    const samples = []
    for (let i = 0; i < N; i += 1) {
      const t0 = performance.now()
      for (let j = 0; j < BATCH; j += 1) outer.get('t1').get(keys[(i * 31 + j) % keys.length])
      samples.push((performance.now() - t0) / BATCH)
    }
    metrics.resolveRef_lookup = { ...summarize(samples), samples, retries: 0, failures: 0 }
  }

  metrics.screenshotBuffer = await measure(() => engine.screenshotBuffer({}))
  metrics.status = await measure(() => engine.status())
  metrics.tabs_list = await measure(() => engine.tabsAction({ action: 'list' }))

  const st = engine.status()
  const recentActions = engine.actionLog().slice(0, 8)
  metrics.output_serialize = await measure(() => JSON.stringify({ ...st, recentActions }, null, 2))
  metrics.output_bytes = { value: Buffer.byteLength(JSON.stringify({ ...st, recentActions }, null, 2), 'utf8') }

  /* 上传：heavy 夹具没有 <input type=file>，单开一页专页测量（real 模式专用；node 模式无对应场景）。
     用 documents 传 base64 内存字节（engine.upload → locator.setInputFiles），不需要系统文件选择器。
     口径与其它动作一致：每次先（未计时）拍快照拿 ref（file input 在快照里归类为 textbox，
     按 aria-label 定位），再计时 upload 本身（含 settle + observe 回快照）。
     注意：upload 结束会 observe 一次、重新编号并替换 ref 注册表，所以 ref 必须每样本重取。 */
  if (opts.uploadFixtureUrl) {
    const tally = { retries: 0, failures: 0 }
    const documents = [{ name: 'bench-upload.txt', mimeType: 'text/plain', data: Buffer.from('x'.repeat(1024)).toString('base64') }]
    await engine.navigate({ url: opts.uploadFixtureUrl })
    const prep = async () => {
      const s = await engine.snapshot({})
      /* 注意：选中文件后 valueOf 会把 value（C:\fakepath\xxx）拼在名字后面，
         所以这里不能精确匹配名字后直接跟 [ref=]，要跳过中间可能出现的 value 段。 */
      const hit = s.text.match(/- textbox "bench file"[^[]*\[ref=(e\d+)\]/)
      if (!hit) throw new Error(`bench: upload 夹具快照里找不到 aria-label="bench file" 的 file input ref（snapshot.url=${s.url} tab=${s.tab} elements=${s.elements} text="${String(s.text).replace(/\s+/g, ' ').slice(0, 300)}"）`)
      return hit[1]
    }
    const first = await engine.snapshot({})
    for (let i = 0; i < WARMUP; i += 1) await engine.upload({ ref: await prep(), documents })
    const samples = []
    for (let i = 0; i < N; i += 1) {
      const ref = await prep()
      samples.push(await timeOne(() => engine.upload({ ref, documents }), tally))
    }
    metrics.upload_roundtrip = { ...summarize(samples), samples, retries: tally.retries, failures: tally.failures }
    metrics.upload_fixture = { pageUrl: opts.uploadFixtureUrl, label: 'bench file', elements: first.elements, interactive: first.interactive }
  }
  return metrics
}

/* ---------- real 模式：本地静态服务 ---------- */
function serveFixtures() {
  const www = path.join(HERE, 'www')
  const server = http.createServer((req, res) => {
    const name = req.url === '/' ? '/index.html' : req.url.split('?')[0]
    const file = path.join(www, path.normalize(name))
    if (!file.startsWith(www) || !fs.existsSync(file)) { res.writeHead(404); res.end('nf'); return }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(fs.readFileSync(file))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })))
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-bench-'))
  const hostDir = path.join(tmp, 'engine')
  fs.mkdirSync(hostDir, { recursive: true })
  setupVault(tmp)
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  let engine, server, fixtureUrl, uploadFixtureUrl, modeNote
  const durations = {}
  const tBoot = performance.now()
  let playwright = null
  try {
    if (MODE === 'real') {
      playwright = await import('playwright')
      const s = await serveFixtures(); server = s.server
      fixtureUrl = `http://127.0.0.1:${s.port}/index.html`
      uploadFixtureUrl = `http://127.0.0.1:${s.port}/upload.html`
      engine = await createBrowserEngine({ hostDir, config: { ...BASE_CFG, loginVault: true }, playwright, processOps: noopOps })
      modeNote = '真实无头 Chromium + 本地夹具；端到端（含渲染/CDP）。'
    } else {
      fixtureUrl = 'http://127.0.0.1:9/index.html'
      engine = await createBrowserEngine({ hostDir, config: BASE_CFG, playwright: fakePlaywright(), processOps: noopOps })
      modeNote = '假 playwright 驱动真实引擎 node 侧热路径；页内快照为同规模逼真 payload，浏览器渲染/CDP 不计。screenshotBuffer 为模拟缓冲。'
    }
    durations.bootMs = Number((performance.now() - tBoot).toFixed(1))
    const tMeasure = performance.now()
    const metrics = await runMetrics(engine, fixtureUrl, { uploadFixtureUrl })
    durations.measureMs = Number((performance.now() - tMeasure).toFixed(1))
    durations.totalMs = Number((performance.now() - tBoot).toFixed(1))
    /* real 模式额外记录环境（临时起 Chromium 读版本号，不计入任何指标）；node 模式同样写基础环境。 */
    const tEnv = performance.now()
    const env = await collectEnv(MODE === 'real' ? playwright : null)
    durations.envProbeMs = Number((performance.now() - tEnv).toFixed(1))
    const st = engine.status()
    const retries = Object.values(metrics).reduce((a, v) => a + (v && Number(v.retries) ? v.retries : 0), 0)
    const failures = Object.values(metrics).reduce((a, v) => a + (v && Number(v.failures) ? v.failures : 0), 0)
    if (MODE === 'real') env.engine = { channel: st.channel, ua: st.ua, uaFull: st.uaFull, viewport: st.viewport || '1280x800(默认)' }
    const out = {
      meta: {
        mode: MODE, note: modeNote, generatedAt: new Date().toISOString(),
        node: process.version, engineVersion: pkg.version, n: N, warmup: WARMUP,
        fixture: { total: FIXTURE_TOTAL, interactive: FIXTURE_INTERACTIVE, url: fixtureUrl, uploadUrl: uploadFixtureUrl || null },
        env,
        durations,
        retries,
        failures,
        measurements: Object.keys(metrics),
      },
      metrics,
    }
    fs.mkdirSync(path.dirname(OUT), { recursive: true })
    fs.writeFileSync(OUT, JSON.stringify(out, null, 2))
    console.log(`[bench] mode=${MODE} → ${path.relative(ROOT, OUT)}`)
    console.log(`[bench] boot=${durations.bootMs}ms measure=${durations.measureMs}ms envProbe=${durations.envProbeMs}ms total=${durations.totalMs}ms retries=${retries} failures=${failures}`)
    if (env.chromiumVersion) console.log(`[bench] chromium=${env.chromiumVersion} playwright=${env.playwrightVersion} cpu=${env.cpu} node=${env.node}`)
    for (const [k, v] of Object.entries(metrics)) {
      if (v && v.p50 !== undefined) console.log(`  ${k.padEnd(20)} n=${String(v.n).padEnd(3)} p50=${v.p50}ms p95=${v.p95}ms max=${v.max}ms retries=${v.retries}`)
      else console.log(`  ${k.padEnd(20)} ${JSON.stringify(v)}`)
    }
  } finally {
    try { if (engine) await engine.close() } catch { /* ignore */ }
    try { if (server) server.close() } catch { /* ignore */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

main().catch((e) => {
  console.error(`[bench] FAILED mode=${MODE}: ${e && e.message ? e.message : e}`)
  if (MODE === 'real' && /EPERM|spawn| Mojo|executable/i.test(String(e && e.message))) {
    console.error('[bench] 真实 Chromium 无法在当前环境拉起（受限沙箱）。请在可 spawn 浏览器的环境跑 --mode=real，或用 --mode=node 测 node 侧热路径。')
  }
  process.exit(1)
})