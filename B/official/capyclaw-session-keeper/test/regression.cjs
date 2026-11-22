/*
 * @capyclaw/session-keeper 逻辑回归（node，无需浏览器/认证）。
 * 用法：node test/regression.cjs
 * vm 沙箱加载 client/client.js；fake 定时器/Date.now 控制心跳与宽限窗；
 * mock 宿主 sessions.list(createSnapshotStore 表面)/retain/provide。
 * 断言：唯一接口四成员、保活 retain/release、自动纳入、宽限窗、判活三态、
 *       active 跟随、发布去重、持久化与跨刷新 prune、卸载对称；
 *       awaiting（uiSession.pendingInteraction）与实时事件流停滞判据
 *       （append/settle-assistant 计活动、replace/prepend 不计、缺席降级）；
 *       manage 幂等、unmanage 未知 id、dispose 后零副作用与幂等卸载、
 *       v3 重复 ids 去重、idle-drop 用 max(updatedAt, liveAt)。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const vm = require('vm')
const SRC = path.join(__dirname, '..', 'client', 'client.js')

let passed = 0
function assert(cond, msg) {
  if (!cond) { console.error('FAIL: ' + msg); process.exit(1) }
  passed++; console.log('ok - ' + msg)
}
const lsMap = {}
const localStorageStub = {
  getItem: k => (Object.prototype.hasOwnProperty.call(lsMap, k) ? lsMap[k] : null),
  setItem: (k, v) => { lsMap[k] = String(v) }
}
let fakeNow = 1_000_000
const intervals = []
const sandbox = {
  window: { __ModuleLoader__: { load: d => { sandbox.__loaded = d } } },
  localStorage: localStorageStub,
  console: console,
  Date: { now: () => fakeNow },
  setInterval: (fn, ms) => { intervals.push({ fn, ms, cleared: false }); return intervals.length - 1 },
  clearInterval: id => { if (intervals[id]) intervals[id].cleared = true },
  setTimeout: setTimeout, clearTimeout: clearTimeout
}
vm.createContext(sandbox)
vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox, { filename: SRC })
const loaded = sandbox.__loaded
assert(loaded && loaded.id === '@capyclaw/session-keeper', '模块注册 id 正确')

function makeStore(initial) {
  let state = initial
  const subs = new Set()
  return {
    getSnapshot: () => state,
    subscribe: fn => { subs.add(fn); return () => subs.delete(fn) },
    set: next => { state = next; subs.forEach(f => f()) },
    update: fn => { state = fn(state); subs.forEach(f => f()) },
    _subs: subs
  }
}
function makeCtx(store, opts) {
  opts = opts || {}
  const retains = [], releases = [], provided = {}
  const ctx = {
    sessions: {
      list: store,
      retain: (id, opts2) => { retains.push({ id, source: opts2 && opts2.source }); return { release: () => releases.push(id), ready: Promise.resolve() } }
    },
    provide: (name, svc) => { provided[name] = svc; return () => { delete provided[name] } }
  }
  if (opts.uiSession) ctx.uiSession = { sessionStatus: opts.uiSession }
  if (opts.binding) ctx.sessions.binding = opts.binding
  return { ctx, retains, releases, provided }
}
const row = (over) => Object.assign({ displayTitle: 'T', running: false, updatedAt: fakeNow, retainedBy: {} }, over)

/* ---- 实例 1 ---- */
const store = makeStore({ ids: [], byId: {}, phase: 'pending' })
const h = makeCtx(store)
const api = loaded.factory(() => { throw new Error('keeper 不应 require 任何模块') })
assert(api.inject.join(',') === 'sessions,uiSession', 'inject = sessions + uiSession（awaiting 信号源）')
const dispose = api.apply(h.ctx)
const keeper = h.provided.sessionKeeper
assert(keeper && ['manage', 'unmanage', 'subscribe', 'getState'].every(k => typeof keeper[k] === 'function'),
  '唯一接口 ctx.sessionKeeper 暴露且仅四成员')
assert(Object.keys(keeper).length === 4, '接口成员数=4（无多余对外面）')
assert(intervals.length === 1 && intervals[0].ms === 5000, '心跳定时器 5s 已装')
let beats = 0
keeper.subscribe(() => beats++)
assert(keeper.getState().phase === 'pending', 'pending 快照 ⇒ phase pending')

