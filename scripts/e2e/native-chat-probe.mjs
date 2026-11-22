#!/usr/bin/env node
/**
 * 「原生会话搬进副窗」验收探针。这份 API（window.__CAPYCLAW_NATIVE_CHAT__）0.2.0 起由
 * @capyclaw/portal-hud 发（surface-suite 并进来，见 docs/reports/2026-11-15-surface-merge.md）；
 * 0.3.0 拆包后改由 @capyclaw/chat-dock 发，几何底座在 @capyclaw/window-kit。
 * 注意：单形态清理已删掉副窗的 ⠿ 把手与拖动/缩放，下面若仍断言「手柄出现 / 拖动落盘」属旧形态遗留。
 *
 * 用法:
 *   node scripts/e2e/native-chat-probe.mjs "http://127.0.0.1:<port>/?token=<token>"
 *
 * 断言：会话区可被钉成 fixed 浮窗、手柄出现、拖动后几何落盘、close 后还原、toggle 往返、控制台干净。
 */
import { chromium } from 'playwright'

const url = process.argv[2]
if (!url) {
  console.error('usage: node scripts/e2e/native-chat-probe.mjs <url-with-token>')
  process.exit(2)
}

const results = []
const record = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail })

const browser = await chromium.launch({ headless: true })
const page = await browser.newPage()
const errors = []
page.on('console', (m) => { if (m.type() === 'error') errors.push(String(m.text()).split('\n')[0]) })
page.on('pageerror', (e) => errors.push(`[pageerror] ${String(e && e.message).split('\n')[0]}`))

await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
await page.waitForTimeout(8000)

const before = await page.evaluate(() => {
  const body = document.querySelector('[data-conversation-content]')
  const root = body && (body.parentElement || body)
  return { hasRoot: !!root, api: typeof window.__CAPYCLAW_NATIVE_CHAT__ }
})
record('会话区锚点存在', before.hasRoot)
record('native API 已注册', before.api === 'object', before.api)

const opened = await page.evaluate(async () => {
  const api = window.__CAPYCLAW_NATIVE_CHAT__
  const body = document.querySelector('[data-conversation-content]')
  const root = body.parentElement || body
  const ok = api.open()
  await new Promise((r) => setTimeout(r, 800))
  const findHeader = () => document.querySelector('[data-capyclaw-chrome]')
  /* 手柄默认必须不可见：窗口里只有会话本身，不能多出一条自己的标题栏 */
  const chromeBefore = !!findHeader()
  const style = getComputedStyle(root)
  const rootRect = root.getBoundingClientRect()
  const shellEl = document.querySelector('[data-capyclaw-native-shell]')
  const shellRect = shellEl ? shellEl.getBoundingClientRect() : null
  /* 指针贴到窗口上沿才浮出手柄 */
  window.dispatchEvent(new PointerEvent('pointermove', {
    bubbles: true, clientX: rootRect.left + rootRect.width / 2, clientY: rootRect.top + 4, pointerId: 1, isPrimary: true,
  }))
  await new Promise((r) => setTimeout(r, 400))
  const headerEl = findHeader()
  const headerRect = headerEl ? headerEl.getBoundingClientRect() : null
  return {
    ok,
    isOpen: api.isOpen(),
    position: style.position,
    left: style.left,
    top: style.top,
    width: style.width,
    height: style.height,
    background: style.backgroundColor,
    bodyBackground: getComputedStyle(document.body).backgroundColor,
    chromeBefore,
    headerFound: !!headerEl,
    headerText: headerEl ? headerEl.innerText.replace(/\s+/g, ' ').slice(0, 60) : '',
    rootTop: Math.round(rootRect.top),
    rootHeight: Math.round(rootRect.height),
    shell: shellRect ? { x: Math.round(shellRect.x), y: Math.round(shellRect.y), w: Math.round(shellRect.width), h: Math.round(shellRect.height) } : null,
    headerOffset: headerRect ? Math.round(rootRect.top - headerRect.top) : null,
    headerInside: headerRect ? Math.round(headerRect.left - rootRect.left) : null,
  }
})
record('open() 返回成功', opened.ok === true)
record('isOpen() 变为 true', opened.isOpen === true)
record('会话区被钉成 fixed 浮窗', opened.position === 'fixed', `left=${opened.left} top=${opened.top} w=${opened.width} h=${opened.height}`)
/* 之前把面板刷成硬编码 #161b22，浅色主题下变成黑底黑字；这里守住「不覆盖主题底色」 */
record('会话面板保留自身主题底色', opened.background !== 'rgb(22, 27, 34)', `panel=${opened.background} body=${opened.bodyBackground}`)
record(
  '会话面板铺满整个窗口（没有额外标题栏）',
  !!opened.shell &&
    Math.abs(opened.rootTop - opened.shell.y) <= 1 &&
    Math.abs(opened.rootHeight - opened.shell.h) <= 1 &&
    Math.abs(opened.rootTop - parseFloat(opened.top)) <= 1,
  `panel=${opened.rootTop}+${opened.rootHeight} shell=${JSON.stringify(opened.shell)}`,
)
record('手柄平时不占位', opened.chromeBefore === false)
record(
  '指针贴上沿浮现拖动/收回手柄',
  opened.headerFound && opened.headerOffset !== null && opened.headerOffset >= 8 && opened.headerOffset <= 20,
  `dx=${opened.headerInside} dy=${opened.headerOffset} text=${opened.headerText}`,
)

