/*
 * @capyclaw/session-keeper 逻辑回归（node，无需浏览器/认证）——规则先行版。
 * 用法：node test/regression.cjs
 * vm 沙箱加载 client/client.js；fake 定时器/Date.now 控制心跳；mock 宿主
 * sessions.list(createSnapshotStore 表面)/retain/provide；navigator.userActivation
 * 控制用户手势；fetch/location 桩驱动 AI 派发标签轮询。
 *
 * 核心断言（2026-11-23 规则先行重构）：
 *   ① 唯一纳入闸 manage(id,source)：白名单 user-open/user-create/agent，缺失/非法拒绝+告警；
 *   ② 心跳绝不自动纳入：running 子智能体/后台、mainView 被查看，无手势一律不变标签（根治莫名其妙开标签）；
 *   ③ 人为点开＝主视图「变更 + 用户手势」⇒ user-open 纳入；启动恢复（无手势）不纳入；
 *   ④ AI 派发＝固定端点轮询取走 ids 以 agent 纳入；失败冷却退避、防重入；
 *   ⑤ SCHEMA 4 持久化：v3 迁移保留（重启不丢标签）、v1/v2 丢弃、v4 还原去重；
 *   ⑥ 保活 retain/release、判活三态、awaiting、active 跟随、发布去重、move 排序、
 *      unmanage、dispose 幂等零副作用。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const vm = require('vm')
const SRC = path.join(__dirname, '..', 'client', 'client.js')
const KEY = 'capyclaw.sessionKeeper.v1'
const AGENT_PATH = '/capyclaw/session-tabs/agent-pending'
const HOST_PATH = '/capyclaw/session-tabs/host-pending'
/* tick 现在同时触发 agent + host 两路轮询 ⇒ 按 URL 后缀分别计数。 */
const agentCalls = b => b.fetchCalls.filter(c => c.url.endsWith(AGENT_PATH))
const hostCalls = b => b.fetchCalls.filter(c => c.url.endsWith(HOST_PATH))

let passed = 0
function assert(cond, msg) {
  if (!cond) { console.error('FAIL: ' + msg); process.exit(1) }
  passed++; console.log('ok - ' + msg)
}
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
const flush = () => new Promise(r => setTimeout(r, 0))

/* 每个测试组独立 boot 一个 vm 上下文，避免跨实例 localStorage/fetch/interval 串扰。 */
function boot(opts) {
  opts = opts || {}
  const lsMap = opts.ls || {}
  let lsWrites = 0
  const localStorageStub = {
    getItem: k => (hasOwn(lsMap, k) ? lsMap[k] : null),
    setItem: (k, v) => { lsWrites++; lsMap[k] = String(v) }
  }
  let fakeNow = 1_000_000
  const intervals = []
  const visHandlers = []
  const documentStub = {
    hidden: false,
    addEventListener: (t, fn) => { if (t === 'visibilitychange') visHandlers.push(fn) },
    removeEventListener: (t, fn) => { if (t !== 'visibilitychange') return; const i = visHandlers.indexOf(fn); if (i >= 0) visHandlers.splice(i, 1) }
  }
  const warns = []
  const navigatorStub = { userActivation: { isActive: false } }
  const locationStub = { origin: 'http://127.0.0.1:13009' }
  const fetchCalls = []
  let fetchImpl = opts.fetch || null
  const sandbox = {
    window: { __ModuleLoader__: { load: d => { sandbox.__loaded = d } } },
    document: documentStub,
    localStorage: localStorageStub,
    navigator: navigatorStub,
    location: locationStub,
    fetch: (url, o) => { fetchCalls.push({ url, o }); return fetchImpl ? fetchImpl(url, o) : Promise.reject(new Error('no fetch impl')) },
    console: { log: () => {}, warn: (...a) => warns.push(a), error: (...a) => warns.push(a) },
    Date: { now: () => fakeNow },
    setInterval: (fn, ms) => { intervals.push({ fn, ms, cleared: false }); return intervals.length - 1 },
    clearInterval: id => { if (intervals[id]) intervals[id].cleared = true },
    setTimeout: setTimeout, clearTimeout: clearTimeout
  }
  vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox, { filename: SRC })
  return {
    sandbox, loaded: sandbox.__loaded, lsMap, intervals, visHandlers, warns,
    navigatorStub, locationStub, fetchCalls,
    setFetch: f => { fetchImpl = f },
    lsWrites: () => lsWrites,
    now: () => fakeNow,
    advance: ms => { fakeNow += ms },
    gesture: on => { navigatorStub.userActivation.isActive = !!on }
  }
}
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
  const retains = [], releases = [], provided = {}, archives = [], created = [], opened = []
  const ctx = {
    sessions: {
      list: store,
      retain: (id, o) => { retains.push({ id, source: o && o.source }); return { release: () => releases.push(id), ready: Promise.resolve() } }
    },
    provide: (name, svc) => { provided[name] = svc; return () => { delete provided[name] } }
  }
  if (opts.uiSession) ctx.uiSession = { sessionStatus: opts.uiSession }
  if (opts.binding) ctx.sessions.binding = opts.binding
  /* sessions.create 记录桩（新建闸铸新用）：opts.createImpl 可注入失败/返回 id。 */
  ctx.sessions.create = (req) => {
    created.push(req)
    if (opts.createImpl) return opts.createImpl(req)
    return Promise.resolve('fresh-' + created.length)
  }
  /* 会话独立性：uiWorkspace.archiveSession 记录桩（opts.noWorkspace 时缺席，测降级）。
     opts.workspace 可注入 startSession/openSession 行为（新建闸测试）。 */
  if (!opts.noWorkspace) {
    ctx.uiWorkspace = Object.assign({
      archiveSession: id => { archives.push(id); return Promise.resolve() }
    }, opts.workspace || {})
    if (ctx.uiWorkspace.openSession) {
      const origOpen = ctx.uiWorkspace.openSession
      ctx.uiWorkspace.openSession = id => { opened.push(id); return origOpen(id) }
    }
  }
  return { ctx, retains, releases, provided, archives, created, opened }
}
const row = (over) => Object.assign({ displayTitle: 'T', running: false, updatedAt: 1_000_000, retainedBy: {} }, over)
function start(b, store, opts) {
  const h = makeCtx(store, opts)
  const api = b.loaded.factory(() => { throw new Error('keeper 不应 require 任何模块') })
  const dispose = api.apply(h.ctx)
  return { h, api, dispose, keeper: h.provided.sessionKeeper }
}

