/**
 * 内核可见性订阅器（client/visibility.js）契约。
 * ① 与 abi/visibility.mjs 的协议常量逐项一致——改协议必须两边一起改；
 * ② 状态机行为与表面生命周期标准 §5 一致（语义移植自 mail 的 ui-visibility 测试）；
 * ③ 内核呈现面助手把本文件作为唯一真源提供给每个工作台挂载点（GET /visibility.js）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import {
  SURFACE_LIFECYCLE_VERSION,
  VISIBILITY_MESSAGE,
  VISIBILITY_ACK_MESSAGE,
  VISIBILITY_STATES,
  SESSION_MESSAGE,
  SESSION_ACK_MESSAGE,
  SESSION_EVENT,
} from '../abi/visibility.mjs'
import { attachSurface } from '../lib/workbench/surface.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SOURCE = fs.readFileSync(path.join(HERE, '..', 'client', 'visibility.js'), 'utf8')
const ORIGIN = 'http://127.0.0.1:5686'

function load({ origin = ORIGIN, pathname = '', search = '', hash = '' } = {}) {
  const listeners = new Map()
  const errors = []
  const historyCalls = []
  const window = {
    location: { origin, pathname, search, hash },
    history: {
      state: { keep: 1 },
      replaceState(state, title, url) {
        historyCalls.push({ state, title, url })
        const at = url.indexOf('?')
        window.location.pathname = at < 0 ? url : url.slice(0, at)
      },
    },
    console: { error(...args) { errors.push(args) } },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
  }
  const context = vm.createContext({ window, location: window.location, console: window.console })
  vm.runInContext(SOURCE, context, { filename: 'visibility.js' })
  return {
    api: window.CapyclawVisibility,
    window,
    errors,
    historyCalls,
    dispatch(type, event) { for (const fn of [...(listeners.get(type) || [])]) fn(event) },
    listenerCount: (type) => (listeners.get(type) || new Set()).size,
  }
}

function fakeHooks(overrides = {}) {
  const calls = []
  const hooks = {
    onVisibility: (state) => calls.push(`onVisibility:${state}`),
    suspendRender: () => calls.push('suspendRender'),
    resumeRender: () => calls.push('resumeRender'),
    rehydrate: () => calls.push('rehydrate'),
    ...overrides,
  }
  return { hooks, calls }
}

function visibilityEvent(state, { origin = ORIGIN, sid = 's1', source = null } = {}) {
  const acks = []
  const postMessage = (message, targetOrigin) => acks.push({ message, targetOrigin })
  return {
    event: { origin, source: source || { postMessage }, data: { type: VISIBILITY_MESSAGE, state, sid } },
    acks,
  }
}

test('协议常量与 abi/visibility.mjs 逐项一致', () => {
  const { api } = load()
  assert.equal(api.VERSION, SURFACE_LIFECYCLE_VERSION)
  assert.equal(api.MESSAGE, VISIBILITY_MESSAGE)
  assert.equal(api.ACK_MESSAGE, VISIBILITY_ACK_MESSAGE)
  assert.deepEqual(Array.from(api.STATES), [...VISIBILITY_STATES])
  assert.equal(api.SESSION_MESSAGE, SESSION_MESSAGE)
  assert.equal(api.SESSION_ACK_MESSAGE, SESSION_ACK_MESSAGE)
  assert.equal(api.SESSION_EVENT, SESSION_EVENT)
  assert.equal(typeof api.attach, 'function')
})

test('就地换会话：登记即生效、更新 window.__CAPYCLAW_SESSION_ID__、派发事件、回 ack', () => {
  const events = []
  const loaded = load()
  const { api, window, dispatch } = loaded
  window.dispatchEvent = (ev) => { events.push(`${ev.type}:${ev.detail.sid}:${ev.detail.changed}`) }
  window.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init.detail } }
  /* 不 attach 也要能应答：脚本是内核按挂载点统一下发的，表面零代码获得就地换会话。 */
  assert.equal(api.session, '')
  const acks = []
  const source = { postMessage: (message, targetOrigin) => acks.push({ message, targetOrigin }) }
  dispatch('message', { origin: ORIGIN, source, data: { type: SESSION_MESSAGE, sid: 'sid-B' } })
  assert.equal(api.session, 'sid-B')
  assert.equal(window.__CAPYCLAW_SESSION_ID__, 'sid-B')
  assert.deepEqual(events, [`${SESSION_EVENT}:sid-B:true`])
  assert.deepEqual(JSON.parse(JSON.stringify(acks)), [{ message: { type: SESSION_ACK_MESSAGE, sid: 'sid-B' }, targetOrigin: ORIGIN }])
  /* 同一 sid 重复告知：仍回执（宿主可能重发），但不再派发事件 / 不调钩子。 */
  dispatch('message', { origin: ORIGIN, source, data: { type: SESSION_MESSAGE, sid: 'sid-B' } })
  assert.equal(acks.length, 2)
  assert.equal(events.length, 1)
  /* onSession 钩子随 attach 登记，随 dispose 摘掉。 */
  const seen = []
  const handle = api.attach({ onSession: (sid, changed) => seen.push(`${sid}:${changed}`) })
  dispatch('message', { origin: ORIGIN, source, data: { type: SESSION_MESSAGE, sid: 'sid-C' } })
  assert.deepEqual(seen, ['sid-C:true'])
  assert.equal(events[1], `${SESSION_EVENT}:sid-C:true`)
  handle.dispose()
  dispatch('message', { origin: ORIGIN, source, data: { type: SESSION_MESSAGE, sid: 'sid-D' } })
  assert.deepEqual(seen, ['sid-C:true'], 'dispose 后不再通知该钩子')
  /* 非同源 / 缺 sid / 非字符串 sid：丢弃不回执。 */
  const before = acks.length
  dispatch('message', { origin: 'http://evil', source, data: { type: SESSION_MESSAGE, sid: 'sid-E' } })
  dispatch('message', { origin: ORIGIN, source, data: { type: SESSION_MESSAGE, sid: '' } })
  dispatch('message', { origin: ORIGIN, source, data: { type: SESSION_MESSAGE, sid: 42 } })
  dispatch('message', { origin: ORIGIN, source, data: { type: SESSION_MESSAGE, sid: '   ' } })
  dispatch('message', { origin: ORIGIN, source, data: { type: SESSION_MESSAGE, sid: 'a/b' } })
  assert.equal(acks.length, before)
  assert.equal(api.session, 'sid-D')
})

