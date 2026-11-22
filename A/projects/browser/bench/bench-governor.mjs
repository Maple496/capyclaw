/**
 * 礼貌调度器实测：本地限流站（每秒超过 LIMIT 个请求就回 429 并记一次违规）。
 * 对比「开调度器」与「关调度器」连发导航的违规数；再演示挑战页触发指数退避。
 * 跑法：node bench/bench-governor.mjs
 */
import http from 'node:http'
import { createBrowserEngine } from '../src/mcp/engine.mjs'
import fs from 'node:fs'
import path from 'node:path'

const PORT = 8903
const LIMIT = 3               /* 每秒最多 3 个请求，超了=「攻击形状」 */
const N = 12                  /* 连发导航次数 */

const hits = []               /* 每个请求的时间戳 */
let violations = 0
let served429 = 0

const PAGE = '<html><head><title>t</title></head><body><h1>ok</h1><a href="/page">a</a><a href="/page">b</a><button id="go">go</button></body></html>'
const CHALLENGE = '<html><head><title>t</title></head><body><h1>verify</h1><div id="nc_1_wrapper"><span id="nc_1_n1z">slide</span></div></body></html>'

const server = http.createServer((req, res) => {
  const now = Date.now()
  hits.push(now)
  while (hits.length && now - hits[0] > 1000) hits.shift()
  const url = req.url.split('?')[0]
  if (url === '/reset') { hits.length = 0; violations = 0; served429 = 0; res.end('ok'); return }
  if (hits.length > LIMIT) {
    violations++
    served429++
    res.writeHead(429, { 'content-type': 'text/html' })
    res.end('<html><body><h1>slow down</h1></body></html>')
    return
  }
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end(url === '/challenge' ? CHALLENGE : PAGE)
})

async function reset() { await fetch(`http://127.0.0.1:${PORT}/reset`) }

function tmpHost(tag) {
  const dir = path.join(import.meta.dirname, 'tmp', `gov-${tag}-${Date.now()}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

async function run(tag, over) {
  const engine = await createBrowserEngine({
    hostDir: tmpHost(tag),
    config: { headless: true, stealth: false, humanize: false, restoreTabs: false, reapOrphans: false, ...over },
  })
  await reset()
  const t0 = Date.now()
  for (let i = 0; i < N; i++) await engine.navigate({ url: `http://127.0.0.1:${PORT}/page?i=${i}` })
  const ms = Date.now() - t0
  const st = engine.status()
  await engine.close()
  return { tag, ms, violations, served429, governor: st.governor }
}

await new Promise((r) => server.listen(PORT, '127.0.0.1', r))
console.log(`限流站就绪：每秒 >${LIMIT} 请求即 429；连发 ${N} 次导航\n`)

/* 1) 关调度器：机器连发，必然撞限流 */
const off = await run('off', { polite: false })
console.log(`[polite=false] ${off.ms}ms  违规(429)=${off.violations}  ← 攻击形状`)

/* 2) 开调度器（默认 900ms 间隔）：节奏像人，0 违规 */
const on = await run('on', {})
console.log(`[polite=true ] ${on.ms}ms  违规(429)=${on.violations}  导航等待=${on.governor.navWaits}次/${on.governor.navWaitMs}ms`)

/* 3) 挑战页 → 指数退避：连撞 3 次滑块页后，下一次导航被推迟 */
const engine = await createBrowserEngine({
  hostDir: tmpHost('backoff'),
  config: { headless: true, stealth: false, humanize: false, restoreTabs: false, reapOrphans: false },
})
await reset()
for (let i = 0; i < 3; i++) await engine.navigate({ url: `http://127.0.0.1:${PORT}/challenge?i=${i}` })
const stMid = engine.status().governor
const midKey = Object.keys(stMid.hosts)[0]
const t0 = Date.now()
await engine.navigate({ url: `http://127.0.0.1:${PORT}/page?after=1` })
const waited = Date.now() - t0
const stEnd = engine.status().governor
await engine.close()
console.log(`[退避演示] 3 次挑战页后 level=${stMid.hosts[midKey]?.level} backoffs=${stMid.backoffs}`)
console.log(`           下一次导航实际等了 ${waited}ms（应≈第 3 级退避 16000ms 与间隔取大者）`)
console.log(`           stats: ${JSON.stringify(stEnd.hosts)}`)

server.close()
const ok = off.violations > 0 && on.violations === 0 && waited >= 4000
console.log(ok ? '\nPASS：调度器把攻击形状压成礼貌节奏，且风险信号触发退避。' : '\nFAIL：见上数字。')
process.exit(ok ? 0 : 1)
