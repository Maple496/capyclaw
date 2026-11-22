import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { test } from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'client', 'client.js'), 'utf8')

/**
 * 在 vm 沙箱里装载浏览器半，用假定时器/假 sidebar store 驱动保活逻辑。
 * 关键回归：lastCheckTime 未声明会让 checkAndRevive 抛 ReferenceError 被吞，
 * 复活保活整条失效——这里断言关闭后能复活、且不刷「保活检查失败」告警。
 */
function harness({ tuning = {}, boot = { url: 'http://127.0.0.1:39600/' } } = {}) {
  const intervals = []
  const timeouts = []
  const listeners = []
  const warns = []
  const mountedSubs = []
  const tabsSubs = []
  let closeHandler = null
  let closeUnregistered = false
  let mountedSession = 's1'
  let tabs = []
  let tabSeq = 0

  const sandbox = {
    console: {
      warn: (...a) => warns.push(a.map(String).join(' ')),
      log: () => {}, error: (...a) => warns.push(a.map(String).join(' ')),
    },
    Date,
    Math,
    JSON,
    Set, Map, Array, Object, String, Number, Boolean, RegExp, Error,
    parseInt, parseFloat, isNaN,
    setTimeout: (fn, ms) => { const id = timeouts.length; timeouts.push({ fn, ms, cleared: false }); return id },
    clearTimeout: (id) => { if (timeouts[id]) timeouts[id].cleared = true },
    setInterval: (fn, ms) => { const id = intervals.length; intervals.push({ fn, ms, cleared: false }); return id },
    clearInterval: (id) => { if (intervals[id]) intervals[id].cleared = true },
    requestIdleCallback: (fn) => { fn(); return 1 },
    getComputedStyle: () => ({ backgroundColor: 'rgba(0, 0, 0, 0)' }),
    document: {
      addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture, removed: false }),
      removeEventListener: (type, fn, capture) => {
        const hit = listeners.find((l) => l.type === type && l.fn === fn && l.capture === capture && !l.removed)
        if (hit) hit.removed = true
      },
      querySelectorAll: () => [],
      body: {},
    },
  }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox
  sandbox.__DSH_PORT_SIDEBAR__ = boot
  sandbox.__DSH_PORT_SIDEBAR_TUNING__ = Object.assign({
    retry2Ms: 0, retry3Ms: 0, checkIntervalMs: 0, pendingOpenMs: 0,
    reviveCooldownMs: 0, maxFailuresPerSession: 5, collapseGate: false,
  }, tuning)

  let captured = null
  sandbox.__ModuleLoader__ = { load: (mod) => { captured = mod } }
  // window.__ModuleLoader__ 与裸 __ModuleLoader__ 都要可达
  sandbox.window.__ModuleLoader__ = sandbox.__ModuleLoader__

  vm.createContext(sandbox)
  vm.runInContext(SRC, sandbox, { filename: 'client.js' })
  assert.ok(captured, 'factory 应被 __ModuleLoader__.load 捕获')

  const reactStub = { createElement: (type, props, ...children) => ({ type, props, children }) }
  const exports = captured.factory((name) => {
    if (name === 'react') return reactStub
    throw new Error('unexpected require: ' + name)
  })

  const sidebar = {
    mounted: {
      getSnapshot: () => mountedSession,
      subscribe: (fn) => { mountedSubs.push(fn); return () => { const i = mountedSubs.indexOf(fn); if (i >= 0) mountedSubs.splice(i, 1) } },
    },
    openTabs: {
      getSnapshot: () => tabs,
      subscribe: (fn) => { tabsSubs.push(fn); return () => { const i = tabsSubs.indexOf(fn); if (i >= 0) tabsSubs.splice(i, 1) } },
    },
    openTab: (kind) => { tabs.push({ sessionId: mountedSession, kind, tabId: 'tab-' + (++tabSeq) }) },
    registerCloseHandler: (kind, fn) => { closeHandler = fn; return () => { closeUnregistered = true } },
    isExpanded: () => true,
  }

  const disposers = []
  const ctx = {
    sidebarRight: sidebar,
    sidebarRightTabs: { register: () => () => {} },
    slots: { inject: (_n, fn) => fn(), register: () => () => {} },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
  }

  exports.apply(ctx)

  // 找到保活轮询定时器（步长 = checkIntervalMs）并手动驱动
  const driveCheck = () => {
    const step = sandbox.__DSH_PORT_SIDEBAR_TUNING__.checkIntervalMs
    const t = intervals.find((i) => i.ms === step && !i.cleared)
    assert.ok(t, '应存在保活轮询定时器')
    t.fn()
  }

  return {
    sandbox, warns, intervals, timeouts, listeners, disposers,
    driveCheck,
    diag: () => sandbox.__DSH_PORT_SIDEBAR_DEBUG__,
    tabs: () => tabs,
    setMounted: (id) => { mountedSession = id },
    setTabs: (t) => { tabs = t },
    close: (id) => { if (closeHandler) closeHandler(id) },
    dispose: () => { for (const d of disposers) d() },
    state: () => ({ mountedSubs: mountedSubs.length, tabsSubs: tabsSubs.length, closeUnregistered }),
  }
}

