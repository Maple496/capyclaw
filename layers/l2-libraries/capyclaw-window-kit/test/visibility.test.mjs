/**
 * 可见性驱动器（表面生命周期标准宿主侧）的底座测试。
 *
 * 契约依据 docs/SURFACE-LIFECYCLE-STANDARD.md §3/§4/§5 与
 * layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs（协议常量唯一真源）。
 * window-kit 的 client.js 是 CJS 自包含叶子，内联了同名协议常量 —— 这里用 parity
 * 用例把它们与 abi 逐字段钉死，任何漂移当场红。
 *
 * 加载方式照抄 test/page-ledger.test.mjs 的样板（new Function('window', src) 复现
 * DSH 模块壳）。驱动器本身不碰 DOM，全部用假 now / 假 timers 手动推进时钟，确定性、
 * 不依赖真实时间。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  VISIBILITY_MESSAGE,
  VISIBILITY_ACK_MESSAGE,
  VISIBILITY_STATES,
  VISIBILITY_DEFAULTS,
} from '../../../l0-foundation/capyclaw-foundation/abi/visibility.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.join(HERE, '..', 'client', 'client.js')

/* ── 装载 window-kit（照 page-ledger 样板；可见性不碰 DOM，无需最小 DOM） ── */
function loadKit() {
  const src = fs.readFileSync(CLIENT, 'utf8')
  let captured = null
  const shell = { __ModuleLoader__: { load(entry) { captured = entry } } }
  // eslint-disable-next-line no-new-func
  new Function('window', src)(shell)
  assert.ok(captured && captured.id === '@capyclaw/window-kit', 'window-kit 应经 __ModuleLoader__.load 注册')
  return captured.factory(() => { throw new Error('window-kit 不应有依赖') })
}

/* ── 假时钟：setTimeout/setInterval 登记到期回调，advance 按时间序确定性触发 ── */
function makeFakeTimers() {
  let now = 0
  let seq = 0
  const tasks = new Map() // id -> { due, fn, every }
  function schedule(fn, ms, repeat) {
    const id = ++seq
    const delay = Math.max(0, Number(ms) || 0)
    tasks.set(id, { due: now + delay, fn, every: repeat ? delay : null })
    return id
  }
  return {
    now: () => now,
    setTimeout(fn, ms) { return schedule(fn, ms, false) },
    clearTimeout(id) { tasks.delete(id) },
    setInterval(fn, ms) { return schedule(fn, ms, true) },
    clearInterval(id) { tasks.delete(id) },
    pending() { return tasks.size },
    /* 推进 ms：把到期回调按 due 升序（同刻按 id）逐个触发，interval 触发后排到下一周期。 */
    advance(ms) {
      const target = now + Math.max(0, ms)
      let guard = 0
      for (;;) {
        if (++guard > 100000) throw new Error('假时钟失控（interval 周期为 0？）')
        let pick = null
        for (const [id, t] of tasks) {
          if (t.due > target) continue
          if (!pick || t.due < pick.t.due || (t.due === pick.t.due && id < pick.id)) pick = { id, t }
        }
        if (!pick) break
        now = pick.t.due
        if (pick.t.every !== null) pick.t.due = now + pick.t.every
        else tasks.delete(pick.id)
        pick.t.fn()
      }
      now = target
    },
  }
}

/* 驱动器测试用小预算，避免推进 120000ms 的真实卸载预算；协议默认值由 parity 钉死。 */
const SMALL = { detachAfterMs: 200, visibilityAckTimeoutMs: 80, hiddenGraceMs: 50 }

function build(overrides = {}) {
  const kit = loadKit()
  const clock = makeFakeTimers()
  const probeState = { shown: true, tabHidden: false, focused: true }
  const sent = []
  const detachCalls = []
  const ackTimeouts = []
  const driver = kit.visibility.createDriver({
    probe: () => ({ shown: probeState.shown, tabHidden: probeState.tabHidden, focused: probeState.focused }),
    send: (s) => sent.push(s),
    onDetach: () => detachCalls.push(clock.now()),
    onAckTimeout: (s) => ackTimeouts.push(s),
    now: clock.now,
    timers: clock,
    defaults: SMALL,
    pollMs: 20,
    ...overrides,
  })
  return { kit, clock, probeState, sent, detachCalls, ackTimeouts, driver }
}

/* ── 1. parity：内联常量与 foundation abi 逐字段一致 ─────────────────── */

test('parity：MESSAGE/ACK_MESSAGE/STATES/DEFAULTS 与 foundation/abi 逐字段一致', () => {
  const { visibility } = loadKit()
  assert.equal(visibility.MESSAGE, VISIBILITY_MESSAGE)
  assert.equal(visibility.ACK_MESSAGE, VISIBILITY_ACK_MESSAGE)
  assert.deepEqual(visibility.STATES, VISIBILITY_STATES)
  assert.deepEqual(visibility.DEFAULTS, VISIBILITY_DEFAULTS)
})

