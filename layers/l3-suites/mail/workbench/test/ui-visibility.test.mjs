import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const uiDir = path.join(here, '..', 'ui')
const SOURCE = readFileSync(path.join(uiDir, 'visibility.js'), 'utf8')

/* 协议常量的第二份真源（第一份是 layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs）。
   UI 无构建、原样拷贝，只能内联；这份测试负责钉死两边不许漂。 */
const CONTRACT = {
  MESSAGE: 'capyclaw:workbench:visibility',
  ACK_MESSAGE: 'capyclaw:workbench:visibility-ack',
  STATES: ['foreground', 'background', 'hidden', 'detached'],
  VERSION: '1.0.0',
}

const ABI = path.join(here, '..', '..', '..', '..', 'layers', 'l0-foundation', 'capyclaw-foundation', 'abi', 'visibility.mjs')

function readAbiConstants() {
  if (!existsSync(ABI)) return null
  const src = readFileSync(ABI, 'utf8')
  const pick = (name) => {
    const quoted = src.match(new RegExp(`${name}\\s*=\\s*'([^']+)'`))
    return quoted ? quoted[1] : null
  }
  const listed = src.match(/VISIBILITY_STATES\s*=\s*\[([^\]]+)\]/)
  return {
    MESSAGE: pick('VISIBILITY_MESSAGE'),
    ACK_MESSAGE: pick('VISIBILITY_ACK_MESSAGE'),
    VERSION: pick('SURFACE_LIFECYCLE_VERSION'),
    STATES: listed ? [...listed[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : null,
  }
}

/** 在沙箱里跑 UI 订阅器，返回 window 门面与事件分发器。 */
function loadUi(origin = 'http://localhost:6434') {
  const listeners = new Map()
  const window = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(fn)
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type)
      if (!list) return
      const at = list.indexOf(fn)
      if (at >= 0) list.splice(at, 1)
    },
    location: { origin },
  }
  const context = vm.createContext({ window, location: window.location, console })
  vm.runInContext(SOURCE, context, { filename: 'ui/visibility.js' })

  const dispatch = (type, event) => {
    for (const fn of [...(listeners.get(type) || [])]) fn(event)
  }
  return { window, api: window.CapyclawVisibility, listeners, dispatch }
}

function fakeHooks() {
  const calls = []
  const acks = []
  return {
    calls,
    acks,
    hooks: {
      onVisibility: (state) => calls.push(`onVisibility:${state}`),
      suspendRender: () => calls.push('suspendRender'),
      resumeRender: () => calls.push('resumeRender'),
      rehydrate: () => calls.push('rehydrate'),
    },
    source: { postMessage: (message, targetOrigin) => acks.push({ message, targetOrigin }) },
  }
}

function visibilityEvent(state, { origin = 'http://localhost:6434', sid = 'sid-1', source } = {}) {
  return { origin, data: { type: CONTRACT.MESSAGE, state, sid }, source }
}

test('协议常量与 abi 第二份真源一致（含版本）', () => {
  assert.match(SOURCE, new RegExp(`'${CONTRACT.MESSAGE}'`))
  assert.match(SOURCE, new RegExp(`'${CONTRACT.ACK_MESSAGE}'`))
  for (const state of CONTRACT.STATES) assert.match(SOURCE, new RegExp(`'${state}'`))
  assert.match(SOURCE, /headlessObservation/i, '注释需保留无头观察的边界说明')

  const abi = readAbiConstants()
  if (!abi) return // 脱离 monorepo 跑（产物副本）时只校验上面的契约字面量
  assert.equal(abi.MESSAGE, CONTRACT.MESSAGE)
  assert.equal(abi.ACK_MESSAGE, CONTRACT.ACK_MESSAGE)
  assert.deepEqual(abi.STATES, CONTRACT.STATES)
  assert.equal(abi.VERSION, CONTRACT.VERSION)
})

test('hidden 挂起渲染面，并回 ack（形状与宿主约定一致）', () => {
  const { api, dispatch } = loadUi()
  const h = fakeHooks()
  const handle = api.attach(h.hooks)

  dispatch('message', visibilityEvent('hidden', { source: h.source }))

  assert.deepEqual(h.calls, ['suspendRender', 'onVisibility:hidden'])
  assert.equal(handle.suspended, true)
  assert.equal(h.acks.length, 1)
  /* ack 是 vm 上下文里造的对象（跨 realm），逐字段比对而不是 deepStrictEqual。 */
  const ack = h.acks[0].message
  assert.equal(ack.type, CONTRACT.ACK_MESSAGE)
  assert.equal(ack.state, 'hidden')
  assert.equal(ack.sid, 'sid-1')
  assert.equal(h.acks[0].targetOrigin, 'http://localhost:6434')
})

