/**
 * 点击精度与拟人节奏测试（离线：假 DOM + 假 CDP，不拉真浏览器）。
 *
 * 覆盖本轮「坐标更准 + 更不像机器」的改动：
 *   - 整数落点 + 可见交集取点（实测 Blink 派发前取整小数坐标；部分可见元素点可见部分）
 *   - 按下前复验：反应停顿 + 轨迹移动期间布局移位 → 改点新坐标；遮挡/断连 → 回落 locator.click
 *   - 滚动后等布局稳定（平滑滚动/懒加载还在移位时不急着按）
 *   - normal/careful 档轨迹按最小急动度逐点送达（事件间隔像真人），fast 档保持批量
 *   - 到达后 dwell、按住时长下限 minClickHoldMs
 *   - mouseAt 连续性：第二次点击不再从远处重新出发
 *   - moveDelays / moveDurationMs 纯函数性质
 *
 * 手法：probe 函数（probeCssPoint/probeClickPoint 的页内函数）用 vm 跑在假 DOM 上——
 * 测的是真实源码而不是复制品。CDP 事件与 waitForTimeout 记进同一条 timeline，
 * 用「事件之间有没有等待」断言节奏。正向测试都断言 presses>0 作金丝雀：
 * probe 在 vm 里抛错会被源码 catch 成 null 而静默走 locator 回落，不断言就会假绿。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { createBrowserEngine } from '../src/mcp/engine.mjs'
import { moveDelays, moveDurationMs, mulberry32, HUMAN_PROFILES } from '../src/mcp/human.mjs'

/* ---------------- 假 DOM ---------------- */

function makeDom(rect) {
  const dom = {
    rect: { ...rect },
    matches: 1,
    overlay: false,
    connected: true,
    probes: 0,
    locatorClicks: 0,
    scrolled: false,
    onProbe: null,
    onScroll: null,
  }
  dom.el = {
    get isConnected() { return dom.connected },
    getBoundingClientRect: () => ({ x: dom.rect.x, y: dom.rect.y, width: dom.rect.width, height: dom.rect.height }),
    contains: (other) => other === dom.el,
  }
  dom.hit = (x, y) => {
    if (dom.overlay) return { contains: () => false }
    const r = dom.rect
    if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) return dom.el
    return { contains: () => false }
  }
  return dom
}

/** 把真实 probe 源码跑在假 DOM 上。arg 按 page.evaluate / locator.evaluate 的形态传入。 */
function runProbe(dom, fn, arg, locatorStyle) {
  const sandbox = {
    document: {
      querySelectorAll: () => (dom.matches === 1 ? [dom.el] : new Array(dom.matches).fill({
        getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 10 }),
        contains: () => false,
      })),
      elementFromPoint: (x, y) => dom.hit(x, y),
    },
    window: { innerWidth: 1280, innerHeight: 800 },
    el: dom.el,
  }
  vm.createContext(sandbox)
  const json = JSON.stringify(arg === undefined ? null : arg)
  const call = locatorStyle ? `(${fn.toString()})(el, ${json})` : `(${fn.toString()})(${json})`
  return vm.runInContext(call, sandbox, { timeout: 2000 })
}

/* ---------------- 假 playwright + timeline ---------------- */

