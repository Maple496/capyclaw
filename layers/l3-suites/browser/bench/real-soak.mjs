#!/usr/bin/env node
/**
 * 真实实战 soak：真实 Chromium + 本地受控站点，页内事件记录器采集「站点真正看到的东西」。
 *
 * 用法: node bench/real-soak.mjs [--profile=fast|normal] [--n=20] [--rounds=2] [--out=bench/soak-<profile>.json]
 * 说明: Playwright 要 spawn 浏览器进程，必须在可直接 spawn 的环境跑（沙箱 spawn EPERM 是环境边界）。
 *
 * 场景（全部本地确定性复现，不依赖公网）：
 *   static    静态按钮 ×N：坐标精度/时序/成功率基线
 *   thin      2px 薄目标 ×N：亚像素落点是否仍命中
 *   shift     点击过程中布局移位（懒加载广告位撑开）：按下前复验是否救回
 *   overlay   点击过程中弹出遮挡层：是否盲按 / 是否正确回落
 *   smooth    视口外目标 + CSS 平滑滚动：滚动稳定循环是否等到收敛
 *   anim      持续动画的目标（正弦平移）：命中率与落点分布
 *   spa       250ms 后才渲染的按钮：observe 兜底
 *   churn     开/关标签 ×N + 截图 ×N：资源回收（tabs/截图保留）
 *   suspend   挂起/恢复 ×rounds：真实进程释放与标签恢复
 *
 * 记录器（addInitScript 注入，先于站点脚本）：
 *   window.__soak.events  捕获阶段记录 mousemove/mousedown/mouseup/click 的
 *                         timeStamp/clientX/clientY/isTrusted/targetId
 *   window.__soak.clicks  每个带 data-soak 的按钮记 onclick 命中（含当时 rect）
 * 分析在 Node 侧做：把每个 mousedown 与其前导 mousemove 序列配对，算
 *   落点是否在目标 rect 内 / 亚像素（预期 0：Blink 派发前取整，实测见 diag2-soak.mjs）/
 *   轨迹点数 / 时间戳唯一性 / 间隔分布 /
 *   末次移动→按下 dwell / 按下→松开 hold / onclick 是否命中。
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { createBrowserEngine } from '../src/mcp/engine.mjs'

const argv = new Map(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => {
  const [k, v] = a.replace(/^--/, '').split('=')
  return [k, v ?? 'true']
}))
const PROFILE = argv.get('profile') || 'fast'
const N = Math.max(3, Number(argv.get('n') || 20))
const ROUNDS = Math.max(1, Number(argv.get('rounds') || 2))
const OUT = argv.get('out') || path.join(import.meta.dirname, `soak-${PROFILE}.json`)
const round1 = (v) => Math.round(v * 10) / 10

/* ---------------- 页内记录器（先于一切站点脚本注入） ---------------- */
const RECORDER = `
(() => {
  const soak = { events: [], clicks: [], marks: [] };
  window.__soak = soak;
  const cap = (type) => (e) => {
    if (soak.events.length > 20000) return;
    soak.events.push({
      type, t: e.timeStamp, x: e.clientX, y: e.clientY,
      trusted: e.isTrusted,
      id: (e.target && e.target.id) || '',
    });
  };
  for (const type of ['mousemove', 'mousedown', 'mouseup', 'click']) {
    document.addEventListener(type, cap(type), true);
  }
  document.addEventListener('click', (e) => {
    const el = e.target && e.target.closest ? e.target.closest('[data-soak]') : null;
    if (!el) return;
    const r = el.getBoundingClientRect();
    soak.clicks.push({ id: el.id, t: e.timeStamp, x: e.clientX, y: e.clientY,
      rect: { x: r.x, y: r.y, w: r.width, h: r.height } });
  }, true);
})();
`

