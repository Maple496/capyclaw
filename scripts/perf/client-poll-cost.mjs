#!/usr/bin/env node
/**
 * 客户端轮询探针的成本基准：`mainShowingOtherPage()` 的单次耗时。
 *
 * 为什么单独量这一条
 * ----------------
 * 它是 capyclaw 客户端在**空闲时**唯一按固定节奏跑的逻辑：window-kit 的可见性驱动器
 * 默认 200ms 一拍，每拍的 probe 里都会调它。它也是客户端唯一会遍历 DOM 的地方。
 *
 * 源码从 `layers/l4-shell/capyclaw-portal-hud/client/client.js` 里**运行时截取**，
 * 所以改完实现再跑一次，量到的就是新实现——基准不会和代码漂移。
 *
 * 两种真实形态
 * -----------
 * 1. `other-page`：主区正被别页占用（插件市场 / ddr0 之类），整棵子树里**没有**会话内容标记。
 *    这时 `subtreeShowsPage` 的「子树里有没有会话内容」这一步必然扫穿整棵子树才发现找不到，
 *    每拍成本按节点数线性增长——这是最坏的形态。
 * 2. `conversation`：主区是会话本身，挂了 `data-conversation-content`。
 *    这一步很快命中并提前返回，成本与节点数基本无关。
 *
 * 除了耗时，还会对 `Element.prototype.querySelector` / `getBoundingClientRect` 打计数器，
 * 报出每拍真实的调用次数——耗时会被机器性能掩盖，调用次数不会。
 *
 * 用法:
 *   node scripts/perf/client-poll-cost.mjs [--sizes 500,2000,8000] [--reps 40] [--json out.json]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SRC_REL = 'layers/l4-shell/capyclaw-portal-hud/client/client.js'

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const sizes = String(arg('sizes', '500,2000,8000'))
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n > 0)
const reps = Math.max(3, Number(arg('reps', '12')) || 12)
const inner = Math.max(1, Number(arg('inner', '200')) || 200)
const jsonOut = arg('json', '')
/** 驱动器默认节拍；换算成「每秒花掉多少主线程毫秒」时用。 */
const POLL_MS = 200

/* ---- 从源码截取探针（不复制一份副本，避免与代码漂移） ---- */
const source = fs.readFileSync(path.join(ROOT, SRC_REL), 'utf8')
const start = source.indexOf('var OTHER_PAGE_MIN_WIDTH')
const end = source.indexOf('function EmbeddedPanel(')
if (start < 0 || end <= start) {
  console.error('[poll-cost] 定位不到探针源码切片（OTHER_PAGE_MIN_WIDTH → EmbeddedPanel），源码结构可能已变；请同步本脚本。')
  process.exit(2)
}
const slice = source.slice(start, end)
if (!/function mainShowingOtherPage/.test(slice) || !/function subtreeShowsPage/.test(slice)) {
  console.error('[poll-cost] 切片里没有 mainShowingOtherPage/subtreeShowsPage，源码结构可能已变；请同步本脚本。')
  process.exit(2)
}

const browser = await chromium.launch({ headless: true })
const page = await browser.newPage()

