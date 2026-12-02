/**
 * 探针：淘宝搜索页的 MTOP 接口到底回了什么。
 * 为什么：页面上「加载中...」既可能是请求被拦，也可能是请求根本没发出去。
 * 抓 h5api 的响应状态与前 200 字符，一眼看清是 punish 页还是正常 JSON。
 *
 * 跑法：node bench/probe-mtop.mjs [--url=...] [--wait=12000]
 */
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'

const args = new Map(process.argv.slice(2).map((a) => {
  const [k, v = 'true'] = a.replace(/^--/, '').split('=')
  return [k, v]
}))
const url = args.get('url') || 'https://s.taobao.com/search?q=%E9%94%AE%E7%9B%98'
const waitMs = Number(args.get('wait') || 12000)
const outDir = path.join(process.cwd(), 'bench', 'out')
fs.mkdirSync(outDir, { recursive: true })
const profile = path.join(outDir, `tmp-mtop-${Date.now()}`)

const ctx = await chromium.launchPersistentContext(profile, {
  viewport: { width: 1366, height: 860 },
  channel: args.get('channel') || 'chromium',
  headless: args.get('headed') !== 'true',
  args: ['--disable-blink-features=AutomationControlled', '--lang=zh-CN'],
})
const page = ctx.pages()[0] || (await ctx.newPage())
const hits = []
page.on('response', async (res) => {
  const u = res.url()
  if (!/h5api|mtop|search/i.test(u)) return
  const entry = { url: u.slice(0, 110), status: res.status(), kind: '' }
  try {
    const body = await res.text()
    entry.len = body.length
    entry.head = body.replace(/\s+/g, ' ').slice(0, 160)
    entry.kind = /punish|x5sec|滑动验证|nc_|baxia/i.test(body) ? 'PUNISH' : (/^\s*\{/.test(body) ? 'JSON' : 'HTML')
  } catch { entry.kind = 'unreadable' }
  hits.push(entry)
})

await page.goto(url, { timeout: 45000, waitUntil: 'domcontentloaded' }).catch((e) => console.log('nav error', String(e.message).split('\n')[0]))
await page.waitForTimeout(waitMs)
const diag = await page.evaluate(() => ({
  title: document.title,
  loading: /加载中/.test(document.body.innerText),
  cards: document.querySelectorAll('[data-nid], [class*="Card"]').length,
  cookieNames: document.cookie.split(';').map((c) => c.split('=')[0].trim()).filter(Boolean),
}))
const jar = (await ctx.cookies()).map((c) => `${c.domain}${c.name}=${String(c.value).slice(0, 12)}`).slice(0, 20)
await ctx.close().catch(() => {})

console.log(`title="${diag.title}" 仍在加载中=${diag.loading} 商品卡=${diag.cards}`)
console.log(`document.cookie: ${diag.cookieNames.join(', ') || '(空)'}`)
console.log(`cookie jar: ${jar.join(' | ') || '(空)'}`)
console.log(`捕获 ${hits.length} 条 h5api/search 响应：`)
for (const h of hits.slice(0, 12)) console.log(`  [${h.kind}] ${h.status} ${h.len || '-'}B ${h.url}\n      ${h.head || ''}`)
const file = path.join(outDir, `mtop-${Date.now()}.json`)
fs.writeFileSync(file, JSON.stringify(hits, null, 2))
console.log(`明细: ${file}`)