test('就地换会话：地址里的 /s/<old>/ 会话段改写成新 sid，baseURI 跟着走；无会话段不动', () => {
  const loaded = load({ pathname: '/capyclaw/browser/s/sid-old/', search: '?x=1', hash: '#h' })
  const { window, dispatch, historyCalls } = loaded
  const source = { postMessage() {} }
  dispatch('message', { origin: ORIGIN, source, data: { type: SESSION_MESSAGE, sid: 'sid-new' } })
  assert.equal(window.location.pathname, '/capyclaw/browser/s/sid-new/')
  assert.equal(historyCalls.length, 1)
  assert.equal(historyCalls[0].url, '/capyclaw/browser/s/sid-new/?x=1#h')
  assert.equal(historyCalls[0].state, window.history.state, '保留原 history.state')
  /* 同一 sid 重复告知：不再改写地址。 */
  dispatch('message', { origin: ORIGIN, source, data: { type: SESSION_MESSAGE, sid: 'sid-new' } })
  assert.equal(historyCalls.length, 1)
  /* 没有会话段的挂载点（不按会话分片的工作台）：不动地址。 */
  const plain = load({ pathname: '/capyclaw/mail/' })
  plain.dispatch('message', { origin: ORIGIN, source, data: { type: SESSION_MESSAGE, sid: 'sid-x' } })
  assert.equal(plain.historyCalls.length, 0)
  assert.equal(plain.window.location.pathname, '/capyclaw/mail/')
})

