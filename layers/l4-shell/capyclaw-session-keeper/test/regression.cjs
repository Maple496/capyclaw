/*
 * @capyclaw/session-keeper 逻辑回归（node，无需浏览器/认证）——单一真源版。
 * 用法：node test/regression.cjs
 * vm 沙箱加载 client/client.js；fake 定时器/Date.now 控制心跳；mock 宿主
 * sessions.list/retain/provide；fetch/location 桩接一个「宿主真源」内存实现
 * （state/admit/close/move），客户端只做只读投影 + 意图转交。
 *
 * 核心断言（2026-11-25 规则收敛，用户要求最简规则）：
 *   规则一：标签集合只有一份、只有宿主能写 ⇒ 客户端零持久化、零合并、零本地纳入；
 *   规则二：只有三个动作能改、来源白名单 user-open/user-create/agent（校验在宿主）。
 *   ① 投影：客户端 ids 恒等于宿主 ids（含宿主外部变更，如 AI 派发）；
 *   ② 心跳/主视图/running 会话绝不纳入（客户端根本没有纳入口径）；
 *   ③ manage/unmanage/move 只转交对应端点，不做本地集合修改；
 *   ④ 保活随投影增删、判活三态、awaiting、active 跟随、发布去重、dispose 幂等；
 *   ⑤ 关空白会话顺手归档（独立性闸②）；不包装宿主 startSession。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const vm = require('vm')
const SRC = path.join(__dirname, '..', 'client', 'client.js')
const STATE_PATH = '/capyclaw/session-tabs/state'
const ACTION = '/capyclaw/session-tabs/'
const SOURCES = ['user-open', 'user-create', 'agent']

let passed = 0
function assert(cond, msg) {
  if (!cond) { console.error('FAIL: ' + msg); process.exit(1) }
  passed++; console.log('ok - ' + msg)
}
/* 客户端的 fetch→then 链有多跳，等几个宏任务让投影落定。 */
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 0)) }
async function main() {

/* 宿主真源的内存替身：与 lib/tab-store.mjs 同语义（白名单 + 三动作）。 */
function makeHost(initial, initialTitles) {
  let ids = (initial || []).slice()
  let titles = Object.assign({}, initialTitles || {})
  const actions = []
  return {
    actions,
    get ids() { return ids.slice() },
    set(next) { ids = next.slice() },   // 宿主侧外部变更（AI 派发/别窗关闭）
    setTitles(next) { titles = Object.assign({}, next || {}) },
    handle(url, o) {
      const body = o && o.body ? JSON.parse(o.body) : {}
      if (url.endsWith(STATE_PATH)) return { ids: ids.slice(), rev: actions.length, titles: Object.assign({}, titles) }
      const action = url.slice(url.indexOf(ACTION) + ACTION.length)
      actions.push({ action, body })
      if (action === 'admit') {
        const src = String(body.source || '')
        if (SOURCES.indexOf(src) < 0) return { ok: false, error: '非法来源：' + src }
        if (ids.indexOf(body.id) < 0) ids.push(body.id)
        return { ok: true, ids: ids.slice() }
      }
      if (action === 'close') {
        ids = ids.filter(x => x !== body.id)
        return { ok: true, ids: ids.slice() }
      }
      if (action === 'move') {
        const from = ids.indexOf(body.id)
        if (from < 0) return { ok: false, error: '未受管' }
        const to = Math.max(0, Math.min(ids.length - 1, Number(body.toIndex) || 0))
        ids.splice(from, 1); ids.splice(to, 0, body.id)
        return { ok: true, ids: ids.slice() }
      }
      return { ok: false, error: 'unknown action' }
    }
  }
}

function boot(opts) {
  opts = opts || {}
  const host = opts.host || makeHost()
  let fakeNow = 1_000_000
  const intervals = []
  const visHandlers = []
  const documentStub = {
    hidden: false,
    addEventListener: (t, fn) => { if (t === 'visibilitychange') visHandlers.push(fn) },
    removeEventListener: (t, fn) => { if (t !== 'visibilitychange') return; const i = visHandlers.indexOf(fn); if (i >= 0) visHandlers.splice(i, 1) }
  }
  const warns = []
  const fetchCalls = []
  let fetchImpl = opts.fetch || null
  /* 客户端不该碰 localStorage：给它一个会记账的桩，任何写入都是违规。 */
  const lsWrites = []
  const localStorageStub = {
    getItem: () => null,
    setItem: (k, v) => lsWrites.push({ k, v })
  }
  const windowStub = { __ModuleLoader__: { load: d => { sandbox.__loaded = d } } }
  const sandbox = {
    window: windowStub,
    document: documentStub,
    localStorage: localStorageStub,
    location: { origin: 'http://127.0.0.1:2938' },
    fetch: (url, o) => {
      fetchCalls.push({ url, o })
      if (fetchImpl) return fetchImpl(url, o)
      return Promise.resolve({ ok: true, json: () => Promise.resolve(host.handle(url, o)) })
    },
    console: { log: () => {}, warn: (...a) => warns.push(a), error: (...a) => warns.push(a) },
    Date: { now: () => fakeNow },
    setInterval: (fn, ms) => { intervals.push({ fn, ms, cleared: false }); return intervals.length - 1 },
    clearInterval: id => { if (intervals[id]) intervals[id].cleared = true },
    setTimeout: setTimeout, clearTimeout: clearTimeout
  }
  vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox, { filename: SRC })
  return {
    sandbox, loaded: sandbox.__loaded, intervals, visHandlers, warns, fetchCalls, host,
    setFetch: f => { fetchImpl = f },
    lsWrites,
    stateCalls: () => fetchCalls.filter(c => c.url.endsWith(STATE_PATH)),
    actionCalls: a => fetchCalls.filter(c => c.url.endsWith(ACTION + a)),
    now: () => fakeNow,
    advance: ms => { fakeNow += ms },
    tick: () => intervals[0].fn()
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
  const retains = [], releases = [], provided = {}, archives = [], created = [], opened = [], started = []
  const pathTable = Object.assign({}, opts.paths || {})
  const ctx = {
    sessions: {
      list: store,
      retain: (id, o) => { retains.push({ id, source: o && o.source }); return { release: () => releases.push(id), ready: Promise.resolve() } }
    },
    provide: (name, svc) => { provided[name] = svc; return () => { delete provided[name] } }
  }
  /* 0.3 的第二跳入口：`ctx.reflect.get(path, false)` 按完整服务名直取，
     不受 inject 门禁、缺服务给 undefined。桩只认显式 pathTable，
     单段名仍由 ctx.get 兜底。 */
  ctx.reflect = {
    get: (path) => (Object.prototype.hasOwnProperty.call(pathTable, path) ? pathTable[path] : null)
  }
  if (opts.noSessions) delete ctx.sessions
  /* 0.3 的客户端 ctx 一定带 get：服务只经它取。桩也要有同形入口，
     否则测的是「没有 get 的 ctx」这种现实中不存在的形状。 */
  ctx.get = opts.get || (name => (ctx[name] || null))
  if (opts.uiSession) ctx.uiSession = { sessionStatus: opts.uiSession }
  if (opts.binding) ctx.sessions.binding = opts.binding
  if (ctx.sessions) ctx.sessions.create = (req) => { created.push(req); return Promise.resolve('fresh-' + created.length) }
  if (!opts.noWorkspace) {
    ctx.uiWorkspace = Object.assign({
      archiveSession: id => { archives.push(id); return Promise.resolve() },
      openSession: id => { opened.push(id) },
      startSession: (...a) => { started.push(a) }
    }, opts.workspace || {})
  }
  return { ctx, retains, releases, provided, archives, created, opened, started }
}
const row = (over) => Object.assign({ displayTitle: 'T', running: false, updatedAt: 1_000_000, retainedBy: {} }, over)
function start(b, store, opts) {
  const h = makeCtx(store, opts)
  const api = b.loaded.factory(() => { throw new Error('keeper 不应 require 任何模块') })
  const dispose = api.apply(h.ctx)
  return { h, api, dispose, keeper: h.provided.sessionKeeper }
}
const directory = (ids, over) => {
  const byId = {}
  ids.forEach(id => { byId[id] = row((over && over[id]) || {}) })
  return { ids: ids.slice(), byId, phase: 'ready' }
}

/* ==== 组 0：模块面 ==== */
{
  const b = boot()
  assert(b.loaded && b.loaded.id === '@capyclaw/session-keeper', '模块注册 id 正确')
  const store = makeStore({ ids: [], byId: {}, phase: 'pending' })
  const { api, keeper } = start(b, store)
  assert(api.inject.length === 0, 'inject 必须为空：0.3 里任一服务缺席都会让插件永久 pending（零标签、零报错，2026-12-13 事故）')
  assert(keeper && ['manage', 'unmanage', 'move', 'subscribe', 'getState'].every(k => typeof keeper[k] === 'function'), '唯一接口五成员')
  assert(Object.keys(keeper).length === 5, '接口成员数=5（无多余对外面）')
  const ns = b.sandbox.window.__capyclaw
  assert(ns && ns.services.sessionKeeper === keeper, '同时写显式全局注册表 window.__capyclaw.services.sessionKeeper')
  assert(ns.boot.keeper.loaded === true && ns.boot.keeper.applied === true, '全局注册表记录 loaded/applied 两个阶段（降级文案可分辨卡在哪层）')
  assert(Array.isArray(ns.boot.keeper.servicesAt) && ns.boot.keeper.servicesAt.indexOf('sessionKeeper') >= 0, 'boot.keeper.servicesAt 快照已注册服务名（控制台可直接读回）')
  assert(b.intervals.length === 1 && b.intervals[0].ms === 5000, '心跳定时器 5s 已装')
  assert(keeper.getState().phase === 'pending', 'pending 快照 ⇒ phase pending')
  assert(b.stateCalls().length === 1, '装配即拉一次宿主投影')
}

/* ==== 组 0b：服务可选（0.3 Cordis）——缺席不 pending，get 也不要求 inject ==== */
{
  const b = boot({ host: makeHost(['s1']) })
  const store = makeStore(directory(['s1']))
  const sessionsSvc = {
    list: store,
    retain: () => ({ release: () => {} }),
    binding: () => null
  }
  const h = makeCtx(store, { noSessions: true, get: name => (name === 'sessions' ? sessionsSvc : undefined) })
  const api = b.loaded.factory(() => { throw new Error('keeper 不应 require 任何模块') })
  const dispose = api.apply(h.ctx)
  await flush()
  const keeper = b.sandbox.window.__capyclaw.services.sessionKeeper
  assert(!!keeper && typeof keeper.getState === 'function', '服务经 ctx.get 取得：缺直接属性也照常激活并暴露接口')
  assert(keeper.getState().ids.join(',') === 's1', 'ctx.get 得到的 sessions.list 仍驱动投影')
  dispose()
  assert(!b.sandbox.window.__capyclaw.services.sessionKeeper, 'dispose 摘掉全局注册（不留悬空服务）')
  assert(b.sandbox.window.__capyclaw.boot.keeper.applied === false, 'dispose 后全局 applied=false')
}

/* ==== 组 0c：第二跳必须走 ctx.reflect.get(path,false)（2026-12-13 实测死因） ==== */
{
  const b = boot({ host: makeHost(['s1']) })
  const store = makeStore(directory(['s1']))
  const pend = { getSnapshot: () => new Map(), subscribe: () => () => {} }
  const h = makeCtx(store, {
    noSessions: true,
    paths: { 'sessions.list': store, 'uiSession.sessionStatus': pend },
    get: name => {
      /* 模拟 traceable 代理：第二跳（service.member）按完整路径检查 inject 抛错。 */
      if (name === 'uiSession') throw new Error('cannot get property "uiSession.sessionStatus" without inject')
      return null
    }
  })
  const api = b.loaded.factory(() => { throw new Error('keeper 不应 require 任何模块') })
  const dispose = api.apply(h.ctx)
  await flush()
  const keeper = b.sandbox.window.__capyclaw.services.sessionKeeper
  assert(!!keeper && typeof keeper.getState === 'function', '嵌套服务经 reflect 路径读到：keeper 不因 inject 门禁抛错而死')
  assert(keeper.getState().ids.join(',') === 's1', 'sessions.list 路径读取仍驱动投影')
  assert(b.sandbox.window.__capyclaw.boot.keeper.applied === true, 'apply 成功（applied=true）')
  assert(h.ctx.reflect && typeof h.ctx.reflect.get === 'function', '桩按 0.3 形状提供 reflect.get')
  dispose()
}

/* ==== 组 0d：启动时本地会话列表未就绪——不把会话 id 当标题、不误报 missing ==== */
{
  const b = boot({ host: makeHost(['a', 'b']) })
  const store = makeStore({ ids: [], byId: {}, phase: 'pending' })
  const { keeper } = start(b, store)
  await flush()
  let st = keeper.getState()
  assert(st.ids.join(',') === 'a,b', '宿主投影先到：标签集合已就绪')
  assert(st.sessions.a.status === 'loading' && st.sessions.b.status === 'loading', '本地会话列表 pending ⇒ 标签状态 loading（不是 missing）')
  assert(st.sessions.a.title === '' && st.sessions.b.title === '', '标题未加载时留空，不用会话 id/编码占位')
  store.set({ ids: ['a', 'b'], byId: { a: row({ displayTitle: 'Alpha' }), b: row({ displayTitle: 'Beta' }) }, phase: 'ready' })
  st = keeper.getState()
  assert(st.sessions.a.title === 'Alpha' && st.sessions.b.title === 'Beta' && st.sessions.a.status === 'alive', '列表就绪后标题与存活态立即更新')
  store.set({ ids: ['a'], byId: { a: row({ displayTitle: 'Alpha' }) }, phase: 'ready' })
  st = keeper.getState()
  assert(st.sessions.b.status === 'missing' && st.sessions.b.title === 'Beta', '列表就绪后真正消失 ⇒ missing，保留已加载标题')
  keeper.manage('ghost', 'user-open'); await flush()
  st = keeper.getState()
  assert(st.ids.indexOf('ghost') >= 0 && st.sessions.ghost.title !== 'ghost', '列表就绪后新出现但无目录行的标签也不显示 id')
}
{
  const b = boot({ host: makeHost(['session-raw']) })
  const store = makeStore({
    ids: ['session-raw'], phase: 'ready',
    byId: { 'session-raw': row({ displayTitle: 'session-raw', title: undefined }) }
  })
  const { keeper } = start(b, store)
  await flush()
  assert(keeper.getState().sessions['session-raw'].title !== 'session-raw', '列表行的 displayTitle 回退到原始 id 时也不显示会话编码')
}
/* ==== 组 0e：宿主 /state 附带只读标题投影 —— 启动首屏直接显示真实标题 ==== */
{
  const b = boot({ host: makeHost(['a', 'b'], { a: 'Alpha', b: 'Beta' }) })
  const store = makeStore({ ids: [], byId: {}, phase: 'pending' })
  const { keeper } = start(b, store)
  await flush()
  let st = keeper.getState()
  assert(st.sessions.a.title === 'Alpha' && st.sessions.b.title === 'Beta', '本地会话列表 pending 时先用宿主 titles 显示真实标题（不等全量列表）')
  assert(st.sessions.a.status === 'loading', '状态仍如实是 loading（标题先到不代表目录已就绪）')
  /* DSH 客户端列表就绪后以实时列表为准（改名即时），宿主投影不覆盖新标题。 */
  store.set({ ids: ['a', 'b'], byId: { a: row({ displayTitle: 'Alpha Fresh' }), b: row({ displayTitle: 'Beta' }) }, phase: 'ready' })
  st = keeper.getState()
  assert(st.sessions.a.title === 'Alpha Fresh', 'DSH 客户端列表标题优先于宿主启动投影')
  assert(st.sessions.b.status === 'alive', '列表就绪后状态回 alive')
  b.host.set(['a', 'b', 'm']); b.host.setTitles({ a: 'Alpha Fresh', b: 'Beta', m: 'Cached Missing' })
  b.advance(5001); b.tick(); await flush()
  st = keeper.getState()
  assert(st.sessions.m && st.sessions.m.status === 'missing' && st.sessions.m.title === 'Cached Missing', '缺失标签仍可用宿主标题显示（绝不退回 id）')
}
{
  const b = boot({ host: makeHost(['x'], { x: 'x', y: 42 }) })
  const store = makeStore({ ids: [], byId: {}, phase: 'pending' })
  const { keeper } = start(b, store)
  await flush()
  assert(keeper.getState().sessions.x.title === '', '宿主 titles 里等于 id/非字符串的值被过滤')
}

/* ==== 组 1：规则一——客户端零持久化、零本地集合 ==== */
{
  const b = boot({ host: makeHost(['h1', 'h2']) })
  const store = makeStore(directory(['h1', 'h2']))
  const { keeper } = start(b, store)
  await flush()
  assert(keeper.getState().ids.join(',') === 'h1,h2', 'ids 来自宿主投影')
  assert(b.lsWrites.length === 0, '客户端零 localStorage 写入（真源在宿主）')
  assert(b.actionCalls('admit').length === 0 && b.actionCalls('close').length === 0, '投影同步不触发任何写动作')
  /* 宿主侧外部变更（AI 派发/别窗关闭）⇒ 下一次拉取即跟随 */
  b.host.set(['h1', 'h3'])
  b.tick(); await flush()
  assert(keeper.getState().ids.join(',') === 'h1,h3', '宿主外部变更 ⇒ 客户端跟随（无本地合并）')
}

/* ==== 组 2：规则二——心跳/主视图/running 绝不纳入 ==== */
{
  const b = boot()
  const store = makeStore({ ids: [], byId: {}, phase: 'pending' })
  const { keeper, h } = start(b, store)
  store.set({ ids: ['s1', 's2', 's3'], byId: {
    s1: row({ displayTitle: 'Viewed', retainedBy: { mainView: 1 } }),
    s2: row({ displayTitle: 'Subagent', running: true }),
    s3: row({ displayTitle: 'Scheduled', running: true })
  }, phase: 'ready' })
  assert(keeper.getState().ids.length === 0, 'mainView + running 一律不自动纳入（客户端无纳入口径）')
  assert(h.retains.length === 0, '未纳入 ⇒ 不持保活引用')
  assert(keeper.getState().activeId === 's1', 'activeId 仍跟随 mainView（仅呈现）')
  b.tick(); await flush()
  assert(keeper.getState().ids.length === 0, '周期心跳不纳入')
  assert(b.actionCalls('admit').length === 0, '心跳从不发 admit')
  /* 主视图反复切换（含被查看）也不纳入——不再有任何手势推断 */
  store.set({ ids: ['s1', 's2'], byId: { s1: row({}), s2: row({ retainedBy: { mainView: 1 } }) }, phase: 'ready' })
  store.set({ ids: ['s1', 's2'], byId: { s1: row({ retainedBy: { mainView: 1 } }), s2: row({}) }, phase: 'ready' })
  assert(keeper.getState().ids.length === 0, '主视图变更也不纳入（无手势推断补丁）')
}

/* ==== 组 3：三个动作只转交宿主，白名单由宿主校验 ==== */
{
  const b = boot()
  const store = makeStore(directory(['a', 'b', 'c']))
  const { keeper } = start(b, store)
  await flush()
  assert(keeper.manage('x', 'user-open') === true, 'manage 受理（转交宿主）')
  await flush()
  assert(b.actionCalls('admit').length === 1, 'manage ⇒ POST admit 一次')
  assert(JSON.parse(b.actionCalls('admit')[0].o.body).source === 'user-open', 'admit 带上来源')
  assert(keeper.getState().ids.join(',') === 'x', '宿主纳入后投影出现 x')
  keeper.manage('y', 'user-create'); keeper.manage('z', 'agent'); await flush()
  assert(keeper.getState().ids.join(',') === 'x,y,z', '三合法来源各纳入一个')
  /* 非法来源：客户端不自行判定，宿主拒绝且不纳入 */
  const warnsBefore = b.warns.length
  keeper.manage('bad', 'host'); await flush()
  assert(keeper.getState().ids.indexOf('bad') < 0, '宿主拒绝非法来源 host ⇒ 不纳入')
  assert(b.warns.length > warnsBefore, '宿主拒绝有告警')
  keeper.manage('bad2'); await flush()
  assert(keeper.getState().ids.indexOf('bad2') < 0, '缺失来源 ⇒ 宿主拒绝')
  assert(keeper.manage('', 'agent') === false && keeper.manage(null, 'agent') === false && keeper.manage(7, 'agent') === false, '空/非法 id 客户端即拒')
  /* close */
  keeper.unmanage('y'); await flush()
  assert(b.actionCalls('close').length === 1, 'unmanage ⇒ POST close')
  assert(keeper.getState().ids.join(',') === 'x,z', '关闭后投影移除')
  /* move */
  assert(keeper.move('x', 1) === true, 'move 受理')
  await flush()
  assert(keeper.getState().ids.join(',') === 'z,x', 'move 由宿主重排后投影跟随')
  assert(keeper.move('nope', 0) === false, 'move 未知 id 拒绝（不在投影内）')
  assert(b.lsWrites.length === 0, '三动作全程零客户端落盘')
}

/* ==== 组 4：保活 / 判活三态 / awaiting / 发布去重 ==== */
{
  const b = boot({ host: makeHost(['a', 'b']) })
  const pendMap = new Map()
  const pendStore = { getSnapshot: () => pendMap, subscribe: () => () => {} }
  const store = makeStore({ ids: [], byId: {}, phase: 'pending' })
  const { keeper, h } = start(b, store, { uiSession: pendStore })
  store.set({ ids: ['a', 'b'], byId: {
    a: row({ displayTitle: 'Alpha', running: true }),
    b: row({ displayTitle: 'Beta', running: false })
  }, phase: 'ready' })
  await flush()
  assert(h.retains.length === 2 && h.retains.every(r => r.source === 'sessionKeeper'), '保活=retain(source sessionKeeper)')
  let st = keeper.getState()
  assert(st.sessions.a.status === 'alive' && st.sessions.b.status === 'alive', '新鲜 updatedAt ⇒ alive')
  let beats = 0
  keeper.subscribe(() => beats++)
  store.set({ ids: ['a', 'b'], byId: { a: row({ displayTitle: 'Alpha', running: true }), b: row({ displayTitle: 'Beta', running: false }) }, phase: 'ready' })
  assert(beats === 0, '内容不变 ⇒ 不重复发布')
  b.advance(120001)
  store.set({ ids: ['a', 'b'], byId: { a: row({ displayTitle: 'Alpha', running: true }), b: row({ displayTitle: 'Beta', running: false }) }, phase: 'ready' })
  st = keeper.getState()
  assert(st.sessions.a.status === 'stalled', 'running 久无活动 ⇒ stalled')
  assert(st.sessions.b.status === 'alive', '非 running 不判 stalled')
  pendMap.set('a', { pendingInteraction: { kind: 'question' } })
  store.set({ ids: ['a', 'b'], byId: { a: row({ displayTitle: 'Alpha', running: true }), b: row({ displayTitle: 'Beta' }) }, phase: 'ready' })
  assert(keeper.getState().sessions.a.awaiting === true, 'pendingInteraction ⇒ awaiting')
  pendMap.set('b', { completionUnread: true })
  store.set({ ids: ['a', 'b'], byId: { a: row({ displayTitle: 'Alpha', running: true }), b: row({ displayTitle: 'Beta' }) }, phase: 'ready' })
  assert(keeper.getState().sessions.b.completed === true && keeper.getState().sessions.b.completedFailed === false, 'completionUnread ⇒ completed（未查看的刚结束会话）')
  pendMap.set('b', { completionUnread: true, completionFailed: true })
  store.set({ ids: ['a', 'b'], byId: { a: row({ displayTitle: 'Alpha', running: true }), b: row({ displayTitle: 'Beta' }) }, phase: 'ready' })
  assert(keeper.getState().sessions.b.completedFailed === true, 'completionFailed ⇒ completedFailed（失败未查看）')
  store.set({ ids: ['b'], byId: { b: row({ displayTitle: 'Beta' }) }, phase: 'ready' })
  assert(keeper.getState().sessions.a.status === 'missing', '目录消失 ⇒ missing')
  assert(keeper.getState().ids.indexOf('a') >= 0, 'missing 不自动收标签（只人为关闭）')
  /* 宿主移除 a ⇒ 释放保活 */
  b.host.set(['b']); b.tick(); await flush()
  assert(h.releases.indexOf('a') >= 0, '投影移除 ⇒ release 保活')
}

/* ==== 组 5：实时事件流 liveAt 计活动 ==== */
{
  const b = boot({ host: makeHost(['a']) })
  let feedSub = null
  const feedStore = { getSnapshot: () => ({ change: { kind: 'append' } }), subscribe: fn => { feedSub = fn; return () => {} } }
  const store = makeStore({ ids: [], byId: {}, phase: 'pending' })
  const { keeper } = start(b, store, { binding: () => ({ eventSource: feedStore }) })
  store.set({ ids: ['a'], byId: { a: row({ running: true }) }, phase: 'ready' })
  await flush()
  b.advance(120001)
  store.set({ ids: ['a'], byId: { a: row({ running: true }) }, phase: 'ready' })
  assert(keeper.getState().sessions.a.status === 'stalled', '先误报停滞')
  feedSub()
  assert(keeper.getState().sessions.a.status === 'alive', '流式 append 计活动 ⇒ 立即回蓝')
}

/* ==== 组 6：独立性闸② + 不包装宿主 startSession ==== */
{
  const b = boot({ host: makeHost(['blank', 'hist']) })
  const store = makeStore({ ids: ['blank', 'hist'], byId: {
    blank: row({ blank: true, running: false }),
    hist: row({ blank: false, running: false })
  }, phase: 'ready' })
  const { keeper, h } = start(b, store)
  await flush()
  assert(h.started.length === 0, '不主动调用宿主 startSession')
  const origStart = h.ctx.uiWorkspace.startSession
  assert(!origStart[Symbol.for('cordis.original')], '不包装/monkey-patch 宿主 startSession（推断补丁已删）')
  keeper.unmanage('blank'); await flush()
  assert(h.archives.indexOf('blank') >= 0, '关闭仍空白的会话 ⇒ 顺手归档（闸②保留）')
  keeper.unmanage('hist'); await flush()
  assert(h.archives.indexOf('hist') < 0, '有历史的会话绝不归档')
}
{
  /* 无 uiWorkspace ⇒ 降级不崩 */
  const b = boot({ host: makeHost(['x']) })
  const store = makeStore(directory(['x'], { x: { blank: true } }))
  const { keeper } = start(b, store, { noWorkspace: true })
  await flush()
  keeper.unmanage('x'); await flush()
  assert(keeper.getState().ids.length === 0, '无 uiWorkspace 时关闭仍生效（归档尽力而为）')
}

/* ==== 组 7：宿主不可达 ⇒ 退避、不本地兜底；dispose 幂等 ==== */
{
  const b = boot({ host: makeHost(['a', 'b']) })
  const store = makeStore(directory(['a', 'b']))
  const { keeper, dispose } = start(b, store)
  await flush()
  assert(keeper.getState().ids.join(',') === 'a,b', '先拿到投影')
  b.setFetch(() => Promise.reject(new Error('host down')))
  b.tick(); await flush()
  assert(keeper.getState().ids.join(',') === 'a,b', '宿主不可达 ⇒ 保持投影，不本地增删')
  const callsBefore = b.fetchCalls.length
  b.tick(); await flush()
  assert(b.fetchCalls.length === callsBefore, '退避期内不重复请求')
  b.advance(30001)
  b.tick(); await flush()
  assert(b.fetchCalls.length > callsBefore, '退避到期后重试')
  /* dispose */
  const retBefore = b.fetchCalls.length
  dispose()
  assert(keeper.manage('c', 'agent') === false, 'dispose 后 manage 拒绝')
  assert(keeper.move('a', 0) === false, 'dispose 后 move 拒绝')
  b.tick(); await flush()
  assert(b.fetchCalls.length === retBefore, 'dispose 后不再请求宿主')
  assert(b.intervals[0].cleared === true, 'dispose 清定时器')
  dispose()
  assert(true, 'dispose 幂等')
}

/* ==== 组 8：页面隐藏停表、可见即补一拍 ==== */
{
  const b = boot({ host: makeHost(['a']) })
  const store = makeStore(directory(['a']))
  start(b, store)
  await flush()
  const before = b.fetchCalls.length
  b.sandbox.document.hidden = true
  b.visHandlers.forEach(fn => fn())
  assert(b.intervals[0].cleared === true, '页面隐藏 ⇒ 停表')
  b.sandbox.document.hidden = false
  b.visHandlers.forEach(fn => fn())
  await flush()
  assert(b.fetchCalls.length > before, '页面恢复可见 ⇒ 立即补拉投影')
}

/* ==== 组 9：宿主缺席要看得见（hostReady），但绝不本地兜底 ==== */
{
  const b = boot({ host: makeHost(['a']), fetch: () => Promise.reject(new Error('404')) })
  const store = makeStore(directory(['a']))
  const { keeper } = start(b, store)
  await flush()
  assert(keeper.getState().hostReady === false, '宿主端点缺席 ⇒ hostReady=false（供 UI 显示原因）')
  assert(keeper.getState().ids.length === 0, '宿主缺席时客户端不造任何标签（无第二份真源）')
  assert(b.lsWrites.length === 0, '宿主缺席也不落盘兜底')
  b.setFetch(null)
  b.advance(30001)
  b.tick(); await flush()
  assert(keeper.getState().hostReady === true, '宿主恢复 ⇒ hostReady=true')
  assert(keeper.getState().ids.join(',') === 'a', '恢复后采纳宿主投影')
}
{
  const b = boot({ host: makeHost(['a']) })
  const store = makeStore(directory(['a']))
  const { keeper } = start(b, store)
  await flush()
  assert(keeper.getState().hostReady === true, '正常装配 ⇒ hostReady=true')
  b.setFetch(() => Promise.reject(new Error('host down')))
  keeper.manage('z', 'user-open')
  await flush()
  assert(keeper.getState().hostReady === false, '写入动作打不通 ⇒ 立刻标记未就绪（点「+」没反应时用户能看见原因）')
  assert(keeper.getState().ids.join(',') === 'a', '写入失败不本地补一个标签')
}

console.log('\n' + passed + ' assertions passed')
}
main().catch(e => { console.error(e); process.exit(1) })