/* ==== 组 0：模块面 ==== */
{
  const b = boot()
  assert(b.loaded && b.loaded.id === '@capyclaw/session-keeper', '模块注册 id 正确')
  const store = makeStore({ ids: [], byId: {}, phase: 'pending' })
  const { api, keeper } = start(b, store)
  assert(api.inject.join(',') === 'sessions,uiSession,uiWorkspace', 'inject = sessions + uiSession + uiWorkspace（独立性归档）')
  assert(keeper && ['manage', 'unmanage', 'move', 'subscribe', 'getState'].every(k => typeof keeper[k] === 'function'), '唯一接口五成员')
  assert(Object.keys(keeper).length === 5, '接口成员数=5（无多余对外面）')
  assert(b.intervals.length === 1 && b.intervals[0].ms === 5000, '心跳定时器 5s 已装')
  assert(keeper.getState().phase === 'pending', 'pending 快照 ⇒ phase pending')
}

/* ==== 组 1：规则闸 manage 白名单 ==== */
{
  const b = boot()
  const store = makeStore({ ids: ['x', 'y', 'z', 'h'], byId: { x: row({}), y: row({}), z: row({}), h: row({}) }, phase: 'ready' })
  const { keeper } = start(b, store)
  assert(keeper.manage('x') === false, 'manage 缺失 source ⇒ 拒绝')
  assert(keeper.manage('x', 'auto') === false, 'manage 非法 source(auto) ⇒ 拒绝')
  assert(keeper.manage('x', 'mainView') === false, 'manage 非法 source(mainView) ⇒ 拒绝')
  assert(keeper.manage('x', '') === false, 'manage 空 source ⇒ 拒绝')
  assert(keeper.getState().ids.length === 0, '非法/缺失来源一律不纳入')
  assert(b.warns.length === 4, '每次拒绝都告警（4 次）')
  assert(keeper.manage('x', 'user-open') === true, 'user-open 合法 ⇒ 纳入')
  assert(keeper.manage('y', 'user-create') === true, 'user-create 合法 ⇒ 纳入')
  assert(keeper.manage('z', 'agent') === true, 'agent 合法 ⇒ 纳入')
  assert(keeper.manage('h', 'host') === true, 'host 合法 ⇒ 纳入（规则④宿主探测）')
  assert(keeper.getState().ids.join(',') === 'x,y,z,h', '四合法来源各纳入一个')
  assert(keeper.manage('x', 'user-open') === true && keeper.getState().ids.length === 4, 'manage 幂等不重复')
  assert(keeper.manage('', 'agent') === false, '空 id 拒绝')
  assert(keeper.manage(null, 'agent') === false, 'null id 拒绝')
  assert(keeper.manage(123, 'agent') === false, '非字符串 id 拒绝')
}

