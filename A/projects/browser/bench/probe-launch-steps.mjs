/**
 * 分段计时：直接 launchPersistentContext → addInitScript → newPage → CDP Browser.getVersion → addCookies。
 * 用来定位「引擎启动变慢/挂住」到底卡在哪一步。
 */
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

const which = process.argv[2] || 'channel:chromium'
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-launch-'))
const { chromium } = await import('playwright')

const t0 = Date.now()
const mark = (label) => console.log(`${label}: ${Date.now() - t0}ms`)
const opts = {
  headless: true,
  viewport: { width: 1280, height: 800 },
  ignoreDefaultArgs: ['--enable-automation'],
  args: ['--disable-blink-features=AutomationControlled'],
}
if (which === 'channel:chromium') opts.channel = 'chromium'
if (which === 'headless-shell') delete opts.channel

const ctx = await chromium.launchPersistentContext(path.join(dir, 'profile'), opts)
mark('launch')

const page = ctx.pages()[0] || (await ctx.newPage())
mark('page')

const session = await ctx.newCDPSession(page)
mark('cdp')
const info = await session.send('Browser.getVersion')
mark(`getVersion ${String(info && info.userAgent).slice(0, 60)}`)
await session.detach()
mark('detach')

await ctx.addCookies([{ name: 'probe', value: '1', domain: '.taobao.com', path: '/', expires: -1 }])
mark('addCookies')

await ctx.close()
mark('close')
fs.rmSync(dir, { recursive: true, force: true })
