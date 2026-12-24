/*
 * @capyclaw/session-tabs（薄 UI）逻辑回归（node，无需浏览器/认证）。
 * 用法：node test/regression.cjs
 * vm 沙箱加载 client/client.js；mock 唯一接口 ctx.sessionKeeper（可注入状态/订阅）、
 * 挂载锚 ctx.captionExtra（acquire/release/getMount/subscribe）、react-dom/client createRoot、
 * 宿主 uiWorkspace/sessions.using/sessions.create/workspaces.list；最小 React stub 真实调用视图。
 * 强断言单一职责：UI 不读 sessions.list、不碰 remote、不 retain、不持久化；
 * 强断言独立新建（v0.5）：+ ⇒ sessions.create({workspaceId}) 不传 sessionId、连点各新建、
 * 无 active 回退最近工作区、无工作区/失败回退 startSession；
 * 强断言放置：只经挂载锚 mount 节点挂 React 根，锚缺席不渲染、锚重建重挂、卸载对称 release。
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
function createElement(type, props) {
  return { type, props: props || {}, children: Array.prototype.slice.call(arguments, 2) }
}
const effectCleanups = []
const React = {
  createElement, Fragment: 'Fragment',
  useState: init => [typeof init === 'function' ? init() : init, () => {}],
  // 真实 React 在卸载时执行 effect cleanup；stub 收集之，由 createRoot.unmount 触发
  useEffect: fn => { const c = fn(); if (typeof c === 'function') effectCleanups.push(c) }
}
const styles = []
/* document 委托监听 registry（侧栏点开⇒默认固定，2026-11-25）：记录 click/keydown 监听器。 */
const docLis = {}
const documentStub = {
  createElement: () => ({ id: '', textContent: '', parentNode: null }),
  head: { appendChild: el => { el.parentNode = documentStub.head; styles.push(el) }, removeChild: el => { el.parentNode = null } },
  body: { tagName: 'body' },
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: (t, fn) => { (docLis[t] = docLis[t] || []).push(fn) },
  removeEventListener: (t, fn) => { if (docLis[t]) docLis[t] = docLis[t].filter(f => f !== fn) }
}
const fireDoc = (t, ev) => (docLis[t] || []).slice().forEach(fn => fn(ev))
let lsSets = 0
const localStorageStub = { getItem: () => null, setItem: () => { lsSets++ } }
const alerts = []
let loaded = null
const windowStub = { alert: m => alerts.push(m), __ModuleLoader__: { load: d => { loaded = d } } }

/* ---- mock react-dom/client：记录 createRoot/render/unmount 与挂载容器 ---- */
let renderCount = 0, unmountCount = 0, mountedEl = null, currentElement = null
const portals = []
const ReactDOM = {
  createPortal: (node, container) => { const p = { portal: true, node, container }; portals.push(p); return p },
  createRoot: el => ({
    render: element => { renderCount++; mountedEl = el; currentElement = element },
    unmount: () => { unmountCount++; mountedEl = null; currentElement = null; effectCleanups.splice(0).forEach(fn => fn()) }
  })
}
const requireStub = name => {
  if (name === 'react') return React
  if (name === 'react-dom/client') return ReactDOM
  throw new Error('unexpected require: ' + name)
}
function walk(n, fn) {
  if (n == null || n === false) return
  if (Array.isArray(n)) { n.forEach(x => walk(x, fn)); return }
  if (typeof n === 'string' || typeof n === 'number') { fn({ text: String(n) }); return }
  fn(n); (n.children || []).forEach(c => walk(c, fn))
}
const findAll = (tree, pred) => { const out = []; walk(tree, n => { if (n.props && pred(n)) out.push(n) }); return out }
const texts = tree => { const out = []; walk(tree, n => { if (n.text) out.push(n.text) }); return out }
const isTab = n => String(n.props.className || '').split(' ').indexOf('cst-tab') >= 0
const tabIds = tree => findAll(tree, isTab).map(n => n.props.key)
const tabOf = (tree, id) => findAll(tree, isTab).filter(n => n.props.key === id)[0]
const hasClass = (tab, cls) => String(tab.props.className).split(' ').indexOf(cls) >= 0
const spinOf = tab => findAll(tab, n => n.props.className === 'cst-spin').length
const closeOf = tab => findAll(tab, n => n.props.className === 'cst-close')[0]
const clickClose = tab => closeOf(tab).props.onClick({ stopPropagation() {} })
const dangerBtn = tree => findAll(tree, n => n.props.className === 'cst-btn danger')[0]
const flush = () => new Promise(r => setImmediate(r))
/* 等待 paint-first 宿主切换及 React/定时任务队列完成。 */
const hostFlush = () => new Promise(r => setTimeout(r, 30))
/* 视图树正文（确认模态经 createPortal 挂到 document.body：portal 节点单独收集，
   这里要把 portal 里的内容摊开，断言才看得到弹窗里的标题/按钮/文案）。 */
const unwrapPortals = x => {
  if (Array.isArray(x)) return x.map(unwrapPortals)
  if (x && x.portal) return unwrapPortals(x.node)
  if (x && typeof x === 'object' && Array.isArray(x.children)) return Object.assign({}, x, { children: x.children.map(unwrapPortals) })
  return x
}
const render = () => unwrapPortals(currentElement.type(currentElement.props))

/* ---- mock 唯一接口 sessionKeeper ---- */
const manages = [], manageCalls = [], unmanages = [], moves = []
const keeperSubs = new Set()
let kstate = { phase: 'pending', ids: [], activeId: null, sessions: {}, beatAt: 0 }
const keeper = {
  manage: (id, source) => { manages.push(id); manageCalls.push({ id, source }) },
  unmanage: id => unmanages.push(id),
  /* v0.8 mock move：记录意图并真实重排 kstate.ids（序真源语义），触发订阅 */
  move: (id, to) => {
    moves.push({ id, to })
    const i = kstate.ids.indexOf(id)
    if (i < 0) return false
    const t = Math.max(0, Math.min(kstate.ids.length - 1, to))
    if (t === i) return false
    kstate.ids.splice(i, 1); kstate.ids.splice(t, 0, id)
    setKeeper(Object.assign({}, kstate))
    return true
  },
  subscribe: fn => { keeperSubs.add(fn); return () => keeperSubs.delete(fn) },
  getState: () => kstate
}
function setKeeper(next) { kstate = next; keeperSubs.forEach(f => f()) }

/* ---- mock 挂载锚 captionExtra：mount 节点由"编排器"（测试）注入，acquire 不自动建 ---- */
const anchor = { occupied: false, mount: null, subs: new Set() }
const anchorNotify = () => anchor.subs.forEach(f => f())
const captionExtra = {
  acquire: () => { anchor.occupied = true; anchorNotify() },
  release: () => { anchor.occupied = false; anchor.mount = null; anchorNotify() },
  getMount: () => (anchor.occupied ? anchor.mount : null),
  subscribe: fn => { anchor.subs.add(fn); return () => anchor.subs.delete(fn) }
}
const setMount = el => { anchor.mount = el; anchorNotify() }