/* ==== 组 2：心跳绝不自动纳入（根治莫名其妙开标签） ==== */
{
  const b = boot()
  const store = makeStore({ ids: [], byId: {}, phase: 'pending' })
  const { keeper, h } = start(b, store)
  /* 无手势：mainView 被查看 + running 子智能体/后台，全都不能变标签 */
  store.set({ ids: ['s1', 's2', 's3'], byId: {
    s1: row({ displayTitle: 'Viewed', retainedBy: { mainView: 1 } }),
    s2: row({ displayTitle: 'Subagent', running: true }),
    s3: row({ displayTitle: 'Scheduled', running: true })
  }, phase: 'ready' })
  assert(keeper.getState().ids.length === 0, '无手势：mainView+running 一律不自动纳入（核心修复）')
  assert(h.retains.length === 0, '未纳入 ⇒ 不持保活引用')
  assert(keeper.getState().activeId === 's1', 'activeId 仍跟随 mainView（仅呈现，不纳入）')
  /* 即便手势为真，running 后台会话不改主视图 ⇒ 永不纳入 */
  b.gesture(true)
  store.set({ ids: ['s1', 's2', 's3', 's4'], byId: {
    s1: row({ retainedBy: { mainView: 1 } }),
    s2: row({ running: true }), s3: row({ running: true }),
    s4: row({ displayTitle: 'NewSubagent', running: true })
  }, phase: 'ready' })
  assert(keeper.getState().ids.indexOf('s4') < 0, 'running 新子智能体即使有手势也不纳入（不改主视图）')
  assert(keeper.getState().ids.length === 0, '主视图未变更 ⇒ 仍无标签')
}

/* ==== 组 3：人为点开＝主视图变更 + 用户手势 ==== */
{
  const b = boot()
  const store = makeStore({ ids: [], byId: {}, phase: 'pending' })
  const { keeper } = start(b, store)
  /* 启动恢复：有 mainView 但无手势 ⇒ 不纳入 */
  store.set({ ids: ['r1'], byId: { r1: row({ displayTitle: 'Restored', retainedBy: { mainView: 1 } }) }, phase: 'ready' })
  assert(keeper.getState().ids.length === 0, '启动恢复（无手势）不纳入')
  /* 人为点开 r1：主视图已是 r1，需「变更」才触发——切到 r2 再切回模拟真实点开 */
  b.gesture(true)
  store.set({ ids: ['r1', 'r2'], byId: {
    r1: row({ retainedBy: {} }),
    r2: row({ displayTitle: 'Opened', retainedBy: { mainView: 1 } })
  }, phase: 'ready' })
  assert(keeper.getState().ids.join(',') === 'r2', '手势中主视图切到新会话 ⇒ user-open 纳入')
  assert(JSON.parse(b.lsMap[KEY]).v === 4, '手势纳入落盘 v4')
  /* 再切到 r3（手势）⇒ 纳入 r3 */
  store.set({ ids: ['r1', 'r2', 'r3'], byId: {
    r1: row({}), r2: row({}), r3: row({ displayTitle: 'Third', retainedBy: { mainView: 1 } })
  }, phase: 'ready' })
  assert(keeper.getState().ids.join(',') === 'r2,r3', '连续人为点开逐个纳入')
  /* 切回已是标签的 r2 ⇒ 不重复 */
  store.set({ ids: ['r1', 'r2', 'r3'], byId: {
    r1: row({}), r2: row({ retainedBy: { mainView: 1 } }), r3: row({})
  }, phase: 'ready' })
  assert(keeper.getState().ids.join(',') === 'r2,r3', '切回已有标签不重复纳入')
  /* 无手势切到 r1（程序化/恢复）⇒ 不纳入 */
  b.gesture(false)
  store.set({ ids: ['r1', 'r2', 'r3'], byId: {
    r1: row({ retainedBy: { mainView: 1 } }), r2: row({}), r3: row({})
  }, phase: 'ready' })
  assert(keeper.getState().ids.indexOf('r1') < 0, '无手势的主视图切换（程序化）不纳入')
  /* 定时器心跳（无手势、主视图未变）不纳入 */
  b.intervals[0].fn()
  assert(keeper.getState().ids.join(',') === 'r2,r3', '周期心跳不自动纳入')
}

