/**
 * 探针：对比几种浏览器启动方式在淘宝上的可见指纹差异。
 *
 * 为什么需要：Playwright 的 headless 默认跑 chromium_headless_shell（UA 里带 HeadlessChrome），
 * 而 `channel: 'chromium'` 走的是完整 Chromium 的新无头模式。淘宝的 baxia/x5sec 会把
 * shell 与 CDP 的 Runtime.enable 一起当特征，所以先测哪一种「不挨罚」。
 *
 * 跑法：node bench/probe-stealth-modes.mjs [--url=https://www.taobao.com/] [--search]
 */
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'

const args = new Map(process.argv.slice(2).map((a) => {
  const [k, v = 'true'] = a.replace(/^--/, '').split('=')
  return [k, v]
}))
const url = args.get('url') || 'https://www.taobao.com/'
const doSearch = args.get('search') !== 'false'
const outDir = path.join(process.cwd(), 'bench', 'out')
fs.mkdirSync(outDir, { recursive: true })

const MODES = [
  { label: 'headless-shell（Playwright 默认）', options: { headless: true } },
  {
    label: 'channel:chromium 新无头',
    options: {
      headless: true,
      channel: 'chromium',
      args: ['--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check'],
    },
  },
  {
    label: 'channel:chromium 新无头 + ignoreDefaultArgs 去自动化',
    options: {
      headless: true,
      channel: 'chromium',
      ignoreDefaultArgs: ['--enable-automation'],
      args: ['--disable-blink-features=AutomationControlled', '--lang=zh-CN', '--no-first-run', '--no-default-browser-check'],
    },
  },
]

const DIAG = `(() => {
  const vis = (el) => !!(el && (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0));
  const frames = Array.from(document.querySelectorAll('iframe')).map((f) => ({ src: String(f.src || '').slice(0, 120), visible: vis(f) }));
  const punish = frames.filter((f) => /punish|x5sec/.test(f.src));
  return {
    ua: navigator.userAgent,
    webdriver: navigator.webdriver,
    chromeObj: typeof window.chrome,
    plugins: navigator.plugins.length,
    outer: [window.outerWidth, window.outerHeight],
    inner: [window.innerWidth, window.innerHeight],
    punish: punish.length,
    punishVisible: punish.filter((f) => f.visible).length,
    frames: frames.length,
    title: document.title,
    elems: document.querySelectorAll('a,button,input,select,textarea,h1,h2,h3,h4,h5,h6,img').length,
  };
})()`

async function probe(mode) {
  const profile = path.join(outDir, `tmp-stealth-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`)
  const ctx = await chromium.launchPersistentContext(profile, {
    viewport: { width: 1280, height: 800 },
    ...mode.options,
  })
  const page = ctx.pages()[0] || (await ctx.newPage())
  const out = { label: mode.label, steps: [] }
  try {
    const t0 = Date.now()
    await page.goto(url, { timeout: 45000, waitUntil: 'domcontentloaded' }).catch((e) => { out.navError = String(e.message).split('\n')[0] })
    out.navMs = Date.now() - t0
    await page.waitForTimeout(2500)
    out.home = await page.evaluate(DIAG)
    if (doSearch) {
      const t1 = Date.now()
      await page.fill('#q', '机械键盘').catch(() => {})
      await page.keyboard.press('Enter').catch(() => {})
      await page.waitForTimeout(4000)
      out.searchUrl = page.url()
      out.searchMs = Date.now() - t1
      out.search = await page.evaluate(DIAG)
      out.searchSnippet = (await page.evaluate(() => document.body ? document.body.innerText.slice(0, 160) : '')).replace(/\s+/g, ' ')
    }
  } catch (e) {
    out.error = String(e.message).split('\n')[0]
  } finally {
    await ctx.close().catch(() => {})
  }
  return out
}

const results = []
for (const mode of MODES) {
  const r = await probe(mode)
  results.push(r)
  const sum = (o) => o ? `ua=${/HeadlessChrome/.test(o.ua) ? 'HeadlessChrome' : 'Chrome'} elems=${o.elems} punish=${o.punishVisible}/${o.punish} title="${o.title.slice(0, 20)}"` : 'n/a'
  console.log(`\n[${r.label}] nav=${r.navMs}ms`)
  console.log(`  首页: ${sum(r.home)}`)
  if (r.search) console.log(`  搜索: ${sum(r.search)} url=${String(r.searchUrl).slice(0, 60)}`)
  if (r.searchSnippet) console.log(`  正文: ${r.searchSnippet.slice(0, 120)}`)
  if (r.error) console.log(`  错误: ${r.error}`)
}

const file = path.join(outDir, `stealth-modes-${Date.now()}.json`)
fs.writeFileSync(file, JSON.stringify(results, null, 2))
console.log(`\n报告: ${file}`)