async function makeHarness(t, dom, profile = 'fast', extra = {}) {
  const timeline = []
  const session = {
    send(method, params) { timeline.push({ kind: 'event', method, params }); return Promise.resolve() },
    detach() { return Promise.resolve() },
  }
  const handlers = new Map()
  const page = {
    _url: 'about:blank',
    _closed: false,
    url() { return this._url },
    async goto(u) { this._url = u; return null },
    on(ev, fn) { if (!handlers.has(ev)) handlers.set(ev, []); handlers.get(ev).push(fn) },
    once(ev, fn) {
      const wrap = (...a) => {
        const list = handlers.get(ev) || []
        const i = list.indexOf(wrap)
        if (i >= 0) list.splice(i, 1)
        fn(...a)
      }
      this.on(ev, wrap)
    },
    async close() {
      this._closed = true
      for (const fn of [...(handlers.get('close') || [])]) fn()
    },
    async waitForLoadState() {},
    async waitForTimeout(ms) { timeline.push({ kind: 'wait', ms }) },
    async evaluate(fn, arg) {
      const src = typeof fn === 'function' ? fn.toString() : String(fn)
      if (src.includes('INTERACTIVE')) {
        return {
          entries: [{ ref: 'e1', role: 'button', name: 'OK', css: '#btn' }],
          text: '- button "OK" [ref=e1]',
          url: page._url,
          title: 'T',
          total: 3,
        }
      }
      if (src.includes('MutationObserver') || src.includes('requestAnimationFrame')) return undefined
      if (src.includes('navigator.userAgent')) return 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
      if (src.includes('document.readyState')) return 'complete'
      if (src.includes('innerText')) return { ready: 'complete', text: '' }
      if (src.includes('document.querySelector(')) return ''   /* challengeProbe */
      if (src.includes('window.scrollBy')) return undefined
      /* 其余都是点击 probe：跑真实源码 */
      dom.probes += 1
      if (dom.onProbe) dom.onProbe(dom)
      return runProbe(dom, fn, arg, false)
    },
    async screenshot() { return Buffer.from('png') },
    locator() {
      const locator = {
        async count() { return dom.matches },
        async evaluate(fn, arg) {
          dom.probes += 1
          if (dom.onProbe) dom.onProbe(dom)
          return runProbe(dom, fn, arg, true)
        },
        async scrollIntoViewIfNeeded() { dom.scrolled = true; if (dom.onScroll) dom.onScroll(dom) },
        async click() { dom.locatorClicks += 1 },
        first() { return this },
        async isVisible() { return true },
      }
      return locator
    },
    mouse: { click: async () => {}, move: async () => {}, wheel: async () => {}, down: async () => {}, up: async () => {} },
    keyboard: { type: async () => {}, press: async () => {}, insertText: async () => {} },
    context() { return ctx },
  }
  const ctx = {
    pages: () => [page],
    on() {},
    async newPage() { return page },
    async close() {},
    newCDPSession: () => Promise.resolve(session),
  }
  const pw = { chromium: { launchPersistentContext: async () => ctx } }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-click-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const engine = await createBrowserEngine({
    hostDir: home,
    config: {
      headless: true, stealth: false, humanize: true, humanizeProfile: profile,
      polite: false, loginVault: false, restoreTabs: false, reapOrphans: false,
      idleTimeoutMs: 0, maxRunningEngines: 0,
      ...extra,
    },
    playwright: pw,
    processOps: { platform: process.platform, selfPid: 1, list: async () => [], kill: async () => {} },
  })
  const events = (type) => timeline.filter((e) => e.kind === 'event' && e.params && e.params.type === type)
  return {
    engine, timeline, dom,
    moves: () => events('mouseMoved'),
    presses: () => events('mousePressed'),
    releases: () => events('mouseReleased'),
    waits: () => timeline.filter((e) => e.kind === 'wait'),
    async seed() { await engine.navigate({ url: 'https://example.test/' }) },
  }
}

/* ---------------- 精度 ---------------- */

test('整数落点：与 Blink 派发一致、落在目标比例区间内', async (t) => {
  /* 实测（bench/diag2-soak.mjs）：Blink 在命中判定与事件派发前就把 CDP 小数坐标取整，
     小数落点不带来精度，还会让页内 hittable 校验与实际命中不一致——所以落点取整。 */
  const h = await makeHarness(t, makeDom({ x: 100.1, y: 50.2, width: 2, height: 20 }))
  await h.seed()
  await h.engine.click({ ref: 'e1' })
  const presses = h.presses()
  assert.equal(presses.length, 1, '必须走坐标点击（金丝雀：probe 失败会静默回落 locator）')
  const p = presses[0].params
  assert.ok(Number.isInteger(p.x) && Number.isInteger(p.y), '落点必须是整数（与浏览器派发一致）')
  assert.equal(p.x, 101, `x=${p.x} 应为 rect 30%–70% 区间取整（100.7..101.5 → 101）`)
  assert.ok(p.y >= 56 && p.y <= 64, `y=${p.y} 应在 rect 30%–70% 区间取整`)
  const moves = h.moves()
  assert.deepEqual({ x: moves.at(-1).params.x, y: moves.at(-1).params.y }, { x: p.x, y: p.y }, '轨迹终点=按下点')
})