test('关闭后能复活，且无 ReferenceError 告警刷屏（lastCheckTime 回归）', () => {
  const h = harness()
  h.driveCheck() // 首次打开
  assert.equal(h.tabs().length, 1, '首次应打开一个自有 tab')
  assert.equal(h.diag().opened, 1)

  // 模拟用户关闭：清单移除 + 关闭钩子
  h.setTabs([])
  h.close('s1')
  h.driveCheck() // 应复活
  assert.equal(h.tabs().length, 1, '关闭后应被复活重开')
  assert.ok(h.diag().revives >= 1, 'revives 计数应增加')
  assert.ok(!h.warns.some((w) => w.includes('保活检查失败')), '不应出现被吞的 ReferenceError 告警: ' + JSON.stringify(h.warns))
  h.dispose()
})

test('keepAlive=false 时不复活', () => {
  const h = harness({ boot: { url: 'http://127.0.0.1:39600/', keepAlive: false } })
  h.driveCheck()
  h.setTabs([])
  h.close('s1')
  h.driveCheck()
  assert.equal(h.tabs().length, 0, '关闭保活后不应重开')
  assert.equal(h.diag().revives, 0)
  h.dispose()
})

test('卸载对称释放：定时器/监听/订阅/关闭钩子全部清理', () => {
  const h = harness()
  h.driveCheck()
  h.dispose()
  assert.ok(h.intervals.every((i) => i.cleared), '所有 interval 应被 clear')
  assert.ok(h.timeouts.every((t) => t.cleared), '所有 timeout 应被 clear')
  assert.ok(h.listeners.filter((l) => l.type === 'click').every((l) => l.removed), 'click 监听应被移除')
  const s = h.state()
  assert.equal(s.mountedSubs, 0, 'mounted 订阅应退订')
  assert.equal(s.tabsSubs, 0, 'openTabs 订阅应退订')
  assert.equal(s.closeUnregistered, true, '关闭钩子应注销')
  // 卸载后再驱动不应复活/报错
  h.setTabs([])
  const before = h.diag().revives
  for (const i of h.intervals) if (!i.cleared) i.fn()
  assert.equal(h.diag().revives, before)
})

test('观测态 map 有界：大量会话后 tracked 不超过上限+1', () => {
  const h = harness()
  for (let i = 0; i < 300; i++) {
    h.setMounted('sess-' + i)
    h.setTabs([])
    h.driveCheck()
  }
  const tracked = h.diag().snapshot().tracked
  assert.ok(tracked <= 257, 'tracked 应有界（<=256+1），实际 ' + tracked)
  // ensured 去重集合保留（不驱逐），证明只清观测态
  assert.ok(h.diag().snapshot().ensured.length >= 257, 'ensured 认领集合应保留')
  h.dispose()
})
