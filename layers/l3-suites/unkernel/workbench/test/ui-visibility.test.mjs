/**
 * unkernel 渲染面的表面生命周期（标准 §2/§5）UI 线回归：
 *   hidden/detached → 关掉 SSE 终端流（渲染面全停），pty 不 close、工具面不动；
 *   foreground      → 用 since=term.offset 重连，隐藏期间的输出补回来；
 *   background      → 只是失焦，流保持；跨源/非法状态一律丢弃。
 *
 * 真源校验（P1）：AI 的无头观察走服务端 linux_* 工具与 /api/term/buffer，与本页可见性无关，
 * 所以「隐藏 → 只停 UI 订阅」是标准要求，不是性能优化。
 *
 * 做法：把内核 client/visibility.js（订阅器真源）与 ui/app.js 依次放进同一个 node:vm 上下文，
 * 用假 DOM / 假 EventSource / 假 fetch 跑真实代码；断言的是代码本身的行为，不是复述实现。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const UI_DIR = path.join(HERE, '..', 'ui')
const CLIENT = path.join(HERE, '..', '..', '..', '..', 'l0-foundation', 'capyclaw-foundation', 'client', 'visibility.js')

const HTML = fs.readFileSync(path.join(UI_DIR, 'index.html'), 'utf8')
const APP = fs.readFileSync(path.join(UI_DIR, 'app.js'), 'utf8')
const CLIENT_SRC = fs.readFileSync(CLIENT, 'utf8')

const MESSAGE = 'capyclaw:workbench:visibility'
const ACK = 'capyclaw:workbench:visibility-ack'
const ORIGIN = 'http://127.0.0.1:5'
const flush = () => new Promise((resolve) => setTimeout(resolve, 20))

function makeEl(tag) {
  return {
    tagName: tag,
    className: '',
    textContent: '',
    innerHTML: '',
    style: {},
    dataset: {},
    hidden: false,
    scrollTop: 0,
    scrollHeight: 0,
    _listeners: {},
    classList: { add() {}, remove() {}, contains() { return false }, toggle() {} },
    addEventListener(event, fn) { (this._listeners[event] = this._listeners[event] || []).push(fn) },
    removeEventListener() {},
    appendChild() {},
    setAttribute() {},
    getAttribute() { return null },
    getBoundingClientRect() { return { width: 390, height: 17 } },
    focus() {},
  }
}

function boot() {
  const elements = new Map()
  const sources = []
  const fetchCalls = []
  const acks = []
  const winListeners = {}

  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl('div'))
    return elements.get(id)
  }

  class FakeEventSource {
    constructor(url) {
      this.url = String(url)
      this.closed = false
      this.listeners = {}
      this.onopen = null
      this.onerror = null
      sources.push(this)
    }
    addEventListener(event, fn) { (this.listeners[event] = this.listeners[event] || []).push(fn) }
    close() { this.closed = true }
    emit(event, data) { for (const fn of [...(this.listeners[event] || [])]) fn(data) }
  }

  const sandbox = {
    document: {
      getElementById: getEl,
      createElement: (tag) => makeEl(tag),
      body: { appendChild() {} },
    },
    location: { origin: ORIGIN, pathname: '/capyclaw/linux/', search: '', hash: '', replace() {} },
    innerWidth: 1000,
    innerHeight: 600,
    getComputedStyle: () => ({ paddingLeft: '0px', paddingRight: '0px', paddingTop: '0px', paddingBottom: '0px' }),
    fetch(url) {
      fetchCalls.push(String(url))
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) })
    },
    EventSource: FakeEventSource,
    URL,
    URLSearchParams,
    TextDecoder,
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    setTimeout,
    clearTimeout,
    console,
    addEventListener(event, fn) { (winListeners[event] = winListeners[event] || []).push(fn) },
    removeEventListener(event, fn) {
      const list = winListeners[event] || []
      const index = list.indexOf(fn)
      if (index >= 0) list.splice(index, 1)
    },
  }
  sandbox.window = sandbox
  vm.createContext(sandbox)
  vm.runInContext(CLIENT_SRC, sandbox, { filename: 'visibility.js' })
  vm.runInContext(APP, sandbox, { filename: 'app.js' })

  function sendVisibility(state, { origin = ORIGIN, sid = 's1' } = {}) {
    const before = acks.length
    const event = {
      origin,
      data: { type: MESSAGE, state, sid },
      source: { postMessage: (msg, targetOrigin) => acks.push({ msg, targetOrigin }) },
    }
    for (const fn of [...(winListeners.message || [])]) fn(event)
    return acks.slice(before)
  }

  return { sandbox, elements, sources, fetchCalls, acks, winListeners, sendVisibility }
}

test('ui/index.html 先加载内核订阅器、再加载 app.js', () => {
  const clientAt = HTML.indexOf('<script src="visibility.js">')
  const appAt = HTML.indexOf('<script src="app.js">')
  assert.ok(clientAt >= 0, 'index.html 必须引入内核提供的 visibility.js')
  assert.ok(appAt >= 0, 'index.html 必须引入 app.js')
  assert.ok(clientAt < appAt, 'visibility.js 必须先于 app.js 加载（attach 用的是全局对象）')
})

test('启动：attach 上真实订阅器，打开 pty 后按 since=0 拉终端流', async () => {
  const ui = boot()
  await flush()
  assert.equal(typeof ui.sandbox.CapyclawVisibility, 'object', '内核订阅器应已就位')
  assert.ok(ui.fetchCalls.some((url) => url.endsWith('/api/term/open')), '页面加载应打开 pty')
  assert.equal(ui.sources.length, 1, '应拉一条 SSE 终端流')
  assert.match(ui.sources[0].url, /\/api\/term\/stream\?/)
  assert.match(ui.sources[0].url, /since=0/)
})

test('hidden：关掉 SSE（渲染面全停），且不 close pty、不回任何控制请求', async () => {
  const ui = boot()
  await flush()
  const callsBefore = ui.fetchCalls.length
  const acks = ui.sendVisibility('hidden')
  const during = ui.fetchCalls.slice(callsBefore)
  assert.equal(ui.sources[0].closed, true, 'hidden 必须关掉渲染流')
  assert.ok(!during.some((url) => url.endsWith('/api/term/close')), '隐藏不得关 pty（数据面常驻）')
  assert.ok(!during.some((url) => /api\/term\/(input|resize|open)/.test(url)), '隐藏不得触碰输入/尺寸面')
  assert.equal(acks.length, 1)
  assert.equal(acks[0].msg.type, ACK)
  assert.equal(acks[0].msg.state, 'hidden')
  assert.equal(acks[0].msg.sid, 's1')
  assert.equal(acks[0].targetOrigin, ORIGIN)
})

test('foreground：按 since=偏移 重连，隐藏期间的输出补回', async () => {
  const ui = boot()
  await flush()
  /* 先收到 5 字节，offset 前进；隐藏期间服务端继续产出，回前台应从这个偏移续读。 */
  ui.sources[0].emit('data', { data: JSON.stringify({ b64: Buffer.from('hello').toString('base64') }) })
  ui.sendVisibility('hidden')
  ui.sendVisibility('foreground')
  await flush()
  assert.equal(ui.sources.length, 2, 'foreground 应重建一条渲染流')
  assert.match(ui.sources[1].url, /since=5/, '重连必须从已消费偏移续读，不能重放整段历史')
  assert.equal(ui.sources[1].closed, false)
})

