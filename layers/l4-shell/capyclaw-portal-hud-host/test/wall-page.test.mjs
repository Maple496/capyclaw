/**
 * 展示墙页（wall/app.js）的自愈契约。
 *
 * 钉住的是 2026-11-26 的真实报障（主区只剩「选择要做什么」标题、一张卡片都没有，
 * 重启才恢复）：
 *   1. /state 探到 0 扇工作台（只回了墙自己，或干脆空数组）时，**空态提示必须留在屏上**——
 *      旧代码 `render()` 刚设完警告就被 `if (!locked) setStatus('')` 抹掉，页面只剩标题；
 *   2. 空清单 / 读失败都要**自动重试**，不能把一次探空做成定局（舞台只在换会话时
 *      postMessage，不会替本页重载）；重试探通后卡片出现、提示清掉、重试停止；
 *   3. 单次请求带超时（宿主卡住时页面要能给出提示并继续重试）。
 *
 * 页面是浏览器 IIFE，没有导出：这里用 vm + 最小假 DOM 原样跑 wall/app.js。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SOURCE = readFileSync(path.join(HERE, '..', 'wall', 'app.js'), 'utf8')

const RETRY_MS = 2500
const WATCHDOG_MS = 8000

const WALL = { id: 'wall-builtin', slug: 'wall', title: '选择要做什么', idleDefault: true }
const PPT = { id: 'ppt-workbench', slug: 'ppt', title: 'PPT 工作台' }
const BROWSER = { id: 'browser-workbench', slug: 'browser', title: '浏览器工作台' }
const DEMO = { id: 'demo-workbench', slug: 'demo', title: '演示工作台' }

/* ── 最小假 DOM ─────────────────────────────────────────────────────────── */