/* ---- 宿主 ctx：list/remote/retain 一律禁触（触即抛） ---- */
const opened = []
let created = 0
let cancelResult = { ok: true }
const usingCalls = []
const createCalls = []
let createResult = 'n1'
let createReject = false
const sessions = {
  create: opts => {
    createCalls.push(opts)
    return createReject ? Promise.reject(new Error('create failed')) : Promise.resolve(createResult)
  },
  using: (id, opts, op) => {
    usingCalls.push({ id, source: opts && opts.source })
    return Promise.resolve().then(() => op({ binding: { session: { cancel: () => Promise.resolve(cancelResult) } } }))
  }
}
/* ---- mock workspaces.list：仅新建时导航定位（v0.5） ---- */
let wsSnap = { phase: 'ready', items: [{ workspaceId: 'w1', path: '/a', sessionIds: ['s1', 's2'] }, { workspaceId: 'w2', path: '/b', sessionIds: ['s3'] }] }
const workspaces = { list: { getSnapshot: () => wsSnap } }
Object.defineProperty(sessions, 'list', { get() { throw new Error('薄 UI 不应读 sessions.list') } })
Object.defineProperty(sessions, 'retain', { get() { throw new Error('薄 UI 不应 retain') } })
const menuOpens = []
const contextMenus = { open: (t, p) => { menuOpens.push({ t, p }) } }
const ctx = { sessionKeeper: keeper, captionExtra, sessions, workspaces, uiWorkspace: { openSession: id => opened.push(id), startSession: () => { created++ } } }
Object.defineProperty(ctx, 'remote', { get() { throw new Error('薄 UI 不应订阅 remote') } })
Object.defineProperty(ctx, 'slots', { get() { throw new Error('薄 UI 不应再走宿主 slots/overlay') } })
/* 真实 0.3：服务只能经 ctx.get 取；未注入属性直接点会抛。这里把服务只挂在 get 里、
   属性全做成陷阱——证明 inject 清空后，keeper/captionExtra/宿主服务仍能按需取到。 */
const uiWorkspaceRef = ctx.uiWorkspace
const ctxServices = { contextMenus: contextMenus, sessionKeeper: keeper, captionExtra: captionExtra, sessions: sessions, workspaces: workspaces, uiWorkspace: uiWorkspaceRef }
ctx.get = name => (Object.prototype.hasOwnProperty.call(ctxServices, name) ? ctxServices[name] : undefined)
Object.keys(ctxServices).forEach(name => {
  if (name === 'contextMenus') return
  Object.defineProperty(ctx, name, { get() { throw new Error('未注入的服务不应直接点属性: ' + name) } })
})
Object.defineProperty(ctx, 'contextMenus', { get() { throw new Error('未注入的服务不应直接点属性') } })

const sandbox = { window: windowStub, document: documentStub, localStorage: localStorageStub, setTimeout, clearTimeout, console }
vm.createContext(sandbox)
vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox, { filename: SRC })
assert(loaded && loaded.id === '@capyclaw/session-tabs', '模块注册 id 正确')
const api = loaded.factory(requireStub)
assert(api.inject.length === 0, 'inject 必须为空：0.3 里 captionExtra 等按需注册，任何必需注入缺席都会让整个插件永久 pending（零标签、零报错）')
assert(api.inject.indexOf('captionExtra') < 0, 'captionExtra 不得写成必需注入：caption-map 只在 Windows 标题栏模式注册它')
assert(api.inject.indexOf('contextMenus') < 0, 'contextMenus 不得写成必需注入：旧版 DSH 没有该服务，必需注入会让本插件 pending 并拖垮整页启动（2026-12-10 Windows「找不到会话面板」事故）')
const dispose = api.apply(ctx)
assert(anchor.occupied === true, 'apply ⇒ 向挂载锚 acquire')
assert(renderCount === 0, '锚 mount 缺席 ⇒ 不创建 React 根（不渲染不崩页）')
const m1 = { id: 'mount-1' }
setMount(m1)
assert(renderCount === 1 && mountedEl === m1, '锚给出 mount ⇒ createRoot 挂进该节点')