/* ready：自动纳入 running + mainView，保活 retain */
store.set({ ids: ['s1', 's2'], byId: { s1: row({ displayTitle: 'Alpha', retainedBy: { mainView: 1 } }), s2: row({ displayTitle: 'Beta', running: true }) }, phase: 'ready' })
let st = keeper.getState()
assert(st.ids.join(',') === 's1,s2', '心跳自动纳入 mainView 与 running 会话')
assert(h.retains.length === 2 && h.retains.every(r => r.source === 'sessionKeeper'), '保活=retain(source sessionKeeper)')
assert(st.activeId === 's1', 'activeId 跟随 mainView')
assert(st.sessions.s1.status === 'alive' && st.sessions.s2.status === 'alive', '新鲜 updatedAt ⇒ alive')
assert(beats === 1, '首次 ready 发布一次')

/* 发布去重：同内容再拍不发布 */
store.set({ ids: ['s1', 's2'], byId: { s1: row({ displayTitle: 'Alpha', retainedBy: { mainView: 1 } }), s2: row({ displayTitle: 'Beta', running: true }) }, phase: 'ready' })
assert(beats === 1, '内容不变 ⇒ 不重复发布')

/* 周期心跳路径（手动触发定时器回调） */
intervals[0].fn()
assert(keeper.getState().beatAt === fakeNow, '定时器回调即心跳 beat')

/* unmanage：释放引用 + 宽限窗内不自动重纳 */
keeper.unmanage('s2')
st = keeper.getState()
assert(st.ids.join(',') === 's1' && h.releases.join(',') === 's2', 'unmanage ⇒ 移除并 release 保活引用')
store.set({ ids: ['s1', 's2'], byId: { s1: row({ displayTitle: 'Alpha', retainedBy: { mainView: 1 } }), s2: row({ displayTitle: 'Beta', running: true }) }, phase: 'ready' })
assert(keeper.getState().ids.join(',') === 's1', '宽限窗(5s)内 running 不自动重纳')
fakeNow += 6000
store.set({ ids: ['s1', 's2'], byId: { s1: row({ displayTitle: 'Alpha', retainedBy: { mainView: 1 } }), s2: row({ displayTitle: 'Beta', running: true }) }, phase: 'ready' })
assert(keeper.getState().ids.join(',') === 's1,s2', '宽限窗过后 running 重新纳入')

/* manage 显式纳入 + 清除宽限 */
keeper.unmanage('s1')
keeper.manage('s1')
assert(keeper.getState().ids.indexOf('s1') >= 0, 'manage 显式纳入并清除宽限')

/* 判活：missing 与 stalled */
store.set({ ids: ['s2'], byId: { s2: row({ displayTitle: 'Beta', running: true, updatedAt: fakeNow - 200000 }) }, phase: 'ready' })
st = keeper.getState()
assert(st.sessions.s1.status === 'missing', '目录消失 ⇒ missing（受管集合保留）')
assert(st.sessions.s2.status === 'stalled', 'running 且 updatedAt 久无进展 ⇒ stalled')
store.set({ ids: ['s2'], byId: { s2: row({ displayTitle: 'Beta', running: true, updatedAt: fakeNow }) }, phase: 'ready' })
assert(keeper.getState().sessions.s2.status === 'alive', 'updatedAt 恢复进展 ⇒ alive')

/* 持久化：只落 user 来源，auto 一律不进盘 */
const persisted = JSON.parse(lsMap['capyclaw.sessionKeeper.v1'])
assert(JSON.stringify(persisted.ids) === JSON.stringify(['s1']), 'user 来源按顺序持久化')
assert(persisted.v === 3 && persisted.auto === undefined, 'v3 结构只含 ids（auto 不落盘）')

/* 卸载对称 */
dispose()
assert(h.releases.indexOf('s1') >= 0 && h.releases.indexOf('s2') >= 0, '卸载释放全部保活引用')
assert(intervals[0].cleared === true, '卸载清除心跳定时器')
assert(!h.provided.sessionKeeper, '卸载撤销唯一接口')
assert(store._subs.size === 0, '卸载解除列表订阅')

/* ---- 实例 2：跨刷新 prune 已消失的持久化 id ---- */
lsMap['capyclaw.sessionKeeper.v1'] = JSON.stringify({ ids: ['s2', 'zz-dead'] })
const store2 = makeStore({ ids: ['s2'], byId: { s2: row({ running: true }) }, phase: 'ready' })
const h2 = makeCtx(store2)
const dispose2 = api.apply(h2.ctx)
const k2 = h2.provided.sessionKeeper
assert(k2.getState().ids.join(',') === 's2', '首个 ready 心跳 prune 跨刷新已消失 id')
dispose2()