test('hidden：挂起渲染面、通知状态、回 ack', () => {
  const { api, dispatch } = load()
  const { hooks, calls } = fakeHooks()
  const handle = api.attach(hooks)
  const { event, acks } = visibilityEvent('hidden', { sid: 'sid-7' })
  dispatch('message', event)
  assert.deepEqual(calls, ['suspendRender', 'onVisibility:hidden'])
  assert.equal(handle.suspended, true)
  /* vm 上下文里创建的对象原型不同，deepStrictEqual 会判「结构相同但引用不等」：先过一遍 JSON。 */
  assert.deepEqual(JSON.parse(JSON.stringify(acks)), [{ message: { type: VISIBILITY_ACK_MESSAGE, state: 'hidden', sid: 'sid-7' }, targetOrigin: ORIGIN }])
})

test('detached 在 hidden 之后不重复挂起；background 不挂起且会恢复渲染面', () => {
  const { api, dispatch } = load()
  const { hooks, calls } = fakeHooks()
  api.attach(hooks)
  dispatch('message', visibilityEvent('hidden').event)
  dispatch('message', visibilityEvent('detached').event)
  assert.deepEqual(calls, ['suspendRender', 'onVisibility:hidden', 'onVisibility:detached'])
  calls.length = 0
  const fresh = fakeHooks()
  api.attach(fresh.hooks)
  dispatch('message', visibilityEvent('background').event)
  dispatch('message', visibilityEvent('hidden').event)
  dispatch('message', visibilityEvent('background').event)
  assert.deepEqual(fresh.calls, ['onVisibility:background', 'suspendRender', 'onVisibility:hidden', 'resumeRender', 'onVisibility:background'])
})

test('回前台：先恢复渲染面、再补数据、最后通知状态；未挂起时重复前台不补数据', () => {
  const { api, dispatch } = load()
  const { hooks, calls } = fakeHooks()
  api.attach(hooks)
  dispatch('message', visibilityEvent('hidden').event)
  const { event, acks } = visibilityEvent('foreground', { sid: 'sid-9' })
  dispatch('message', event)
  assert.deepEqual(calls, ['suspendRender', 'onVisibility:hidden', 'resumeRender', 'rehydrate', 'onVisibility:foreground'])
  assert.equal(acks[0].message.sid, 'sid-9')
  calls.length = 0
  dispatch('message', visibilityEvent('foreground').event)
  assert.deepEqual(calls, ['onVisibility:foreground'], '未再挂起，重复 foreground 只通知状态，不调 rehydrate')
})

test('首次收到 foreground（没有经过 hidden）不调用 rehydrate：初装只是状态同步', () => {
  const { api, dispatch } = load()
  const { hooks, calls } = fakeHooks()
  const handle = api.attach(hooks)
  dispatch('message', visibilityEvent('foreground').event)
  assert.deepEqual(calls, ['onVisibility:foreground'])
  assert.equal(handle.suspended, false)
  /* background 也不挂起；再回 foreground 仍不补数据（没挂起过）。 */
  calls.length = 0
  dispatch('message', visibilityEvent('background').event)
  dispatch('message', visibilityEvent('foreground').event)
  assert.deepEqual(calls, ['onVisibility:background', 'onVisibility:foreground'])
  /* 真挂起后回前台才补数据。 */
  calls.length = 0
  dispatch('message', visibilityEvent('detached').event)
  dispatch('message', visibilityEvent('foreground').event)
  assert.deepEqual(calls, ['suspendRender', 'onVisibility:detached', 'resumeRender', 'rehydrate', 'onVisibility:foreground'])
})