/* ==== 组 4：保活 / 判活三态 / awaiting / 发布去重 ==== */
{
  const b = boot()
  const pendMap = new Map()
  const pendStore = { getSnapshot: () => pendMap, subscribe: () => () => {} }
  const store = makeStore({ ids: [], byId: {}, phase: 'pending' })
  const { keeper, h } = start(b, store, { uiSession: pendStore })
  keeper.manage('a', 'user-open')
  keeper.manage('b', 'user-create')
  store.set({ ids: ['a', 'b'], byId: {
    a: row({ displayTitle: 'Alpha', running: true }),
    b: row({ displayTitle: 'Beta', running: false })
  }, phase: 'ready' })
  assert(h.retains.length === 2 && h.retains.every(r => r.source === 'sessionKeeper'), '保活=retain(source sessionKeeper)')
  let st = keeper.getState()
  assert(st.sessions.a.status === 'alive' && st.sessions.b.status === 'alive', '新鲜 updatedAt ⇒ alive')
  /* 发布去重 */
  let beats = 0
  keeper.subscribe(() => beats++)
  store.set({ ids: ['a', 'b'], byId: { a: row({ displayTitle: 'Alpha', running: true }), b: row({ displayTitle: 'Beta', running: false }) }, phase: 'ready' })
  assert(beats === 0, '内容不变 ⇒ 不重复发布')
  /* stalled：running 且最后活动超 STALL_MS */
  b.advance(120001)
  store.set({ ids: ['a', 'b'], byId: { a: row({ displayTitle: 'Alpha', running: true }), b: row({ displayTitle: 'Beta', running: false }) }, phase: 'ready' })
  st = keeper.getState()
  assert(st.sessions.a.status === 'stalled', 'running 久无活动 ⇒ stalled')
  assert(st.sessions.b.status === 'alive', '非 running 不判 stalled')
  /* awaiting */
  pendMap.set('a', { pendingInteraction: { kind: 'question' } })
  store.set({ ids: ['a', 'b'], byId: { a: row({ displayTitle: 'Alpha', running: true }), b: row({ displayTitle: 'Beta' }) }, phase: 'ready' })
  assert(keeper.getState().sessions.a.awaiting === true, 'pendingInteraction ⇒ awaiting')
  /* missing：目录消失 */
  store.set({ ids: ['b'], byId: { b: row({ displayTitle: 'Beta' }) }, phase: 'ready' })
  assert(keeper.getState().sessions.a.status === 'missing', '目录消失 ⇒ missing（不自动移除标签）')
  assert(keeper.getState().ids.indexOf('a') >= 0, 'missing 不自动收掉标签（只由用户关闭）')
}

/* ==== 组 5：实时事件流 liveAt 计活动（append/settle-assistant） ==== */
{
  const b = boot()
  let feedSub = null
  const feedStore = { getSnapshot: () => ({ change: { kind: 'append' } }), subscribe: fn => { feedSub = fn; return () => {} } }
  const binding = () => ({ eventSource: feedStore })
  const store = makeStore({ ids: [], byId: {}, phase: 'pending' })
  const { keeper } = start(b, store, { binding })
  keeper.manage('a', 'user-open')
  store.set({ ids: ['a'], byId: { a: row({ running: true }) }, phase: 'ready' })
  b.advance(120001)
  store.set({ ids: ['a'], byId: { a: row({ running: true }) }, phase: 'ready' })
  assert(keeper.getState().sessions.a.status === 'stalled', '先误报停滞')
  feedSub()  // append 流式块 ⇒ liveAt 前进并立即回蓝
  assert(keeper.getState().sessions.a.status === 'alive', '流式 append 计活动 ⇒ 立即回蓝 alive')
}

/* ==== 组 6：SCHEMA 4 持久化（v3 迁移保留 / v1/v2 丢弃 / v4 还原去重 / 跨刷新 prune） ==== */
{
  /* 旧 v3 ⇒ 迁移保留（规则：重启/升级不得关闭标签），绝不丢 */
  const b1 = boot({ ls: { [KEY]: JSON.stringify({ v: 3, ids: ['old1', 'old2', 'old3'] }) } })
  const s1 = makeStore({ ids: ['old1', 'old2', 'old3'], byId: { old1: row({}), old2: row({}), old3: row({}) }, phase: 'ready' })
  const k1 = start(b1, s1).keeper
  assert(k1.getState().ids.join(',') === 'old1,old2,old3', '旧 v3 迁移保留 ⇒ 重启/升级不丢标签')
  /* v1/v2 同样丢弃 */
  const b2 = boot({ ls: { [KEY]: JSON.stringify({ v: 2, ids: ['x'] }) } })
  assert(start(b2, makeStore({ ids: [], byId: {}, phase: 'pending' })).keeper.getState().ids.length === 0, '旧 v2 丢弃')
  /* v4 还原 + 去重 */
  const b3 = boot({ ls: { [KEY]: JSON.stringify({ v: 4, ids: ['p', 'q', 'p'] }) } })
  const s3 = makeStore({ ids: ['p', 'q'], byId: { p: row({}), q: row({}) }, phase: 'ready' })
  const k3 = start(b3, s3).keeper
  assert(k3.getState().ids.join(',') === 'p,q', 'v4 还原并去重')
  /* 跨刷新 prune：持久化 id 在目录消失 ⇒ 移除 */
  const b4 = boot({ ls: { [KEY]: JSON.stringify({ v: 4, ids: ['keep', 'gone'] }) } })
  const s4 = makeStore({ ids: ['keep'], byId: { keep: row({}) }, phase: 'ready' })
  const k4 = start(b4, s4).keeper
  assert(k4.getState().ids.join(',') === 'keep', '跨刷新 prune 已消失 id')
  assert(JSON.parse(b4.lsMap[KEY]).ids.join(',') === 'keep', 'prune 后落盘')
  /* 坏数据 ⇒ 不崩，空 */
  const b5 = boot({ ls: { [KEY]: '{bad json' } })
  assert(start(b5, makeStore({ ids: [], byId: {}, phase: 'pending' })).keeper.getState().ids.length === 0, '坏 JSON 降级为空')
}