async function main() {
  let t = render()
  assert(texts(t).indexOf('加载中…') >= 0 && tabIds(t).length === 0, 'keeper pending ⇒ 加载中且无标签')

  setKeeper({
    phase: 'ready', ids: ['s1', 's2', 's3'], activeId: 's1', beatAt: 1,
    sessions: {
      s1: { title: 'Alpha', running: false, status: 'alive' },
      s2: { title: 'Beta', running: true, status: 'alive' },
      s3: { title: 'Gamma', running: false, status: 'missing' }
    }
  })
  t = render()
  assert(tabIds(t).join(',') === 's1,s2,s3', '标签序完全来自 keeper.getState().ids')
  assert(tabOf(t, 's1').props['data-session-id'] === 's1' && tabOf(t, 's2').props['data-session-id'] === 's2', '标签元素带 data-session-id：供 caption-map 同步所属文件夹高亮')
  assert(hasClass(tabOf(t, 's1'), 'cst-active'), 'active 高亮来自 keeper.activeId')
  assert(spinOf(tabOf(t, 's2')) === 1 && spinOf(tabOf(t, 's1')) === 0, 'spinner 来自 keeper.sessions[].running')
  assert(hasClass(tabOf(t, 's3'), 'cst-missing'), 'missing 判活态渲染为淡化标签')
  assert(texts(t).indexOf('Alpha') >= 0 && texts(t).indexOf('Gamma') >= 0, '标题来自 keeper.sessions[].title')
  /* 启动时会话列表尚未就绪（keeper 投影 status=loading/title=''）：显示省略号，不把会话 id 当标题。 */
  const beforeLoading = kstate
  setKeeper({
    phase: 'pending', ids: ['session-12345678'], activeId: null, beatAt: 1,
    sessions: { 'session-12345678': { title: '', running: false, status: 'loading' } }
  })
  const tl = render()
  assert(texts(tl).indexOf('session-12345678') < 0, '标题加载中不显示会话 id/编码')
  assert(texts(tabOf(tl, 'session-12345678')).indexOf('…') >= 0, '标题加载中只显示省略号占位')
  assert(!hasClass(tabOf(tl, 'session-12345678'), 'cst-missing'), '标题加载中不误显为已消失')
  setKeeper(beforeLoading)
  /* 刚结束且未查看 ⇒ 标题前绿色圆点（失败未查看 ⇒ 错误色），原生同款状态点 */
  const beforeDot = kstate
  setKeeper({
    phase: 'ready', ids: ['s1', 's2', 's3'], activeId: 's1', beatAt: 1,
    sessions: {
      s1: { title: 'Alpha', running: false, status: 'alive', completed: true, completedFailed: false },
      s2: { title: 'Beta', running: true, status: 'alive', completed: true },
      s3: { title: 'Gamma', running: false, status: 'alive', completed: true, completedFailed: true }
    }
  })
  const td = render()
  assert(findAll(tabOf(td, 's1'), n => n.props.className === 'cst-dot').length === 1, 'completed ⇒ 标签标题前绿色圆点')
  assert(findAll(tabOf(td, 's2'), n => n.props.className === 'cst-dot').length === 0, 'running 时不显示已结束圆点（spinner 优先）')
  assert(findAll(tabOf(td, 's3'), n => n.props.className === 'cst-dot cst-dot-failed').length === 1, 'completedFailed ⇒ 错误色圆点')
  assert(styles[0].textContent.indexOf('.cst-dot{') >= 0 && styles[0].textContent.indexOf('--dsw-alias-state-success-primary') >= 0, '圆点用宿主成功态 token')
  setKeeper(beforeDot)
  t = render()
  tabOf(t, 's1').props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 20 })
  assert(menuOpens.length === 1 && menuOpens[0].t.kind === 'session' && menuOpens[0].t.value.sessionId === 's1' && menuOpens[0].t.value.displayTitle === 'Alpha' && menuOpens[0].p.x === 10 && menuOpens[0].p.y === 20, '右键标签 ⇒ 复用宿主会话右键菜单(session target+坐标)')

  setKeeper(Object.assign({}, kstate, { sessions: Object.assign({}, kstate.sessions, { s2: { title: 'Beta', running: true, status: 'stalled' } }) }))
  t = render()
  assert(hasClass(tabOf(t, 's2'), 'cst-stalled'), 'stalled 判活态渲染为警告色标签')
  assert(styles[0].textContent.indexOf('--dsw-alias-state-warn-primary') >= 0, 'stalled 警告色用真实宿主 token（浅/深均定义）')
  assert(styles[0].textContent.indexOf('position:fixed;top:0;left:0;right:0') < 0, '标签条不再自占全宽 fixed 顶栏（交给挂载锚排布）')

  tabOf(t, 's2').props.onClick()
  assert(opened.length === 0, 'paint-first：点击任务不同步调宿主（高亮先画）')
  t = render()
  assert(hasClass(tabOf(t, 's2'), 'cst-active') && hasClass(tabOf(t, 's2'), 'cst-switching'), '乐观高亮立即进 DOM')
  await hostFlush()
  assert(opened.join(',') === 's2' && manages.join(',') === 's2', '画过一帧后立即 ⇒ openSession + keeper.manage（无静置延迟）')
  assert(manageCalls[manageCalls.length - 1].source === 'user-open', '规则先行：open ⇒ manage 带 user-open 来源')
  /* 连点 latest-wins：未执行的交换被取消，只最后一次目标进宿主 */
  tabOf(t, 's3').props.onClick()
  tabOf(t, 's2').props.onClick()
  await hostFlush()
  assert(opened.join(',') === 's2,s2', '连点 ⇒ 合并到最后目标（s3 的交换被取消）')
  /* 点当前标签＝零操作 */
  setKeeper(Object.assign({}, kstate, { activeId: 's2' }))
  const ob = opened.length
  tabOf(render(), 's2').props.onClick()
  await hostFlush()
  assert(opened.length === ob, '点当前标签 ⇒ 零操作（不重复宿主交换）')

  /* v0.7 pointerdown：按下即激活（鼠标），触屏/关闭按钮/修饰键不抢占 */
  const pd = (id, kind) => tabOf(render(), id).props.onPointerDown({
    button: 0, pointerType: kind === 'touch' ? 'touch' : 'mouse',
    ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
    target: { closest: sel => (kind === 'close' && sel === '.cst-close') ? {} : null }
  })
  pd('s3')
  assert(opened.length === ob, 'pointerdown 任务同样零同步宿主调用（高亮先画）')
  t = render()
  assert(hasClass(tabOf(t, 's3'), 'cst-active') && hasClass(tabOf(t, 's3'), 'cst-switching'), '鼠标按下 ⇒ 乐观高亮立即（不等抬手）')
  pd('s1', 'touch'); pd('s1', 'close')
  t = render()
  assert(hasClass(tabOf(t, 's3'), 'cst-active') && !hasClass(tabOf(t, 's1'), 'cst-switching'), '触屏滚动/关闭按钮按下 ⇒ 不抢占激活')
  await hostFlush()
  assert(opened.length === ob + 1 && opened[opened.length - 1] === 's3', '画过一帧后 ⇒ 宿主交换落在按下目标')
  /* 同一帧内的快速连点仍 latest-wins；单击路径不再等待静置窗口。 */
  const obX = opened.length
  tabOf(render(), 's1').props.onClick()
  assert(opened.length === obX, '同一帧内快速连点 ⇒ 尚未执行的交换被合并')
  tabOf(render(), 's2').props.onClick()
  await hostFlush()
  assert(opened.length === obX + 1 && opened[opened.length - 1] === 's2', '快速连点一串 ⇒ 仅一次宿主重建（最后目标）')

  /* v0.8 拖拽排序：draggable + dragstart/dragover/drop/dragend，序变更只经 keeper.move */
  t = render()
  assert(tabOf(t, 's2').props.draggable === true, '标签 draggable（HTML5 原生 DnD）')
  const dt = { setData() {}, effectAllowed: '' }
  const dragStart = (id, fromClose) => tabOf(render(), id).props.onDragStart({
    dataTransfer: dt, preventDefault() { prevented = true },
    target: { closest: sel => (fromClose && sel === '.cst-close') ? {} : null }
  })
  let prevented = false
  dragStart('s1')
  t = render()
  assert(hasClass(tabOf(t, 's1'), 'cst-dragging') && moves.length === 0, 'dragstart ⇒ 仅本地拖拽态（零 keeper 调用）')
  dragStart('s2', true)
  assert(prevented === true && moves.length === 0 && !hasClass(tabOf(render(), 's2'), 'cst-dragging'), '从关闭按钮起拖 ⇒ preventDefault（不进入拖拽）')
  const overEv = x => ({ preventDefault() {}, stopPropagation() {}, clientX: x, currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 100 }) } })
  tabOf(t, 's3').props.onDragOver(overEv(90))
  t = render()
  assert(hasClass(tabOf(t, 's3'), 'cst-drop-after'), 'dragover 右半 ⇒ after 插入指示（标签自身 shadow，零图层）')
  tabOf(t, 's3').props.onDragOver(overEv(10))
  t = render()
  assert(hasClass(tabOf(t, 's3'), 'cst-drop-before'), 'dragover 左半 ⇒ before 插入指示')
  tabOf(t, 's3').props.onDrop(overEv(90))
  assert(moves.length === 1 && moves[0].id === 's1' && moves[0].to === 2, 'drop s3 右半 ⇒ keeper.move(s1,2)（from<to 先移除再插入换算）')
  t = render()
  assert(tabIds(t).join(',') === 's2,s3,s1' && !hasClass(tabOf(t, 's1'), 'cst-dragging'), '序真源 keeper 重排立即呈现 + 拖拽态清除')
  /* 拖到滚动口空白/「+」区 ⇒ 末尾 */
  const scrollOf = tree => findAll(tree, n => String(n.props.className || '').indexOf('cst-scroll') === 0)[0]
  dragStart('s2')
  const endEv = { preventDefault() {}, stopPropagation() {}, target: { closest: () => null } }
  scrollOf(render()).props.onDragOver(endEv)
  assert(hasClass(scrollOf(render()), 'cst-drop-end'), '空白区 dragover ⇒ 末尾插入指示（滚动口自身 shadow）')
  scrollOf(render()).props.onDrop(endEv)
  assert(moves.length === 2 && moves[1].id === 's2' && moves[1].to === 2, '空白区 drop ⇒ keeper.move 到末尾')
  /* dragend（Esc/取消）⇒ 清拖拽态，零 keeper 调用 */
  dragStart('s3')
  tabOf(render(), 's3').props.onDragEnd()
  t = render()
  assert(!hasClass(tabOf(t, 's3'), 'cst-dragging') && moves.length === 2, 'dragend ⇒ 清拖拽态（取消不排序）')
  /* drop 回自身 ⇒ 零排序 */
  dragStart('s1')
  const mBefore = moves.length
  tabOf(render(), 's1').props.onDrop(overEv(90))
  assert(moves.length === mBefore, 'drop 回自身 ⇒ 零排序')
  /* 键盘 Alt+方向键排序（可达性，与拖拽同一落点） */
  tabOf(render(), 's3').props.onKeyDown({ key: 'ArrowRight', altKey: true, preventDefault() {} })
  assert(moves.length === mBefore + 1 && moves[moves.length - 1].id === 's3', 'Alt+→ ⇒ keeper.move（键盘排序）')

  clickClose(tabOf(t, 's1'))
  t = render()
  assert(unmanages.join(',') === 's1' && findAll(t, n => n.props.className === 'cst-mask').length === 0, '空闲标签关闭 ⇒ 直接 keeper.unmanage（无确认）')

  setKeeper(Object.assign({}, kstate, { sessions: Object.assign({}, kstate.sessions, { s2: { title: 'Beta', running: true, status: 'alive' } }) }))
  t = render()
  clickClose(tabOf(t, 's2'))
  t = render()
  assert(findAll(t, n => n.props.className === 'cst-mask').length === 1 && texts(t).indexOf('停止并关闭标签？') >= 0, '运行中关闭 ⇒ 主题化确认模态')
  /* 2026-11-27 用户反馈「文字跑到窗口外」：模态原先画在 28px 高的顶栏挂载锚里，
     fixed 被祖先裁切/transform 参照系带偏。必须 portal 到 document.body。 */
  const maskPortals = portals.filter(p => p.node && p.node.props && p.node.props.className === 'cst-mask')
  assert(maskPortals.length === 1 && maskPortals[0].container === documentStub.body, '确认模态 portal 到 document.body（不画在顶栏节点里）')
  assert(currentElement.type(currentElement.props).children.filter(c => c && c.portal && c.node.props.className === 'cst-mask').length === 1, '模态只以 portal 形式存在，标签条 DOM 里没有它')
  cancelResult = { ok: true }
  dangerBtn(t).props.onClick()
  await flush()
  t = render()
  assert(usingCalls.length === 1 && usingCalls[0].id === 's2' && usingCalls[0].source === 'controllerOperation', '确认 ⇒ sessions.using(controllerOperation).cancel')
  assert(unmanages.indexOf('s2') >= 0, 'cancel ok ⇒ keeper.unmanage')

  /* 失败分支：标签保留 + 主题化 toast，零 window.alert */
  setKeeper({ phase: 'ready', ids: ['s2'], activeId: 's2', beatAt: 2, sessions: { s2: { title: 'Beta', running: true, status: 'alive' } } })
  t = render()
  clickClose(tabOf(t, 's2'))
  t = render()
  cancelResult = { ok: false }
  const unBefore = unmanages.length
  dangerBtn(t).props.onClick()
  await flush()
  t = render()
  assert(unmanages.length === unBefore, 'cancel 失败 ⇒ 不 unmanage（标签保留）')
  const notice = findAll(t, n => n.props.className === 'cst-notice')
  assert(notice.length === 1 && notice[0].props.role === 'alert' && texts(t).indexOf('停止会话失败，标签已保留。') >= 0, '失败 ⇒ 主题化 toast(role=alert)')
  assert(alerts.length === 0, '全程零原生 window.alert')
  await new Promise(r => setTimeout(r, 4200))
  assert(findAll(render(), n => n.props.className === 'cst-notice').length === 0, 'toast 4s 自动消失')

  /* 规则三扩展（2026-11-25 用户再授权）：父本身空闲+运行中子代理 ⇒ 数量徽标+关闭确认+停止子代理 */
  setKeeper({ phase: 'ready', ids: ['p1'], activeId: 'p1', beatAt: 3, sessions: { p1: { title: 'Parent', running: false, status: 'alive', subagents: ['c1', 'c2'] } } })
  t = render()
  const badge = findAll(tabOf(t, 'p1'), n => n.props.className === 'cst-sub')
  assert(badge.length === 1 && texts(badge[0]).join('') === '2', '父空闲+2 运行中子代理 ⇒ 数量徽标 2')
  assert(spinOf(tabOf(t, 'p1')) === 0, '父本身空闲 ⇒ 不画 spinner（徽标代替）')
  const kids = tabOf(t, 'p1').children
  const bi = kids.findIndex(n => n && n.props && n.props.className === 'cst-sub')
  const ti = kids.findIndex(n => n && n.props && n.props.className === 'cst-title')
  assert(bi >= 0 && ti > bi, '徽标在标题前面')
  clickClose(tabOf(t, 'p1'))
  t = render()
  assert(findAll(t, n => n.props.className === 'cst-mask').length === 1, '有运行中子代理的标签关闭 ⇒ 确认模态')
  assert(texts(t).some(s => String(s).indexOf('2 个子代理正在运行') >= 0), '模态文案说明子代理数量')
  const usingBefore = usingCalls.length
  cancelResult = { ok: true }
  dangerBtn(t).props.onClick()
  await flush()
  const cancelled = usingCalls.slice(usingBefore).map(c => c.id)
  assert(cancelled.indexOf('c1') >= 0 && cancelled.indexOf('c2') >= 0 && cancelled.indexOf('p1') >= 0, '确认 ⇒ 先停各子代理再停父会话')
  assert(unmanages.indexOf('p1') >= 0, 'cancel ok ⇒ unmanage 父标签')

  /* active 关闭跳邻居 */
  setKeeper({ phase: 'ready', ids: ['s2', 's3'], activeId: 's2', beatAt: 3, sessions: { s2: { title: 'Beta', running: false, status: 'alive' }, s3: { title: 'Gamma', running: false, status: 'alive' } } })
  t = render()
  clickClose(tabOf(t, 's2'))
  await hostFlush()
  assert(unmanages[unmanages.length - 1] === 's2' && opened[opened.length - 1] === 's3', 'active 标签关闭 ⇒ unmanage + 打开邻居')

  /* 规则先行：关最后一个标签不再自动新建会话（自动添加被禁止） */
  const kstateBeforeLast = kstate
  setKeeper({ phase: 'ready', ids: ['solo'], activeId: 'solo', beatAt: 3, sessions: { solo: { title: 'Solo', running: false, status: 'alive' } } })
  t = render()
  const createdBeforeLast = created, manageBeforeLast = manages.length
  clickClose(tabOf(t, 'solo'))
  await hostFlush()
  assert(unmanages[unmanages.length - 1] === 'solo', '关最后一个标签 ⇒ unmanage')
  assert(created === createdBeforeLast, '关最后一个标签 ⇒ 不自动 startSession 新建')
  assert(manages.length === manageBeforeLast, '关最后一个标签 ⇒ 不自动 manage 新会话')
  setKeeper(kstateBeforeLast)  // 还原状态，避免影响后续新建/卸载用例

  /* v0.5 独立新建：+ 绕开空白复用，必新建 */
  findAll(render(), n => n.props.className === 'cst-new')[0].props.onClick()
  assert(createCalls.length === 1 && createCalls[0].workspaceId === 'w1' && !('sessionId' in createCalls[0]), '+ ⇒ sessions.create({workspaceId}) 不传 sessionId（绕开宿主空白复用）')
  await flush()
  await hostFlush()
  assert(created === 0 && manages[manages.length - 1] === 'n1' && opened[opened.length - 1] === 'n1', '新建成功 ⇒ manage+openSession（新标签立即受管并打开），不走 startSession')
  assert(manageCalls.some(c => c.id === 'n1' && c.source === 'user-create'), '规则先行：create ⇒ manage 带 user-create 来源')
  createResult = 'n2'
  findAll(render(), n => n.props.className === 'cst-new')[0].props.onClick()
  await flush()
  await hostFlush()
  assert(createCalls.length === 2 && opened[opened.length - 1] === 'n2', '连点 + ⇒ 每次各新建独立会话（Chrome 式新标签）')
  /* 无 active ⇒ 最近工作区（含 updatedAt 最新受管会话者） */
  setKeeper({ phase: 'ready', ids: ['s2', 's3'], activeId: null, beatAt: 4, sessions: { s2: { title: 'Beta', running: false, status: 'alive', updatedAt: 100 }, s3: { title: 'Gamma', running: false, status: 'alive', updatedAt: 200 } } })
  createResult = 'n3'
  findAll(render(), n => n.props.className === 'cst-new')[0].props.onClick()
  await flush()
  await hostFlush()
  assert(createCalls[createCalls.length - 1].workspaceId === 'w2', '无 active ⇒ 回退最近工作区（updatedAt 最新）')
  /* 无工作区 ⇒ 回退宿主 startSession */
  wsSnap = { phase: 'ready', items: [] }
  findAll(render(), n => n.props.className === 'cst-new')[0].props.onClick()
  assert(created === 1, '无工作区 ⇒ 回退 uiWorkspace.startSession()')
  /* create 失败 ⇒ 回退，按钮不卡死 */
  wsSnap = { phase: 'ready', items: [{ workspaceId: 'w1', path: '/a', sessionIds: ['s2'] }] }
  createReject = true
  findAll(render(), n => n.props.className === 'cst-new')[0].props.onClick()
  await flush()
  assert(created === 2, 'create 失败 ⇒ 回退 startSession')
  createReject = false
  assert(lsSets === 0, '薄 UI 不持久化（标签集合真源在宿主，keeper 只是投影）')

  /* ---- 侧栏点开⇒默认固定（2026-11-25 用户规则；📌按钮已删除） ---- */
  const pinOf = tree => findAll(tree, n => n.props.className === 'cst-pin')[0]
  setKeeper({ phase: 'ready', ids: ['s2'], activeId: 'offbar', beatAt: 5, sessions: { s2: { title: 'Beta', running: false, status: 'alive' } } })
  assert(!pinOf(render()), '📌按钮已删除：当前会话不在顶栏也不再渲染 cst-pin')
  /* 会话树行桩：closest/hasAttribute/getAttribute 与宿主 Rows.tsx 行 DOM 同口径。 */
  const makeRow = (id, archived) => {
    const attrs = { 'data-row-key': 'session:' + id }
    if (archived) attrs['aria-description'] = 'archived'
    const row = {
      closest: sel => (sel === '[data-row-key^="session:"]' ? row : null),
      hasAttribute: k => Object.prototype.hasOwnProperty.call(attrs, k),
      getAttribute: k => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null)
    }
    return row
  }
  const lastManage = () => manageCalls[manageCalls.length - 1]
  let mb = manageCalls.length
  fireDoc('click', { target: makeRow('sidebar-1') })
  assert(manageCalls.length === mb + 1 && lastManage().id === 'sidebar-1' && lastManage().source === 'user-open', '侧栏点击会话行 ⇒ manage(id, user-open) 默认固定')
  mb = manageCalls.length
  fireDoc('click', { target: makeRow('sidebar-arch', true) })
  assert(manageCalls.length === mb, 'archived 行（aria-description）不可打开 ⇒ 不纳入')
  fireDoc('click', { target: { closest: () => null } })
  assert(manageCalls.length === mb, '非会话行点击（closest 无命中）⇒ 不纳入')
  fireDoc('click', { target: null })
  assert(manageCalls.length === mb, '空 target ⇒ 不纳入、不崩')
  const rowK = makeRow('sidebar-key')
  fireDoc('keydown', { key: 'Enter', target: rowK })
  assert(manageCalls.length === mb + 1 && lastManage().id === 'sidebar-key' && lastManage().source === 'user-open', '侧栏行 Enter ⇒ 默认固定')
  mb = manageCalls.length
  fireDoc('keydown', { key: ' ', target: rowK })
  assert(manageCalls.length === mb + 1 && lastManage().id === 'sidebar-key', '侧栏行 Space ⇒ 默认固定')
  mb = manageCalls.length
  fireDoc('keydown', { key: 'Enter', target: rowK, ctrlKey: true })
  fireDoc('keydown', { key: 'Enter', target: rowK, shiftKey: true })
  fireDoc('keydown', { key: 'a', target: rowK })
  fireDoc('keydown', { key: 'Enter', target: { closest: () => rowK } })
  assert(manageCalls.length === mb, '修饰键/其他键/行内子元素聚焦 ⇒ 不触发（与宿主 getTriggerProps 同口径）')
  assert(created === 2, '侧栏固定不新建会话')
  setKeeper({ phase: 'ready', ids: ['s2', 's3'], activeId: 's3', beatAt: 8, sessions: { s2: { title: 'Beta', running: false, status: 'alive' }, s3: { title: 'Gamma', running: false, status: 'alive' } } })

  /* ---- 宿主标签服务缺席要看得见（2026-11-25：真源在宿主，缺席时不静默空栏） ---- */
  const warnOf = tree => findAll(tree, n => n.props.className === 'cst-warn')[0]
  assert(!warnOf(render()), '宿主就绪 ⇒ 不显示告警')
  setKeeper({ phase: 'ready', ids: [], activeId: null, beatAt: 9, sessions: {}, hostReady: false })
  assert(warnOf(render()), '宿主未就绪 ⇒ 顶栏显示告警（说明为什么是空的）')
  const emptyNode = findAll(render(), n => n.props.className === 'cst-empty')[0]
  assert(emptyNode && /未就绪/.test((emptyNode.children || []).join('')), '空栏文案指向宿主未就绪，而非「没有打开的会话」')
  setKeeper({ phase: 'ready', ids: ['s2'], activeId: 's2', beatAt: 10, sessions: { s2: { title: 'Beta', running: false, status: 'alive' } }, hostReady: true })
  assert(!warnOf(render()), '宿主恢复 ⇒ 告警消失')
  setKeeper({ phase: 'ready', ids: ['s2', 's3'], activeId: 's3', beatAt: 11, sessions: { s2: { title: 'Beta', running: false, status: 'alive' }, s3: { title: 'Gamma', running: false, status: 'alive' } } })

  /* 锚让位/重建：旧根 unmount、新根重挂 */
  setMount(null)
  assert(unmountCount === 1 && mountedEl === null, '锚 mount 消失 ⇒ unmount 旧根')
  const m2 = { id: 'mount-2' }
  setMount(m2)
  assert(renderCount === 2 && mountedEl === m2, '锚重建 mount ⇒ 新根重挂到新节点')

  tabOf(render(), 's3').props.onClick()
  const ob2 = opened.length
  dispose()
  await hostFlush()
  assert(opened.length === ob2, '卸载 ⇒ 取消在途宿主交换（无身后 openSession）')
  assert(unmountCount === 2 && anchor.occupied === false && anchor.subs.size === 0 && keeperSubs.size === 0, '卸载 ⇒ unmount + release 锚 + 订阅全部解除')
  const mbAfterDispose = manageCalls.length
  fireDoc('click', { target: makeRow('after-dispose') })
  fireDoc('keydown', { key: 'Enter', target: makeRow('after-dispose') })
  assert(manageCalls.length === mbAfterDispose, '卸载 ⇒ 侧栏委托监听一并移除（无身后纳入）')
  assert((docLis.click || []).length === 0 && (docLis.keydown || []).length === 0, '卸载 ⇒ document click/keydown 监听清零')

  /* ---- 切换体验：第二个带 DOM 能力的 vm 沙箱（v0.3 零附加图层/乐观高亮/连点/对称拆卸） ---- */
  function makeEl(tag) {
    const el = {
      tagName: tag, children: [], attrs: {}, style: {}, className: '', parentNode: null,
      innerHTML: '', scrollTop: 0, rect: null,
      appendChild(c) { c.parentNode = el; el.children.push(c); return c },
      removeChild(c) { el.children = el.children.filter(x => x !== c); c.parentNode = null; return c },
      setAttribute(k, v) { el.attrs[k] = String(v) },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(el.attrs, k) ? el.attrs[k] : null },
      removeAttribute(k) { delete el.attrs[k] },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(el.attrs, k) },
      getBoundingClientRect() { return el.rect || { left: 0, top: 0, width: 0, height: 0 } },
      querySelector(sel) { return queryAll(el, sel)[0] || null },
      querySelectorAll(sel) { return queryAll(el, sel) },
      addEventListener() {}, removeEventListener() {}, scrollIntoView() {}, focus() {}
    }
    el.classList = {
      add: c => { if (!el.classList.contains(c)) el.className = (el.className + ' ' + c).trim() },
      remove: c => { el.className = (' ' + el.className + ' ').replace(' ' + c + ' ', ' ').trim() },
      contains: c => (' ' + el.className + ' ').indexOf(' ' + c + ' ') >= 0
    }
    /* 真实 DOM 同时有 parentNode 与 parentElement。 */
    Object.defineProperty(el, 'parentElement', { get: () => el.parentNode })
    return el
  }
  function matches(el, sel) {
    if (sel.indexOf('[class*=') === 0) return (' ' + el.className + ' ').indexOf(sel.slice(9, -2)) >= 0
    if (sel[0] === '[' && sel[sel.length - 1] === ']') return el.getAttribute(sel.slice(1, -1)) !== null
    if (sel[0] === '.') return sel.slice(1).split('.').every(c => el.classList.contains(c))
    return el.tagName === sel
  }
  function queryAll(root, sel) {
    const out = []
    ;(function rec(n) { n.children.forEach(c => { if (matches(c, sel)) out.push(c); rec(c) }) })(root)
    return out
  }
  const body2 = makeEl('body'), head2 = makeEl('head'), docEl2 = makeEl('html')
  const docLis2 = {}
  const document2 = {
    body: body2, head: head2, documentElement: docEl2, createElement: t => makeEl(t),
    querySelector: sel => queryAll(body2, sel)[0] || queryAll(head2, sel)[0] || queryAll(panelEl, sel)[0] || null,
    querySelectorAll: sel => queryAll(body2, sel).concat(queryAll(head2, sel), queryAll(panelEl, sel)),
    addEventListener: (t, fn) => { (docLis2[t] = docLis2[t] || []).push(fn) },
    removeEventListener: (t, fn) => { if (docLis2[t]) docLis2[t] = docLis2[t].filter(f => f !== fn) }
  }
  const winLis = {}
  let loaded2 = null
  const window2 = {
    addEventListener: (t, fn) => { winLis[t] = fn },
    removeEventListener: (t, fn) => { if (winLis[t] === fn) delete winLis[t] },
    alert: () => {}, __ModuleLoader__: { load: d => { loaded2 = d } }
  }
  const mos2 = []
  class MO2 { constructor(cb) { this.cb = cb; this.disconnected = false; mos2.push(this) } observe(t, o) { this.target = t; this.opts = o } disconnect() { this.disconnected = true } }
  class RO2 { constructor(cb) { this.cb = cb; this.disconnected = false } observe() {} disconnect() { this.disconnected = true } }
  const panelEl = makeEl('div'); panelEl.className = 'x_mainPanel_y'; panelEl.rect = { left: 0, top: 40, width: 800, height: 600 }
  const rootEl2 = makeEl('div'), contentBody = makeEl('div'), scrollEl = makeEl('div')
  contentBody.setAttribute('data-conversation-content', '')
  contentBody.setAttribute('data-conversation-session', 's1')
  contentBody.setAttribute('data-content-phase', 'active')
  scrollEl.setAttribute('data-conversation-scroll', ''); scrollEl.scrollTop = 120
  rootEl2.innerHTML = '<div id="hdr">Alpha</div><div data-conversation-content="" data-conversation-session="s1" data-content-phase="active"><div data-conversation-scroll="">m</div></div>'
  panelEl.appendChild(rootEl2); rootEl2.appendChild(contentBody); contentBody.appendChild(scrollEl)
  const kit2 = { mainPanel: () => panelEl, conversationRoot: () => rootEl2, Z: { nativePanel: 1151 } }
  const requireStub2 = name => (name === '@capyclaw/window-kit' ? kit2 : requireStub(name))
  const sandbox2 = {
    window: window2, document: document2, localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout, clearTimeout, setInterval, clearInterval, console, MutationObserver: MO2, ResizeObserver: RO2,
    requestAnimationFrame: cb => setTimeout(cb, 4), cancelAnimationFrame: id => clearTimeout(id)
  }
  const hostFlush2 = () => new Promise(r => setTimeout(r, 200))
  vm.createContext(sandbox2)
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox2, { filename: SRC })
  const api2 = loaded2.factory(requireStub2)
  const opened2 = []
  let throwOpen = false /* 置 true ⇒ 模拟宿主 openSession 抛错（v0.10 失败还原用例） */
  const keeperSubs2 = new Set()
  let kstate2 = { phase: 'pending', ids: [], activeId: null, sessions: {}, beatAt: 0 }
  /* 等一帧（rAF=4ms）后再断言揭示：观察循环是逐帧的。 */
  const waitFrame2 = () => new Promise(r => setTimeout(r, 30))
  const keeper2 = {
    manage: () => {}, unmanage: () => {},
    subscribe: fn => { keeperSubs2.add(fn); return () => keeperSubs2.delete(fn) },
    getState: () => kstate2
  }
  const setKeeper2 = next => { kstate2 = next; keeperSubs2.forEach(f => f()) }
  const anchor2 = { occupied: false, mount: null, subs: new Set() }
  const captionExtra2 = {
    acquire: () => { anchor2.occupied = true; anchor2.subs.forEach(f => f()) },
    release: () => { anchor2.occupied = false; anchor2.mount = null; anchor2.subs.forEach(f => f()) },
    getMount: () => (anchor2.occupied ? anchor2.mount : null),
    subscribe: fn => { anchor2.subs.add(fn); return () => anchor2.subs.delete(fn) }
  }
  /* ctx2 模拟旧版 DSH：没有 contextMenus 服务（ctx.get 返回 undefined），标签条必须照常装配工作。 */
  const ctx2 = {
    sessionKeeper: keeper2, captionExtra: captionExtra2,
    sessions: { using: () => Promise.resolve({ ok: true }) },
    /* 0.3 只经 ctx.get 取服务；这里只把 contextMenus 抽掉，其余照常可见。 */
    get: name => (name === 'contextMenus' ? undefined : ctx2[name]),
    uiWorkspace: { openSession: id => { opened2.push(id); if (throwOpen) throw new Error('open failed') }, startSession: () => {} }
  }
  const dispose2 = api2.apply(ctx2)
  assert(anchor2.occupied === true, '无 contextMenus 服务（旧版 DSH）⇒ 仍正常装配并占用挂载锚')
  anchor2.mount = { id: 'mount-2b' }; anchor2.subs.forEach(f => f())
  setKeeper2({
    phase: 'ready', ids: ['s1', 's2'], activeId: 's1', beatAt: 1,
    sessions: {
      s1: { title: 'Alpha', running: false, status: 'alive', blank: false },
      s2: { title: 'Beta', running: false, status: 'alive', blank: false }
    }
  })
  const addedLayers = () => body2.children.length
  let htmlReads = 0
  let innerHtml2 = rootEl2.innerHTML
  Object.defineProperty(rootEl2, 'innerHTML', { get: () => { htmlReads++; return innerHtml2 }, set: v => { innerHtml2 = v } })
  let t2 = render()
  assert(tabIds(t2).join(',') === 's1,s2', '无 contextMenus 服务 ⇒ 标签照常渲染')
  tabOf(t2, 's2').props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 7, clientY: 8 })
  assert(texts(t2).indexOf('Beta') >= 0, '无 contextMenus 服务时右键标签 ⇒ 静默不弹菜单、不抛错（增强能力缺席不影响标签条）')