/* ---- 实例 3：awaiting 信号 + 实时事件流停滞判据 ---- */
const us3 = makeStore(new Map())
const src3 = makeStore({ change: { kind: 'replace', entries: [] }, revision: 0, entries: [], hasMore: false })
const store3 = makeStore({ ids: ['s1'], byId: { s1: row({ running: true, updatedAt: fakeNow - 200000 }) }, phase: 'ready' })
const h3 = makeCtx(store3, { uiSession: us3, binding: () => ({ eventSource: src3 }) })
const dispose3 = api.apply(h3.ctx)
const k3 = h3.provided.sessionKeeper
let beats3 = 0
k3.subscribe(() => beats3++)
assert(k3.getState().sessions.s1.awaiting === false, '无 pendingInteraction ⇒ awaiting=false')
assert(k3.getState().sessions.s1.status === 'stalled', 'durable updatedAt 久无进展且无流式 ⇒ stalled')
/* 流式思考块（append 含 assistant/live-chunk）⇒ 立即回蓝，不等下一拍 */
src3.set({ change: { kind: 'append', entries: [] }, revision: 1, entries: [], hasMore: false })
assert(k3.getState().sessions.s1.status === 'alive', 'append 流式块 ⇒ 立即 alive（误报停滞即时恢复）')
/* 真沉默 ⇒ stalled；历史装载 replace/prepend 不算活动 */
fakeNow += 200000
store3.set(store3.getSnapshot())
assert(k3.getState().sessions.s1.status === 'stalled', '流式停止 200s ⇒ stalled')
src3.set({ change: { kind: 'prepend', entries: [] }, revision: 2, entries: [], hasMore: false })
assert(k3.getState().sessions.s1.status === 'stalled', 'prepend 历史装载不计活动 ⇒ 仍 stalled')
src3.set({ change: { kind: 'replace', entries: [] }, revision: 3, entries: [], hasMore: false })
assert(k3.getState().sessions.s1.status === 'stalled', 'replace 重连 machinery 不计活动 ⇒ 仍 stalled')
src3.set({ change: { kind: 'settle-assistant', entries: [] }, revision: 4, entries: [], hasMore: false })
assert(k3.getState().sessions.s1.status === 'alive', 'settle-assistant 计活动 ⇒ alive')
/* awaiting：pendingInteraction 出现/清除都即时发布 */
us3.set(new Map([['s1', { running: true, pendingInteraction: { key: 'q', kind: 'question', sessionId: 's1' } }]]))
assert(k3.getState().sessions.s1.awaiting === true, 'pendingInteraction 出现 ⇒ awaiting=true')
const b3 = beats3
us3.set(us3.getSnapshot())
assert(beats3 === b3, 'awaiting 无变化 ⇒ 不重复发布')
us3.set(new Map([['s1', { running: true }]]))
assert(k3.getState().sessions.s1.awaiting === false, 'pendingInteraction 清除 ⇒ awaiting=false')
assert(beats3 > b3, 'awaiting 变化触发发布')
/* unmanage ⇒ 退订事件流 */
k3.unmanage('s1')
assert(src3._subs.size === 0, 'unmanage 退订 eventSource')
dispose3()
assert(us3._subs.size === 0 && store3._subs.size === 0, '卸载解除 uiSession/列表订阅')

/* ---- 实例 4：宿主无 uiSession/binding ⇒ 降级不崩 ---- */
const store4 = makeStore({ ids: ['s1'], byId: { s1: row({ running: true, updatedAt: fakeNow - 200000 }) }, phase: 'ready' })
const h4 = makeCtx(store4)
const dispose4 = api.apply(h4.ctx)
const k4 = h4.provided.sessionKeeper
assert(k4.getState().sessions.s1.awaiting === false, 'uiSession 缺席 ⇒ awaiting 降级 false')
assert(k4.getState().sessions.s1.status === 'stalled', 'binding 缺席 ⇒ 仅 updatedAt 判据仍工作')
dispose4()