/* ==== 组 7：move 排序 / unmanage / dispose ==== */
{
  const b = boot()
  const store = makeStore({ ids: ['a', 'b', 'c'], byId: { a: row({}), b: row({}), c: row({}) }, phase: 'ready' })
  const { keeper, h, dispose } = start(b, store)
  keeper.manage('a', 'user-open'); keeper.manage('b', 'user-open'); keeper.manage('c', 'user-open')
  const retBefore = h.retains.length, relBefore = h.releases.length
  assert(keeper.move('a', 2) === true, 'move 成功')
  assert(keeper.getState().ids.join(',') === 'b,c,a', 'move 重排 ids')
  assert(h.retains.length === retBefore && h.releases.length === relBefore, 'move 不碰保活引用')
  assert(JSON.parse(b.lsMap[KEY]).ids.join(',') === 'b,c,a', 'move 落盘')
  assert(keeper.move('zzz', 0) === false, 'move 未知 id 拒绝')
  assert(keeper.move('a', 2) === false, 'move 原位拒绝')
  /* unmanage */
  keeper.unmanage('b')
  assert(keeper.getState().ids.join(',') === 'c,a', 'unmanage 移除')
  assert(h.releases.indexOf('b') >= 0, 'unmanage release 保活')
  keeper.unmanage('nope')  // 未知 id 不崩
  assert(keeper.getState().ids.join(',') === 'c,a', 'unmanage 未知 id 无副作用')
  /* dispose 幂等 + 零副作用 */
  const writesBefore = b.lsWrites()
  dispose()
  assert(keeper.manage('c', 'agent') === false, 'dispose 后 manage 拒绝')
  assert(keeper.move('a', 0) === false, 'dispose 后 move 拒绝')
  assert(b.lsWrites() === writesBefore, 'dispose 后不再写盘')
  assert(b.intervals[0].cleared === true, 'dispose 清定时器')
  dispose()  // 二次卸载不崩
  assert(true, 'dispose 幂等')
}

/* ==== 组 7b：会话独立性——关闭空白会话即归档（防宿主复用继承旧状态） ==== */
{
  /* 空白 + 非运行中 ⇒ unmanage 归档 */
  const b = boot()
  const store = makeStore({ ids: ['blank1', 'hist1'], byId: { blank1: row({ blank: true }), hist1: row({ blank: false }) }, phase: 'ready' })
  const { keeper, h } = start(b, store)
  keeper.manage('blank1', 'user-create'); keeper.manage('hist1', 'user-open')
  keeper.unmanage('blank1')
  assert(h.archives.join(',') === 'blank1', '关闭空白会话 ⇒ 归档（宿主复用闸拒绝它，下次新建真新建）')
  assert(keeper.getState().ids.join(',') === 'hist1', '归档不影响关标签本身')
  /* 有历史的会话 ⇒ 绝不归档（留存规则） */
  keeper.unmanage('hist1')
  assert(h.archives.join(',') === 'blank1', '关闭有历史会话 ⇒ 不归档')
  /* running 的空白（双保险）⇒ 不归档 */
  const b2 = boot()
  const store2 = makeStore({ ids: ['rb'], byId: { rb: row({ blank: true, running: true }) }, phase: 'ready' })
  const s2 = start(b2, store2)
  s2.keeper.manage('rb', 'agent')
  s2.keeper.unmanage('rb')
  assert(s2.h.archives.length === 0, 'running 会话关闭 ⇒ 不归档')
  /* 无 blank 字段（旧快照兼容）⇒ 不归档 */
  const b3 = boot()
  const store3 = makeStore({ ids: ['nb'], byId: { nb: row({}) }, phase: 'ready' })
  const s3 = start(b3, store3)
  s3.keeper.manage('nb', 'user-open')
  s3.keeper.unmanage('nb')
  assert(s3.h.archives.length === 0, 'blank 缺席 ⇒ 不归档（保守）')
  /* uiWorkspace 缺席 ⇒ 降级不崩、照常关标签 */
  const b4 = boot()
  const store4 = makeStore({ ids: ['x'], byId: { x: row({ blank: true }) }, phase: 'ready' })
  const s4 = start(b4, store4, { noWorkspace: true })
  s4.keeper.manage('x', 'user-open')
  s4.keeper.unmanage('x')
  assert(s4.keeper.getState().ids.length === 0, '无 uiWorkspace ⇒ 关标签不受影响')
  /* dispose 不归档（重启/卸载不得收掉会话） */
  const b5 = boot()
  const store5 = makeStore({ ids: ['d'], byId: { d: row({ blank: true }) }, phase: 'ready' })
  const s5 = start(b5, store5)
  s5.keeper.manage('d', 'user-open')
  s5.dispose()
  assert(s5.h.archives.length === 0, 'dispose ⇒ 零归档（重启不丢会话）')
}