test('部分可见元素：直接点可见部分，不滚动不回落', async (t) => {
  /* 实战发现：持续动画的目标约 40% 时间部分出视口，旧逻辑要求 rect 完整在视口内，
     一律回落 locator.click 等稳定帧（正弦目标平均 ~2s/点击）。可见交集取点消除该回落。 */
  const h = await makeHarness(t, makeDom({ x: -40, y: 100, width: 120, height: 30 }))
  await h.seed()
  await h.engine.click({ selector: '#btn' })
  const presses = h.presses()
  assert.equal(presses.length, 1, '部分可见也应走坐标点击')
  const p = presses[0].params
  assert.ok(p.x >= 24 && p.x <= 56, `x=${p.x} 应落在可见交集 [0,80] 的 30%–70%`)
  assert.ok(p.y >= 109 && p.y <= 121, `y=${p.y} 应在 rect 高度 30%–70%`)
  assert.equal(h.dom.scrolled, false, '部分可见不需要滚动')
  assert.equal(h.dom.locatorClicks, 0, '部分可见不需要回落 locator')
})

test('完全出视口：先滚动再点', async (t) => {
  const h = await makeHarness(t, makeDom({ x: -200, y: 100, width: 120, height: 30 }))
  h.dom.onScroll = (d) => { d.rect.x = 100 }
  await h.seed()
  await h.engine.click({ selector: '#btn' })
  assert.ok(h.dom.scrolled, '完全出视口应先滚动')
  const presses = h.presses()
  assert.equal(presses.length, 1, '滚动后应走坐标点击')
  assert.ok(presses[0].params.x >= 124, `滚动后 x=${presses[0].params.x} 应在新位置`)
})

test('按下前复验：轨迹移动期间布局移位 → 改点新坐标', async (t) => {
  const h = await makeHarness(t, makeDom({ x: 100, y: 100, width: 80, height: 30 }))
  h.dom.onProbe = (d) => { if (d.probes === 2) { d.rect.x += 40; d.rect.y += 25 } }
  await h.seed()
  await h.engine.click({ ref: 'e1' })
  const presses = h.presses()
  assert.equal(presses.length, 1)
  assert.ok(presses[0].params.x >= 164, `移位后应点新位置 x>=164，实际 ${presses[0].params.x}`)
  assert.ok(presses[0].params.y >= 134, `移位后应点新位置 y>=134，实际 ${presses[0].params.y}`)
  assert.equal(h.dom.locatorClicks, 0, '移位不需要回落 locator')
})

test('按下前复验：目标被遮挡 → 不盲按，回落 locator.click', async (t) => {
  const h = await makeHarness(t, makeDom({ x: 100, y: 100, width: 80, height: 30 }))
  h.dom.onProbe = (d) => { if (d.probes === 2) d.overlay = true }
  await h.seed()
  await h.engine.click({ ref: 'e1' })
  assert.equal(h.presses().length, 0, '遮挡时不得发坐标点击')
  assert.equal(h.dom.locatorClicks, 1, '交回 Playwright 的 actionability 处理')
})

test('按下前复验：元素断连 → 回落 locator.click', async (t) => {
  const h = await makeHarness(t, makeDom({ x: 100, y: 100, width: 80, height: 30 }))
  h.dom.onProbe = (d) => { if (d.probes === 2) d.connected = false }
  await h.seed()
  await h.engine.click({ selector: '#btn' })
  assert.equal(h.presses().length, 0)
  assert.equal(h.dom.locatorClicks, 1)
})