/* ── 2. computeState 全组合 ─────────────────────────────────────────── */

test('computeState：shown/tabHidden/focused 全 8 组合', () => {
  const { visibility } = loadKit()
  const cs = visibility.computeState
  const cases = [
    [{ shown: false, tabHidden: false, focused: false }, 'hidden'],
    [{ shown: false, tabHidden: false, focused: true }, 'hidden'],
    [{ shown: false, tabHidden: true, focused: false }, 'hidden'],
    [{ shown: false, tabHidden: true, focused: true }, 'hidden'],
    [{ shown: true, tabHidden: true, focused: false }, 'hidden'],
    [{ shown: true, tabHidden: true, focused: true }, 'hidden'],
    [{ shown: true, tabHidden: false, focused: false }, 'background'],
    [{ shown: true, tabHidden: false, focused: true }, 'foreground'],
  ]
  for (const [input, want] of cases) {
    assert.equal(cs(input), want, `computeState(${JSON.stringify(input)}) 应为 ${want}`)
  }
})

/* ── 3. createDriver 生命周期（假 now / 假 timers） ──────────────────── */

test('createDriver：start 发初始状态；start 幂等不重发、不新增定时器', () => {
  const { driver, sent, clock } = build()
  driver.start()
  assert.deepEqual(sent, ['foreground'])
  assert.equal(driver.state, 'foreground')
  const pending = clock.pending()
  assert.equal(pending, 2, 'interval + 初始 ack 等待')
  driver.start()
  assert.equal(clock.pending(), pending, '重复 start 不新增定时器')
  assert.deepEqual(sent, ['foreground'], '重复 start 不重发')
  driver.stop()
  assert.equal(clock.pending(), 0)
})

test('createDriver：初始即 hidden 直接提交（无可见→hidden 抖动可言）', () => {
  const { driver, sent, probeState } = build()
  probeState.shown = false
  driver.start()
  assert.equal(driver.state, 'hidden')
  assert.deepEqual(sent, ['hidden'])
  driver.stop()
})

test('createDriver：可见→hidden 去抖，宽限内回可见即取消', () => {
  const { driver, sent, probeState, clock } = build()
  driver.start()
  driver.notifyAck('foreground')
  probeState.shown = false
  driver.tick()
  assert.equal(driver.state, 'foreground', '宽限内仍是 foreground')
  assert.deepEqual(sent, ['foreground'])
  clock.advance(30) // < hiddenGraceMs(50)
  probeState.shown = true
  driver.tick() // 回可见，取消去抖
  clock.advance(200) // 远超过宽限，但已取消
  assert.equal(driver.state, 'foreground')
  assert.deepEqual(sent, ['foreground'], '从未发出 hidden')
  driver.stop()
  assert.equal(clock.pending(), 0)
})

test('createDriver：宽限到期才真正进 hidden', () => {
  const { driver, sent, probeState, clock } = build()
  driver.start()
  driver.notifyAck('foreground')
  probeState.shown = false
  driver.tick() // 挂去抖（due=50）
  clock.advance(49)
  assert.equal(driver.state, 'foreground', '差 1ms 不进 hidden')
  clock.advance(1) // 到 50，去抖到期
  assert.equal(driver.state, 'hidden')
  assert.deepEqual(sent, ['foreground', 'hidden'])
  driver.stop()
  assert.equal(clock.pending(), 0)
})

test('createDriver：hidden 超 detachAfterMs 卸载，onDetach 一次；仍 hidden 不重复；回可见重建', () => {
  const { driver, sent, detachCalls, probeState, clock } = build()
  driver.start()
  driver.notifyAck('foreground')
  probeState.shown = false
  driver.tick()
  clock.advance(50) // 去抖到期 → hidden（hiddenSince=50）
  assert.equal(driver.state, 'hidden')
  driver.notifyAck('hidden')
  clock.advance(200) // now=250 = hiddenSince + detachAfterMs(200)
  driver.tick() // 250-50 >= 200 → detached
  assert.equal(driver.state, 'detached')
  assert.deepEqual(sent, ['foreground', 'hidden', 'detached'])
  assert.equal(detachCalls.length, 1, 'onDetach 恰好一次')
  // 仍 hidden：停在 detached，不重复卸载、不重发
  driver.tick()
  assert.equal(driver.state, 'detached')
  assert.equal(detachCalls.length, 1)
  assert.deepEqual(sent, ['foreground', 'hidden', 'detached'])
  // 回可见：立即重建（rehydrate，P4）
  probeState.shown = true
  driver.tick()
  assert.equal(driver.state, 'foreground')
  assert.deepEqual(sent, ['foreground', 'hidden', 'detached', 'foreground'])
  driver.stop()
  assert.equal(clock.pending(), 0)
})