tabOf(t2, 's2').props.onClick()
  assert(opened2.length === 0, 'DOM 沙箱：paint-first ⇒ 点击任务不同步调宿主')
  assert(addedLayers() === 0, '点击 ⇒ 主区零附加图层（v0.3：宿主默认背景/加载态原样）')
  assert(docEl2.hasAttribute('data-cst-switching') === true, '宁空不旧：点击任务里同步给根元素打标 ⇒ 旧主区与新高亮同一帧让位')
  assert(head2.children.some(c => c.tagName === 'style'), '样式只进 head，不占主区')
  t2 = render()
  assert(hasClass(tabOf(t2, 's2'), 'cst-active') && hasClass(tabOf(t2, 's2'), 'cst-switching'), '乐观高亮：宿主 activeId 未跟上 ⇒ 点击目标先亮')
  assert(spinOf(tabOf(t2, 's2')) === 0, '切换中不画 spinner（Chrome/Edge 无此中间态；spinner 仅 running）')
  await hostFlush2()
  assert(opened2.join(',') === 's2', '两帧后 ⇒ openSession（宿主交换不挡高亮绘制）')
  assert(docEl2.hasAttribute('data-cst-switching') === true, '宿主受理但新视图还没落 DOM ⇒ 主区保持让位（宁空不旧）')
  contentBody.setAttribute('data-conversation-session', 's2') /* 模拟宿主把新视图提交进 DOM */
  await waitFrame2()
  assert(docEl2.hasAttribute('data-cst-switching') === false, 'v0.11：新视图一落 DOM ⇒ 立即揭开（不等 keeper 的 retainedBy 投影，实测它 0.9–3.2s 才跟上）')
  t2 = render()
  assert(hasClass(tabOf(t2, 's2'), 'cst-active') && hasClass(tabOf(t2, 's2'), 'cst-switching'), '揭开 ≠ 交还高亮：keeper 未跟上 ⇒ 乐观高亮仍在（避免高亮回跳旧标签）')
  setKeeper2(Object.assign({}, kstate2, { activeId: 's2' }))
  t2 = render()
  assert(hasClass(tabOf(t2, 's2'), 'cst-active') && !hasClass(tabOf(t2, 's2'), 'cst-switching'), '宿主跟上 ⇒ 乐观态清除，高亮归 activeId')
  contentBody.setAttribute('data-content-phase', 'settling')
  assert(addedLayers() === 0, '宿主历史加载中（settling）⇒ 插件仍不加任何图层、不挡主区')
  assert(mos2.length === 0 && !winLis.resize, '不挂 MutationObserver/resize（揭开靠切换期间逐帧读主区 DOM，落地即停）')
  /* 连点：选择与高亮跟随最后一次点击，全程无图层堆叠 */
  t2 = render()
  tabOf(t2, 's1').props.onClick()
  t2 = render()
  assert(hasClass(tabOf(t2, 's1'), 'cst-active') && hasClass(tabOf(t2, 's1'), 'cst-switching'), '连点 s1 ⇒ 高亮立即跟随新目标')
  tabOf(t2, 's2').props.onClick()
  t2 = render()
  assert(hasClass(tabOf(t2, 's2'), 'cst-active') && addedLayers() === 0, '连点 ⇒ 高亮归最后目标、全程零图层')
  assert(docEl2.hasAttribute('data-cst-switching') === false, '点回屏上正显示的会话 ⇒ 没有旧内容可藏，立即揭开')
  await hostFlush2()
  assert(opened2.join(',') === 's2,s2', '连点 latest-wins ⇒ s1 未执行的交换被取消，只最后目标进宿主')
  assert(htmlReads === 0, '点击路径不序列化主区 innerHTML（快照机制已移除）')
  /* 失败/兜底：宿主抛错 ⇒ 还原；宿主受理但视图与选择都不来 ⇒ 1.2s 看门狗还原（不留永久空白/假高亮） */
  throwOpen = true
  tabOf(render(), 's1').props.onClick()
  t2 = render()
  assert(hasClass(tabOf(t2, 's1'), 'cst-switching') && docEl2.hasAttribute('data-cst-switching'), '宿主交换前 ⇒ 乐观高亮 + 根标记在位')
  await hostFlush2()
  t2 = render()
  assert(!hasClass(tabOf(t2, 's1'), 'cst-active') && !docEl2.hasAttribute('data-cst-switching'), '宿主 openSession 抛错 ⇒ 还原乐观高亮并揭开')
  throwOpen = false
  tabOf(render(), 's1').props.onClick()
  await hostFlush2()
  assert(opened2[opened2.length - 1] === 's1' && docEl2.hasAttribute('data-cst-switching'), '宿主受理但视图/选择都没跟上 ⇒ 主区保持让位（宁空不旧）')
  await new Promise(r => setTimeout(r, 1250))
  t2 = render()
  assert(!docEl2.hasAttribute('data-cst-switching') && !hasClass(tabOf(t2, 's1'), 'cst-active'), '1.2s 看门狗 ⇒ 仍未跟上则还原乐观态并揭开（不留空白、不留假高亮）')
  /* 宿主已摘走旧视图、新视图还在挂载（viewId 空）⇒ 看门狗不还原，继续让位（宁空不旧） */
  tabOf(render(), 's1').props.onClick()
  t2 = render()
  assert(docEl2.hasAttribute('data-cst-switching') === true, '慢视图：点击后先让位')
  await hostFlush2()
  contentBody.removeAttribute('data-conversation-session') /* 旧视图卸载、新视图尚未提交 */
  await new Promise(r => setTimeout(r, 1300))
  t2 = render()
  assert(docEl2.hasAttribute('data-cst-switching') === true, '旧视图已摘走但新视图未落 DOM（宿主确实在换）⇒ 看门狗不还原、继续让位')
  assert(hasClass(tabOf(t2, 's1'), 'cst-active'), '期间高亮保持乐观目标')
  contentBody.setAttribute('data-conversation-session', 's1')
  await waitFrame2()
  assert(docEl2.hasAttribute('data-cst-switching') === false, '新视图提交 ⇒ 立即揭开')
  setKeeper2(Object.assign({}, kstate2, { activeId: 's1' }))
  t2 = render()
  assert(!hasClass(tabOf(t2, 's1'), 'cst-switching'), '宿主跟上 ⇒ 乐观态清除')
  /* 看门狗有限续命（2026-12-16）：旧视图已摘走而新视图永远不落 DOM ⇒ 最多续命 2 轮
     （每轮 1.2s，总 ≤ 约 3.6s），到顶必 clearSwitch() 还原乐观态并揭开（不再永久空等）。 */
  const openedBeforeRearm = opened2.length
  tabOf(render(), 's2').props.onClick()
  t2 = render()
  assert(hasClass(tabOf(t2, 's2'), 'cst-active') && docEl2.hasAttribute('data-cst-switching') === true, '有限续命：点击切换另一会话 ⇒ 乐观高亮 + 根标记在位')
  await hostFlush2()
  assert(opened2.length === openedBeforeRearm + 1 && opened2[opened2.length - 1] === 's2', '有限续命：宿主受理 openSession（未抛错）')
  contentBody.removeAttribute('data-conversation-session') /* 旧视图约 200ms 后被摘走，新视图永不落 DOM */
  await new Promise(r => setTimeout(r, 2300)) /* 距点击约 2500ms */
  t2 = render()
  assert(docEl2.hasAttribute('data-cst-switching') === true && hasClass(tabOf(t2, 's2'), 'cst-active') && hasClass(tabOf(t2, 's2'), 'cst-switching'), '约 2500ms 仍在切换：data-cst-switching 在位、local.switchTo 非空（看门狗续命中）')
  await new Promise(r => setTimeout(r, 1200)) /* 距点击约 3700ms */
  t2 = render()
  assert(docEl2.hasAttribute('data-cst-switching') === false && !hasClass(tabOf(t2, 's2'), 'cst-active') && !hasClass(tabOf(t2, 's2'), 'cst-switching'), '约 3700ms：续命到顶 ⇒ data-cst-switching 已移除且 switchTo 归 null')
  contentBody.setAttribute('data-conversation-session', 's1') /* 还原旧视图，供后续卸载/取消在途交换用例使用 */
  /* 卸载取消在途交换 */
  tabOf(render(), 's1').props.onClick()
  const ob3 = opened2.length
  dispose2()
  assert(docEl2.hasAttribute('data-cst-switching') === false, '卸载 ⇒ 根标记同步清除（不留空白主区）')
  await hostFlush2()
  assert(opened2.length === ob3, '卸载 ⇒ 取消在途宿主交换')
  assert(addedLayers() === 0 && keeperSubs2.size === 0 && anchor2.occupied === false, '卸载 ⇒ 零图层残留 + 订阅解除 + 锚归还')
  assert((docLis2.click || []).length === 0 && (docLis2.keydown || []).length === 0, 'DOM 沙箱：卸载 ⇒ 侧栏委托监听清零')
  await extras()
  console.log('\nPASS ' + passed + ' assertions')
}
/* ================= 0.3 降级锚回归 =================
   0.3 里 captionExtra 是按需注册的（caption-map 只在 Windows 标题栏模式提供）。这里覆盖三条
   真实路径：① 标题栏模式 ⇒ 自建 fixed 标签栏（从系统菜单右缘起）；② 什么都没有 ⇒ 可见红条
   说明「找不到顶栏挂载点」；③ keeper 晚到 ⇒ 先红条、就绪后自动接上。 */