/* 拖动后几何应当落盘（用真实 PointerEvent 走 React 的 onPointerDown） */
const dragResult = await page.evaluate(async () => {
  const bar = document.querySelector('[data-capyclaw-chrome]')
  if (!bar) return { stored: false, rect: null }
  const r = bar.getBoundingClientRect()
  const fire = (target, type, x, y) =>
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, isPrimary: true }))
  fire(bar, 'pointerdown', r.x + 20, r.y + r.height / 2)
  fire(window, 'pointermove', r.x + 110, r.y + r.height / 2 + 50)
  fire(window, 'pointermove', r.x + 120, r.y + r.height / 2 + 60)
  fire(window, 'pointerup', r.x + 120, r.y + r.height / 2 + 60)
  await new Promise((res) => setTimeout(res, 700))
  const body = document.querySelector('[data-conversation-content]')
  const root = body.parentElement || body
  const style = getComputedStyle(root)
  let rect = null
  try {
    rect = JSON.parse(window.localStorage.getItem('capyclaw.surface.nativeRect.v1') || 'null')
  } catch {
    rect = null
  }
  return { stored: !!rect, rect, position: style.position, left: style.left, top: style.top }
})
record('拖动浮窗后几何落盘', dragResult.stored === true, JSON.stringify({ left: dragResult.left, top: dragResult.top, rect: dragResult.rect }))

const closed = await page.evaluate(async () => {
  const api = window.__CAPYCLAW_NATIVE_CHAT__
  const body = document.querySelector('[data-conversation-content]')
  const root = body.parentElement || body
  api.close()
  await new Promise((r) => setTimeout(r, 800))
  const style = getComputedStyle(root)
  const headerStill = [...document.querySelectorAll('div')]
    .map((el) => (el.innerText || '').trim())
    .some((text) => text.includes('原生会话') && text.includes('回主窗'))
  return { isOpen: api.isOpen(), position: style.position, headerStill }
})
record('close() 后 isOpen=false', closed.isOpen === false)
record('会话区还原（不再是 fixed）', closed.position !== 'fixed', `position=${closed.position}`)
record('浮窗手柄消失', closed.headerStill === false)

const toggled = await page.evaluate(async () => {
  const api = window.__CAPYCLAW_NATIVE_CHAT__
  api.toggle()
  await new Promise((r) => setTimeout(r, 600))
  const first = api.isOpen()
  api.toggle()
  await new Promise((r) => setTimeout(r, 600))
  return { first, second: api.isOpen() }
})
record('toggle() 往返正常', toggled.first === true && toggled.second === false, JSON.stringify(toggled))
record('本阶段控制台干净', errors.length === 0, errors.slice(0, 3).join(' || '))

console.log(JSON.stringify({ results, errors: errors.slice(0, 6) }, null, 2))
const failed = results.filter((r) => !r.ok)
console.log(`\n== ${results.length - failed.length}/${results.length} checks passed ==`)
if (failed.length) {
  console.log('FAILED: ' + failed.map((f) => f.name).join(', '))
  process.exitCode = 1
}
await browser.close()