test('background：只是失焦，流保持不动', async () => {
  const ui = boot()
  await flush()
  ui.sendVisibility('background')
  assert.equal(ui.sources.length, 1, 'background 不该重连')
  assert.equal(ui.sources[0].closed, false)
})

test('detached 与 hidden 同效；跨源/非法状态丢弃且不影响渲染面', async () => {
  const ui = boot()
  await flush()
  ui.sendVisibility('hidden', { origin: 'http://evil.example' })
  ui.sendVisibility('bogus')
  assert.equal(ui.sources[0].closed, false, '非法消息不得停渲染面')
  assert.equal(ui.acks.filter((ack) => ack.msg.type === ACK).length, 0, '非法消息不回 ack')
  ui.sendVisibility('detached')
  assert.equal(ui.sources[0].closed, true)
})

test('隐藏期间重新打开终端：只开 pty 不拉流，回前台再连（since=0）', async () => {
  const ui = boot()
  await flush()
  ui.sendVisibility('hidden')
  const opensBefore = ui.sources.length
  ui.elements.get('btn-term-open')._listeners.click[0]()
  await flush()
  assert.equal(ui.sources.length, opensBefore, '隐藏中不得拉渲染流')
  assert.ok(ui.fetchCalls.filter((url) => url.endsWith('/api/term/open')).length >= 2)
  ui.sendVisibility('foreground')
  await flush()
  assert.equal(ui.sources.length, opensBefore + 1, '回前台补连渲染流')
  assert.match(ui.sources.at(-1).url, /since=0/)
})