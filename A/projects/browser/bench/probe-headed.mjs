/**
 * 探针：同一台机器上，headed（真窗口，移到屏幕外）与 headless 在淘宝搜索页的差别。
 * 目的：判断「punish 框」是无头特征触发的，还是 IP/账号维度的风控。
 *
 * 跑法：node bench/probe-headed.mjs [--url=...] [--wait=8000]
 */
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'

const args = new Map(process.argv.slice(2).map((a) => {
  const [k, v = 'true'] = a.replace(/^--/, '').split('=')
  return [k, v]
}))
const url = args.get('url') || 'https://s.taobao.com/search?q=%E9%94%AE%E7%9B%98'
const waitMs = Number(args.get('wait') || 8000)
const outDir = path.join(process.cwd(), 'bench', 'out')
fs.mkdirSync(outDir, { recursive: true })

const DIAG = `(() => {
  const vis = (el) => !!(el && (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0));
  const frames = Array.from(document.querySelectorAll('iframe')).map((f) => ({ src: String(f.src || '').slice(0, 100), visible: vis(f) }));
  const punish = frames.filter((f) => /punish|x5sec/.test(f.src));
  const cards = document.querySelectorAll('[class*="Card"], [class*="item"], [data-nid]').length;
  return {
    ua: navigator.userAgent,
    webdriver: navigator.webdriver,
    title: document.title,
    readyState: document.readyState,
    elems: document.querySelectorAll('a,button,input,select,textarea,h1,h2,h3,h4,h5,h6,img').length,
    cards,
    punish: punish.length,
    punishVisible: punish.filter((f) => f.visible).length,
    bodyText: (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').slice(0, 200),
  };
})()`

async function run(mode) {
  const profile = path.join(outDir, `tmp-headed-${mode}-${Date.now()}`)
  const ctx = await chromium.launchPersistentContext(profile, {
    viewport: { width: 1366, height: 860 },
    channel: 'chromium',
    ...(mode === 'headed'
      ? { headless: false, args: ['--window-position=-2400,0', '--window-size=1366,900', '--disable-blink-features=AutomationControlled', '--lang=zh-CN'] }
      : { headless: true, args: ['--disable-blink-features=AutomationControlled', '--lang=zh-CN'] }),
  })
  const page = ctx.pages()[0] || (await ctx.newPage())
  const out = { mode, steps: [] }
  try {
    const t0 = Date.now()
    await page.goto(url, { timeout: 45000, waitUntil: 'domcontentloaded' }).catch((e) => { out.navError = String(e.message).split('\n')[0] })
    out.navMs = Date.now() - t0
    await page.waitForTimeout(waitMs)
    out.diag = await page.evaluate(DIAG)
    out.ms = Date.now() - t0
  } catch (e) {
    out.error = String(e.message).split('\n')[0]
  } finally {
    await ctx.close().catch(() => {})
  }
  return out
}

for (const mode of ['headless', 'headed']) {
  const r = await run(mode)
  const d = r.diag || {}
  console.log(`\n[${mode}] nav=${r.navMs}ms total=${r.ms}ms`)
  console.log(`  title="${String(d.title || '').slice(0, 30)}" elems=${d.elems} cards=${d.cards} punish=${d.punishVisible}/${d.punish} webdriver=${d.webdriver} ua=${/HeadlessChrome/.test(String(d.ua)) ? 'HeadlessChrome' : 'Chrome'}`)
  console.log(`  正文: ${String(d.bodyText || '').slice(0, 140)}`)
  if (r.error) console.log(`  错误: ${r.error}`)
}