/* ==== 组 7c：会话独立性闸①——新建必真新建（startSession 包装纠正宿主空白复用） ==== */
const gateTests = (async () => {
  /* 复用：宿主 startSession 把旧空白 old1 交回主视图 ⇒ keeper 铸新并打开 */
  {
    const b = boot()
    const store = makeStore({ ids: ['old1'], byId: { old1: row({ blank: true, cwd: 'C:/ws', retainedBy: {} }) }, phase: 'ready' })
    let hostCalls = 0
    const s = start(b, store, {
      workspace: {
        startSession() {
          hostCalls++
          /* 模拟宿主：把旧空白 old1 设为主视图（复用） */
          store.update(st => ({ ...st, byId: { ...st.byId, old1: { ...st.byId.old1, retainedBy: { mainView: 1 } } } }))
        },
        openSession() {}
      }
    })
    const ws = s.h.ctx.uiWorkspace
    assert(typeof ws.startSession === 'function' && ws.startSession.__capyclawStartGate === true, 'startSession 已被新建闸包装')
    ws.startSession()
    assert(hostCalls === 1, '原宿主 startSession 被调用一次')
    await new Promise(r => setTimeout(r, 250))  // 等 settle 短轮询落定
    assert(s.h.created.length === 1, '复用旧会话 ⇒ 铸新一次')
    assert(s.h.created[0].cwd === 'C:/ws', '铸新沿用复用会话的 cwd（地址不变、身份全新）')
    assert(s.h.opened.join(',') === 'fresh-1', '铸新后打开新会话')
    s.dispose()
    assert(!Object.prototype.hasOwnProperty.call(ws, 'startSession') || ws.startSession.__capyclawStartGate !== true, 'dispose 还原 startSession')
  }
  /* 真新建：宿主交回全新 id ⇒ 不铸新 */
  {
    const b = boot()
    const store = makeStore({ ids: ['old1'], byId: { old1: row({ retainedBy: {} }) }, phase: 'ready' })
    const s = start(b, store, {
      workspace: {
        startSession() {
          store.update(st => ({ ...st, ids: st.ids.concat('new1'), byId: { ...st.byId, new1: row({ blank: true, retainedBy: { mainView: 1 } }) } }))
        },
        openSession() {}
      }
    })
    s.h.ctx.uiWorkspace.startSession()
    await new Promise(r => setTimeout(r, 250))
    assert(s.h.created.length === 0, '宿主真新建 ⇒ 不重复铸新')
    assert(s.h.opened.length === 0, '真新建不额外 openSession')
    s.dispose()
  }
  /* 带 prompt 的 draft 流：不纠正（保宿主语义） */
  {
    const b = boot()
    const store = makeStore({ ids: ['old1'], byId: { old1: row({ blank: true, cwd: 'C:/ws', retainedBy: {} }) }, phase: 'ready' })
    const s = start(b, store, {
      workspace: {
        startSession() {
          store.update(st => ({ ...st, byId: { ...st.byId, old1: { ...st.byId.old1, retainedBy: { mainView: 1 } } } }))
        },
        openSession() {}
      }
    })
    s.h.ctx.uiWorkspace.startSession(undefined, { prompt: 'hello', whenDraftExists: 'replace' })
    await new Promise(r => setTimeout(r, 250))
    assert(s.h.created.length === 0, '带 prompt ⇒ 不纠正（draft 流保宿主语义）')
    s.dispose()
  }
  /* 铸新失败 ⇒ 回落宿主结果，不崩 */
  {
    const b = boot()
    const store = makeStore({ ids: ['old1'], byId: { old1: row({ blank: true, cwd: 'C:/ws', retainedBy: {} }) }, phase: 'ready' })
    const s = start(b, store, {
      createImpl: () => Promise.reject(new Error('create failed')),
      workspace: {
        startSession() {
          store.update(st => ({ ...st, byId: { ...st.byId, old1: { ...st.byId.old1, retainedBy: { mainView: 1 } } } }))
        },
        openSession() {}
      }
    })
    s.h.ctx.uiWorkspace.startSession()
    await new Promise(r => setTimeout(r, 250))
    assert(s.h.created.length === 1 && s.h.opened.length === 0, '铸新失败 ⇒ 不 open、保留宿主结果（fail-open）')
    s.dispose()
  }
  /* 站在带锁空白上 Ctrl+N：宿主把当前空白自己复用（主视图不变、目录无新 id）⇒ 也铸新 */
  {
    const b = boot()
    const store = makeStore({ ids: ['cur'], byId: { cur: row({ blank: true, cwd: 'C:/ws', retainedBy: { mainView: 1 } }) }, phase: 'ready' })
    const s = start(b, store, {
      workspace: {
        startSession() { /* 宿主复用当前空白：主视图不变、目录不增长 */ },
        openSession() {}
      }
    })
    s.h.ctx.uiWorkspace.startSession()
    await new Promise(r => setTimeout(r, 2300))  // 等满 ~2s 稳定窗口
    assert(s.h.created.length === 1, '当前空白被复用（主视图未变）⇒ 稳定窗口后仍铸新')
    assert(s.h.opened.join(',') === 'fresh-1', '铸新后打开新会话（离开带锁空白）')
    s.dispose()
  }
  /* 稳定窗口内目录长了新 id（宿主其实建了别的）⇒ 不纠正（fail-open） */
  {
    const b = boot()
    const store = makeStore({ ids: ['cur'], byId: { cur: row({ blank: true, retainedBy: { mainView: 1 } }) }, phase: 'ready' })
    const s = start(b, store, {
      workspace: {
        startSession() {
          /* 宿主建了新会话但主视图暂未切（目录增长） */
          store.update(st => ({ ...st, ids: st.ids.concat('other'), byId: { ...st.byId, other: row({ blank: true }) } }))
        },
        openSession() {}
      }
    })
    s.h.ctx.uiWorkspace.startSession()
    await new Promise(r => setTimeout(r, 2300))
    assert(s.h.created.length === 0, '目录已增长 ⇒ 不双铸（fail-open）')
    s.dispose()
  }
  /* 无 uiWorkspace ⇒ 降级不崩 */
  {
    const b = boot()
    const store = makeStore({ ids: [], byId: {}, phase: 'ready' })
    const s = start(b, store, { noWorkspace: true })
    assert(s.keeper.getState().phase === 'ready', '无 uiWorkspace ⇒ keeper 照常装配')
    s.dispose()
  }
})()