test('跨源报文、非本协议报文、非法状态一律丢弃且不回 ack', () => {
  const { api, dispatch } = load()
  const { hooks, calls } = fakeHooks()
  api.attach(hooks)
  const foreign = visibilityEvent('hidden', { origin: 'http://evil.example' })
  dispatch('message', foreign.event)
  dispatch('message', { origin: ORIGIN, source: { postMessage() {} }, data: { type: 'capyclaw:embed:init', state: 'hidden' } })
  dispatch('message', { origin: ORIGIN, source: { postMessage() {} }, data: { type: VISIBILITY_MESSAGE, state: 'minimized' } })
  dispatch('message', null)
  assert.deepEqual(calls, [])
  assert.deepEqual(foreign.acks, [])
})

test('真实卸载：停渲染面并摘掉监听；bfcache 冻结（persisted）保持原样', () => {
  const { api, dispatch, listenerCount } = load()
  const { hooks, calls } = fakeHooks()
  const handle = api.attach(hooks)
  /* 1 只本订阅者的可见性监听 + 1 只内核「就地换会话」监听（脚本加载即登记）。 */
  assert.equal(listenerCount('message'), 2)
  dispatch('pagehide', { persisted: true })
  assert.deepEqual(calls, [])
  assert.equal(handle.disposed, false)
  dispatch('pagehide', {})
  assert.deepEqual(calls, ['suspendRender'])
  assert.equal(handle.disposed, true)
  assert.equal(listenerCount('message'), 0)
  assert.equal(listenerCount('pagehide'), 0)
  dispatch('message', visibilityEvent('foreground').event)
  assert.deepEqual(calls, ['suspendRender'])
})

test('dispose 幂等；钩子缺失不报错', () => {
  const { api, dispatch, listenerCount } = load()
  const handle = api.attach({})
  assert.doesNotThrow(() => dispatch('message', visibilityEvent('foreground').event))
  handle.dispose()
  handle.dispose()
  /* dispose 摘掉的是本订阅者的监听；内核那只「就地换会话」监听随页面存活（pagehide 才摘）。 */
  assert.equal(listenerCount('message'), 1)
  assert.equal(handle.disposed, true)
})

test('钩子抛错不中断可见性处理，也不吞 ack', () => {
  const { api, dispatch, errors } = load()
  const { hooks } = fakeHooks({ suspendRender() { throw new Error('boom') } })
  api.attach(hooks)
  const { event, acks } = visibilityEvent('hidden')
  dispatch('message', event)
  assert.equal(acks.length, 1)
  assert.equal(errors.length, 1)
})

/* ── 内核呈现面助手：/visibility.js 的唯一真源就是上面这份文件 ───────────────── */

function fakeApp() {
  const routes = new Map()
  return {
    routes,
    get(routePath, handler) { routes.set(routePath, handler) },
    async call(routePath) {
      const out = { status: null, headers: null, body: null }
      await routes.get(routePath)({}, {
        writeHead(status, headers) { out.status = status; out.headers = headers },
        end(body) { out.body = body },
      })
      return out
    },
  }
}

test('attachSurface：/embed.js、/visibility.js、/api/surface 三件由内核提供', async () => {
  const app = fakeApp()
  const info = attachSurface(app, { suite: 'demo', embedPath: '/' })
  assert.equal(info.surfaceLifecycleVersion, SURFACE_LIFECYCLE_VERSION)

  const visibility = await app.call('/visibility.js')
  assert.equal(visibility.status, 200)
  assert.match(visibility.headers['content-type'], /javascript/)
  assert.equal(visibility.body, SOURCE)

  const embed = await app.call('/embed.js')
  assert.equal(embed.status, 200)
  assert.match(embed.body, /CapyclawEmbed/)

  const surface = await app.call('/api/surface')
  assert.equal(surface.status, 200)
  const body = JSON.parse(surface.body)
  assert.equal(body.ok, true)
  assert.equal(body.suite, 'demo')
  assert.equal(body.embeddable, true)
  assert.equal(body.surfaceLifecycleVersion, SURFACE_LIFECYCLE_VERSION)
})