/* ---------------- 本地站点 ---------------- */
const shell = (title, body, extra = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>
  html { scroll-behavior: smooth; }
  body { font-family: sans-serif; margin: 16px; }
  button { display: inline-block; margin: 4px; }
  .ad { height: 0; overflow: hidden; transition: height .3s; background: #eee; }
  .ad.open { height: 140px; }
  #overlay { position: fixed; inset: 0; background: rgba(0,0,0,.35); display: none; z-index: 9; }
  #anim { position: relative; }
</style>${extra}</head><body>${body}</body></html>`

const STATIC = shell('Static', '<h1>Static</h1>' +
  Array.from({ length: 12 }, (_, i) => `<button id="s${i}" data-soak="1" style="width:110px;height:34px">btn ${i}</button>`).join(''))

const THIN = shell('Thin', '<h1>Thin</h1>' +
  Array.from({ length: 12 }, (_, i) => `<button id="t${i}" data-soak="1" style="width:120px;height:2px;padding:0;border:0;background:#36c;display:block;margin:14px 0"></button>`).join(''))

/* 移位：mousedown 前 60ms 广告位撑开，把按钮往下推 140px（模拟懒加载）。
   用 mousemove 触发计时：轨迹到达附近才开始撑，保证移位发生在「取点之后、按下之前」。 */
const SHIFT = shell('Shift', `<h1>Shift</h1><div class="ad" id="ad">AD</div>
<button id="shiftbtn" data-soak="1" style="width:140px;height:36px">shift me</button>
<script>
  let armed = true;
  document.addEventListener('mousemove', () => {
    if (!armed) return; armed = false;
    setTimeout(() => document.getElementById('ad').classList.add('open'), 60);
  }, true);
</script>`)

/* 遮挡：mousemove 后 50ms 弹全屏遮罩（带关闭按钮）。坐标点击应复验失败回落 locator.click，
   locator 的 actionability 会等遮罩消失——这里遮罩 400ms 后自动消失，模拟「toast 自行退场」。 */
const OVERLAY = shell('Overlay', `<h1>Overlay</h1>
<button id="ovbtn" data-soak="1" style="width:140px;height:36px">under overlay</button>
<div id="overlay"></div>
<script>
  let armed = true;
  document.addEventListener('mousemove', () => {
    if (!armed) return; armed = false;
    setTimeout(() => {
      const o = document.getElementById('overlay');
      o.style.display = 'block';
      setTimeout(() => { o.style.display = 'none'; }, 400);
    }, 50);
  }, true);
</script>`)

/* 平滑滚动：目标在视口外 1600px，html scroll-behavior:smooth。 */
const SMOOTH = shell('Smooth', '<h1>Smooth</h1>' + '<p style="height:1600px">spacer</p>' +
  '<button id="far" data-soak="1" style="width:150px;height:38px">far away</button><p style="height:600px">tail</p>')

/* 动画目标：正弦平移 ±60px，周期 1.2s。 */
const ANIM = shell('Anim', `<h1>Anim</h1>
<button id="anim" data-soak="1" style="width:130px;height:36px">moving</button>
<script>
  const el = document.getElementById('anim');
  const tick = (t) => { el.style.left = Math.round(Math.sin(t / 190) * 60) + 'px'; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
</script>`)

const SPA = shell('SPA', '<h1>SPA</h1><div id="root"></div><script>setTimeout(() => { document.getElementById("root").innerHTML = \'<button id="late" data-soak="1" style="width:130px;height:36px">late btn</button>\'; }, 250)</script>')

const ROUTES = { '/static': STATIC, '/thin': THIN, '/shift': SHIFT, '/overlay': OVERLAY, '/smooth': SMOOTH, '/anim': ANIM, '/spa': SPA }
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(ROUTES[p] || STATIC)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

/* ---------------- 引擎 ---------------- */
const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), `browser-soak-${PROFILE}-`))
const engine = await createBrowserEngine({
  hostDir,
  config: {
    headless: true, humanize: true, humanizeProfile: PROFILE,
    allowEvaluate: true, /* 实战记录器需要 evaluate 逃生口（生产默认关闭） */
    minClickHoldMs: PROFILE === 'fast' ? 0 : 0,
    restoreTabs: true, reapOrphans: true, loginVault: false,
    navigationTimeoutMs: 20000, actionTimeoutMs: 10000,
    maxScreenshotFiles: 8,
  },
})
/* 记录器在每次导航后注入（gotoFresh）：navigate 完成时页面脚本已跑过一轮，
   但所有点击都发生在注入之后，事件采集不受影响。 */
async function gotoFresh(route) {
  await engine.navigate({ url: base + route })
  await engine.evaluate({ script: RECORDER })
  /* evaluate 逃生口返回 {result}；记录器挂好后清一次计数 */
}

/* ---------------- 采集与分析 ---------------- */
async function pullSoak() {
  const out = await engine.evaluate({ script: 'JSON.stringify(window.__soak || {events:[],clicks:[]})' })
  try { return JSON.parse(out.result) } catch { return { events: [], clicks: [] } }
}
async function resetSoak() {
  await engine.evaluate({ script: 'window.__soak && (window.__soak.events.length = 0, window.__soak.clicks.length = 0)' })
}

/** 把事件流按 mousedown 切成一次次点击尝试，算出站点视角的各项指标。 */
function analyzeClicks(soak, targetId) {
  const ev = soak.events
  const attempts = []
  let moves = []
  /* onclick 在松开那一刻才触发：normal 档真实按住 80–120ms，不能用固定小窗口配对
     （会把真实命中误判成脱靶）。按顺序消费：每个 mousedown 配下一个未用的、
     时间不早于按下时刻的 click 记录。 */
  const pending = soak.clicks.filter((c) => !targetId || c.id === targetId).map((c) => ({ ...c, used: false }))
  for (const e of ev) {
    if (e.type === 'mousemove') { moves.push(e); continue }
    if (e.type === 'mousedown') {
      const hit = pending.find((c) => !c.used && c.t >= e.t - 1)
      if (hit) hit.used = true
      const rel = ev.find((r) => r.type === 'mouseup' && r.t >= e.t && r.t - e.t < 2000)
      const ts = moves.map((m) => m.t)
      const gaps = ts.slice(1).map((t, i) => t - ts[i])
      const lastMove = moves.at(-1)
      attempts.push({
        x: e.x, y: e.y, trusted: e.trusted,
        subpixel: !Number.isInteger(e.x) || !Number.isInteger(e.y),
        inRect: hit ? (e.x >= hit.rect.x && e.x <= hit.rect.x + hit.rect.w && e.y >= hit.rect.y && e.y <= hit.rect.y + hit.rect.h) : null,
        onclickHit: !!hit,
        moveCount: moves.length,
        uniqueTs: new Set(ts).size,
        gapMin: gaps.length ? round1(Math.min(...gaps)) : null,
        gapMed: gaps.length ? round1(gaps.sort((a, b) => a - b)[Math.floor(gaps.length / 2)]) : null,
        gapMax: gaps.length ? round1(Math.max(...gaps)) : null,
        dwellMs: lastMove ? round1(e.t - lastMove.t) : null,
        holdMs: rel ? round1(rel.t - e.t) : null,
      })
      moves = []
    }
    if (e.type === 'click') { /* onclick 命中已在 clicks 里 */ }
  }
  return attempts
}

const results = { profile: PROFILE, n: N, rounds: ROUNDS, at: new Date().toISOString(), node: process.version, scenarios: {}, problems: [] }
const note = (s) => { results.problems.push(s); console.log(`  !! ${s}`) }

async function scenario(name, fn) {
  const t0 = performance.now()
  try { await fn() } catch (e) { note(`${name} 场景异常：${e && e.message || e}`) }
  results.scenarios[name] = { ...(results.scenarios[name] || {}), wallMs: round1(performance.now() - t0) }
  console.log(`[${name}] ${round1(performance.now() - t0)} ms`)
}

function reportAttempts(name, attempts, expectHit = true) {
  const n = attempts.length
  if (!n) { note(`${name}: 没有采到任何 mousedown（坐标点击全回落或失败）`); return }
  const hits = attempts.filter((a) => a.onclickHit).length
  const inRect = attempts.filter((a) => a.inRect === true).length
  const sub = attempts.filter((a) => a.subpixel).length
  const trusted = attempts.filter((a) => a.trusted).length
  const uniqRatio = attempts.reduce((s, a) => s + (a.moveCount ? a.uniqueTs / a.moveCount : 1), 0) / n
  const med = (key) => { const v = attempts.map((a) => a[key]).filter((x) => x != null).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : null }
  const row = {
    attempts: n, onclickHits: hits, inRect, subpixel: sub, trusted,
    uniqueTsRatio: round1(uniqRatio * 100) / 100,
    moveCountMed: med('moveCount'), gapMedMs: med('gapMed'), dwellMedMs: med('dwellMs'), holdMedMs: med('holdMs'),
  }
  results.scenarios[name] = { ...(results.scenarios[name] || {}), ...row, samples: attempts }
  console.log(`  ${name}: ${hits}/${n} 命中 | inRect ${inRect} | 亚像素 ${sub} | trusted ${trusted} | 时间戳唯一率 ${row.uniqueTsRatio} | moves~${row.moveCountMed} gap~${row.gapMedMs}ms dwell~${row.dwellMedMs}ms hold~${row.holdMedMs}ms`)
  if (expectHit && hits < n) note(`${name}: ${n - hits}/${n} 次点击未命中 onclick`)
  if (inRect < hits) note(`${name}: 有命中但落点不在按下瞬间的 rect 内（动画/移位窗口）`)
}

/* ---------------- 场景执行 ---------------- */
console.log(`\n== 真实实战 soak profile=${PROFILE} n=${N} ==`)

await scenario('static', async () => {
  await gotoFresh('/static')
  const attempts = []
  for (let i = 0; i < N; i += 1) {
    await resetSoak()
    await engine.click({ selector: `#s${i % 12}` })
    const soak = await pullSoak()
    attempts.push(...analyzeClicks(soak, `s${i % 12}`))
  }
  reportAttempts('static', attempts)
})

