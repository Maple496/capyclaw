/* 淘宝搜索结果页专项：首页先暖一遍（拿 cookie / h5 token），再「直接 navigate」到结果页，
   对比 SPA 回车跳转与整页加载两条路径，看 punish 框是会话级还是请求级。
   跑法: node bench/taobao-search-direct.mjs [--profile=fast|normal|off] */
import fs from 'node:fs'
import path from 'node:path'
import { createBrowserEngine } from '../src/mcp/engine.mjs'

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}
const profile = arg('profile', 'fast')
const hostDir = path.join('bench', 'tmp', `tb-direct-${profile}`)
fs.rmSync(hostDir, { recursive: true, force: true })

const engine = await createBrowserEngine({
  hostDir,
  config: {
    headless: true,
    allowEvaluate: true,
    humanize: profile !== 'off',
    humanizeProfile: profile,
    stealth: true,
    restoreTabs: false,
    reapOrphans: false,
  },
})

const step = async (name, fn) => {
  const t0 = Date.now()
  try {
    const value = await fn()
    console.log(`[${Date.now() - t0}ms] ${name}`, value === undefined ? '' : JSON.stringify(value).slice(0, 400))
    return value
  } catch (error) {
    console.log(`[${Date.now() - t0}ms] ${name} FAILED`, String(error && error.message || error).slice(0, 300))
    return null
  }
}

const probe = () => `(() => {
  const vis = (el) => !!el && (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0)
  const frames = [...document.querySelectorAll('iframe')].map((f) => ({ src: (f.src || '').slice(0, 140), visible: vis(f) }))
  return {
    url: location.href, title: document.title, readyState: document.readyState,
    items: document.querySelectorAll('[class*="item"], [class*="Card"]').length,
    punish: frames.some((f) => /punish|x5sec/.test(f.src) && f.visible),
    frames,
    text: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 200),
  }
})()`

await step('navigate homepage', () => engine.navigate({ url: 'https://www.taobao.com/' }))
await step('dwell 2.5s', () => engine.wait({ ms: 2500 }))
await step('scroll down', () => engine.scroll({ amount: 600 }))
await step('dwell 800ms', () => engine.wait({ ms: 800 }))
await step('homepage probe', () => engine.evaluate({ expression: probe() }))

await step('navigate search page (full load)', () => engine.navigate({ url: 'https://s.taobao.com/search?q=%E6%9C%BA%E6%A2%B0%E9%94%AE%E7%9B%98' }))
await step('dwell 4s', () => engine.wait({ ms: 4000 }))
const after = await step('search probe', () => engine.evaluate({ expression: probe() }))
await step('screenshot', () => engine.screenshot({ file: path.join('bench', 'out', `tb-direct-${profile}.png`) }))

console.log('VERDICT', after && after.punish ? 'BLOCKED_PUNISH' : after && after.items > 5 ? 'RESULTS_VISIBLE' : 'UNKNOWN')
await engine.close()