function makeNode(tag) {
  const el = {
    tagName: tag, children: [], parentNode: null, attrs: {}, style: {},
    setAttribute: (k, v) => { el.attrs[k] = String(v) },
    getAttribute: k => (k in el.attrs ? el.attrs[k] : null),
    hasAttribute: k => k in el.attrs,
    appendChild: c => { c.parentNode = el; el.children.push(c); return c },
    removeChild: c => { el.children = el.children.filter(x => x !== c); c.parentNode = null },
    contains: c => c === el || el.children.some(x => x.contains(c)),
    addEventListener: () => {},
    removeEventListener: () => {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0, right: 0 })
  }
  return el
}
function makeDom(opts) {
  const body = makeNode('body')
  const html = makeNode('html')
  if (opts && opts.titlebar) html.attrs['data-windows-titlebar'] = ''
  const menu = makeNode('div')
  menu.getBoundingClientRect = () => ({ left: 48, top: 0, width: 110, height: 28, right: 158 })
  const doc = {
    documentElement: html,
    body,
    createElement: makeNode,
    querySelector: sel => (sel === '[data-windows-menu]' ? menu : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    head: makeNode('head')
  }
  return { doc, body, html }
}
function makeKeeper() {
  const subs = new Set()
  let st = { phase: 'ready', ids: ['s1'], activeId: 's1', beatAt: 1, sessions: { s1: { title: 'Alpha', running: false, status: 'alive' } } }
  return {
    subs,
    manage() {}, unmanage() {}, move() {},
    subscribe: fn => { subs.add(fn); return () => subs.delete(fn) },
    getState: () => st
  }
}
function loadSandbox(doc, patchWindow) {
  const win = { __ModuleLoader__: { load: d => { loaded = d } } }
  if (typeof patchWindow === 'function') patchWindow(win)
  const sb = { window: win, document: doc, localStorage: localStorageStub, setTimeout, clearTimeout, console }
  vm.createContext(sb)
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), sb, { filename: SRC })
  return loaded.factory(requireStub)
}
const findAnchorHost = body => body.children.filter(c => c.attrs && c.attrs['data-cst-anchor-host'])[0]
const findBanner = body => body.children.filter(c => c.attrs && ('data-cst-anchor-banner' in c.attrs))[0]