test('ref 定位到多个元素 → STALE_SNAPSHOT', async (t) => {
  const h = await makeHarness(t, makeDom({ x: 100, y: 100, width: 80, height: 30 }))
  h.dom.matches = 2
  await h.seed()
  await assert.rejects(h.engine.click({ ref: 'e1' }), (e) => e.code === 'STALE_SNAPSHOT')
})

/* ---------------- 滚动稳定 ---------------- */

test('滚动后等布局稳定：平滑滚动还在移位时不急着按', async (t) => {
  const h = await makeHarness(t, makeDom({ x: 100, y: 2000, width: 80, height: 30 }))
  let anim = false
  h.dom.onScroll = (d) => { d.rect.y = 600; anim = true }
  h.dom.onProbe = (d) => { if (anim && d.rect.y > 520) d.rect.y -= 40 }
  await h.seed()
  await h.engine.click({ selector: '#btn' })
  assert.ok(h.dom.scrolled, '视口外元素应先滚动')
  const presses = h.presses()
  assert.equal(presses.length, 1)
  assert.ok(presses[0].params.y >= 529 && presses[0].params.y <= 541,
    `应等滚动收敛到 y=520 再按，实际 ${presses[0].params.y}`)
  const pressIdx = h.timeline.findIndex((e) => e.kind === 'event' && e.params.type === 'mousePressed')
  const settleWaits = h.timeline.slice(0, pressIdx).filter((e) => e.kind === 'wait' && e.ms === 80)
  assert.ok(settleWaits.length >= 2, `稳定循环应至少等两轮 80ms，实际 ${settleWaits.length}`)
})

/* ---------------- 拟人节奏 ---------------- */

test('fast 档：轨迹批量送达，移动之间零等待（速度优先）', async (t) => {
  const h = await makeHarness(t, makeDom({ x: 200, y: 200, width: 100, height: 40 }))
  await h.seed()
  await h.engine.click({ selector: '#btn' })
  assert.equal(h.presses().length, 1)
  const moves = h.moves()
  assert.ok(moves.length >= 2, 'fast 档仍走贝塞尔曲线（3–4 点）')
  const first = h.timeline.indexOf(moves[0])
  const last = h.timeline.indexOf(moves.at(-1))
  const between = h.timeline.slice(first, last + 1).filter((e) => e.kind === 'wait')
  assert.equal(between.length, 0, 'fast 档移动之间不应有等待')
})

test('normal 档：逐点节奏 + 到达 dwell + 真实按住时长', async (t) => {
  const h = await makeHarness(t, makeDom({ x: 200, y: 200, width: 100, height: 40 }), 'normal')
  await h.seed()
  await h.engine.click({ selector: '#btn' })
  assert.equal(h.presses().length, 1)
  const moves = h.moves()
  assert.ok(moves.length >= 12, `normal 档 12–22 个轨迹点，实际 ${moves.length}`)
  const first = h.timeline.indexOf(moves[0])
  const last = h.timeline.indexOf(moves.at(-1))
  const moveWaits = h.timeline.slice(first, last + 1).filter((e) => e.kind === 'wait')
  const moveTotal = moveWaits.reduce((s, e) => s + e.ms, 0)
  assert.ok(moveTotal >= 150, `逐点间隔总和应接近移动时长（>=150ms），实际 ${moveTotal}`)
  const pressIdx = h.timeline.findIndex((e) => e.kind === 'event' && e.params.type === 'mousePressed')
  const dwell = h.timeline.slice(last + 1, pressIdx).filter((e) => e.kind === 'wait')
  assert.ok(dwell.some((e) => e.ms >= 30), '到达后、按下前应有 dwell（30–90ms）')
  const releaseIdx = h.timeline.findIndex((e) => e.kind === 'event' && e.params.type === 'mouseReleased')
  const hold = h.timeline.slice(pressIdx + 1, releaseIdx).filter((e) => e.kind === 'wait')
  assert.ok(hold.some((e) => e.ms >= 45), 'normal 档按住时长 45–120ms')
})

