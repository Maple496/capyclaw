/**
 * 渲染面可见性（表面生命周期标准 §2/§5）Browser UI 线回归：
 *   hidden/detached → 状态轮询(2s)/SSE 看门狗(2s)/兜底截屏(1.2s) 全停 + EventSource
 *   关闭（watching=frameSubs.size 归零 → 引擎可空闲回收，期望行为）；
 *   foreground/background → 全部重建；快速切换不叠重复定时器（句柄 null-guard）；
 *   消息校验同源/类型/状态，ack 形状与 abi 一致。
 *
 * app.js 是无构建 IIFE（build-plugin.mjs copyDirs 原样拷贝），用 node:vm 跑：
 * 假定时器 Map 可数可清、FakeEventSource 记实例与关闭、fetch stub 供状态。
 * 协议常量与 foundation/abi/visibility.mjs 做静态 parity（内联订阅器的真源守护）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import {
  VISIBILITY_MESSAGE, VISIBILITY_ACK_MESSAGE, VISIBILITY_STATES,
} from '../../../../layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP_SRC = path.join(HERE, '..', 'src', 'ui', 'app.js')
const src = fs.readFileSync(APP_SRC, 'utf8')
const ORIGIN = 'http://127.0.0.1'

const flush = () => new Promise((r) => setTimeout(r, 15))

function makeEl() {
  return {
    addEventListener() {}, removeEventListener() {},
    classList: { add() {}, remove() {} },
    hidden: false, style: {}, dataset: {},
    focus() {}, blur() {}, select() {},
    value: '', textContent: '', innerHTML: '', title: '', className: '', type: '',
    setAttribute() {}, getAttribute() { return '' }, removeAttribute() {},
    appendChild() {}, setPointerCapture() {}, releasePointerCapture() {},
    getBoundingClientRect() { return { width: 0, height: 0, left: 0, top: 0 } },
    onclick: null,
  }
}

/* vm 里的 URL 要带 createObjectURL/revokeObjectURL（兜底截屏用）。 */
class FakeURL extends URL {
  static createObjectURL() { return 'blob:fake' }
  static revokeObjectURL() {}
}

function bootUi({ withEventSource = true, running = false } = {}) {
  const winListeners = {}
  const timers = new Map()
  let nextTimerId = 1
  const sseInstances = []
  const fetchCalls = []
  const acks = []
  const els = {}
  class FakeEventSource {
    constructor(url) { this.url = url; this.closed = false; sseInstances.push(this) }
    close() { this.closed = true }
  }
  const sandbox = {
    document: {
      baseURI: ORIGIN + '/capyclaw/browser/',
      getElementById: (id) => (els[id] = els[id] || makeEl()),
      createElement: () => makeEl(),
      activeElement: null,
    },
    location: { origin: ORIGIN, pathname: '/capyclaw/browser/', search: '', hash: '' },
    setInterval(fn, ms) { const id = nextTimerId++; timers.set(id, { fn, ms, kind: 'interval' }); return id },
    clearInterval(id) { timers.delete(id) },
    setTimeout(fn, ms) { const id = nextTimerId++; timers.set(id, { fn, ms, kind: 'timeout' }); return id },
    clearTimeout(id) { timers.delete(id) },
    fetch(url) {
      fetchCalls.push(String(url))
      return Promise.resolve({
        ok: true,
        json: async () => ({ ok: true, status: { running, restorable: false, tabs: [] } }),
        blob: async () => ({}),
      })
    },
    URL: FakeURL,
    console,
    addEventListener(ev, fn) { (winListeners[ev] = winListeners[ev] || []).push(fn) },
    removeEventListener(ev, fn) {
      const arr = winListeners[ev] || []
      const i = arr.indexOf(fn)
      if (i >= 0) arr.splice(i, 1)
    },
  }
  sandbox.window = sandbox
  if (withEventSource) sandbox.EventSource = FakeEventSource
  vm.createContext(sandbox)
  vm.runInContext(src, sandbox)

  function sendVisibility(state, { origin = ORIGIN, sid = 's1', type = VISIBILITY_MESSAGE } = {}) {
    const ev = {
      origin,
      data: { type, state, sid },
      source: { postMessage: (msg, targetOrigin) => { acks.push({ msg, targetOrigin }) } },
    }
    for (const fn of [...(winListeners.message || [])]) fn(ev)
  }
  const intervals = () => [...timers.values()].filter((t) => t.kind === 'interval')
  return { timers, intervals, sseInstances, fetchCalls, acks, winListeners, sendVisibility }
}