/* ---- 实例 5：auto 只存内存、user 落盘；空闲自动收，成为视图也不升级 ---- */
lsMap['capyclaw.sessionKeeper.v1'] = JSON.stringify({ v: 3, ids: ['user1'] })
const idle = () => row({ running: false, updatedAt: fakeNow - 60000 })
const store5 = makeStore({ ids: ['user1', 'auto1'], byId: { auto1: idle(), user1: idle() }, phase: 'ready' })
const h5 = makeCtx(store5)
const dispose5 = api.apply(h5.ctx)
const k5 = h5.provided.sessionKeeper
assert(k5.getState().ids.join(',') === 'user1', 'v3 只还原 user 来源：空闲且非视图的会话不再弹标签')

/* 运行中 ⇒ 自动纳入，但只进内存不落盘 */
store5.set({ ids: ['auto2'], byId: { auto2: row({ running: true, updatedAt: fakeNow }) }, phase: 'ready' })
assert(k5.getState().ids.indexOf('auto2') >= 0, 'auto 会话运行中 ⇒ 自动纳入')
assert(JSON.parse(lsMap['capyclaw.sessionKeeper.v1']).ids.indexOf('auto2') < 0, 'auto 纳入不落盘')
store5.set({ ids: ['auto2'], byId: { auto2: row({ running: false, updatedAt: fakeNow }) }, phase: 'ready' })
assert(k5.getState().ids.indexOf('auto2') >= 0, '刚跑完尚在宽限内 ⇒ 暂不收')
fakeNow += 31000
store5.set({ ids: ['auto2'], byId: { auto2: row({ running: false, updatedAt: fakeNow - 31000 }) }, phase: 'ready' })
assert(k5.getState().ids.indexOf('auto2') < 0, '跑完超过宽限 ⇒ 收掉')
assert(h5.releases.indexOf('auto2') >= 0, '收掉 auto 同时释放保活引用')

/* 当前视图：在视图内保留；离开视图后同样按空闲收掉（不再升级为 user） */
store5.set({ ids: ['auto3'], byId: { auto3: row({ running: true, updatedAt: fakeNow }) }, phase: 'ready' })
assert(k5.getState().ids.indexOf('auto3') >= 0, 'auto3 运行中被纳入')
store5.set({ ids: ['auto3'], byId: { auto3: row({ running: false, updatedAt: fakeNow - 60000, retainedBy: { mainView: 1 } }) }, phase: 'ready' })
assert(k5.getState().ids.indexOf('auto3') >= 0, '作为当前视图 ⇒ 即使空闲也保留')
store5.set({ ids: ['auto3'], byId: { auto3: row({ running: false, updatedAt: fakeNow - 60000 }) }, phase: 'ready' })
assert(k5.getState().ids.indexOf('auto3') < 0, '离开视图且空闲 ⇒ 收掉（不升级为 user）')

/* 显式 manage ⇒ user：落盘且不被自动收 */
k5.manage('u2')
assert(k5.getState().ids.indexOf('u2') >= 0, 'manage 显式纳入即出现标签')
const p5 = JSON.parse(lsMap['capyclaw.sessionKeeper.v1'])
assert(p5.v === 3 && p5.auto === undefined, 'v3 持久化结构：只有 ids、无 auto 标记')
assert(p5.ids.indexOf('u2') >= 0 && p5.ids.indexOf('user1') >= 0, 'user 来源落盘（跨刷新保留）')
dispose5()

/* 旧结构（v1/v2）脏数据：整份丢弃，绝不再一次弹回几十个历史标签 */
lsMap['capyclaw.sessionKeeper.v1'] = JSON.stringify({ v: 2, ids: ['a1', 'a2', 'a3'], auto: { a1: true } })
const store6 = makeStore({
  ids: ['a1', 'a2', 'a3', 'r1'],
  byId: { a1: idle(), a2: idle(), a3: idle(), r1: row({ running: true, updatedAt: fakeNow }) },
  phase: 'ready'
})
const h6 = makeCtx(store6)
const dispose6 = api.apply(h6.ctx)
assert(h6.provided.sessionKeeper.getState().ids.join(',') === 'r1', 'v2 老数据整份丢弃：只留运行中的会话')
dispose6()
dispose5()