/* ==== 组 8：AI 派发标签轮询（规则③宿主→客户端通道；tick 同时触发 agent+host 两路） ==== */
;(async () => {
  /* 成功：取走 ids 以 agent 纳入，固定路径 + origin；host 路同拍空 drain */
  {
    const b = boot()
    const store = makeStore({ ids: ['ag1'], byId: { ag1: row({ displayTitle: 'Agent', running: true }) }, phase: 'ready' })
    const { keeper } = start(b, store)
    b.setFetch(url => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ids: url.endsWith(AGENT_PATH) ? ['ag1'] : [] }) }))
    assert(b.fetchCalls.length === 0, 'apply 时不轮询（仅周期 tick 触发）')
    b.intervals[0].fn()  // tick = beat + pollAgentTabs + pollHostTabs
    await flush()
    assert(agentCalls(b).length === 1, 'tick 触发一次 agent 轮询')
    assert(hostCalls(b).length === 1, 'tick 同拍触发一次 host 轮询')
    assert(agentCalls(b)[0].url === b.locationStub.origin + AGENT_PATH, 'agent 轮询固定端点 origin+path')
    assert(keeper.getState().ids.join(',') === 'ag1', 'AI 派发 id 以 agent 纳入')
    assert(keeper.getState().sessions.ag1.status === 'alive', '纳入的 agent 会话判活')
    /* 再 tick：drain 已空 ⇒ 不重复纳入 */
    b.setFetch(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ids: [] }) }))
    b.intervals[0].fn(); await flush()
    assert(keeper.getState().ids.length === 1, '空 drain 不重复纳入')
  }
  /* 失败冷却退避 + 恢复（agent/host 各自独立冷却，同拍同 404） */
  {
    const b = boot()
    const store = makeStore({ ids: [], byId: {}, phase: 'ready' })
    const { keeper } = start(b, store)
    b.setFetch(() => Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) }))
    b.intervals[0].fn(); await flush()
    assert(agentCalls(b).length === 1, '首次 agent 轮询（404）')
    assert(hostCalls(b).length === 1, '首次 host 轮询（404）')
    b.intervals[0].fn(); await flush()
    assert(agentCalls(b).length === 1, 'agent 冷却期内不再轮询（退避 30s）')
    assert(hostCalls(b).length === 1, 'host 冷却期内不再轮询（退避 30s）')
    b.advance(30001)
    b.setFetch(url => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ids: url.endsWith(AGENT_PATH) ? ['ag2'] : [] }) }))
    store.set({ ids: ['ag2'], byId: { ag2: row({ running: true }) }, phase: 'ready' })
    b.intervals[0].fn(); await flush()
    assert(agentCalls(b).length === 2, 'agent 冷却过后恢复轮询')
    assert(keeper.getState().ids.join(',') === 'ag2', '恢复后正常纳入')
  }
  /* 防重入：agent pending 期间不重复 fetch（host 路即时空 drain 不受影响） */
  {
    const b = boot()
    const store = makeStore({ ids: [], byId: {}, phase: 'ready' })
    start(b, store)
    let resolveAgent
    b.setFetch(url => url.endsWith(AGENT_PATH)
      ? new Promise(r => { resolveAgent = r })
      : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ids: [] }) }))
    b.intervals[0].fn()
    assert(agentCalls(b).length === 1, '发起一次 agent fetch（pending）')
    b.intervals[0].fn()
    assert(agentCalls(b).length === 1, 'agent pending 期间防重入不重复 fetch')
    resolveAgent({ ok: true, status: 200, json: () => Promise.resolve({ ids: [] }) })
    await flush()
    b.intervals[0].fn(); await flush()
    assert(agentCalls(b).length === 2, '完成后允许下一次 agent 轮询')
  }
  /* 无 fetch/无 location 环境优雅降级（不崩） */
  {
    const b = boot()
    delete b.sandbox.fetch
    const store = makeStore({ ids: [], byId: {}, phase: 'ready' })
    start(b, store)
    b.intervals[0].fn()
    assert(true, '无 fetch 环境 tick 不崩')
  }

  /* ==== 组 9：宿主新会话探测轮询（规则④ host 来源，远程 fork/定时任务修复） ==== */
  /* 成功：host ids 以 host 来源纳入（enroll⇒retain⇒会话记录可见） */
  {
    const b = boot()
    const store = makeStore({ ids: ['fork1'], byId: { fork1: row({ displayTitle: '远程分支', running: true }) }, phase: 'ready' })
    const { keeper, h } = start(b, store)
    b.setFetch(url => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ids: url.endsWith(HOST_PATH) ? ['fork1'] : [] }) }))
    b.intervals[0].fn(); await flush()
    assert(hostCalls(b).length === 1, 'host 轮询固定端点')
    assert(hostCalls(b)[0].url === b.locationStub.origin + HOST_PATH, 'host 端点 origin+path')
    assert(keeper.getState().ids.join(',') === 'fork1', '远程 fork id 以 host 纳入')
    assert(h.retains.some(r => r.id === 'fork1' && r.source === 'sessionKeeper'), 'host 纳入建立保活 retain（连带进会话记录）')
    assert(keeper.getState().sessions.fork1.status === 'alive', '纳入的 host 会话判活')
  }
  /* host 独立冷却：agent 正常、host 404 ⇒ 仅 host 退避，agent 不受影响 */
  {
    const b = boot()
    const store = makeStore({ ids: [], byId: {}, phase: 'ready' })
    start(b, store)
    b.setFetch(url => Promise.resolve(url.endsWith(HOST_PATH)
      ? { ok: false, status: 404, json: () => Promise.resolve({}) }
      : { ok: true, status: 200, json: () => Promise.resolve({ ids: [] }) }))
    b.intervals[0].fn(); await flush()
    assert(hostCalls(b).length === 1 && agentCalls(b).length === 1, '首拍两路各一次')
    b.intervals[0].fn(); await flush()
    assert(hostCalls(b).length === 1, 'host 404 冷却期内不重试')
    assert(agentCalls(b).length === 2, 'agent 不受 host 冷却影响照常轮询')
    b.advance(30001)
    b.intervals[0].fn(); await flush()
    assert(hostCalls(b).length === 2, 'host 冷却过后恢复')
  }
  /* host 防重入：host pending 期间不重复 fetch */
  {
    const b = boot()
    const store = makeStore({ ids: [], byId: {}, phase: 'ready' })
    start(b, store)
    let resolveHost
    b.setFetch(url => url.endsWith(HOST_PATH)
      ? new Promise(r => { resolveHost = r })
      : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ids: [] }) }))
    b.intervals[0].fn()
    assert(hostCalls(b).length === 1, '发起一次 host fetch（pending）')
    b.intervals[0].fn()
    assert(hostCalls(b).length === 1, 'host pending 期间防重入不重复 fetch')
    resolveHost({ ok: true, status: 200, json: () => Promise.resolve({ ids: [] }) })
    await flush()
    b.intervals[0].fn(); await flush()
    assert(hostCalls(b).length === 2, '完成后允许下一次 host 轮询')
  }

  await gateTests  // 组 7c 的新建闸断言先落定，再报总数
  console.log('\n' + passed + ' assertions passed (rule-first keeper regression)')
})().catch(err => { console.error('FAIL(async):', err); process.exit(1) })