test('createDriver：ack 超时触发 onAckTimeout 一次', () => {
  const { driver, ackTimeouts, clock } = build()
  driver.start() // foreground，ack 等待 80ms
  assert.deepEqual(ackTimeouts, [])
  clock.advance(80)
  assert.deepEqual(ackTimeouts, ['foreground'])
  clock.advance(500)
  assert.deepEqual(ackTimeouts, ['foreground'], '只触发一次')
  driver.stop()
  assert.equal(clock.pending(), 0)
})

test('createDriver：notifyAck 取消对应 ack 超时', () => {
  const { driver, ackTimeouts, clock } = build()
  driver.start()
  driver.notifyAck('foreground')
  clock.advance(500)
  assert.deepEqual(ackTimeouts, [], '已回执，不超时')
  driver.stop()
  assert.equal(clock.pending(), 0)
})

test('createDriver：notifyAck 只取消对应状态的等待（别的状态不动）', () => {
  const { driver, ackTimeouts, clock } = build()
  driver.start() // pending ack 是 foreground
  driver.notifyAck('hidden') // 不匹配，不应取消
  clock.advance(80)
  assert.deepEqual(ackTimeouts, ['foreground'])
  driver.stop()
})

test('createDriver：hidden→foreground 立即，无去抖', () => {
  const { driver, sent, probeState, clock } = build()
  driver.start()
  driver.notifyAck('foreground')
  probeState.shown = false
  driver.tick()
  clock.advance(50) // hidden
  assert.equal(driver.state, 'hidden')
  driver.notifyAck('hidden')
  probeState.shown = true
  driver.tick() // 立即回 foreground
  assert.equal(driver.state, 'foreground')
  assert.deepEqual(sent, ['foreground', 'hidden', 'foreground'])
  driver.stop()
  assert.equal(clock.pending(), 0)
})

test('createDriver：background 档（可见非焦点）立即；background→hidden 也走去抖；tabHidden 判 hidden', () => {
  const { driver, sent, probeState, clock } = build()
  driver.start()
  driver.notifyAck('foreground')
  probeState.focused = false
  driver.tick() // foreground→background 立即
  assert.equal(driver.state, 'background')
  assert.deepEqual(sent, ['foreground', 'background'])
  driver.notifyAck('background')
  probeState.tabHidden = true
  driver.tick() // background→hidden 去抖
  assert.equal(driver.state, 'background', '宽限内仍 background')
  clock.advance(50)
  assert.equal(driver.state, 'hidden')
  assert.deepEqual(sent, ['foreground', 'background', 'hidden'])
  driver.stop()
  assert.equal(clock.pending(), 0)
})

test('createDriver：stop 清掉全部定时器、幂等，stop 后 tick/advance 不再挂定时器', () => {
  const { driver, probeState, clock } = build()
  driver.start()
  probeState.shown = false
  driver.tick() // 挂去抖
  assert.ok(clock.pending() >= 3, 'interval + grace + ack 都在')
  driver.stop()
  assert.equal(clock.pending(), 0)
  driver.stop() // 幂等
  assert.equal(clock.pending(), 0)
  driver.tick() // stop 后不应再挂定时器
  assert.equal(clock.pending(), 0)
  clock.advance(1000)
  assert.equal(clock.pending(), 0)
})

test('createDriver：defaults 部分覆盖，未覆盖项回落协议默认', () => {
  const kit = loadKit()
  const clock = makeFakeTimers()
  const ackTimeouts = []
  const probeState = { shown: true, tabHidden: false, focused: true }
  const driver = kit.visibility.createDriver({
    probe: () => ({ shown: probeState.shown, tabHidden: probeState.tabHidden, focused: probeState.focused }),
    send: () => {},
    onAckTimeout: (s) => ackTimeouts.push(s),
    now: clock.now,
    timers: clock,
    defaults: { hiddenGraceMs: 10 }, // 只覆盖去抖；ack 用协议默认 1500
    pollMs: 20,
  })
  driver.start()
  clock.advance(100) // 远小于默认 ack 1500
  assert.deepEqual(ackTimeouts, [], 'ack 用默认 1500，100ms 不超时')
  probeState.shown = false
  driver.tick()
  clock.advance(10) // 覆盖后的去抖 10ms
  assert.equal(driver.state, 'hidden', '去抖用覆盖值 10')
  driver.stop()
  assert.equal(clock.pending(), 0)
})