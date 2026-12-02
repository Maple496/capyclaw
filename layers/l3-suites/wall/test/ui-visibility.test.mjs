/**
 * 渲染面可见性（表面生命周期标准 §4/§6，阶段3）Wall UI 线回归：
 *   展示墙是静态选择页——无渲染循环可挂起，订阅器只存状态 + 恒回 ack
 *   （宿主靠 ack 判半挂起）。本测试守护可观察契约：
 *   消息校验同源/类型/状态白名单，合法消息一律回 ack（形状与 abi 一致），
 *   非法消息丢弃且不回 ack；同态重发也回 ack；与 session retarget 订阅正交。
 *
 * app.js 是无构建 IIFE（build-plugin.mjs copyDirs 原样拷贝），用 node:vm 跑：
 * 假 DOM/fetch 供 loadState。协议常量与 foundation/abi/visibility.mjs 做静态
 * parity（内联订阅器的真源守护，照 browser test/ui-visibility.test.mjs 先例）。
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
    dataset: {}, style: {},
    textContent: '', innerHTML: '', className: '', type: '',
    disabled: false,
    appendChild() {}, querySelectorAll() { return [] },
    setAttribute() {}, getAttribute() { return '' },
  }
}

function bootUi() {
  const winListeners = {}
  const acks = []
  const fetchCalls = []
  const els = {}
  const sandbox = {
    document: {
      getElementById: (id) => (els[id] = els[id] || makeEl()),
      createElement: () => makeEl(),
    },
    location: { origin: ORIGIN, pathname: '/capyclaw/wall/', search: '', hash: '' },
    fetch(url) {
      fetchCalls.push(String(url))
      return Promise.resolve({ ok: true, json: async () => ({ surfaces: [] }) })
    },
    console,
    addEventListener(ev, fn) { (winListeners[ev] = winListeners[ev] || []).push(fn) },
    removeEventListener() {},
  }
  sandbox.window = sandbox
  vm.createContext(sandbox)
  vm.runInContext(src, sandbox)

  function send(data, { origin = ORIGIN } = {}) {
    const ev = {
      origin,
      data,
      source: { postMessage: (msg, targetOrigin) => { acks.push({ msg, targetOrigin }) } },
    }
    for (const fn of [...(winListeners.message || [])]) fn(ev)
  }
  const sendVisibility = (state, opts) => send({ type: VISIBILITY_MESSAGE, state, sid: 's1' }, opts)
  return { acks, fetchCalls, winListeners, send, sendVisibility, els }
}

/* ---- 回执契约（宿主靠 ack 判半挂起） ---- */

test('hidden：存状态并回 ack，形状与 abi 一致', async () => {
  const ui = bootUi()
  await flush()
  ui.sendVisibility('hidden')
  assert.equal(ui.acks.length, 1)
  /* ack 对象产自 vm realm（原型不同），逐字段比对而非 deepStrictEqual。 */
  assert.equal(ui.acks[0].msg.type, VISIBILITY_ACK_MESSAGE)
  assert.equal(ui.acks[0].msg.state, 'hidden')
  assert.equal(ui.acks[0].msg.sid, 's1')
  assert.equal(ui.acks[0].targetOrigin, ORIGIN)
})

test('四个合法状态都回 ack（静态页无渲染面，回执是唯一可观察契约）', async () => {
  const ui = bootUi()
  await flush()
  for (const state of VISIBILITY_STATES) ui.sendVisibility(state)
  assert.equal(ui.acks.length, VISIBILITY_STATES.length)
  ui.acks.forEach((ack, i) => {
    assert.equal(ack.msg.type, VISIBILITY_ACK_MESSAGE)
    assert.equal(ack.msg.state, VISIBILITY_STATES[i])
    assert.equal(ack.targetOrigin, ORIGIN)
  })
})

test('同态重发也回 ack（宿主可重发，ack 无条件）', async () => {
  const ui = bootUi()
  await flush()
  ui.sendVisibility('hidden')
  ui.sendVisibility('hidden')
  ui.sendVisibility('foreground')
  ui.sendVisibility('foreground')
  assert.equal(ui.acks.length, 4)
})

test('消息校验：跨源 / 错类型 / 非法状态一律丢弃且不回 ack', async () => {
  const ui = bootUi()
  await flush()
  ui.sendVisibility('hidden', { origin: 'http://evil.example' })
  ui.send({ type: 'capyclaw:workbench:session', sid: 's1' }) /* 错类型（对 visibility 订阅器） */
  ui.sendVisibility('bogus')
  /* session 消息会触发 retarget 订阅器回 session-ack，这里只数 visibility-ack。 */
  const visAcks = ui.acks.filter((a) => a.msg.type === VISIBILITY_ACK_MESSAGE)
  assert.equal(visAcks.length, 0)
})

test('与 session retarget 订阅正交：session 消息回 session-ack，visibility 消息回 visibility-ack', async () => {
  const ui = bootUi()
  await flush()
  ui.send({ type: 'capyclaw:workbench:session', sid: 's2' })
  ui.sendVisibility('background')
  const sessionAcks = ui.acks.filter((a) => a.msg.type === 'capyclaw:workbench:session-ack')
  const visAcks = ui.acks.filter((a) => a.msg.type === VISIBILITY_ACK_MESSAGE)
  assert.equal(sessionAcks.length, 1)
  assert.equal(sessionAcks[0].msg.sid, 's2')
  assert.equal(visAcks.length, 1)
  assert.equal(visAcks[0].msg.state, 'background')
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