async function extras() {
  /* ① Windows 标题栏模式：captionExtra 缺席 ⇒ 自建降级宿主，标签条照常渲染 */
  {
    const dom = makeDom({ titlebar: true })
    const api3 = loadSandbox(dom.doc)
    const keeper3 = makeKeeper()
    const before = renderCount
    const dispose3 = api3.apply({ get: name => (name === 'sessionKeeper' ? keeper3 : name === 'contextMenus' ? contextMenus : undefined) })
    const host = findAnchorHost(dom.body)
    assert(!!host, '0.3：captionExtra 缺席 + data-windows-titlebar ⇒ 自建降级标签栏宿主（不再永久 pending）')
    assert(host.attrs['data-cst-anchor-host'] === 'titlebar' && host.style.cssText.indexOf('left:170px') >= 0, '降级栏从系统菜单右缘 +12px 起，不压菜单按钮')
    const mount = host.children[0]
    assert(!!mount && mount.attrs['data-cst-anchor-mount'] !== undefined && mount === mountedEl, '降级宿主内的 mount 才是 React 根（标签条正常渲染）')
    assert(renderCount > before && texts(render()).indexOf('Alpha') >= 0, '降级挂载下标签照常渲染（Alpha）')
    assert(texts(render()).indexOf('⚠ 顶栏降级') >= 0, '降级模式在标签条里可见标注，不静默')
    dispose3()
    assert(findAnchorHost(dom.body) === undefined, '卸载 ⇒ 自建降级宿主整块移除')
  }
  /* ② 无 captionExtra / 无标题栏 / 无会话面板 ⇒ 红条说明，而不是零标签无报错 */
  {
    const dom = makeDom({ titlebar: false })
    const api4 = loadSandbox(dom.doc)
    const keeper4 = makeKeeper()
    const before = renderCount
    const dispose4 = api4.apply({ get: name => (name === 'sessionKeeper' ? keeper4 : undefined) })
    const banner = findBanner(dom.body)
    assert(!!banner && banner.textContent.indexOf('找不到顶栏挂载点') >= 0, '无任何锚点 ⇒ 可见红条写明「找不到顶栏挂载点」，不静默')
    assert(renderCount === before, '无锚点 ⇒ 不创建 React 根（不崩页）')
    dispose4()
    assert(findBanner(dom.body) === undefined, '卸载 ⇒ 降级红条移除')
  }
  /* ③ keeper 晚到：先红条，就绪后自动接上（500ms 轮询） */
  {
    const dom = makeDom({ titlebar: true })
    const api5 = loadSandbox(dom.doc)
    const keeper5 = makeKeeper()
    let online = false
    const dispose5 = api5.apply({ get: name => (online && name === 'sessionKeeper' ? keeper5 : undefined) })
    const banner = findBanner(dom.body)
    assert(!!banner && banner.textContent.indexOf('sessionKeeper 服务未就绪') >= 0, 'keeper 缺席 ⇒ 红条写明缺哪个服务')
    online = true
    await new Promise(r => setTimeout(r, 700))
    assert(mountedEl && mountedEl.attrs && mountedEl.attrs['data-cst-anchor-mount'] !== undefined, 'keeper 晚到 ⇒ 轮询接上并挂载标签条')
    assert(findBanner(dom.body) === undefined, '接上后红条自动消失')
    dispose5()
  }
  /* ④ Cortis 服务不可见（ctx.get 拿不到）⇒ 读 keeper 的显式全局注册表 */
  {
    const dom = makeDom({ titlebar: true })
    const keeper6 = makeKeeper()
    const api6 = loadSandbox(dom.doc, win => { win.__capyclaw = { services: { sessionKeeper: keeper6 } } })
    const before = renderCount
    const dispose6 = api6.apply({ get: () => undefined })
    assert(renderCount > before && texts(render()).indexOf('Alpha') >= 0, 'ctx.get 取不到 ⇒ 全局注册表兜底接上标签条')
    assert(findBanner(dom.body) === undefined, '全局注册表接上 ⇒ 不显示 red 降级条')
    dispose6()
    assert(findAnchorHost(dom.body) === undefined, '卸载 ⇒ 全局注册表模式下挂载整块移除')
  }
  /* ⑤ 降级文案可分辨卡层：模块已加载但未激活 + 失败原因 */
  {
    const dom = makeDom({ titlebar: true })
    const api7 = loadSandbox(dom.doc, win => { win.__capyclaw = { boot: { keeper: { loaded: true, applied: false, error: 'boom' } } } })
    const dispose7 = api7.apply({ get: () => undefined })
    const banner = findBanner(dom.body)
    assert(!!banner && banner.textContent.indexOf('已加载但未激活') >= 0 && banner.textContent.indexOf('boom') >= 0, '红条写明「已加载但未激活」并带失败原因（不再一律说未就绪）')
    dispose7()
  }
  /* ⑥ 模块压根没执行 ⇒ 文案指向 bundle，而不是服务 */
  {
    const dom = makeDom({ titlebar: true })
    const api8 = loadSandbox(dom.doc)
    const dispose8 = api8.apply({ get: () => undefined })
    const banner = findBanner(dom.body)
    assert(!!banner && banner.textContent.indexOf('客户端模块未加载') >= 0, '红条写明「客户端模块未加载」（bundle 未执行）')
    dispose8()
  }
}

main().catch(err => { console.error('FAIL:', err); process.exit(1) })