const table = await page.evaluate(
  ({ slice, sizes, reps, inner, pollMs }) => {
    const factory = new Function('WINDOW_KIT', `${slice}\nreturn mainShowingOtherPage`)

    /* 别页占用：整棵子树没有会话内容标记。 */
    function buildOtherPage(n) {
      const panel = document.createElement('div')
      panel.id = 'panel'
      panel.style.cssText = 'position:relative;width:1200px;height:800px'
      const shell = document.createElement('div')
      shell.style.display = 'contents' // dsh 主区容器有中间层，且是 contents 不产生盒子
      panel.appendChild(shell)
      const pageEl = document.createElement('div')
      pageEl.style.cssText = 'position:absolute;inset:0;width:1200px;height:800px'
      shell.appendChild(pageEl)
      const list = document.createElement('div')
      list.style.cssText = 'display:block'
      pageEl.appendChild(list)
      for (let i = 0; i < n; i += 1) {
        const item = document.createElement('div')
        item.className = 'item'
        const a = document.createElement('span')
        const b = document.createElement('span')
        item.appendChild(a)
        item.appendChild(b)
        list.appendChild(item)
      }
      return panel
    }

    /* 会话占用：挂 data-conversation-content，探针应在此提前返回。 */
    function buildConversation(n) {
      const panel = document.createElement('div')
      panel.id = 'panel'
      panel.style.cssText = 'position:relative;width:1200px;height:800px'
      const shell = document.createElement('div')
      shell.style.display = 'contents'
      panel.appendChild(shell)
      const conv = document.createElement('div')
      conv.style.cssText = 'position:absolute;inset:0;width:1200px;height:800px'
      shell.appendChild(conv)
      const content = document.createElement('div')
      content.setAttribute('data-conversation-content', '')
      conv.appendChild(content)
      for (let i = 0; i < n; i += 1) {
        const item = document.createElement('div')
        item.className = 'item'
        item.appendChild(document.createElement('span'))
        item.appendChild(document.createElement('span'))
        content.appendChild(item)
      }
      return panel
    }

    function measure(build, n, inner) {
      const panel = build(n)
      document.body.appendChild(panel)
      void panel.offsetHeight // 先强制一次布局，之后 rect 走缓存（与真宿主一致）

      const probe = factory({ mainPanel: () => panel })
      const nodes = panel.querySelectorAll('*').length

      /* 计数：打一拍，看它到底访问了多少次 DOM 查询接口。 */
      let qsCalls = 0
      let rectCalls = 0
      const origQs = Element.prototype.querySelector
      const origRect = Element.prototype.getBoundingClientRect
      Element.prototype.querySelector = function countedQuerySelector(...args) {
        qsCalls += 1
        return origQs.apply(this, args)
      }
      Element.prototype.getBoundingClientRect = function countedRect(...args) {
        rectCalls += 1
        return origRect.apply(this, args)
      }
      let verdict
      try {
        verdict = probe()
      } finally {
        Element.prototype.querySelector = origQs
        Element.prototype.getBoundingClientRect = origRect
      }

      /* 计时：每拍单独计会被 performance.now() 的 ~100µs 粒度抹成 0，
         所以每个样本内跑 inner 次再摊平。 */
      const samples = []
      for (let r = 0; r < reps; r += 1) {
        const t0 = performance.now()
        for (let i = 0; i < inner; i += 1) probe()
        samples.push((performance.now() - t0) / inner)
      }
      document.body.removeChild(panel)
      samples.sort((a, b) => a - b)
      const median = samples[samples.length >> 1]
      return {
        nodes,
        qsCalls,
        rectCalls,
        verdict,
        medianUs: median * 1000,
        minUs: samples[0] * 1000,
        perSecondMs: median * (1000 / pollMs),
      }
    }

    const out = []
    for (const n of sizes) {
      out.push({ shape: 'other-page', n, ...measure(buildOtherPage, n, inner) })
      out.push({ shape: 'conversation', n, ...measure(buildConversation, n, inner) })
    }
    return out
  },
  { slice, sizes, reps, inner, pollMs: POLL_MS },
)

await browser.close()

const pad = (s, n) => String(s).padEnd(n)
const num = (s, n, d = 2) => String(typeof s === 'number' ? s.toFixed(d) : s).padStart(n)
console.log('')
console.log(
  `${pad('shape', 14)} ${pad('build n', 8)} ${num('nodes', 7, 0)} ${num('querySelector', 14, 0)} ${num('getBoundingClientRect', 20, 0)} ${num('ms/tick', 9, 3)} ${num('ms/sec @5Hz', 12, 2)}`,
)
console.log('-'.repeat(94))
for (const r of table) {
  console.log(
    `${pad(r.shape, 14)} ${pad(r.n, 8)} ${num(r.nodes, 7, 0)} ${num(r.qsCalls, 14, 0)} ${num(r.rectCalls, 20, 0)} ${num(r.medianUs / 1000, 9, 3)} ${num(r.perSecondMs, 12, 2)}`,
  )
}
console.log('-'.repeat(94))
console.log(`每拍判定：${table.map((r) => `${r.shape}/${r.n}=${r.verdict}`).join('  ')}`)

if (jsonOut) {
  fs.writeFileSync(path.join(ROOT, jsonOut), JSON.stringify({ at: new Date().toISOString(), reps, inner, pollMs: POLL_MS, rows: table }, null, 2))
  console.log(`\n[json] ${jsonOut}`)
}