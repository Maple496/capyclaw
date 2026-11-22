/**
 * 跨会话隔离回归（2026-11-17 串写事故）：
 * 就地换会话 A→B 时，已 stop 的旧 A client 的在飞 /watch 长轮询会在 stop() 之后落地。
 * 若它继续把 A 的 deck load 进**共享 adapter**（window.PptApp），就会触发新 B client
 * 的 onChange 镜像，经 /state 把 A 的内容写进 B 的 store——B 没下指令却变成 A 的样子。
 *
 * 钉住：已停的 client 绝不再碰共享 adapter（pumpOnce 每个 await 后重查 stopped）。
 * 共享 adapter + 两 client 模拟就地换会话；正向对照证明 onChange→pushState 镜像链路真实存在。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createEditorClient } from '../src/client/index.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
function defer() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/* 真实 fetch 认 AbortSignal：stop() abort 后在飞请求立刻 reject。
 * 假 api 必须同样认 signal，否则 stop() 的排水（await 在飞 pump/shoot）会永远等不到
 * settle——这正是 client 加固 A（结构化取消）要在测试里被真实 exercised 的地方。 */
function withSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DOMException('The operation was aborted.', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/* 共享 adapter：模拟 window.PptApp——load 会触发 change（回声的源头）。 */
function makeSharedAdapter() {
  const subs = new Set()
  const adapter = {
    current: null,
    loads: [],
    async load(deck) {
      adapter.current = deck
      adapter.loads.push(deck)
      for (const handler of [...subs]) handler()
    },
    /* pushState 里 adapter.dump() 不被 await——真实 adapter 的 dump 是同步的。 */
    dump() { return adapter.current },
    async apply(cmds) { return (cmds || []).length },
    async applyUi() {},
    async renderScreenshot() { return 'data:,' },
    isMounted: () => true,
    onChange(handler) { subs.add(handler); return () => subs.delete(handler) },
    fireChange() { for (const handler of [...subs]) handler() },
    meta: () => ({}),
  }
  return adapter
}

/* 每会话一个假服务端：deck/seq 独立，记录 /state 镜像与 /deck 取镜像次数。 */
function makeServer(deck, seq) {
  const state = { deck, seq, stateCalls: [], deckCalls: 0, watchDeferred: null, deckDeferred: null }
  const api = async (path, init) => {
    const method = (init && init.method) || 'GET'
    if (method === 'POST') {
      const body = init && init.body ? JSON.parse(init.body) : {}
      if (path === '/state') {
        state.stateCalls.push(body)
        if (body.seq == null || (body.seq | 0) >= (state.seq | 0)) state.deck = body.deck
        return { ok: true }
      }
      if (path === '/claim') return { ok: true }
      return { ok: true }
    }
    if (path === '') return { deck: state.deck, seq: state.seq, ui_seq: 0 }
    if (path.startsWith('/watch')) {
      if (state.watchDeferred) return withSignal(state.watchDeferred.promise, init && init.signal)
      return { seq: state.seq, ui_seq: 0, shot_req: 0 }
    }
    if (path === '/deck') {
      state.deckCalls += 1
      /* 故意不认 abort：模拟「请求已在网络层完成/不可取消」，落地后由 pumpOnce 的
       * stopped 闸 + guardAdapter 边界挡下（B 纵深防御）。/watch 则认真实 abort（A）。 */
      if (state.deckDeferred) return state.deckDeferred.promise
      return { deck: state.deck, seq: state.seq }
    }
    if (path === '/status') return { shot_req: 0 }
    if (path === '/ui') return { ui: [] }
    return {}
  }
  return { state, api }
}

const INTERVALS = { stateDebounceMs: 20, heartbeatMs: 100000, claimRetryMs: 1, errorRetryMs: 1 }
function makeClient(api, adapter, clientId) {
  return createEditorClient({
    api, clientId, adapter,
    authority: 'server', documentKey: 'deck', documentPath: '/deck',
    storage: null, intervals: INTERVALS, onStatus: () => {}, onNote: () => {},
  })
}

test('就地换会话：已停旧 client 的在飞 /watch 落地后不得污染共享 adapter / 新会话 store', async (t) => {
  const adapter = makeSharedAdapter()
  const deckA = { slides: [{ id: 'a', background: { color: '#3B1E63' } }] }
  const deckB = { slides: [{ id: 'b', background: { color: '#ffffff' } }] }
  const A = makeServer(deckA, 6)
  const B = makeServer(deckB, 4)
  const clientA = makeClient(A.api, adapter, 'wb_a')
  const clientB = makeClient(B.api, adapter, 'wb_b')
  t.after(() => { clientA.stop(); clientB.stop() })

  /* A 原本活着：restore 载入 A，订阅 A 的 onChange，pumpOnce 卡在在飞 /watch。 */
  await clientA.restore()
  clientA.watch()
  A.state.watchDeferred = defer()
  /* stop 会 abort 在飞 /watch（A 结构化取消）：取消 reject 是预期，提前挂 catch 避免
   * unhandledRejection；本用例要钉的是「无论取消还是落地，A 都不污染共享 adapter」。 */
  const stalePump = clientA.pumpOnce().catch(() => {})

  /* 就地换会话 A→B：停旧、释放，B restore 载入共享 adapter，B activate 订阅 onChange。 */
  clientA.stop()
  clientA.release()
  await clientB.restore()
  B.state.watchDeferred = defer() /* 挂住 B 的 pump，避免空转 */
  await clientB.activate()
  assert.equal(adapter.current, deckB, '换会话后共享 adapter 应是 B 的 deck')

  /* agent 此刻写了 A（紫）：A 的在飞 /watch 已被 stop 的 abort 取消（A）；
   * 即便它随后落地，A 已停，stopped 闸 + guardAdapter 也绝不把旧 deck 灌进共享 adapter。 */
  A.state.seq = 7
  A.state.watchDeferred.resolve({ seq: 7, ui_seq: 0, shot_req: 0 })
  await stalePump
  await sleep(60) /* 给任何错误的防抖镜像留出落地时间 */

  assert.equal(adapter.current, deckB, '已停的 A 不得把旧 deck 灌进共享 adapter')
  assert.equal(A.state.deckCalls, 0, '已停的 A 不应再取镜像（/deck）')
  for (const call of B.state.stateCalls) {
    assert.notDeepEqual(call.deck, deckA, 'B 的 /state 绝不能收到 A 的内容')
  }
  assert.deepEqual(B.state.deck, deckB, 'B 的 store 未被串写')
})

test('取镜像途中被停：/deck 落地后也不得 load 进共享 adapter', async (t) => {
  const adapter = makeSharedAdapter()
  const deckLive = { slides: [{ id: 'live', background: { color: '#ffffff' } }] }
  const deckForeign = { slides: [{ id: 'foreign', background: { color: '#3B1E63' } }] }
  const S = makeServer(deckLive, 1)
  const client = makeClient(S.api, adapter, 'wb_live')
  t.after(() => client.stop())

  await client.restore() /* lastSeq=1，载入 deckLive */
  client.watch()
  /* /watch 立刻返回新 seq（尚未停），pumpOnce 进入取镜像；把 /deck 挂住。 */
  S.state.seq = 2
  S.state.deckDeferred = defer()
  const pump = client.pumpOnce()
  await sleep(10) /* 让它跑到 await request('/deck') */
  assert.equal(S.state.deckCalls, 1, '已进入取镜像')
  client.stop() /* 取镜像途中被停 */
  S.state.deckDeferred.resolve({ deck: deckForeign, seq: 2 })
  await pump
  await sleep(40)

  assert.deepEqual(adapter.current, deckLive, '取镜像途中被停后不得 load 外来 deck')
})

test('正向对照：活着的 client 本地编辑经 onChange→/state 镜像回自己的会话（证明镜像链路真实）', async (t) => {
  const adapter = makeSharedAdapter()
  const deckC = { slides: [{ id: 'c', background: { color: '#ffffff' } }] }
  const C = makeServer(deckC, 1)
  const client = makeClient(C.api, adapter, 'wb_c')
  t.after(() => client.stop())

  await client.restore()
  C.state.watchDeferred = defer()
  await client.activate() /* 订阅 onChange */

  /* 模拟用户本地编辑：改共享 adapter 内容并触发 change。 */
  const edited = { slides: [{ id: 'c', background: { color: '#000000' } }] }
  adapter.current = edited
  adapter.fireChange()
  await sleep(60)

  assert.ok(C.state.stateCalls.length >= 1, '本地编辑应触发 /state 镜像')
  assert.deepEqual(C.state.stateCalls[C.state.stateCalls.length - 1].deck, edited, '镜像的是本会话内容')
})

/* 记录型 proxy：把共享 adapter 的每次写调用（load/apply/applyUi/renderScreenshot）
 * 记下来。stopped 之后必须一次都没有——这是 guardAdapter 单写者边界的结构化证明，
 * 也是「记录型 proxy 断言 stopped 零调用」这条验收闸本身。 */
function recordingProxy(inner) {
  const writes = []
  const adapter = {
    ...inner,
    load: (deck, opts) => { writes.push('load'); return inner.load(deck, opts) },
    apply: (cmds) => { writes.push('apply'); return inner.apply(cmds) },
    applyUi: (cmds) => { writes.push('applyUi'); return inner.applyUi(cmds) },
    renderScreenshot: (opts) => { writes.push('renderScreenshot'); return inner.renderScreenshot(opts) },
  }
  return { writes, adapter }
}

test('E：记录型 proxy——stopped 后 client 对共享 adapter 零写调用（含在飞镜像落地）', async () => {
  const inner = makeSharedAdapter()
  const rec = recordingProxy(inner)
  const deckLive = { slides: [{ id: 'live' }] }
  const S = makeServer(deckLive, 1)
  const client = makeClient(S.api, rec.adapter, 'wb_rec')

  await client.restore() /* 活着时正常 load 一次 */
  assert.equal(rec.writes.length, 1, 'restore 记一次 load')

  /* 挂一个在飞取镜像，随后 stop，再让它落地 + 各种写尝试。 */
  S.state.seq = 2
  S.state.deckDeferred = defer()
  const pump = client.pumpOnce()
  await sleep(10)
  const baseline = rec.writes.length
  await client.stop()
  await client.apply([{ op: 'x' }])
  await client.applyLocal([{ op: 'y' }])
  await client.shoot()
  S.state.deckDeferred.resolve({ deck: { slides: [{ id: 'foreign' }] }, seq: 2 })
  await pump
  await sleep(30)

  assert.equal(rec.writes.length, baseline, 'stopped 后 load/apply/applyUi/renderScreenshot 一次都不许有')
  assert.deepEqual(inner.current, deckLive, '共享 adapter 内容不被污染')
})