class FakeEl {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase()
    this.children = []
    this.dataset = {}
    this.className = ''
    this.type = ''
    this.disabled = false
    this.listeners = {}
    const classes = new Set()
    this.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      _set: classes,
    }
    let text = ''
    Object.defineProperty(this, 'textContent', {
      get: () => text,
      set: (value) => {
        text = String(value == null ? '' : value)
        /* 真 DOM 里写 textContent 会把子节点换掉；清空卡片靠的就是这一下。 */
        this.children.length = 0
      },
    })
  }
  appendChild(child) { this.children.push(child); return child }
  addEventListener(type, fn) { this.listeners[type] = fn }
  removeEventListener(type) { delete this.listeners[type] }
  _matches(selector) {
    if (selector[0] !== '.') throw new Error(`unsupported selector: ${selector}`)
    const want = selector.slice(1)
    return this.className.split(/\s+/).includes(want) || this.classList._set.has(want)
  }
  querySelectorAll(selector) {
    const out = []
    const walk = (node) => {
      for (const child of node.children) {
        if (child._matches(selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
}

/* ── 装载一页 ───────────────────────────────────────────────────────────── */

/**
 * @param states 依次返回的 /state 结果：普通对象 = 200 + JSON body；
 *               Error = fetch 直接 reject；{ status, body } = 指定状态码。
 */
function loadPage(options = {}) {
  const pending = (options.states || []).slice()
  const fetchCalls = []
  const timers = []
  let nextTimerId = 1
  const deferred = []

  const elements = { cards: new FakeEl('div'), status: new FakeEl('div') }
  const documentListeners = {}
  const windowListeners = {}
  const document = {
    getElementById: (id) => elements[id] || null,
    createElement: (tag) => new FakeEl(tag),
    documentElement: new FakeEl('html'),
    body: new FakeEl('body'),
    visibilityState: 'visible',
    addEventListener: (type, fn) => { documentListeners[type] = fn },
    removeEventListener: (type) => { delete documentListeners[type] },
    querySelector: () => null,
  }
  const location = {
    origin: 'http://hud.test',
    pathname: options.pathname || '/__portal_hud__/wall/s/s1/',
  }
  const window = {
    addEventListener: (type, fn) => { windowListeners[type] = fn },
    removeEventListener: (type) => { delete windowListeners[type] },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  }
  window.parent = window /* 独立页形态：不读父文档主题 */

  const sandbox = {
    document,
    window,
    location,
    console,
    MutationObserver: undefined,
    AbortController: class {
      constructor() {
        this.aborted = false
        this._subs = []
        this.signal = {
          aborted: false,
          addEventListener: (type, fn) => { if (type === 'abort') this._subs.push(fn) },
        }
      }
      abort() {
        if (this.aborted) return
        this.aborted = true
        this.signal.aborted = true
        for (const fn of this._subs) fn()
      }
    },
    fetch: (url, init) => {
      fetchCalls.push({ url, init })
      if (options.hang) {
        /* 永不 settle，除非看门狗 abort —— 模拟宿主卡住。 */
        return new Promise((resolve, reject) => {
          const signal = init && init.signal
          if (signal) {
            signal.addEventListener('abort', () => {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
            })
          }
        })
      }
      const next = pending.shift()
      if (!next) return Promise.reject(new Error('no stubbed /state response left'))
      if (next.deferred) {
        /* 交给测试手动 resolve，用来复现「旧的一拍晚到」这类竞态。 */
        return new Promise((resolve, reject) => { deferred.push({ resolve, reject }) })
      }
      if (next instanceof Error) return Promise.reject(next)
      const status = next.status || 200
      return Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        json: () => Promise.resolve(next.body),
      })
    },
    setTimeout: (fn, ms) => { const id = nextTimerId++; timers.push({ id, fn, ms }); return id },
    clearTimeout: (id) => {
      const at = timers.findIndex((one) => one.id === id)
      if (at >= 0) timers.splice(at, 1)
    },
  }
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox, { filename: 'wall/app.js' })

  return {
    elements,
    fetchCalls,
    timers,
    deferred,
    documentListeners,
    windowListeners,
    retryTimers: () => timers.filter((one) => one.ms === RETRY_MS),
    watchdogTimers: () => timers.filter((one) => one.ms === WATCHDOG_MS),
    resolveDeferred(index, body) {
      const one = deferred[index]
      if (!one) throw new Error(`no deferred request #${index}`)
      one.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(body),
      })
    },
    fireTimer(ms) {
      const at = timers.findIndex((one) => one.ms === ms)
      if (at < 0) return false
      const [timer] = timers.splice(at, 1)
      timer.fn()
      return true
    },
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

const statusText = (page) => page.elements.status.textContent
const cardKinds = (page) => page.elements.cards.children.map((one) => one.dataset.kind)

/* ── 1. 只探到墙自己：提示必须留在屏上，并安排重试 ─────────────────────── */

test('wall page：/state 只回墙自己时，空态提示不被抹掉，并安排自动重试', async () => {
  const page = loadPage({
    states: [
      { body: { ok: true, sid: 's1', mode: '', surfaces: [WALL] } },
      { body: { ok: true, sid: 's1', mode: '', surfaces: [WALL, PPT, BROWSER] } },
    ],
  })
  await tick()

  assert.equal(page.fetchCalls.length, 1)
  assert.equal(page.fetchCalls[0].url, '/__portal_hud__/state?sid=s1')
  assert.equal(page.elements.cards.children.length, 0, '空清单不画卡片')
  assert.match(statusText(page), /没有注册其他工作台/, '空清单的提示必须可见（旧代码会被 setStatus(\'\') 抹掉）')
  assert.equal(page.retryTimers().length, 1, '空清单要安排自动重试')

  /* 下一拍探通了：卡片出现、提示清掉、重试停止。 */
  assert.equal(page.fireTimer(RETRY_MS), true)
  await tick()
  assert.equal(page.fetchCalls.length, 2)
  assert.deepEqual(cardKinds(page), ['ppt', 'browser'])
  assert.equal(statusText(page), '', '有卡片后清掉空态提示')
  assert.equal(page.retryTimers().length, 0, '有卡片就不再重试')
})

/* ── 2. 探到 0 扇（空数组）：一样保提示、一样重试 ──────────────────────── */

test('wall page：surfaces 为空数组时同样保住提示并重试', async () => {
  const page = loadPage({
    states: [
      { body: { ok: true, sid: 's1', mode: '', surfaces: [] } },
      { body: { ok: true, sid: 's1', mode: '', surfaces: [WALL, PPT] } },
    ],
  })
  await tick()

  assert.equal(page.elements.cards.children.length, 0)
  assert.match(statusText(page), /没有注册其他工作台/)
  assert.equal(page.retryTimers().length, 1)

  page.fireTimer(RETRY_MS)
  await tick()
  assert.deepEqual(cardKinds(page), ['ppt'])
  assert.equal(statusText(page), '')
})

/* ── 3. 读取失败：提示可见、继续重试，下次成功即恢复 ───────────────────── */

test('wall page：/state 读失败时给出提示并重试，下一次成功即恢复', async () => {
  const page = loadPage({
    states: [
      new Error('ECONNRESET'),
      { body: { ok: true, sid: 's1', mode: '', surfaces: [WALL, PPT] } },
    ],
  })
  await tick()

  assert.match(statusText(page), /读不到已注册的工作台/)
  assert.equal(page.retryTimers().length, 1, '读失败也要重试（不能只留一句「请刷新」）')

  page.fireTimer(RETRY_MS)
  await tick()
  assert.deepEqual(cardKinds(page), ['ppt'])
  assert.equal(statusText(page), '')
})

/* ── 4. HTTP 非 2xx：同样提示 + 重试 ───────────────────────────────────── */

test('wall page：/state 返回 500 时给出提示并重试', async () => {
  const page = loadPage({
    states: [{ status: 500, body: { ok: false } }],
  })
  await tick()

  assert.match(statusText(page), /读不到已注册的工作台/)
  assert.equal(page.retryTimers().length, 1)
  assert.equal(page.elements.cards.children.length, 0)
})

/* ── 5. 单次请求有超时看门狗（宿主卡住不能永远等） ─────────────────────── */

test('wall page：请求挂起时 8s 看门狗会 abort，页面按超时处理并继续重试', async () => {
  const page = loadPage({ hang: true })
  await tick()

  assert.equal(page.elements.cards.children.length, 0)
  assert.equal(page.retryTimers().length, 0, '请求还挂着时先不重试，等看门狗')
  assert.equal(page.watchdogTimers().length, 1, '挂起时要挂 8s 看门狗')

  assert.equal(page.fireTimer(WATCHDOG_MS), true)
  await tick()
  assert.match(statusText(page), /超时/, '超时要说「超时」，不是「读不到」')
  assert.equal(page.retryTimers().length, 1, '超时后继续自动重试')
})

/* ── 6. 竞态：旧的一拍晚到，不能把新清单洗掉 ───────────────────────────── */

test('wall page：旧请求晚到不会覆盖新清单（世代号守卫）', async () => {
  const page = loadPage({ states: [{ deferred: true }, { deferred: true }] })
  await tick()
  assert.equal(page.deferred.length, 1, '装载时发出第一拍')

  /* 回到可见（还没卡片）→ 第二拍，模拟重试也没赶上时的补取。 */
  page.documentListeners.visibilitychange()
  await tick()
  assert.equal(page.deferred.length, 2)

  page.resolveDeferred(1, { ok: true, sid: 's1', mode: '', surfaces: [WALL, PPT] })
  await tick()
  assert.deepEqual(cardKinds(page), ['ppt'])

  /* 旧那一拍（只探到墙自己）这时才回来：不能把卡片洗掉、也不能再排重试。 */
  page.resolveDeferred(0, { ok: true, sid: 's1', mode: '', surfaces: [WALL] })
  await tick()
  assert.deepEqual(cardKinds(page), ['ppt'], '晚到的空清单不能洗掉卡片')
  assert.equal(statusText(page), '')
  assert.equal(page.retryTimers().length, 0)
})

/* ── 7. 已有卡片时回到可见也补取：新注册的工作台不用整页刷新 ───────────── */

test('wall page：已有卡片时回到可见也补取，新挂载的工作台会出现', async () => {
  const page = loadPage({
    states: [
      { body: { ok: true, sid: 's1', mode: '', surfaces: [WALL, PPT] } },
      { body: { ok: true, sid: 's1', mode: '', surfaces: [WALL, PPT, DEMO] } },
    ],
  })
  await tick()
  assert.deepEqual(cardKinds(page), ['ppt'])
  assert.equal(page.fetchCalls.length, 1)

  page.documentListeners.visibilitychange()
  await tick()
  assert.equal(page.fetchCalls.length, 2, '已有卡片也要补取一次')
  assert.deepEqual(cardKinds(page), ['ppt', 'demo'], '新挂载的工作台要出现在墙上')
})

test('wall page：认领中（card-busy）不因回到可见而重画', async () => {
  const page = loadPage({ states: [{ body: { ok: true, sid: 's1', mode: '', surfaces: [WALL, PPT] } }] })
  await tick()
  page.elements.cards.children[0].classList.add('card-busy')
  page.documentListeners.visibilitychange()
  await tick()
  assert.equal(page.fetchCalls.length, 1, '认领进行中不补取，避免洗掉等待态')
})