/* ---- 启动与挂起/恢复 ---- */

test('启动：状态轮询 2s + SSE 看门狗 2s + 一条 /api/live 帧订阅', async () => {
  const ui = bootUi()
  await flush()
  const iv = ui.intervals()
  assert.equal(iv.length, 2)
  assert.ok(iv.every((t) => t.ms === 2000))
  assert.equal(ui.sseInstances.length, 1)
  assert.ok(ui.sseInstances[0].url.endsWith('/api/live'))
  assert.equal(ui.sseInstances[0].closed, false)
})

test('hidden：轮询/看门狗全停、SSE 关闭，ack 形状与 abi 一致', async () => {
  const ui = bootUi()
  await flush()
  ui.sendVisibility('hidden')
  assert.equal(ui.timers.size, 0, 'hidden 后不得残留任何渲染面定时器')
  assert.equal(ui.sseInstances[0].closed, true, 'SSE 必须关闭（watching 归零→引擎可空闲回收）')
  assert.equal(ui.acks.length, 1)
  /* ack 对象产自 vm realm（原型不同），逐字段比对而非 deepStrictEqual。 */
  assert.equal(ui.acks[0].msg.type, VISIBILITY_ACK_MESSAGE)
  assert.equal(ui.acks[0].msg.state, 'hidden')
  assert.equal(ui.acks[0].msg.sid, 's1')
  assert.equal(ui.acks[0].targetOrigin, ORIGIN)
})

test('foreground：全部重建（恰好 2 个 2s 定时器 + 新 SSE），并立即补一次状态', async () => {
  const ui = bootUi()
  await flush()
  ui.sendVisibility('hidden')
  const statusBefore = ui.fetchCalls.filter((u) => u.endsWith('/api/status')).length
  ui.sendVisibility('foreground')
  await flush()
  const iv = ui.intervals()
  assert.equal(iv.length, 2, '恢复后不得叠出重复定时器')
  assert.ok(iv.every((t) => t.ms === 2000))
  assert.equal(ui.sseInstances.length, 2, '应重开一条新 SSE')
  assert.equal(ui.sseInstances[1].closed, false)
  assert.ok(ui.fetchCalls.filter((u) => u.endsWith('/api/status')).length > statusBefore,
    '回前台应立即 pollStatus（隐藏期引擎可能被空闲回收，靠 restorable→resume 找回）')
})

test('detached 与 hidden 同效；快速切换不叠定时器', async () => {
  const ui = bootUi()
  await flush()
  ui.sendVisibility('detached')
  assert.equal(ui.timers.size, 0)
  assert.equal(ui.sseInstances[0].closed, true)
  /* 同步连发：hidden→foreground→hidden→foreground，句柄 guard 必须幂等。 */
  ui.sendVisibility('hidden')
  ui.sendVisibility('foreground')
  ui.sendVisibility('hidden')
  ui.sendVisibility('foreground')
  assert.equal(ui.intervals().length, 2, '快速切换后仍恰好 2 个循环')
  assert.equal(ui.sseInstances.length, 3, 'boot 1 条 + 两次恢复各 1 条，不多开')
  /* 同态重复消息不重启/重停，但 ack 照回（宿主可重发）。 */
  ui.sendVisibility('foreground')
  assert.equal(ui.intervals().length, 2)
  assert.equal(ui.sseInstances.length, 3)
  ui.sendVisibility('hidden')
  ui.sendVisibility('hidden')
  assert.equal(ui.timers.size, 0)
  /* detached+hidden+fg+hidden+fg+fg+hidden+hidden = 8 条消息，每条都回 ack。 */
  assert.equal(ui.acks.length, 8)
})

