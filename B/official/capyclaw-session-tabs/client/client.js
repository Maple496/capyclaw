/*
 * @capyclaw/session-tabs 浏览器半：薄 UI（浏览器式会话标签条）。
 *
 * 单一职责：本插件只负责"呈现与用户意图"，不做任何会话管理——
 *   会话保活/心跳/受管集合/判活状态全部来自唯一接口 ctx.sessionKeeper
 *   （@capyclaw/session-keeper）。本插件不读 ctx.sessions.list、不订阅
 *   api-session/status、不持久化标签序、不持有 retain 引用；
 *   唯一例外：新建时读 ctx.workspaces.list 快照做导航定位（v0.5）。
 *   仅保留三类本地 presentation 状态：待确认关闭(pendingClose)、失败提示(notice)、
 *   乐观切换目标(switchTo)。
 *   用户意图翻译：open⇒uiWorkspace.openSession+keeper.manage；
 *   create⇒sessions.create({workspaceId}) 必新建（v0.5：绕开宿主 startSession 的空白复用，
 *   连点"+"像 Chrome 一样产出彼此独立的新标签；失败回退 startSession）；
 *   close⇒keeper.unmanage（运行中先主题化确认并 sessions.using(...).cancel()）。
 * 放置：经 ctx.captionExtra（@capyclaw/caption-map 预留栏位挂载锚）acquire 一枚 mount
 *   节点，用 react-dom/client createRoot 挂进去；锚缺席/让位时不渲染、不崩页。
 * 切换体验（v0.3 起无任何附加图层）：宿主 openSession 同步换选择，历史拉取/渲染在
 *   视图内异步完成。点击标签只做立即乐观高亮（switchTo），主区完全交给宿主自己的
 *   默认背景/加载态——不盖遮罩、不存快照、不挂观察器、不挡任何点击（用户明确要求）。
 *   宿主 activeId 跟上点击目标后乐观态自动清除。
 *   标签层 spinner 仅指示 running（v0.6 移除切换伴随 spinner，点击无中间态闪烁）；
 *   会话等待用户操作（待答问题/审批，keeper 的 awaiting）时改画红色问号。
 */