/* ---- 实例 7：manage 幂等 / unmanage 未知 id / dispose 后零副作用 ---- */
lsMap['capyclaw.sessionKeeper.v1'] = JSON.stringify({ v: 3, ids: [] })
const store7 = makeStore({ ids: ['m1'], byId: { m1: row({ running: true, updatedAt: fakeNow }) }, phase: 'ready' })
const h7 = makeCtx(store7)
const dispose7 = api.apply(h7.ctx)
const k7 = h7.provided.sessionKeeper
assert(k7.manage('m1') === true, 'manage 返回 true')
const retainsBefore7 = h7.retains.length
assert(k7.manage('m1') === true, 'manage 已存在 id 幂等返回 true')
assert(k7.getState().ids.filter(x => x === 'm1').length === 1, 'manage 已存在 id 不重复标签')
assert(h7.retains.length === retainsBefore7, 'manage 已存在 id 不重复 retain')
assert(JSON.parse(lsMap['capyclaw.sessionKeeper.v1']).ids.filter(x => x === 'm1').length === 1, 'manage 已存在 id 落盘单份')
const lsBefore7 = lsMap['capyclaw.sessionKeeper.v1']
k7.unmanage('no-such-id')
assert(lsMap['capyclaw.sessionKeeper.v1'] === lsBefore7, 'unmanage 未知 id 不写盘')
dispose7()
const lsAfterDispose7 = lsMap['capyclaw.sessionKeeper.v1']
const retainsAfterDispose7 = h7.retains.length
assert(k7.manage('m1') === false, 'dispose 后 manage 返回 false')
k7.unmanage('m1')
assert(lsMap['capyclaw.sessionKeeper.v1'] === lsAfterDispose7, 'dispose 后 unmanage 不写盘')
assert(h7.retains.length === retainsAfterDispose7, 'dispose 后不再新增 retain')
let postBeats7 = 0
const unsub7 = k7.subscribe(() => postBeats7++)
assert(typeof unsub7 === 'function', 'dispose 后 subscribe 返回 noop 退订函数')
unsub7()
intervals[intervals.length - 1].fn()
assert(postBeats7 === 0, 'dispose 后心跳不发布')
assert(lsMap['capyclaw.sessionKeeper.v1'] === lsAfterDispose7, 'dispose 后心跳不写盘')
dispose7()
assert(true, '二次 dispose 幂等不抛')

/* ---- 实例 8：v3 重复 ids 还原去重 ---- */
lsMap['capyclaw.sessionKeeper.v1'] = JSON.stringify({ v: 3, ids: ['d1', 'd1', 'd2'] })
const store8 = makeStore({ ids: ['d1', 'd2'], byId: { d1: row({ running: true }), d2: row({ running: true }) }, phase: 'ready' })
const h8 = makeCtx(store8)
const dispose8 = api.apply(h8.ctx)
assert(h8.provided.sessionKeeper.getState().ids.join(',') === 'd1,d2', 'v3 重复 ids 还原去重')
assert(h8.retains.filter(r => r.id === 'd1').length === 1, '去重还原不重复 retain')
dispose8()

/* ---- 实例 9：idle-drop 用 max(updatedAt, liveAt)，durable 写滞后不早收 ---- */
lsMap['capyclaw.sessionKeeper.v1'] = JSON.stringify({ v: 3, ids: [] })
const src9 = makeStore({ change: { kind: 'replace', entries: [] }, revision: 0, entries: [], hasMore: false })
const store9 = makeStore({ ids: ['f1'], byId: { f1: row({ running: true, updatedAt: fakeNow }) }, phase: 'ready' })
const h9 = makeCtx(store9, { binding: () => ({ eventSource: src9 }) })
const dispose9 = api.apply(h9.ctx)
const k9 = h9.provided.sessionKeeper
assert(k9.getState().ids.indexOf('f1') >= 0, 'f1 运行中被自动纳入')
src9.set({ change: { kind: 'settle-assistant', entries: [] }, revision: 1, entries: [], hasMore: false })
fakeNow += 5000
store9.set({ ids: ['f1'], byId: { f1: row({ running: false, updatedAt: fakeNow - 60000 }) }, phase: 'ready' })
assert(k9.getState().ids.indexOf('f1') >= 0, 'updatedAt 陈旧但 liveAt 新鲜 ⇒ 不早收')
fakeNow += 31000
store9.set(store9.getSnapshot())
assert(k9.getState().ids.indexOf('f1') < 0, 'liveAt 也超 31s ⇒ 收掉')
assert(h9.releases.indexOf('f1') >= 0, '收掉释放保活引用')
dispose9()

console.log('\nPASS ' + passed + ' assertions')