test('background 仍可见：渲染面保持运转，只回 ack', async () => {
  const ui = bootUi()
  await flush()
  ui.sendVisibility('background')
  assert.equal(ui.intervals().length, 2)
  assert.equal(ui.sseInstances[0].closed, false)
  assert.equal(ui.acks.length, 1)
  assert.equal(ui.acks[0].msg.state, 'background')
})

test('消息校验：跨源 / 错类型 / 非法状态一律丢弃且不回 ack', async () => {
  const ui = bootUi()
  await flush()
  ui.sendVisibility('hidden', { origin: 'http://evil.example' })
  ui.sendVisibility('hidden', { type: 'capyclaw:workbench:session' })
  ui.sendVisibility('bogus')
  assert.equal(ui.acks.length, 0)
  assert.equal(ui.intervals().length, 2, '非法消息不得影响渲染面')
  assert.equal(ui.sseInstances[0].closed, false)
})

test('真实卸载（pagehide 非 persisted）：清循环并摘订阅监听；bfcache 保持原样', async () => {
  const ui = bootUi()
  await flush()
  for (const fn of [...(ui.winListeners.pagehide || [])]) fn({ persisted: true })
  assert.equal(ui.intervals().length, 2, 'bfcache 冻结不清理')
  assert.equal((ui.winListeners.message || []).length, 1)
  for (const fn of [...(ui.winListeners.pagehide || [])]) fn({ persisted: false })
  assert.equal(ui.timers.size, 0)
  assert.equal(ui.sseInstances[0].closed, true)
  assert.equal((ui.winListeners.message || []).length, 0, '卸载应摘掉 visibility 订阅')
})

/* ---- 无 SSE 的兜底截屏路径 ---- */

test('无 EventSource：兜底截屏 1.2s 随 hidden 停、foreground 恢复，不叠重复', async () => {
  const ui = bootUi({ withEventSource: false })
  await flush()
  let iv = ui.intervals()
  assert.equal(iv.length, 3, '2s 轮询 + 2s 看门狗 + 1.2s 兜底截屏')
  assert.equal(iv.filter((t) => t.ms === 1200).length, 1)
  ui.sendVisibility('hidden')
  assert.equal(ui.timers.size, 0, '兜底截屏也必须停')
  ui.sendVisibility('foreground')
  iv = ui.intervals()
  assert.equal(iv.length, 3)
  assert.equal(iv.filter((t) => t.ms === 1200).length, 1, '恢复后兜底不得叠双份')
  ui.sendVisibility('hidden')
  ui.sendVisibility('foreground')
  assert.equal(ui.intervals().filter((t) => t.ms === 1200).length, 1)
})

test('SSE 断流看门狗退到兜底截屏后，hidden 一样全停', async () => {
  const ui = bootUi({ running: true })
  await flush()
  /* 引擎在跑但一帧没来（lastFrameAt=0）：手动触发看门狗 tick → 退到兜底截屏。 */
  const watchdog = ui.intervals().find((t) => t.fn.name === 'watchdogTick')
  assert.ok(watchdog, '应能定位看门狗定时器')
  watchdog.fn()
  assert.equal(ui.intervals().filter((t) => t.ms === 1200).length, 1, '断流 3s 应退到兜底截屏')
  ui.sendVisibility('hidden')
  assert.equal(ui.timers.size, 0, '兜底截屏随 hidden 全停')
  assert.equal(ui.sseInstances[0].closed, true)
})

/* ---- 协议常量 parity（内联订阅器真源守护） ---- */

test('静态 parity：内联常量与 foundation/abi/visibility.mjs 一致', () => {
  assert.ok(src.includes(`'${VISIBILITY_MESSAGE}'`), 'VISIBILITY_MESSAGE 必须与 abi 一致')
  assert.ok(src.includes(`'${VISIBILITY_ACK_MESSAGE}'`), 'VISIBILITY_ACK_MESSAGE 必须与 abi 一致')
  for (const state of VISIBILITY_STATES) {
    assert.ok(src.includes(`'${state}'`), `状态 ${state} 必须在内联白名单里`)
  }
  assert.ok(src.includes('capyclaw-foundation/abi/visibility.mjs'), '应注释常量真源位置')
  assert.ok(src.includes('event.origin !== location.origin'), '必须校验同源')
})