await scenario('thin', async () => {
  await gotoFresh('/thin')
  const attempts = []
  for (let i = 0; i < N; i += 1) {
    await resetSoak()
    await engine.click({ selector: `#t${i % 12}` })
    const soak = await pullSoak()
    attempts.push(...analyzeClicks(soak, `t${i % 12}`))
  }
  reportAttempts('thin', attempts)
})

await scenario('shift', async () => {
  const attempts = []
  let fallbacks = 0
  for (let i = 0; i < Math.min(N, 10); i += 1) {
    await gotoFresh('/shift')
    await engine.click({ selector: '#shiftbtn' })
    const soak = await pullSoak()
    const a = analyzeClicks(soak, 'shiftbtn')
    attempts.push(...a)
    /* 移位后广告位撑开：命中时 rect 已是新位置 */
  }
  reportAttempts('shift', attempts)
})

await scenario('overlay', async () => {
  const attempts = []
  for (let i = 0; i < Math.min(N, 8); i += 1) {
    await gotoFresh('/overlay')
    await engine.click({ selector: '#ovbtn' })
    const soak = await pullSoak()
    attempts.push(...analyzeClicks(soak, 'ovbtn'))
  }
  /* 遮罩 400ms 自动退场：locator 回落会等到可点，最终应命中；但盲按会打在遮罩上 */
  reportAttempts('overlay', attempts)
})