test('detached 同样挂起；background 不挂起', () => {
  const { api, dispatch } = loadUi()
  const h = fakeHooks()
  const handle = api.attach(h.hooks)

  dispatch('message', visibilityEvent('background', { source: h.source }))
  assert.equal(handle.suspended, false)
  assert.deepEqual(h.calls, ['onVisibility:background'], 'background 只失焦，渲染面仍在')

  dispatch('message', visibilityEvent('detached', { source: h.source }))
  assert.equal(handle.suspended, true)
  assert.deepEqual(h.calls.slice(1), ['suspendRender', 'onVisibility:detached'])
})

test('回到前台先恢复渲染面再 rehydrate，且 ack 带上同一 sid', () => {
  const { api, dispatch } = loadUi()
  const h = fakeHooks()
  api.attach(h.hooks)

  dispatch('message', visibilityEvent('hidden', { source: h.source, sid: 's-9' }))
  h.calls.length = 0
  h.acks.length = 0
  dispatch('message', visibilityEvent('foreground', { source: h.source, sid: 's-10' }))

  assert.deepEqual(h.calls, ['resumeRender', 'rehydrate', 'onVisibility:foreground'], 'rehydrate 必须在 resumeRender 之后')
  const ack = h.acks[0].message
  assert.equal(ack.type, CONTRACT.ACK_MESSAGE)
  assert.equal(ack.state, 'foreground')
  assert.equal(ack.sid, 's-10')
})

test('同态重复消息幂等：不重复停/起', () => {
  const { api, dispatch } = loadUi()
  const h = fakeHooks()
  const handle = api.attach(h.hooks)

  dispatch('message', visibilityEvent('hidden', { source: h.source }))
  dispatch('message', visibilityEvent('hidden', { source: h.source }))
  dispatch('message', visibilityEvent('foreground', { source: h.source }))
  dispatch('message', visibilityEvent('foreground', { source: h.source }))

  /* onVisibility 是观测钩子：每条合法消息都调一次；suspend/resume 才做幂等。 */
  assert.deepEqual(h.calls, [
    'suspendRender', 'onVisibility:hidden', 'onVisibility:hidden',
    'resumeRender', 'rehydrate', 'onVisibility:foreground',
    'rehydrate', 'onVisibility:foreground',
  ])
  assert.equal(handle.suspended, false)
})

test('跨源消息一律丢弃：不挂起、不回 ack', () => {
  const { api, dispatch } = loadUi('http://localhost:6434')
  const h = fakeHooks()
  api.attach(h.hooks)

  dispatch('message', visibilityEvent('hidden', { origin: 'https://evil.example', source: h.source }))

  assert.deepEqual(h.calls, [])
  assert.equal(h.acks.length, 0)
})

test('非法报文丢弃：错 type、未知 state、无 data 都不回 ack', () => {
  const { api, dispatch } = loadUi()
  const h = fakeHooks()
  api.attach(h.hooks)

  dispatch('message', { origin: 'http://localhost:6434', data: { type: 'other:message', state: 'hidden', sid: 'x' }, source: h.source })
  dispatch('message', visibilityEvent('minimized', { source: h.source }))
  dispatch('message', { origin: 'http://localhost:6434', data: null, source: h.source })
  dispatch('message', null)

  assert.deepEqual(h.calls, [])
  assert.equal(h.acks.length, 0)
})

test('pagehide（真实卸载）摘监听并挂起；bfcache 冻结保持原样', () => {
  const { api, dispatch, listeners } = loadUi()
  const h = fakeHooks()
  api.attach(h.hooks)

  dispatch('pagehide', { persisted: true })
  assert.deepEqual(h.calls, [], 'bfcache 冻结不动渲染面')

  dispatch('pagehide', { persisted: false })
  assert.deepEqual(h.calls, ['suspendRender'])
  assert.equal((listeners.get('message') || []).length, 0, '卸载后不再响应可见性消息')
  assert.equal((listeners.get('pagehide') || []).length, 0)
})

test('dispose 可重复调用，且之后不再处理消息', () => {
  const { api, dispatch } = loadUi()
  const h = fakeHooks()
  const handle = api.attach(h.hooks)

  handle.dispose()
  handle.dispose()
  dispatch('message', visibilityEvent('hidden', { source: h.source }))

  assert.deepEqual(h.calls, [])
  assert.equal(handle.disposed, true)
})

test('钩子自身抛错不中断可见性处理与 ack', () => {
  const { api, dispatch } = loadUi()
  const acks = []
  const source = { postMessage: (m, o) => acks.push({ m, o }) }
  const handle = api.attach({
    suspendRender: () => { throw new Error('renderer boom') },
    onVisibility: () => { throw new Error('observer boom') },
  })

  dispatch('message', visibilityEvent('hidden', { source }))

  assert.equal(handle.suspended, true)
  assert.equal(acks.length, 1)
})