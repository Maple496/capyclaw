#!/usr/bin/env node
/**
 * 客户端启动 + 插件功能验收探针（真实 dsh 实例 + 真实浏览器）。
 *
 * 用法:
 *   node scripts/e2e/client-boot-probe.mjs "http://127.0.0.1:<port>/?token=<token>"
 *
 * 断言分组：启动期（无 web boot 失败页 / 壳层渲染 / 插件客户端入口 / 浮标 / 控制台干净）、
 * 插件路由、会话浮窗真的钉住 dsh 自己的会话面板、PPT 工作台页面。任一断言失败时退出码为 1。
 *
 * 说明：`@capyclaw/surface-suite` 已经并进 `@capyclaw/portal-hud`（0.2.0）；0.3.0 又把
 * 会话副窗拆成 `@capyclaw/chat-dock`、几何底座拆成 `@capyclaw/window-kit`。所以这里断言的
 * 四个全局入口由两个包共同挂出：kit/surfaceUi/portalHud 来自 portal-hud，frame/nativeChat
 * 来自 chat-dock（window-kit 是两者共用的底座）。两包都装载时入口才齐全。
 * 这个探针以前还会去点「主区画布」的 promote / demote —— 那块中间态早就删了，
 * 表面目录接口 `/capyclaw/surface/api/*` 也随之不存在；现在只认本包自己的入口。
 */
import { chromium } from 'playwright'

const url = process.argv[2]
if (!url) {
  console.error('usage: node scripts/e2e/client-boot-probe.mjs <url-with-token>')
  process.exit(2)
}

const results = []
const record = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail })

const browser = await chromium.launch({ headless: true })

async function newPage() {
  const page = await browser.newPage()
  const errors = []
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') errors.push(`[${m.type()}] ${String(m.text()).split('\n')[0]}`)
  })
  page.on('pageerror', (e) => errors.push(`[pageerror] ${String(e && e.message).split('\n')[0]}`))
  return { page, errors }
}

/* 阶段 A：启动 */
const boot = await newPage()
try {
  await boot.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
} catch (error) {
  record('页面可加载', false, String(error && error.message))
}
await boot.page.waitForTimeout(9000)

const shell = await boot.page.evaluate(() => {
  const text = document.body.innerText || ''
  const hud = [...document.querySelectorAll('body *')].find((el) => {
    const s = getComputedStyle(el)
    if (s.position !== 'fixed') return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && r.right > window.innerWidth - 120 && r.bottom > window.innerHeight - 160
  })
  return {
    bootFailed: /Failed to load plugins|did not activate/.test(text),
    textHead: text.slice(0, 160),
    hasFrame: !!document.querySelector('[data-shell-overlay]'),
    kit: typeof window.__CAPYCLAW_WINDOW_KIT__,
    frame: typeof window.__CAPYCLAW_WINDOW_FRAME__,
    portalHud: typeof window.__CAPYCLAW_PORTAL_HUD__,
    surfaceUi: typeof window.__CAPYCLAW_SURFACE_UI__,
    nativeChat: typeof window.__CAPYCLAW_NATIVE_CHAT__,
    hudFound: !!hud,
    hudText: hud ? (hud.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 40) : '',
  }
})

record('没有 web boot 失败页', !shell.bootFailed, shell.textHead.replace(/\n/g, ' | '))
record('壳层已渲染', shell.hasFrame)
record(
  '窗口外壳 / 表面 UI / 会话浮窗三个入口都在',
  shell.kit === 'object' && shell.frame === 'function' && shell.surfaceUi === 'object' && shell.nativeChat === 'object',
  `kit=${shell.kit} frame=${shell.frame} ui=${shell.surfaceUi} native=${shell.nativeChat}`,
)
record('portal-hud 浮标（右下角固定层）', shell.hudFound, shell.hudText)
record('启动期控制台干净', boot.errors.length === 0, boot.errors.slice(0, 5).join(' || '))

/* 阶段 B：插件路由 */
const routes = await boot.page.evaluate(async () => {
  const probe = async (path) => {
    try {
      const res = await fetch(path, { credentials: 'include' })
      const text = await res.text()
      return { path, status: res.status, len: text.length }
    } catch {
      return { path, status: 'ERR', len: 0 }
    }
  }
  return {
    portalHud: await probe('/__portal_hud__/state'),
    surfaceGone: await probe('/capyclaw/surface/api/list'),
    ppt: await probe('/capyclaw/ppt/'),
    chatbox: await probe('/capyclaw/chatbox/'),
  }
})
record('portal-hud 路由', routes.portalHud.status === 200, `status=${routes.portalHud.status}`)
record('表面目录旧接口已随包删除', routes.surfaceGone.status === 404, `status=${routes.surfaceGone.status}`)
record('ppt 工作台路由', routes.ppt.status === 200, `status=${routes.ppt.status} len=${routes.ppt.len}`)
record('chatbox 旧小窗路由已随包删除', routes.chatbox.status === 404, `status=${routes.chatbox.status}`)

/* 阶段 C：会话浮窗（把 dsh 自己的会话面板钉到副窗矩形上）*/
const pin = await boot.page.evaluate(async () => {
  const chat = window.__CAPYCLAW_NATIVE_CHAT__
  if (!chat) return { reason: 'no api' }
  const opened = chat.open({ x: 720, y: 96, w: 520, h: 380 })
  await new Promise((r) => setTimeout(r, 600))
  const pane = document.querySelector('[data-capyclaw-chat-window]')
  const style = pane ? getComputedStyle(pane) : null
  const rect = chat.rect()
  chat.close()
  await new Promise((r) => setTimeout(r, 600))
  return {
    opened,
    pinned: !!pane,
    position: style ? style.position : null,
    left: style ? style.left : null,
    width: style ? style.width : null,
    rect,
    openAfterClose: chat.isOpen(),
    pinAfterClose: !!document.querySelector('[data-capyclaw-chat-window]'),
  }
})
record('会话浮窗能开', pin.opened === true, JSON.stringify(pin.rect))
record('钉住的是真实会话面板（fixed + 写了几何）', pin.pinned && pin.position === 'fixed' && pin.left !== null, `position=${pin.position} left=${pin.left} width=${pin.width}`)
record('关掉之后面板回到流程里', pin.openAfterClose === false && pin.pinAfterClose === false)

/* 阶段 D：PPT 工作台自身页面 */
const ppt = await newPage()
let pptStatus = null
try {
  const res = await ppt.page.goto(new URL('/capyclaw/ppt/', url).href, { waitUntil: 'domcontentloaded', timeout: 45000 })
  pptStatus = res ? res.status() : null
  await ppt.page.waitForTimeout(4000)
} catch (error) {
  pptStatus = String(error && error.message)
}
const pptText = await ppt.page.evaluate(() => (document.body.innerText || '').slice(0, 120))
record('PPT 工作台页面可渲染', typeof pptStatus === 'number' && pptStatus < 400, `status=${pptStatus} text=${pptText.replace(/\n/g, ' | ')}`)

console.log(JSON.stringify({ results, bootConsole: boot.errors, pptConsole: ppt.errors.slice(0, 6), pin }, null, 2))
const failed = results.filter((r) => !r.ok)
console.log(`\n== ${results.length - failed.length}/${results.length} checks passed ==`)
if (failed.length) {
  console.log('FAILED: ' + failed.map((f) => f.name).join(', '))
  process.exitCode = 1
}
await browser.close()