await scenario('smooth', async () => {
  const attempts = []
  for (let i = 0; i < Math.min(N, 10); i += 1) {
    await gotoFresh('/smooth')
    await engine.click({ selector: '#far' })
    const soak = await pullSoak()
    attempts.push(...analyzeClicks(soak, 'far'))
  }
  reportAttempts('smooth', attempts)
})

await scenario('anim', async () => {
  await gotoFresh('/anim')
  const attempts = []
  for (let i = 0; i < N; i += 1) {
    await resetSoak()
    await engine.click({ selector: '#anim' })
    const soak = await pullSoak()
    attempts.push(...analyzeClicks(soak, 'anim'))
  }
  /* 动画目标允许少量脱靶（真实世界就是这样），但应大多数命中 */
  const hits = attempts.filter((a) => a.onclickHit).length
  results.scenarios.anim = { ...(results.scenarios.anim || {}), attempts: attempts.length, onclickHits: hits }
  console.log(`  anim: ${hits}/${attempts.length} 命中（移动目标，允许少量脱靶）`)
  if (hits < attempts.length * 0.6) note(`anim: 移动目标命中率过低 ${hits}/${attempts.length}`)
})

await scenario('spa', async () => {
  await gotoFresh('/spa')
  const snap = await engine.snapshot()
  const hasLate = /late btn/.test(snap.text)
  results.scenarios.spa = { ...(results.scenarios.spa || {}), lateRendered: hasLate }
  if (!hasLate) note('spa: 250ms 延迟渲染的按钮没被 observe 兜底拍到')
  await engine.click({ selector: '#late' })
  const soak = await pullSoak()
  reportAttempts('spa', analyzeClicks(soak, 'late'))
})