test('minClickHoldMs：fast 档也保证按住时长下限（风控敏感站点的固定参数）', async (t) => {
  const h = await makeHarness(t, makeDom({ x: 200, y: 200, width: 100, height: 40 }), 'fast', { minClickHoldMs: 80 })
  await h.seed()
  await h.engine.click({ selector: '#btn' })
  const pressIdx = h.timeline.findIndex((e) => e.kind === 'event' && e.params.type === 'mousePressed')
  const releaseIdx = h.timeline.findIndex((e) => e.kind === 'event' && e.params.type === 'mouseReleased')
  assert.ok(pressIdx >= 0 && releaseIdx > pressIdx)
  const between = h.timeline.slice(pressIdx + 1, releaseIdx).filter((e) => e.kind === 'wait')
  assert.deepEqual(between.map((e) => e.ms), [80], '按下与松开之间恰好一个 80ms 等待')
})

test('humanize 关闭：单点直达、零等待（机器节奏基线）', async (t) => {
  const h = await makeHarness(t, makeDom({ x: 200, y: 200, width: 100, height: 40 }), 'fast', { humanize: false })
  await h.seed()
  await h.engine.click({ selector: '#btn' })
  assert.equal(h.presses().length, 1)
  assert.equal(h.moves().length, 1, '无拟人时单点直达')
  assert.equal(h.waits().length, 0, '无拟人时全程零等待')
})

test('mouseAt 连续性：相邻两次点击，第二次不再从远处出发', async (t) => {
  const h = await makeHarness(t, makeDom({ x: 300, y: 300, width: 2, height: 2 }))
  await h.seed()
  await h.engine.click({ selector: '#btn' })
  const mark = h.timeline.length
  await h.engine.click({ selector: '#btn' })
  const second = h.timeline.slice(mark)
  const secondMoves = second.filter((e) => e.kind === 'event' && e.params.type === 'mouseMoved')
  assert.equal(secondMoves.length, 1, '起点就在目标内（dist<2）→ 单点，不重新拉轨迹')
  const p = second.find((e) => e.kind === 'event' && e.params.type === 'mousePressed').params
  assert.ok(p.x >= 300.6 && p.x <= 301.4 && p.y >= 300.6 && p.y <= 301.4, '仍点在目标内')
})

/* ---------------- 纯函数性质 ---------------- */

test('moveDelays：总和≈预算，中段快起停慢（最小急动度）', () => {
  const pts = new Array(10).fill({ x: 0, y: 0 })
  const delays = moveDelays(pts, 300)
  assert.equal(delays.length, 10)
  const sum = delays.reduce((s, d) => s + d, 0)
  assert.ok(Math.abs(sum - 300) <= 5, `总和 ${sum} 应≈300（取整误差 ±n/2）`)
  assert.ok(delays[4] > delays[0], '中段间隔应大于起步间隔')
  assert.ok(delays.every((d) => d >= 0))
})

test('moveDelays：空点列 / 零预算 → 全零（fast 档批量路径）', () => {
  assert.deepEqual(moveDelays([], 300), [])
  assert.deepEqual(moveDelays([{ x: 0, y: 0 }, { x: 1, y: 1 }], 0), [0, 0])
})

test('moveDurationMs：距离越远越慢（Fitts 味道），fast 档为 0', () => {
  const near = moveDurationMs(10, mulberry32(42), HUMAN_PROFILES.normal)
  const far = moveDurationMs(1000, mulberry32(42), HUMAN_PROFILES.normal)
  assert.ok(far > near, `远距离 ${far} 应大于近距离 ${near}`)
  assert.equal(moveDurationMs(500, mulberry32(42), HUMAN_PROFILES.fast), 0, 'fast 档不付逐点节奏的成本')
})