window.__ModuleLoader__.load({
  id: '@capyclaw/session-tabs',
  factory: function (require) {
    var React = require('react')
    var ReactDOM = require('react-dom/client')
    var e = React.createElement

    /* ================= 本地 presentation 状态（pendingClose/notice/switchTo） ================= */
    function createLocal() {
      var listeners = []
      var state = { pendingClose: null, notice: null, switchTo: null }
      function emit() { state = Object.assign({}, state); listeners.forEach(function (fn) { fn() }) }
      return {
        getState: function () { return state },
        subscribe: function (fn) { listeners.push(fn); return function () { listeners = listeners.filter(function (x) { return x !== fn }) } },
        setPending: function (id) { state.pendingClose = id; emit() },
        setNotice: function (msg) { state.notice = msg; emit() },
        setSwitchTo: function (id) { if (state.switchTo === id) return; state.switchTo = id; emit() }
      }
    }

    /* ================= 用户意图翻译（只经 keeper + 宿主 UI/停止 API） ================= */
    function createBridge(ctx, keeper, local) {
      var noticeTimer = null
      var pendingOpen = null /* {id,cancel}：latest-wins，连点只保留最后一次宿主交换 */
      var disposed = false
      function notifyFail() {
        local.setNotice('停止会话失败，标签已保留。')
        if (noticeTimer) clearTimeout(noticeTimer)
        noticeTimer = setTimeout(function () { noticeTimer = null; local.setNotice(null) }, 4000)
      }
      function cancelPending() {
        if (pendingOpen) { pendingOpen.cancel(); pendingOpen = null }
      }
      /* paint-first（Chrome 式点击手感的关键）：高亮在点击任务里进 DOM、由浏览器先画出来；
         宿主 openSession+manage 是同步换选择+重建视图的重活，推迟到两帧之后再做——
         否则高亮要等宿主重活干完才画得出来，点击就"卡"。双 rAF 保证中间至少画过一帧
         带高亮的画面；无 rAF 的环境降级 setTimeout。连点取消上一次未执行的交换。 */
      function scheduleHost(id) {
        cancelPending()
        var done = false
        var handles = []
        function run() {
          if (done || disposed) return
          done = true
          pendingOpen = null
          try { ctx.uiWorkspace.openSession(id) } catch (err) {}
          keeper.manage(id)
        }
        var raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null
        var caf = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null
        if (raf) handles.push(raf(function () { handles.push(raf(run)) }))
        else handles.push(setTimeout(run, 0))
        pendingOpen = {
          id: id,
          cancel: function () {
            done = true
            handles.forEach(function (h) { try { (caf || clearTimeout)(h) } catch (err) {} })
          }
        }
      }
      function open(id) {
        if (disposed) return
        /* 点当前标签＝零操作（Chrome 同款）：不重复触发宿主换选择/重建。 */
        if (keeper.getState().activeId === id && !pendingOpen) { local.setSwitchTo(null); return }
        local.setSwitchTo(id) /* 乐观高亮立即进 DOM，先画 */
        if (pendingOpen && pendingOpen.id === id) return
        scheduleHost(id)
      }
      /* v0.5 独立新建：宿主 startSession 会复用工作区内首个可复用空白，
         已有空白标签时再点"+"只回到同一空白、不产生新标签。这里绕开复用：
         workspaces.list 仅做导航定位（activeId 所在工作区；无则含最近更新受管会话的
         工作区；再无则首个工作区），随后 sessions.create({workspaceId}) 不传
         sessionId ⇒ 宿主必新建。成功后 manage 纳入受管集合（标签立即出现）+
         open（paint-first）；失败/无工作区回退宿主 startSession，按钮永不卡死。 */
      function targetWorkspace() {
        try {
          var wl = ctx.workspaces && ctx.workspaces.list
          var snap = wl && typeof wl.getSnapshot === 'function' ? wl.getSnapshot() : null
          if (!snap || snap.phase !== 'ready' || !Array.isArray(snap.items) || !snap.items.length) return null
          var st = keeper.getState()
          var i, j, ids
          if (st.activeId) {
            for (i = 0; i < snap.items.length; i++) {
              ids = snap.items[i].sessionIds || []
              if (ids.indexOf(st.activeId) >= 0) return snap.items[i].workspaceId
            }
          }
          var best = null, bestAt = -1
          for (i = 0; i < snap.items.length; i++) {
            ids = snap.items[i].sessionIds || []
            for (j = 0; j < ids.length; j++) {
              var row = st.sessions[ids[j]]
              var at = row && typeof row.updatedAt === 'number' ? row.updatedAt : 0
              if (at > bestAt) { bestAt = at; best = snap.items[i].workspaceId }
            }
          }
          return best || snap.items[0].workspaceId
        } catch (err) { return null }
      }
      function fallbackCreate() { try { ctx.uiWorkspace.startSession() } catch (err) {} }
      function create() {
        if (disposed) return
        var target = targetWorkspace()
        if (!target) { fallbackCreate(); return }
        var pr = null
        try { pr = ctx.sessions.create({ workspaceId: target }) } catch (err) {}
        if (pr && typeof pr.then === 'function') {
          pr.then(function (id) {
            if (disposed || !id) return
            keeper.manage(id)
            open(id)
          }).catch(fallbackCreate)
        } else fallbackCreate()
      }
      function closeNow(id) {
        var st = keeper.getState()
        var wasActive = st.activeId === id
        var idx = st.ids.indexOf(id)
        var neighbor = st.ids[idx + 1] || st.ids[idx - 1] || null
        keeper.unmanage(id)
        if (wasActive) { if (neighbor) open(neighbor); else create() }
      }
      return {
        open: open,
        create: create,
        requestClose: function (id) {
          var info = keeper.getState().sessions[id]
          if (info && info.running) local.setPending(id)
          else closeNow(id)
        },
        confirmClose: function () {
          var id = local.getState().pendingClose
          local.setPending(null)
          if (!id) return
          var pr = null
          try {
            pr = ctx.sessions.using(id, { source: 'controllerOperation' }, function (ref) { return ref.binding.session.cancel() })
          } catch (err) {}
          if (pr && typeof pr.then === 'function') {
            pr.then(function (res) {
              if (res && res.ok === false) notifyFail()
              else closeNow(id)
            }).catch(function () { notifyFail() })
          } else closeNow(id)
        },
        dispose: function () {
          disposed = true
          cancelPending()
          if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null }
        }
      }
    }

    /* ================= 纯视图 ================= */
    var CSS = [
      '.cst-top{display:flex;align-items:center;box-sizing:border-box;height:28px;width:100%;flex:1 1 auto;max-width:100%;min-width:0;',
      '  background:transparent;border:none;}',
      '.cst-tab,.cst-close,.cst-new,.cst-mask{-webkit-app-region:no-drag;}',
      '.cst-scroll{display:flex;align-items:center;gap:2px;flex:1 1 auto;min-width:0;max-width:100%;overflow-x:auto;overflow-y:hidden;scrollbar-width:thin;}',
      '.cst-scroll::-webkit-scrollbar{height:4px}.cst-scroll::-webkit-scrollbar-thumb{background:var(--dsw-alias-border-l3,rgba(127,127,127,.3));border-radius:2px}',
      /* 浏览器式填满+上限：flex-grow 让标签均分剩余宽度向条尾铺开，单标签上限
         240px（Chrome/Edge 同款），触顶后剩余空间留白；空间不足时等比收缩到
         min-width 后横向滚动（溢出行为不变）。 */
      '.cst-tab{display:inline-flex;align-items:center;gap:5px;flex:1 1 140px;min-width:56px;max-width:240px;height:24px;',
      '  padding:0 4px 0 8px;border-radius:6px;box-sizing:border-box;cursor:pointer;',
      '  font-size:12px;line-height:1;color:var(--dsw-alias-label-secondary,inherit);background:transparent;border:1px solid transparent;}',
      '.cst-tab:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,inherit);}',
      '.cst-tab.cst-active{background:var(--dsw-alias-interactive-bg-active,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,inherit);border-color:var(--dsw-alias-border-l3,rgba(127,127,127,.25));}',
      '.cst-tab.cst-missing{opacity:.45;}',
      /* 橙圈=疑似停滞：同款 spinner 但转速比蓝圈慢三倍（.8s→2.4s/圈），
         视觉上"转得吃力"，与正常运行的快蓝圈一眼可分。 */
      '.cst-tab.cst-stalled .cst-spin{border-top-color:var(--dsw-alias-state-warn-primary,#f5a524);animation-duration:2.4s;}',
      '.cst-tab:focus-visible,.cst-close:focus-visible,.cst-new:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#3b82f6);outline-offset:-2px;}',
      '.cst-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.cst-close{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border:none;border-radius:5px;background:transparent;color:inherit;cursor:pointer;font-size:12px;line-height:1;padding:0;opacity:.7;}',
      '.cst-close:hover{opacity:1;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.2));}',
      '.cst-spin{flex:0 0 auto;width:11px;height:11px;border-radius:50%;box-sizing:border-box;border:1.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-top-color:var(--dsw-alias-state-business-primary,#3b82f6);animation:cst-rot .8s linear infinite;}',
      '@keyframes cst-rot{to{transform:rotate(360deg)}}',
      '@media (prefers-reduced-motion: reduce){.cst-spin{animation:none;}}',
      /* 等待用户操作（问题/审批待答）：红色问号替代转圈，不旋转。 */
      '.cst-alert{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:12px;height:12px;',
      '  color:var(--dsw-alias-state-error-primary,#e5484d);font-size:12px;font-weight:700;line-height:1;}',
      '.cst-new{flex:0 0 auto;position:sticky;right:0;z-index:1;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;align-self:center;margin-left:2px;border:none;border-radius:6px;background:var(--dsw-alias-bg-base,#17181a);color:var(--dsw-alias-label-secondary,inherit);cursor:pointer;font-size:14px;line-height:1;padding:0;}',
      '.cst-new:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.15));color:var(--dsw-alias-label-primary,inherit);}',
      '.cst-empty{align-self:center;font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);opacity:.7;padding:0 4px;white-space:nowrap;}',
      '.cst-mask{position:fixed;inset:0;z-index:1600;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.35);pointer-events:auto;}',
      '.cst-modal{width:320px;max-width:80vw;border-radius:12px;padding:16px;box-sizing:border-box;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#222);border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.25));box-shadow:0 8px 32px rgba(0,0,0,.25);}',
      '.cst-modal h3{margin:0 0 8px;font-size:14px;}',
      '.cst-modal p{margin:0 0 16px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,#666);word-break:break-all;}',
      '.cst-modal .row{display:flex;justify-content:flex-end;gap:8px;}',
      '.cst-btn{border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));border-radius:8px;padding:6px 12px;font-size:12px;cursor:pointer;background:transparent;color:inherit;}',
      '.cst-btn.danger{background:var(--dsw-alias-state-business-primary,#3b82f6);border-color:transparent;color:#fff;}',
      '.cst-notice{position:fixed;top:calc(var(--dsh-windows-titlebar-height,var(--dsh-frame-top-clearance,40px)) + 8px);left:50%;transform:translateX(-50%);',
      '  z-index:1600;max-width:80vw;padding:8px 14px;border-radius:8px;box-sizing:border-box;pointer-events:none;',
      '  font-size:12px;line-height:1.5;background:var(--dsw-alias-bg-overlay,#fff);color:var(--dsw-alias-label-primary,#222);',
      '  border:1px solid var(--dsw-alias-state-error-primary,#e5484d);box-shadow:0 4px 16px rgba(0,0,0,.2);}'
    ].join('\n')

    function makeTopBarView(keeper, local, bridge, menus) {
      return function TopBarView() {
        var setTick = React.useState(0)[1]
        var ks = keeper.getState()
        var ls = local.getState()
        React.useEffect(function () {
          var unK = keeper.subscribe(function () { setTick(function (t) { return t + 1 }) })
          var unL = local.subscribe(function () { setTick(function (t) { return t + 1 }) })
          return function () { unK(); unL() }
        }, [keeper, local])
        React.useEffect(function () {
          var style = document.createElement('style')
          style.id = 'cst-css'
          style.textContent = CSS
          document.head.appendChild(style)
          return function () { if (style.parentNode) style.parentNode.removeChild(style) }
        }, [])
        React.useEffect(function () {
          var act = document.querySelector('.cst-tab.cst-active')
          if (act && act.scrollIntoView) act.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        }, [ks.activeId, ls.switchTo, ks.ids.length])

        function onKey(ev, id, idx) {
          var k = ev.key
          if (k === 'Enter' || k === ' ') { ev.preventDefault(); bridge.open(id) }
          else if (k === 'Delete' || k === 'Backspace') { ev.preventDefault(); bridge.requestClose(id) }
          else if (k === 'ContextMenu' || (ev.shiftKey && k === 'F10')) {
            ev.preventDefault()
            var r = ev.currentTarget.getBoundingClientRect()
            openMenu(id, (keeper.getState().sessions[id] || {}).title || '会话', r.left, r.bottom)
          }
          else if (k === 'ArrowRight' || k === 'ArrowLeft') {
            ev.preventDefault()
            var tabs = document.querySelectorAll('.cst-tab')
            var n = tabs[idx + (k === 'ArrowRight' ? 1 : -1)]
            if (n) n.focus()
          }
        }

        /* 右键/菜单键 ⇒ 复用宿主会话右键菜单（与工作区侧栏同一组贡献，不复制菜单项）。 */
        function openMenu(id, title, x, y) {
          if (menus && menus.open) menus.open({ kind: 'session', value: { sessionId: id, displayTitle: title } }, { x: x, y: y })
        }

        /* 乐观高亮：宿主 activeId 未跟上时先亮点击目标；跟上后 switchTo 被清。 */
        var switching = ls.switchTo && ls.switchTo !== ks.activeId ? ls.switchTo : null
        var tabs = ks.ids.map(function (id, idx) {
          var info = ks.sessions[id] || {}
          var active = id === ks.activeId || id === ls.switchTo
          var running = !!info.running
          var awaiting = !!info.awaiting
          var missing = info.status === 'missing'
          var stalled = info.status === 'stalled'
          var title = info.title || '会话'
          var suffix = awaiting ? '（等待你的操作）' : running ? '（运行中）' : stalled ? '（疑似停滞）' : missing ? '（已消失）' : ''
          return e('div', {
            key: id,
            className: 'cst-tab' + (active ? ' cst-active' : '') + (missing ? ' cst-missing' : '') + (stalled ? ' cst-stalled' : '') + (id === switching ? ' cst-switching' : ''),
            role: 'tab', tabIndex: 0,
            'aria-selected': active, 'aria-busy': id === switching ? true : undefined,
            title: title + suffix,
            onClick: function () { bridge.open(id) },
            onContextMenu: function (ev) { ev.preventDefault(); ev.stopPropagation(); openMenu(id, title, ev.clientX, ev.clientY) },
            onKeyDown: function (ev) { onKey(ev, id, idx) }
          },
            /* 等待用户操作（待答问题/审批）⇒ 红色问号，优先于 running 转圈；
               其余 spinner 仅 running（Chrome 网页加载圈同款语义）；切换中不画 spinner——
               乐观高亮已是足够点击反馈，中间态转圈只会闪一下（Chrome/Edge 无此中间态）。 */
            awaiting ? e('span', { className: 'cst-alert', 'aria-hidden': true }, '?') : null,
            running && !awaiting ? e('span', { className: 'cst-spin', 'aria-hidden': true }) : null,
            e('span', { className: 'cst-title' }, title),
            e('button', {
              className: 'cst-close', tabIndex: -1, 'aria-label': '关闭标签 ' + title,
              title: running ? '停止并关闭' : missing ? '移除标签' : '关闭标签',
              onClick: function (ev) { ev.stopPropagation(); bridge.requestClose(id) }
            }, '×')
          )
        })
        /* 「+」紧跟最后一个标签（Chrome/Edge 同款），不再钉在条尾：作为滚动行
           最后一个子节点；溢出时 position:sticky;right:0 钉住滚动口右缘保持可见。 */
        var newBtn = e('button', { key: '__n', className: 'cst-new', 'aria-label': '新建会话', title: '新建会话（必新建独立标签）', onClick: function () { bridge.create() } }, '+')
        var scroll = e('div', { className: 'cst-scroll' }, (tabs.length ? tabs : [e('span', { key: '__e', className: 'cst-empty' }, ks.phase === 'ready' ? '没有打开的会话' : '加载中…')]).concat([newBtn]))
        var bar = e('div', { className: 'cst-top', role: 'tablist' }, scroll)

        var modal = null
        if (ls.pendingClose) {
          var pTitle = (ks.sessions[ls.pendingClose] || {}).title || '会话'
          modal = e('div', { className: 'cst-mask', onClick: function () { local.setPending(null) } },
            e('div', { className: 'cst-modal', role: 'dialog', 'aria-modal': true, onClick: function (ev) { ev.stopPropagation() } },
              e('h3', null, '停止并关闭标签？'),
              e('p', null, '「' + pTitle + '」正在运行。关闭标签将停止它正在进行的任务。'),
              e('div', { className: 'row' },
                e('button', { className: 'cst-btn', onClick: function () { local.setPending(null) } }, '取消'),
                e('button', { className: 'cst-btn danger', onClick: function () { bridge.confirmClose() } }, '停止并关闭'))))
        }
        var notice = ls.notice ? e('div', { className: 'cst-notice', role: 'alert' }, ls.notice) : null
        return e(React.Fragment, null, bar, modal, notice)
      }
    }

    /* ================= 装配 ================= */
    var api = {
      name: '@capyclaw/session-tabs',
      inject: ['uiWorkspace', 'sessions', 'sessionKeeper', 'captionExtra', 'contextMenus', 'workspaces'],
      apply: function (ctx) {
        var keeper = ctx.sessionKeeper
        var anchor = ctx.captionExtra
        var local = createLocal()
        var bridge = createBridge(ctx, keeper, local)
        var View = makeTopBarView(keeper, local, bridge, ctx.contextMenus)
        /* 宿主选择跟上点击目标后清乐观高亮。 */
        var unSwitch = keeper.subscribe(function () {
          var sw = local.getState().switchTo
          if (sw && keeper.getState().activeId === sw) local.setSwitchTo(null)
        })
        /* 挂载锚同步：mount 节点出现/消失/重建时重挂 React 根；缺席则不渲染。 */
        var root = null
        var rootEl = null
        function sync() {
          var el = anchor.getMount()
          if (el === rootEl) return
          if (root) { root.unmount(); root = null }
          rootEl = el
          if (el) { root = ReactDOM.createRoot(el); root.render(e(View)) }
        }
        anchor.acquire()
        var unSub = anchor.subscribe(sync)
        sync()
        return function () {
          unSub()
          unSwitch()
          if (root) { root.unmount(); root = null; rootEl = null }
          anchor.release()
          bridge.dispose()
        }
      }
    }
    return api
  }
})