await scenario('churn', async () => {
  await gotoFresh('/static')
  for (let i = 0; i < 10; i += 1) {
    const t = await engine.tabsAction({ action: 'new', url: base + '/static' })
    await engine.tabsAction({ action: 'close', tab: t.tab })
  }
  for (let i = 0; i < 12; i += 1) await engine.screenshot({})
  const shots = fs.readdirSync(path.join(hostDir, 'screenshots')).filter((f) => /^shot-.*\.png$/i.test(f))
  const st = engine.status()
  results.scenarios.churn = { ...(results.scenarios.churn || {}), tabsLeft: st.tabs.length, screenshots: shots.length }
  console.log(`  churn: tabs=${st.tabs.length} screenshots=${shots.length}（上限 8）`)
  if (shots.length > 8) note(`churn: 截图保留策略失效 ${shots.length}>8`)
  if (st.tabs.length !== 1) note(`churn: 标签开关后残留 ${st.tabs.length} 个标签`)
})

await scenario('suspend', async () => {
  await gotoFresh('/static')
  const cycles = []
  for (let i = 0; i < ROUNDS; i += 1) {
    const t0 = performance.now()
    const s = await engine.suspend()
    const t1 = performance.now()
    const r = await engine.resume()
    const t2 = performance.now()
    /* 恢复出来的是新 document：记录器随旧页面没了，必须重新注入再点，
       否则采不到事件会被误判成「点击未命中」（第一轮 soak 的假警报）。 */
    await engine.evaluate({ script: RECORDER })
    const st = engine.status()
    cycles.push({ suspendMs: round1(t1 - t0), resumeMs: round1(t2 - t1), tabs: st.tabs.length, running: st.running, suspended: s.suspended })
    /* 恢复后立刻点一次：验证恢复出来的页面真的可交互 */
    await engine.click({ selector: '#s0' })
    const soak = await pullSoak()
    const a = analyzeClicks(soak, 's0')
    if (!a.length || !a[0].onclickHit) note(`suspend 第${i + 1}轮：恢复后点击未命中`)
  }
  results.scenarios.suspend = { ...(results.scenarios.suspend || {}), cycles }
  console.log(`  suspend: ${cycles.map((c) => `${c.suspendMs}/${c.resumeMs}ms tabs=${c.tabs}`).join(' | ')}`)
})

/* ---------------- 收尾 ---------------- */
const status = engine.status()
results.counters = status.counters
results.finalTabs = status.tabs.length
await engine.close()
server.close()
fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, JSON.stringify(results, null, 2))
console.log(`\n问题清单（${results.problems.length}）：`)
for (const p of results.problems) console.log(`  - ${p}`)
console.log(`结果已写入 ${OUT}`)
fs.rmSync(hostDir, { recursive: true, force: true })
