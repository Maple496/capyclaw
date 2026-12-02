#!/usr/bin/env node
/**
 * 客户端包体的启动成本基准：真实 Chromium 里解析 + 注册每个 `client/*.js`。
 *
 * 量的是什么
 * ----------
 * capyclaw 的客户端半是**手写的单文件包**，没有打包器也没有压缩步骤，宿主每次 web boot
 * 都要把它们逐个当 `<script>` 下载并解析。这里量的就是「浏览器为这一个文件付出多少主线程时间」
 * ——插入 `<script>` 到执行完毕之间的同步耗时。
 *
 * 装载协议是 `window.__ModuleLoader__.load({ id, factory })`：顶层的 factory **不会**在装载时
 * 执行（由宿主的模块系统在需要时调），所以这里量到的是「解析 + 顶层注册」，不含各模块的
 * 初始化逻辑。这个界定很重要——它说明的是启动期成本，不是运行期成本。
 *
 * 为什么不连真宿主
 * --------------
 * 连真宿主只能拿到「很多包加在一起」的总数，无法归因到具体包；而且每次测量都要起一个
 * 真 DSH 实例。这里只提供一个 `__ModuleLoader__` 空壳，就能把每个包单独钉在同一个尺子上，
 * 且结果与宿主版本无关，可长期复跑。
 *
 * 用法:
 *   node scripts/perf/client-boot-cost.mjs [--reps 7] [--json out.json]
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 已安装的客户端半（与 profile 的 bundles 对齐；退役包不在这里量）。
 * 第三列是该文件的装载契约：`module` 走 `__ModuleLoader__.load()` 恰好注册一条，
 * `inline` 是内核的嵌入片段（不走装载器，注册数为 0 属正常）。 */
const BUNDLES = [
  ['@capyclaw/window-kit', 'layers/l2-libraries/capyclaw-window-kit/client/client.js', 'module'],
  ['@capyclaw/foundation (embed)', 'layers/l0-foundation/capyclaw-foundation/client/embed.js', 'inline'],
  ['@capyclaw/portal-hud', 'layers/l4-shell/capyclaw-portal-hud/client/client.js', 'module'],
  ['@capyclaw/caption-map', 'layers/l4-shell/capyclaw-caption-map/client/client.js', 'module'],
  ['@capyclaw/chat-slot (entry)', 'layers/l4-shell/capyclaw-chat-slot/client/client.js', 'module'],
  ['@capyclaw/chat-slot (chat)', 'layers/l4-shell/capyclaw-chat-slot/client/chat.js', 'module'],
  ['@capyclaw/session-tabs', 'layers/l4-shell/capyclaw-session-tabs/client/client.js', 'module'],
  ['@capyclaw/session-keeper', 'layers/l4-shell/capyclaw-session-keeper/client/client.js', 'module'],
  ['@capyclaw/skin-clean', 'layers/l4-shell/capyclaw-skin-clean/client/client.js', 'module'],
]

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const reps = Math.max(1, Number(arg('reps', '7')) || 7)
const jsonOut = arg('json', '')

const median = (xs) => {
  const s = xs.slice().sort((a, b) => a - b)
  return s[s.length >> 1]
}
const p95 = (xs) => {
  const s = xs.slice().sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]
}

const context = await chromium.launch({ headless: true }).then((b) => b.newContext())
/* 空壳装载器：只要存在即可，factory 不被调用。 */
await context.addInitScript(() => {
  window.__ModuleLoader__ = {
    items: [],
    load(entry) {
      this.items.push(entry)
    },
  }
})

const rows = []
for (const [name, rel, contract] of BUNDLES) {
  const abs = path.join(ROOT, rel)
  const src = fs.readFileSync(abs, 'utf8')
  const bytes = Buffer.byteLength(src)
  const gzip = zlib.gzipSync(Buffer.from(src)).length
  const samples = []
  let failure = ''

  for (let r = 0; r < reps; r += 1) {
    /* 每次全新的文档：避免 V8 在同一页里复用编译缓存，把「首次解析」量成 0。 */
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(String(e && e.message).split('\n')[0]))
    await page.goto('about:blank')
    try {
      const r1 = await page.evaluate((code) => {
        const t0 = performance.now()
        const el = document.createElement('script')
        el.textContent = code
        document.head.appendChild(el)
        const t1 = performance.now()
        el.remove()
        return { ms: t1 - t0, registered: (window.__ModuleLoader__ && window.__ModuleLoader__.items.length) || 0 }
      }, src)
      if (errors.length) failure = errors[0]
      const want = contract === 'inline' ? 0 : 1
      if (r1.registered !== want) failure = failure || `装载器收到 ${r1.registered} 条注册（${contract} 契约期望 ${want} 条）`
      samples.push(r1.ms)
    } catch (error) {
      failure = failure || String(error && error.message)
    }
    await page.close()
  }

  rows.push({
    name,
    rel,
    bytes,
    gzip,
    parseMs: samples.length ? median(samples) : null,
    p95Ms: samples.length ? p95(samples) : null,
    failure,
  })
}
await context.browser().close()

rows.sort((a, b) => b.bytes - a.bytes)
const pad = (s, n) => String(s).padEnd(n)
console.log('')
console.log(`${pad('bundle', 30)} ${pad('bytes', 9)} ${pad('gzip', 8)} ${pad('parse ms', 10)} ${pad('p95 ms', 8)}`)
console.log('-'.repeat(70))
let totalBytes = 0
let totalGzip = 0
let totalParse = 0
for (const r of rows) {
  totalBytes += r.bytes
  totalGzip += r.gzip
  totalParse += r.parseMs || 0
  console.log(
    `${pad(r.name, 30)} ${pad(r.bytes, 9)} ${pad(r.gzip, 8)} ${pad(r.parseMs === null ? 'FAIL' : r.parseMs.toFixed(2), 10)} ${pad(r.p95Ms === null ? '-' : r.p95Ms.toFixed(2), 8)}${r.failure ? `  ← ${r.failure}` : ''}`,
  )
}
console.log('-'.repeat(70))
console.log(`${pad('合计', 30)} ${pad(totalBytes, 9)} ${pad(totalGzip, 8)} ${pad(totalParse.toFixed(2), 10)}`)

if (jsonOut) {
  fs.writeFileSync(path.join(ROOT, jsonOut), JSON.stringify({ at: new Date().toISOString(), reps, rows }, null, 2))
  console.log(`\n[json] ${jsonOut}`)
}