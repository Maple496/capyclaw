/*
 * @capyclaw/session-tabs 浏览器半：薄 UI（浏览器式会话标签条）。
 *
 * 单一职责：本插件只负责"呈现与用户意图"，不做任何会话管理——
 *   会话保活/心跳/受管集合/判活状态全部来自唯一接口 ctx.sessionKeeper
 *   （@capyclaw/session-keeper）。本插件不读 ctx.sessions.list、不订阅
 *   api-session/status、不持久化标签序、不持有 retain 引用；
 *   唯一例外：新建时读 ctx.workspaces.list 快照做导航定位（v0.5）。
 *   仅保留五类本地 presentation 状态：待确认关闭(pendingClose)、失败提示(notice)、
 *   乐观切换目标(switchTo)、拖拽源(dragId)、放置提示(dropHint)（v0.8 排序）。
 *   用户意图翻译（规则先行：manage 必带合法来源，keeper 侧白名单闸校验）：
 *   open⇒uiWorkspace.openSession+keeper.manage(id,'user-open')；
 *   create⇒sessions.create({workspaceId}) 必新建（v0.5：绕开宿主 startSession 的空白复用，
 *   连点"+"像 Chrome 一样产出彼此独立的新标签；失败回退 startSession）+manage(id,'user-create')；
 *   close⇒keeper.unmanage（运行中先主题化确认并 sessions.using(...).cancel()）；
 *   侧栏点开⇒document 委托监听会话树行（data-row-key="session:<id>"）的 click/Enter/Space，
 *   keeper.manage(id,'user-open')：用户主动点出来的话题默认固定（2026-11-25 用户规则），
 *   📌按钮已删除。只翻译显式手势（行 DOM 自带 id），不推断 activeId 变化；
 *   关最后一个标签不再自动新建（自动添加被规则禁止）。
 *   运行中会话必进顶栏由宿主 running-tabs reconciler 落实（running 来源，宿主-only），
 *   客户端不参与、不提交 running。
 * 标签集合真源在宿主（capyclaw tab-store），keeper 只是只读投影：本插件与 keeper
 *   都不持久化、不合并、不推断纳入。
 * 放置：优先经 ctx.captionExtra（@capyclaw/caption-map 预留栏位挂载锚）acquire 一枚 mount
 *   节点；该服务在 0.3 里是按需注册的，缺席时自建降级宿主（系统标题栏预留位 / 会话面板
 *   顶部），全都没有则留一条可见红条说明原因——绝不静默。用 react-dom/client createRoot 挂进去。
 * 切换体验（v0.3 起无任何附加图层）：宿主 openSession 同步换选择，历史拉取/渲染在
 *   视图内异步完成。点击标签只做立即乐观高亮（switchTo），主区完全交给宿主自己的
 *   默认背景/加载态——不盖遮罩、不存快照、不挂观察器、不挡任何点击（用户明确要求）。
 *   宿主 activeId 跟上点击目标后乐观态自动清除。
 *   标签层 spinner 仅指示 running（v0.6 移除切换伴随 spinner，点击无中间态闪烁）；
 *   会话等待用户操作（待答问题/审批，keeper 的 awaiting）时改画红色问号。
 * v0.9 输入优先调度（按下即切换、快速响应）：
 *   ① pointerdown 即激活（Chrome 同款按下即切换，不等抬手；触屏仍走 click 防滚动误触，
 *     关闭按钮/修饰键不抢占）；高亮在按下任务里同步进 DOM 先画。
  *   ② 双 rAF 让高亮先绘制一帧，随后立即执行宿主切换，不额外等待静置窗口；帧间新点击
  *     取消尚未执行的交换，极快连点只提交最后目标，避免主线程重活抢首次视觉反馈。
 *   ③ 激活条滚入视野只调 .cst-scroll 自身 scrollLeft，不再 scrollIntoView 连带祖先容器。
 * v0.10 宁空不旧（2026-12-10 用户要求：主区跟不上时宁可空着，也不显示上一个会话的内容）：
 *   乐观高亮移走的同一帧，给根元素打 data-cst-switching，由 CSS 把旧会话主区设为
 *   visibility:hidden（零节点/零遮罩/零观察器，布局保留）。宿主新视图提交后的下一帧揭开；
 *   点回屏上正显示的会话立即揭开；宿主 1s 内未跟上（异常/被拦截）则还原乐观态并揭开。
 * v0.8 拖拽排序（Chrome 同款左右拖标签换序）：
 *   ① HTML5 原生 DnD：draggable 标签 + dragstart/dragover/drop/dragend；dragover 以
 *     中线判 before/after，放置指示画在标签自身 inset box-shadow 与滚动口右缘（end），
 *     零附加图层；拖到空白/「+」区＝移到末尾；drop 回自身/取消(Esc)＝零排序。
 *   ② 序真源在 keeper：drop 与键盘 Alt+←→ 只调 keeper.move(id,toIndex)（keeper 侧
 *     落盘+publish），本插件零持久化不变；触屏无 HTML5 DnD，键盘 Alt+←→ 兜底可达。
 *   ③ 拖拽按下仍走 v0.7 pointerdown 即激活（Chrome 拖拽也先激活该标签）。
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
      var state = { pendingClose: null, notice: null, switchTo: null, dragId: null, dropHint: null }
      function emit() { state = Object.assign({}, state); listeners.forEach(function (fn) { fn() }) }
      return {
        getState: function () { return state },
        subscribe: function (fn) { listeners.push(fn); return function () { listeners = listeners.filter(function (x) { return x !== fn }) } },
        setPending: function (id) { state.pendingClose = id; emit() },
        setNotice: function (msg) { state.notice = msg; emit() },
        setSwitchTo: function (id) { if (state.switchTo === id) return; state.switchTo = id; emit() },
        /* v0.8 拖拽 presentation：dragover 高频触发，同值不 emit（避免渲染风暴）。 */
        setDrag: function (id) { if (state.dragId === id) return; state.dragId = id; emit() },
        setDropHint: function (h) {
          var p = state.dropHint
          if (p === h) return
          if (p && h && p.overId === h.overId && p.side === h.side) return
          state.dropHint = h; emit()
        }
      }
    }

    /* ================= TEMP 切换探针（2026-12-10 临时埋点，测完即删；不属产品行为） =================
       只读 performance / document 与 keeper 的只读投影，不加图层、不改切换时序、不出 toast；数据经
       sendBeacon 发往本机 127.0.0.1:47911（无采集器时静默丢弃）。
       记录（相对按下时刻 ms）：host=宿主 openSession 耗时；micro=返回后首个微任务里新视图是否已落
       DOM/当时是否仍遮挡；idx/frame/nodes/covAtFrame=逐帧采样里新视图首次出现的序号/时刻/节点数/当时
       是否仍遮挡；follow=keeper.activeId 首次跟上的时刻；coverOff=遮挡首次消失的时刻；
       gaps=[起点,时长] 采样帧间隔>40ms；tasks=[起点,时长] longtask。 */
    function createProbe() {
      var perf = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance : null
      var doc = typeof document !== 'undefined' && typeof document.querySelector === 'function' ? document : null
      var nav = typeof navigator !== 'undefined' ? navigator : null
      if (!perf || !doc || !nav || typeof nav.sendBeacon !== 'function') return null
      var url = 'http://127.0.0.1:47911/perf'
      var raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null
      function shown() {
        var roots = doc.querySelectorAll('[data-conversation-session]')
        for (var i = 0; i < roots.length; i++) return roots[i].getAttribute('data-conversation-session')
        return null
      }
      function covered() {
        var root = doc.documentElement
        return !!(root && typeof root.hasAttribute === 'function' && root.hasAttribute('data-cst-switching'))
      }
      function end(click, id, from, host0, host1, active) {
        var rec = {
          id: id, from: from, host: Math.round(host1 - host0), micro: null, idx: null, frame: null, nodes: null,
          covAtFrame: null, follow: null, coverOff: null, gaps: [], tasks: []
        }
        var done = false
        var po = null
        var kill = null
        function send() {
          if (done) return
          done = true
          if (kill) { clearTimeout(kill); kill = null }
          if (po) { try { po.takeRecords(); po.disconnect() } catch (err) {} }
          try { nav.sendBeacon(url, JSON.stringify(rec)) } catch (err) {}
        }
        try {
          if (typeof PerformanceObserver === 'function') {
            po = new PerformanceObserver(function (list) {
              list.getEntries().forEach(function (en) {
                if (rec.tasks.length < 60) rec.tasks.push(Math.round(en.startTime - click), Math.round(en.duration))
              })
            })
            po.observe({ type: 'longtask' })
          }
        } catch (err) { po = null }
        if (!raf) { send(); return }
        try {
          Promise.resolve().then(function () {
            rec.micro = [shown() === id ? 1 : 0, covered() ? 1 : 0, Math.round(perf.now() - click)]
          })
        } catch (err) {}
        var n = 0
        var last = perf.now()
        var wasCovered = covered()
        function frame() {
          if (done) return
          var now = perf.now()
          n++
          if (now - last > 40 && rec.gaps.length < 40) rec.gaps.push(Math.round(last - click), Math.round(now - last))
          last = now
          var cur = shown()
          var cov = covered()
          if (cov) wasCovered = true
          if (rec.frame === null && cur === id) {
            rec.idx = n
            rec.frame = Math.round(now - click)
            rec.covAtFrame = cov ? 1 : 0
            var body = doc.querySelector('[data-conversation-content]')
            rec.nodes = body && typeof body.querySelectorAll === 'function' ? body.querySelectorAll('*').length : null
          }
          if (rec.follow === null && active() === id) rec.follow = Math.round(now - click)
          if (rec.coverOff === null && wasCovered && !cov) rec.coverOff = Math.round(now - click)
          if (now - click > 3000) { send(); return }
          raf(frame)
        }
        kill = setTimeout(send, 4000)
        raf(frame)
      }
      return { begin: function () { return perf.now() }, end: end }
    }

    /* ================= 用户意图翻译（只经 keeper + 宿主 UI/停止 API） ================= */
    function createBridge(ctx, keeper, local) {
      var noticeTimer = null
      var probe = createProbe() || { begin: function () { return null }, end: function () {} }
      var pendingOpen = null /* {id,cancel}：latest-wins，连点只保留最后一次宿主交换 */
      var disposed = false
/* v0.10/v0.11 宁空不旧：切换在途期间给根元素打 data-cst-switching，由 CSS 把旧会话主区设为
         visibility:hidden（不加节点/不加遮罩/不存快照；布局保留 ⇒ 旧视图卸载时的几何与滚动记忆
         不受扰）。打标与乐观高亮在同一个按下任务里同步完成 ⇒ 「新标签亮起」与「旧内容让位」
         是同一帧。
         v0.11 揭开不再等 keeper 的 retainedBy 投影（它要等整段历史装进视图才跟上，实测 0.9–3.2s）：
         切换期间逐帧读主区 DOM 的 data-conversation-session，宿主新视图一落 DOM 就揭开
         （实测 0.1–0.5s）；标签高亮仍由乐观态保持，等 keeper 跟上再交还，避免高亮回跳。
         代价：切换期间每帧一次 querySelectorAll，揭开即停。 */
      var coverTarget = null
      var coverWatch = null
      var coverGuard = null
      var coverFrom = null
      function viewId() {
        var doc = typeof document !== 'undefined' ? document : null
        if (!doc || typeof doc.querySelectorAll !== 'function') return null
        var els = doc.querySelectorAll('[data-conversation-session]')
        for (var i = 0; i < els.length; i++) {
          var v = els[i] && typeof els[i].getAttribute === 'function' ? els[i].getAttribute('data-conversation-session') : null
          if (v) return v
        }
        return null
      }
      function showing(id) {
        var doc = typeof document !== 'undefined' ? document : null
        if (!doc || typeof doc.querySelectorAll !== 'function') return false
        var els = doc.querySelectorAll('[data-conversation-session]')
        for (var i = 0; i < els.length; i++) {
          var el = els[i]
          if (el && typeof el.getAttribute === 'function' && el.getAttribute('data-conversation-session') === id) return true
        }
        return false
      }
      function stopWatch() {
        var caf = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null
        if (coverWatch && caf) { try { caf(coverWatch) } catch (err) {} }
        coverWatch = null
        coverTarget = null
      }
      /* 逐帧等宿主把新视图提交进 DOM；一看到就揭开（同帧，不额外报废一帧）。 */
      function startWatch(id) {
        var raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null
        if (!raf) return
        function step() {
          coverWatch = null
          if (disposed || coverTarget !== id) return
          if (showing(id)) { uncover(); return }
          coverWatch = raf(step)
        }
        coverWatch = raf(step)
      }
      function uncover() {
        if (coverGuard) { clearTimeout(coverGuard); coverGuard = null }
        coverFrom = null
        stopWatch()
        var root = typeof document !== 'undefined' ? document.documentElement : null
        if (root && typeof root.removeAttribute === 'function') root.removeAttribute('data-cst-switching')
      }
      function clearSwitch() {
        local.setSwitchTo(null)
        uncover()
      }
      /* 兜底看门狗：到点还没揭开 ⇒ 视图已落 DOM 就揭开（投影慢不影响），视图/选择都没来就还原
         乐观态（不留空白、不留假高亮）。 */
      function armGuard(id, ms) {
        if (coverGuard) clearTimeout(coverGuard)
        coverGuard = setTimeout(function () {
          coverGuard = null
          if (disposed || coverTarget !== id) return
          if (keeper.getState().activeId === id || showing(id)) { uncover(); return }
          if (viewId() !== coverFrom) { armGuard(id, 1200); return }
          clearSwitch()
        }, ms || 1200)
      }
      function coverOn(id) {
        stopWatch()
        coverFrom = viewId()
        coverTarget = id
        var root = typeof document !== 'undefined' ? document.documentElement : null
        if (root && typeof root.setAttribute === 'function') root.setAttribute('data-cst-switching', '')
        armGuard(id)
        startWatch(id)
      }
      function notifyFail() {
        local.setNotice('停止会话失败，标签已保留。')
        if (noticeTimer) clearTimeout(noticeTimer)
        noticeTimer = setTimeout(function () { noticeTimer = null; local.setNotice(null) }, 4000)
      }
      function cancelPending() {
        if (pendingOpen) { pendingOpen.cancel(); pendingOpen = null }
      }
      /* paint-first（v0.9）：先让乐观高亮绘制一帧，再执行宿主的同步视图切换。
         双 rAF 期间的新点击仍 latest-wins；单击不再承担人为静置延迟。 */
      function scheduleHost(id, mark, from) {
        cancelPending()
        var done = false
        var cancels = []
        function run() {
          if (done || disposed) return
          done = true
          pendingOpen = null
          var failed = false
          var t0 = probe.begin()
          var workspace = softService(ctx, 'uiWorkspace')
          try {
            if (workspace && typeof workspace.openSession === 'function') workspace.openSession(id)
            else failed = true
          } catch (err) { failed = true }
          var t1 = probe.begin()
          keeper.manage(id, 'user-open')
          if (mark !== undefined && from !== id) probe.end(mark, id, from, t0, t1, function () { return keeper.getState().activeId })
          /* 宿主没换成（抛错）⇒ 还原乐观高亮并揭开，不装作切过去了；换成则由 coverOn 的逐帧观察
             在新视图落 DOM 时揭开，兜底看门狗负责异常。 */
          if (failed) clearSwitch()
        }
        function afterPaint() {
          run()
        }
        var raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null
        var caf = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null
        if (raf) {
          var h1 = raf(function () {
            var h2 = raf(afterPaint)
            cancels.push(function () { try { caf(h2) } catch (err) {} })
          })
          cancels.push(function () { try { caf(h1) } catch (err) {} })
        } else {
          var t0 = setTimeout(afterPaint, 0)
          cancels.push(function () { clearTimeout(t0) })
        }
        pendingOpen = {
          id: id,
          cancel: function () {
            done = true
            cancels.forEach(function (fn) { fn() })
          }
        }
      }
      function open(id) {
        if (disposed) return
        /* 点当前标签＝零操作（Chrome 同款）：不重复触发宿主换选择/重建。 */
        /* 「当前屏上显示的是谁」以主区 DOM 为准（keeper 的 retainedBy 投影要等历史装完才跟上）。 */
        var from = viewId() || keeper.getState().activeId
        if (from === id && !pendingOpen) { local.setSwitchTo(null); uncover(); return }
        local.setSwitchTo(id) /* 乐观高亮立即进 DOM，先画 */
        /* 宁空不旧：高亮移走的同时旧会话视图同步让位（同一帧）。点回屏上正显示的会话
           （撤销在途切换）则没有旧内容可藏，立即揭开、不记探针。 */
        if (id === from) uncover()
        else coverOn(id)
        if (pendingOpen && pendingOpen.id === id) return
        scheduleHost(id, id === from ? undefined : probe.begin(), from)
      }
      /* v0.5 独立新建：宿主 startSession 会复用工作区内首个可复用空白，
         已有空白标签时再点"+"只回到同一空白、不产生新标签。这里绕开复用：
         workspaces.list 仅做导航定位（activeId 所在工作区；无则含最近更新受管会话的
         工作区；再无则首个工作区），随后 sessions.create({workspaceId}) 不传
         sessionId ⇒ 宿主必新建。成功后 manage 纳入受管集合（标签立即出现）+
         open（paint-first）；失败/无工作区回退宿主 startSession，按钮永不卡死。 */
      function targetWorkspace() {
        try {
          var wss = softService(ctx, 'workspaces')
          var wl = wss && wss.list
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
      function fallbackCreate() {
        var ws = softService(ctx, 'uiWorkspace')
        try { if (ws && typeof ws.startSession === 'function') ws.startSession() } catch (err) {}
      }
      function create() {
        if (disposed) return
        var target = targetWorkspace()
        if (!target) { fallbackCreate(); return }
        var pr = null
        var ss = softService(ctx, 'sessions')
        try { if (ss && typeof ss.create === 'function') pr = ss.create({ workspaceId: target }) } catch (err) { pr = null }
        if (pr && typeof pr.then === 'function') {
          pr.then(function (id) {
            if (disposed || !id) return
            keeper.manage(id, 'user-create')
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
        /* 规则先行：关最后一个标签不再自动新建会话（那是一种自动添加）。
           有邻居则切到邻居；无邻居则留空标签条，主视图维持现状，由用户自行点开/新建。 */
        if (wasActive && neighbor) open(neighbor)
      }
      return {
        open: open,
        create: create,
        /* v0.8 排序意图：序真源在宿主（keeper 转交 move，投影回来才改渲染），薄 UI 只翻译。 */
        move: function (id, toIndex) { if (!disposed && typeof keeper.move === 'function') keeper.move(id, toIndex) },
        requestClose: function (id) {
          var info = keeper.getState().sessions[id]
          var subs = (info && info.subagents) || []
          /* 本身 running 或 有运行中子代理（上卷）⇒ 都走「停止并关闭」确认。 */
          if (info && (info.running || subs.length > 0)) local.setPending(id)
          else closeNow(id)
        },
        confirmClose: function () {
          var id = local.getState().pendingClose
          local.setPending(null)
          if (!id) return
          /* 先 best-effort 停止运行中子代理（上卷来源），再走父会话 cancel 流程。 */
          var subs = (keeper.getState().sessions[id] || {}).subagents || []
          var sessionsSvc = softService(ctx, 'sessions')
          subs.forEach(function (cid) {
            try {
              if (!sessionsSvc || typeof sessionsSvc.using !== 'function') return
              var cp = sessionsSvc.using(cid, { source: 'controllerOperation' }, function (ref) { return ref.binding.session.cancel() })
              if (cp && typeof cp.catch === 'function') cp.catch(function () {})
            } catch (err) {}
          })
          var pr = null
          try {
            if (sessionsSvc && typeof sessionsSvc.using === 'function') pr = sessionsSvc.using(id, { source: 'controllerOperation' }, function (ref) { return ref.binding.session.cancel() })
          } catch (err) {}
          if (pr && typeof pr.then === 'function') {
            pr.then(function (res) {
              if (res && res.ok === false) notifyFail()
              else closeNow(id)
            }).catch(function () { notifyFail() })
          } else closeNow(id)
        },
        /* 宿主选择已跟上点击目标（apply 里的 keeper 订阅调用）：高亮交还给 activeId，剩下只等
           新视图落 DOM；揭开仍由逐帧观察负责（通常同一帧），这里只把兜底缩短到 400ms。 */
        settle: function () {
          if (coverGuard) { clearTimeout(coverGuard); coverGuard = null }
          if (coverTarget !== null) armGuard(coverTarget, 400)
        },
        dispose: function () {
          disposed = true
          cancelPending()
          if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null }
          uncover()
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
      /* v0.8 拖拽排序指示：画在标签/滚动口自身（inset shadow），零附加图层。 */
      '.cst-tab.cst-dragging{opacity:.4;}',
      '.cst-tab.cst-drop-before{box-shadow:inset 2px 0 0 0 var(--dsw-alias-state-business-primary,#3b82f6);}',
      '.cst-tab.cst-drop-after{box-shadow:inset -2px 0 0 0 var(--dsw-alias-state-business-primary,#3b82f6);}',
      '.cst-scroll.cst-drop-end{box-shadow:inset -2px 0 0 0 var(--dsw-alias-state-business-primary,#3b82f6);}',
      /* v0.10 宁空不旧：切换在途时隐藏旧会话主区（根属性 data-cst-switching 由 bridge 打/揭）。
         visibility:hidden 保留布局；不加节点、不加遮罩，等待期就是宿主默认背景。 */
      'html[data-cst-switching] [data-phase="settling"],html[data-cst-switching] [data-phase="hero"],html[data-cst-switching] [data-phase="active"]{visibility:hidden !important;}',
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
      '.cst-tab,.cst-close,.cst-new,.cst-mask{-webkit-app-region:no-drag;}',
      '.cst-warn{flex:0 0 auto;align-self:center;margin-left:4px;padding:0 6px;white-space:nowrap;font-size:11px;line-height:18px;border-radius:6px;',
      '  color:var(--dsw-alias-state-error-primary,#e5484d);border:1px solid var(--dsw-alias-state-error-primary,#e5484d);opacity:.9;cursor:help;}',
      '.cst-empty{align-self:center;font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);opacity:.7;padding:0 4px;white-space:nowrap;}',
      /* 确认模态经 createPortal 挂 document.body（不在标签条 DOM 里），遮罩按视口铺满、
         弹窗按视口留边不再溢出窗口；挂载锚里祖先的 transform/裁切/层叠上下文管不到它。 */
      '.cst-mask{position:fixed;inset:0;z-index:1600;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;background:rgba(0,0,0,.35);pointer-events:auto;}',
      '.cst-modal{width:320px;max-width:min(320px,100%);max-height:100%;overflow:auto;border-radius:12px;padding:16px;box-sizing:border-box;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#222);border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.25));box-shadow:0 8px 32px rgba(0,0,0,.25);}',
      '.cst-modal h3{margin:0 0 8px;font-size:14px;}',
      '.cst-modal p{margin:0 0 16px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,#666);white-space:normal;overflow-wrap:anywhere;word-break:normal;}',
      '.cst-modal .row{display:flex;justify-content:flex-end;gap:8px;}',
      '.cst-btn{border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));border-radius:8px;padding:6px 12px;font-size:12px;cursor:pointer;background:transparent;color:inherit;}',
      '.cst-btn.danger{background:var(--dsw-alias-state-business-primary,#3b82f6);border-color:transparent;color:#fff;}',
      '.cst-notice{position:fixed;top:calc(var(--dsh-windows-titlebar-height,var(--dsh-frame-top-clearance,40px)) + 8px);left:50%;transform:translateX(-50%);',
      '  z-index:1600;max-width:80vw;padding:8px 14px;border-radius:8px;box-sizing:border-box;pointer-events:none;',
      '  font-size:12px;line-height:1.5;background:var(--dsw-alias-bg-overlay,#fff);color:var(--dsw-alias-label-primary,#222);',
      '  border:1px solid var(--dsw-alias-state-error-primary,#e5484d);box-shadow:0 4px 16px rgba(0,0,0,.2);}'
    ].join('\n')

    /* 宿主右键菜单服务按需读取，**不进 inject**（2026-12-10）：`contextMenus` 是较新版 DSH 才有的
       服务（@deepseek-ai/dsh-client-ui-context-menu）。此前把它写成必需注入，旧版 DSH 上本插件永远
       pending，连带整页插件启动失败——主区空白、chat-slot 报「找不到会话面板」。菜单只是增强能力：
       拿不到就不弹，标签条本身照常工作。ctx 是 Cordis Proxy，未注入的服务直接点属性会抛，
       所以按路径取：`ctx.reflect.get(name, false)` 优先，退回 ctx.get()。 */
    function hostMenus(ctx) {
      try {
        var menus = softService(ctx, 'contextMenus')
        return (menus && typeof menus.open === 'function') ? menus : null
      } catch (error) { return null }
    }

    function makeTopBarView(keeper, local, bridge, getMenus, getAnchor) {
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
          /* 只滚标签条自身（scrollLeft），不 scrollIntoView 连带祖先容器/整页——
             避免每次切换触发外层布局与滚动跳动（v0.7）。 */
          var sc = document.querySelector('.cst-scroll')
          var act = sc && sc.querySelector('.cst-tab.cst-active')
          if (!sc || !act || !sc.getBoundingClientRect) return
          var sr = sc.getBoundingClientRect(), ar = act.getBoundingClientRect()
          var left = ar.left - sr.left + sc.scrollLeft
          var right = left + ar.width
          if (left < sc.scrollLeft) sc.scrollLeft = left - 4
          else if (right > sc.scrollLeft + sc.clientWidth) sc.scrollLeft = right - sc.clientWidth + 4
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
          else if (ev.altKey && (k === 'ArrowRight' || k === 'ArrowLeft')) {
            /* v0.8 键盘排序（触屏/无鼠标可达性兜底）：与拖拽同一落点 keeper.move。 */
            ev.preventDefault()
            bridge.move(id, idx + (k === 'ArrowRight' ? 1 : -1))
          }
          else if (k === 'ArrowRight' || k === 'ArrowLeft') {
            ev.preventDefault()
            var tabs = document.querySelectorAll('.cst-tab')
            var n = tabs[idx + (k === 'ArrowRight' ? 1 : -1)]
            if (n) n.focus()
          }
        }

        /* 右键/菜单键 ⇒ 复用宿主会话右键菜单（与工作区侧栏同一组贡献，不复制菜单项）。
           菜单服务点击时才取：宿主没有（旧版 DSH）就什么都不做。 */
        function openMenu(id, title, x, y) {
          var menus = getMenus()
          if (menus) menus.open({ kind: 'session', value: { sessionId: id, displayTitle: title } }, { x: x, y: y })
        }

        /* v0.8 拖拽排序（HTML5 原生 DnD）：dragover 以中线判 before/after；drop 换算
           目标索引（先移除再插入：from<to 时 to--）；序变更只经 keeper.move。
           指示画在标签/滚动口自身（inset shadow），零附加图层。 */
        function dragOverTab(ev, id) {
          if (!ls.dragId || ls.dragId === id) return
          ev.preventDefault()
          ev.stopPropagation()
          var r = ev.currentTarget.getBoundingClientRect()
          var side = ev.clientX < r.left + r.width / 2 ? 'before' : 'after'
          local.setDropHint({ overId: id, side: side })
        }
        function dropOnTab(ev, id, idx) {
          if (!ls.dragId) return
          ev.preventDefault()
          ev.stopPropagation()
          if (ls.dragId !== id) {
            var r = ev.currentTarget.getBoundingClientRect()
            var after = ev.clientX >= r.left + r.width / 2
            var from = ks.ids.indexOf(ls.dragId)
            var to = idx + (after ? 1 : 0)
            if (from >= 0 && from < to) to--
            bridge.move(ls.dragId, to)
          }
          local.setDrag(null); local.setDropHint(null)
        }
        /* 空白/「+」区（非标签目标）⇒ 移到末尾；标签自身的事件已 stopPropagation。 */
        function dragOverEnd(ev) {
          if (!ls.dragId) return
          if (ev.target && ev.target.closest && ev.target.closest('.cst-tab')) return
          ev.preventDefault()
          local.setDropHint({ overId: null, side: 'end' })
        }
        function dropOnEnd(ev) {
          if (!ls.dragId) return
          if (ev.target && ev.target.closest && ev.target.closest('.cst-tab')) return
          ev.preventDefault()
          bridge.move(ls.dragId, ks.ids.length - 1)
          local.setDrag(null); local.setDropHint(null)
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
          var subCount = (info.subagents || []).length
          var title = info.title || '会话'
          var suffix = awaiting ? '（等待你的操作）' : running ? '（运行中）' : subCount > 0 ? '（' + subCount + ' 个子代理运行中）' : stalled ? '（疑似停滞）' : missing ? '（已消失）' : ''
          return e('div', {
            key: id,
            className: 'cst-tab' + (active ? ' cst-active' : '') + (missing ? ' cst-missing' : '') + (stalled ? ' cst-stalled' : '') + (id === switching ? ' cst-switching' : '') + (id === ls.dragId ? ' cst-dragging' : '') + (ls.dropHint && ls.dropHint.overId === id ? (ls.dropHint.side === 'before' ? ' cst-drop-before' : ' cst-drop-after') : ''),
            role: 'tab', tabIndex: 0,
            'aria-selected': active, 'aria-busy': id === switching ? true : undefined,
            title: title + suffix,
            /* v0.8 拖拽排序：原生 DnD；从关闭按钮起拖不进入拖拽。 */
            draggable: true,
            onDragStart: function (ev) {
              if (ev.target && ev.target.closest && ev.target.closest('.cst-close')) { ev.preventDefault(); return }
              if (ev.dataTransfer) { try { ev.dataTransfer.setData('text/plain', id); ev.dataTransfer.effectAllowed = 'move' } catch (err) {} }
              local.setDrag(id)
            },
            onDragOver: function (ev) { dragOverTab(ev, id) },
            onDrop: function (ev) { dropOnTab(ev, id, idx) },
            onDragEnd: function () { local.setDrag(null); local.setDropHint(null) },
            /* v0.7 按下即激活（鼠标/笔）：高亮不等抬手，Chrome 同款手感。触屏留给
               click（防滚动横条时误触）；关闭按钮/修饰键不抢占。随后的 click 再调
               open 为幂等无操作（同目标不重复调度），键盘 Enter/Space 仍走 click。 */
            onPointerDown: function (ev) {
              if (ev.button !== 0 || ev.pointerType === 'touch') return
              if (ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return
              if (ev.target && ev.target.closest && ev.target.closest('.cst-close')) return
              bridge.open(id)
            },
            onClick: function () { bridge.open(id) },
            onContextMenu: function (ev) { ev.preventDefault(); ev.stopPropagation(); openMenu(id, title, ev.clientX, ev.clientY) },
            onKeyDown: function (ev) { onKey(ev, id, idx) }
          },
            /* 等待用户操作（待答问题/审批）⇒ 红色问号，优先于 running 转圈；
               其余 spinner 仅 running（Chrome 网页加载圈同款语义）；切换中不画 spinner——
               乐观高亮已是足够点击反馈，中间态转圈只会闪一下（Chrome/Edge 无此中间态）。 */
            awaiting ? e('span', { className: 'cst-alert', 'aria-hidden': true }, '?') : null,
            running && !awaiting ? e('span', { className: 'cst-spin', 'aria-hidden': true }) : null,
            /* 本身空闲但有运行中子代理（宿主上卷）⇒ 标题前数量徽标（2026-11-25 用户规则）。 */
            !running && !awaiting && subCount > 0 ? e('span', {
              className: 'cst-sub', 'aria-hidden': true,
              style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: '14px', height: '14px', padding: '0 3px', borderRadius: '7px', fontSize: '10px', lineHeight: '14px', fontWeight: 600, background: 'var(--dsw-alias-brand-primary,#3b82f6)', color: '#fff', flex: '0 0 auto', marginRight: '2px' }
            }, String(subCount)) : null,
            e('span', { className: 'cst-title' }, title),
            e('button', {
              className: 'cst-close', tabIndex: -1, 'aria-label': '关闭标签 ' + title,
              title: (running || subCount > 0) ? '停止并关闭' : missing ? '移除标签' : '关闭标签',
              onClick: function (ev) { ev.stopPropagation(); bridge.requestClose(id) }
            }, '×')
          )
        })
        /* 「+」紧跟最后一个标签（Chrome/Edge 同款），不再钉在条尾：作为滚动行
           最后一个子节点；溢出时 position:sticky;right:0 钉住滚动口右缘保持可见。 */
        var newBtn = e('button', { key: '__n', className: 'cst-new', 'aria-label': '新建会话', title: '新建会话（必新建独立标签）', onClick: function () { bridge.create() } }, '+')
        /* 📌固定按钮已删除（2026-11-25 用户规则）：侧栏点出来的话题默认固定（见 apply
           的 document 委托监听），运行中会话由宿主 running reconciler 纳入，无需显式固定。 */
        /* 宿主标签服务缺席（端点 404/网络失败）时明确说出来：真源在宿主，客户端
           不兜底造标签，所以这种时候顶栏会是空的——必须让用户看见原因，而不是静默空栏。
           宿主半边在 @capyclaw/capyclaw-workbench，它随 @capyclaw/framework 一起安装；
           没装时重启宿主永远不会好，所以文案必须指向「装框架」，不能只说「重启」
           （2026-12-10 事故：按旧清单新装的机器只有 session-tabs 客户端，顶栏一直报未就绪）。 */
        var hostDown = ks.hostReady === false
        var warnBtn = hostDown ? e('span', {
          key: '__w', className: 'cst-warn', role: 'alert',
          title: '宿主标签服务未就绪：顶栏真源在宿主进程的 @capyclaw/capyclaw-workbench（随 @capyclaw/framework 安装）。'
            + '请用 CapyClaw 环境向导「修复/同步」，或安装 @capyclaw/framework 后重启 DeepSeek Harness。'
        }, '⚠ 宿主标签服务未就绪：未装标签宿主（@capyclaw/framework），重启无效') : null
        var emptyText = hostDown ? '宿主标签服务未就绪（未装 @capyclaw/framework）' : (ks.phase === 'ready' ? '没有打开的会话' : '加载中…')
        var scroll = e('div', {
          className: 'cst-scroll' + (ls.dropHint && ls.dropHint.side === 'end' ? ' cst-drop-end' : ''),
          onDragOver: dragOverEnd, onDrop: dropOnEnd
        }, (tabs.length ? tabs : [e('span', { key: '__e', className: 'cst-empty' }, emptyText)]).concat(warnBtn ? [warnBtn] : []).concat([newBtn]))
        /* 降级挂载可见化：没走 caption-map 预留位时，标签条自己说明（title 写原因），
           用户和排查者都能一眼看出「标签条在，只是没长在标题栏里」。 */
        var ad = typeof getAnchor === 'function' ? (getAnchor() || {}) : {}
        var dropChip = ad.mode && ad.mode !== 'caption' ? e('span', {
          key: '__a', className: 'cst-warn', role: 'status',
          title: ad.reason || '标签条降级挂载',
          style: { flex: '0 0 auto', marginLeft: '6px', fontSize: '11px', whiteSpace: 'nowrap', cursor: 'help' }
        }, '⚠ 顶栏降级') : null
        var bar = e('div', { className: 'cst-top', role: 'tablist' }, dropChip, scroll)

        var modal = null
        if (ls.pendingClose) {
          var pInfo = ks.sessions[ls.pendingClose] || {}
          var pTitle = pInfo.title || '会话'
          var pSubs = (pInfo.subagents || []).length
          var pBody = pInfo.running
            ? '「' + pTitle + '」正在运行。关闭标签将停止它正在进行的任务。'
            : '「' + pTitle + '」本身空闲，但有 ' + pSubs + ' 个子代理正在运行。关闭将停止这些子代理并移除标签。'
          /* 必须 portal 到 body：标签条挂在本窗口顶栏栏位的 28px 高节点里，那里有裁切与
             transform，画在里面的 fixed 遮罩会以那条栏位为参照、弹窗溢出窗口（2026-11-27 用户反馈）。
             无 body（极早期 SSR/测试环境）时退回原地渲染，偏一点总比不渲染好。 */
          var mask = e('div', { className: 'cst-mask', onClick: function () { local.setPending(null) } },
            e('div', { className: 'cst-modal', role: 'dialog', 'aria-modal': true, onClick: function (ev) { ev.stopPropagation() } },
              e('h3', null, '停止并关闭标签？'),
              e('p', null, pBody),
              e('div', { className: 'row' },
                e('button', { className: 'cst-btn', onClick: function () { local.setPending(null) } }, '取消'),
                e('button', { className: 'cst-btn danger', onClick: function () { bridge.confirmClose() } }, '停止并关闭'))))
          var host = document.body
          modal = (host && typeof ReactDOM.createPortal === 'function') ? ReactDOM.createPortal(mask, host) : mask
        }
        var notice = ls.notice ? e('div', { className: 'cst-notice', role: 'alert' }, ls.notice) : null
        return e(React.Fragment, null, bar, modal, notice)
      }
    }

    /* ================= 挂载锚（0.3：captionExtra 可选 + 自带降级宿主） ================= */
    var ANCHOR_POLL_MS = 500
    var ANCHOR_BAR_H = 28
    var ANCHOR_MIN_W = 120
    var ANCHOR_MIN_H = 80
    /* 0.3 客户端服务不能写进 inject：任一必需服务缺席 ⇒ 整个插件永久 pending（零标签、零报错）。
       captionExtra 由 caption-map 按需注册（仅 Windows 标题栏模式），所以运行时按路径取。
       取法：`ctx.reflect.get(path, false)`（Cordis 自带、不受 inject 门禁、缺服务给 undefined）
       优先，单段名再退 `ctx.get`；未 inject 的服务直接读属性会抛
       `cannot get property "x" without inject`（在订阅器里抛还会带崩状态链）。 */
    function softService(ctx, name) {
      if (!ctx) return null
      try {
        var reflect = ctx.reflect
        if (reflect && typeof reflect.get === 'function') {
          var hit = reflect.get(name, false)
          if (hit) return hit
        }
      } catch (err) { /* 老宿主没有 reflect：落到 ctx.get */ }
      try {
        if (typeof ctx.get === 'function') return ctx.get(name) || null
      } catch (err) { return null }
      return null
    }
    /* 与 session-keeper 的显式全局注册表对接：Cordis 的 ctx.get 在 0.3 里取决于提供方
       fiber 状态，可能「已 provide 但读不到」；keeper 同时把只读服务投影到这里。
       读写都带形状校验，不信任任意全局对象。 */
    function globalService(name) {
      try {
        var ns = typeof window !== 'undefined' ? window.__capyclaw : null
        var svc = ns && ns.services ? ns.services[name] : null
        if (svc && typeof svc.getState === 'function' && typeof svc.subscribe === 'function') return svc
      } catch (err) { /* 无全局注册表：按缺席处理 */ }
      return null
    }
    function keeperService(ctx) { return softService(ctx, 'sessionKeeper') || globalService('sessionKeeper') }
    function keeperBoot() {
      try {
        var ns = typeof window !== 'undefined' ? window.__capyclaw : null
        return (ns && ns.boot && ns.boot.keeper) || null
      } catch (err) { return null }
    }
    /* 订阅器/定时器自保：0.3 里消费方在回调中摸到未注入服务就会抛，
       单拍抛错只记录，不让 apply 链或整条渲染链被带崩。 */
    function noteTabsError(err) {
      try {
        var ns = typeof window !== 'undefined' ? window.__capyclaw : null
        if (!ns) return
        if (!ns.boot) ns.boot = {}
        var b = ns.boot.tabs || (ns.boot.tabs = {})
        b.lastError = err && err.message ? err.message : String(err)
        b.at = Date.now()
      } catch (e) { /* 诊断记录失败不影响主流程 */ }
    }
    function safeCall(fn) {
      try { return fn() } catch (err) { noteTabsError(err) }
    }
    function keeperMissingReason() {
      var b = keeperBoot()
      if (!b || !b.loaded) return 'capyclaw-session-keeper 客户端模块未加载（bundle 未执行）'
      if (!b.applied) return 'capyclaw-session-keeper 已加载但未激活' + (b.error ? '：' + b.error : '（apply 未运行）')
      return 'sessionKeeper 已提供但读取不到（Cordis 服务不可见，且无全局注册）'
    }
    function anchorService(svc) {
      return !!svc && typeof svc.acquire === 'function' && typeof svc.getMount === 'function' && typeof svc.subscribe === 'function'
    }
    function visibleRect(el) {
      if (!el || typeof el.getBoundingClientRect !== 'function') return null
      var r = el.getBoundingClientRect()
      if (!r || r.width < ANCHOR_MIN_W || r.height < ANCHOR_MIN_H) return null
      var cs = null
      try { cs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(el) : null } catch (err) { cs = null }
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) return null
      return r
    }
    /* 0.3 的「标题+页签+正文+输入框」整块 = [data-conversation-tabs] 与
       [data-conversation-content] 的最近共同祖先（ConversationMainPanel 的 div[data-phase]）；
       页签缺席时退回 content 的最近可见大祖先，最后才用 [data-global-panel]。 */
    function findPanelHost() {
      var tabs = null, content = null
      try { tabs = document.querySelector('[data-conversation-tabs]') } catch (err) { tabs = null }
      try { content = document.querySelector('[data-conversation-content]') } catch (err) { content = null }
      if (content && tabs) {
        var p = content.parentElement
        while (p && p !== document.body && !(typeof p.contains === 'function' && p.contains(tabs))) p = p.parentElement
        if (p && p !== document.body) return visibleRect(p) ? p : null
      }
      if (content) {
        var q = content.parentElement
        while (q && q !== document.body) { if (visibleRect(q)) return q; q = q.parentElement }
      }
      var panel = null
      try { panel = document.querySelector('[data-global-panel]') } catch (err) { panel = null }
      return panel && visibleRect(panel) ? panel : null
    }
    function createAnchorPort(ctx) {
      var subs = new Set()
      var bannerEl = null
      var hostEl = null, mountEl = null
      var svc = null, svcUnsub = null
      var mode = 'none'
      var reason = '页面尚未就绪'
      var sig = ''
      var disposed = false
      var timer = null

      function banner(text) {
        try {
          if (!text) {
            if (bannerEl && bannerEl.parentNode) bannerEl.parentNode.removeChild(bannerEl)
            bannerEl = null
            return
          }
          if (!bannerEl) {
            if (!document.body || typeof document.body.appendChild !== 'function') return
            bannerEl = document.createElement('div')
            if (bannerEl.setAttribute) bannerEl.setAttribute('data-cst-anchor-banner', '')
            if (bannerEl.style) bannerEl.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:1600;max-width:380px;padding:6px 10px;border:1px solid #c0392b;border-radius:6px;background:rgba(192,57,43,.12);color:#c0392b;font:12px/1.5 system-ui,-apple-system,sans-serif;pointer-events:none;-webkit-app-region:no-drag;'
            document.body.appendChild(bannerEl)
          }
          bannerEl.textContent = text
        } catch (err) {}
      }
      function dropHost() {
        if (hostEl && hostEl.parentNode) { try { hostEl.parentNode.removeChild(hostEl) } catch (err) {} }
        hostEl = null; mountEl = null
      }
      function place(rect, kind) {
        if (!hostEl) {
          if (!document.body || typeof document.body.appendChild !== 'function') return
          hostEl = document.createElement('div')
          if (hostEl.setAttribute) hostEl.setAttribute('data-cst-anchor-host', kind)
          mountEl = document.createElement('div')
          if (mountEl.setAttribute) mountEl.setAttribute('data-cst-anchor-mount', '')
          mountEl.style.cssText = 'display:flex;align-items:center;min-width:0;max-width:100%;height:100%;pointer-events:auto;'
          hostEl.appendChild(mountEl)
          document.body.appendChild(hostEl)
        }
        if (hostEl.setAttribute) hostEl.setAttribute('data-cst-anchor-host', kind)
        /* 锚点模式写进 DOM：截图/控制台一眼看出标签条是「captionExtra 预留位」还是降级宿主。 */
        if (hostEl.setAttribute) hostEl.setAttribute('data-cst-anchor-mode', kind)
        var base = 'position:fixed;box-sizing:border-box;display:flex;align-items:center;z-index:1090;pointer-events:none;-webkit-app-region:no-drag;overflow:hidden;'
        if (kind === 'titlebar') {
          var left = 48
          try {
            var menu = document.querySelector('[data-windows-menu]')
            var mr = menu && typeof menu.getBoundingClientRect === 'function' ? menu.getBoundingClientRect() : null
            if (mr && mr.width > 0) left = mr.right + 12
          } catch (err) {}
          hostEl.style.cssText = base + 'top:0;height:var(--dsh-windows-titlebar-height,40px);left:' + Math.round(left) + 'px;right:150px;'
          sig = 'titlebar:' + Math.round(left)
        } else if (rect) {
          hostEl.style.cssText = base + 'top:' + Math.round(rect.top) + 'px;left:' + Math.round(rect.left) + 'px;width:' + Math.round(rect.width) + 'px;height:' + ANCHOR_BAR_H + 'px;'
          sig = 'panel:' + [rect.left, rect.top, rect.width].map(Math.round).join(',')
        }
      }
      function notify() { subs.forEach(function (fn) { try { fn() } catch (err) {} }) }
      function hookSvc() {
        if (svcUnsub) { try { svcUnsub() } catch (err) {} }
        svcUnsub = null
        try { svcUnsub = svc.subscribe(function () { notify() }) } catch (err) { svcUnsub = null }
      }
      function resolve() {
        var next = softService(ctx, 'captionExtra')
        if (anchorService(next)) {
          if (next !== svc) {
            if (svc && typeof svc.release === 'function') { try { svc.release() } catch (err) {} }
            svc = next
            dropHost()
            sig = ''
            try { svc.acquire() } catch (err) { reason = 'captionExtra.acquire 抛错：' + ((err && err.message) || err) }
            hookSvc()
          }
          mode = 'caption'; reason = ''
          return mode
        }
        if (svc) {
          if (svcUnsub) { try { svcUnsub() } catch (err) {} ; svcUnsub = null }
          try { svc.release() } catch (err) {}
          svc = null
        }
        var html = document.documentElement
        var windowsTitlebar = !!(html && typeof html.hasAttribute === 'function' && html.hasAttribute('data-windows-titlebar'))
        if (windowsTitlebar) {
          place(null, 'titlebar')
          mode = 'titlebar'
          reason = 'caption-map 未注册 captionExtra，标签条挂在系统标题栏预留位（Windows 标题栏模式）'
          return sig
        }
        var panel = findPanelHost()
        if (panel) {
          place(panel.getBoundingClientRect(), 'panel')
          mode = 'panel'
          reason = 'captionExtra 未注册，标签条浮在会话面板顶部（降级）'
          return sig
        }
        dropHost()
        mode = 'none'
        sig = 'none'
        reason = '找不到顶栏挂载点：captionExtra 未注册，页面无 data-windows-titlebar，也没有会话面板/global panel'
        return sig
      }
      function tick() {
        if (disposed) return
        try {
          var before = mode + '|' + sig
          resolve()
          if (mode + '|' + sig !== before || mode === 'none') notify()
        } catch (err) { noteTabsError(err) }
        if (!disposed) timer = setTimeout(tick, ANCHOR_POLL_MS)
      }
      safeCall(resolve)
      timer = setTimeout(tick, ANCHOR_POLL_MS)
      return {
        acquire: function () {
          resolve()
          if (svc && typeof svc.acquire === 'function') { try { svc.acquire() } catch (err) {} }
        },
        release: function () {
          if (svc && typeof svc.release === 'function') { try { svc.release() } catch (err) {} }
          if (svcUnsub) { try { svcUnsub() } catch (err) {} ; svcUnsub = null }
          dropHost()
        },
        getMount: function () {
          resolve()
          if (mode === 'caption') { try { return svc.getMount() } catch (err) { return null } }
          return mountEl
        },
        subscribe: function (fn) {
          subs.add(fn)
          return function () { subs.delete(fn) }
        },
        describe: function () { return { mode: mode, reason: reason } },
        setBanner: banner,
        dispose: function () {
          disposed = true
          if (timer) { clearTimeout(timer); timer = null }
          if (svcUnsub) { try { svcUnsub() } catch (err) {} ; svcUnsub = null }
          dropHost()
          banner(null)
        }
      }
    }

    /* ================= 装配 ================= */
    var api = {
      name: '@capyclaw/session-tabs',
      /* 0.3 起 inject 必须为空：任何必需注入缺席 ⇒ 整个插件永久 pending（零标签、零报错）。
         sessionKeeper / captionExtra 都是「本仓插件按需注册」的服务（captionExtra 还只在本
         Windows 标题栏模式注册），会话/工作区服务也都是可选增强；一律运行时用 softService
         （ctx.get 优先，兼容旧宿主直接挂 ctx）取，缺了降级 + 可见提示，而不是把整条标签链拖死
         （2026-12-10 Windows「顶栏零标签且无报错」事故形状；同一修法见 hostMenus）。 */
      inject: [],
      apply: function (ctx) {
        var anchor = createAnchorPort(ctx)
        var keeper = null
        var disposed = false
        var retryTimer = null
        var teardown = null
        var root = null, rootEl = null, View = null
        /* 缺服务时的可见降级：红条文案说清是哪一层缺、缺什么，绝不静默留空栏。 */
        function paint() {
          if (disposed) return
          if (!keeper) {
            anchor.setBanner('会话标签：sessionKeeper 服务未就绪 — ' + keeperMissingReason() + '；标签条暂停，就绪后自动接上')
            return
          }
          var d = anchor.describe()
          var el = null
          try { el = anchor.getMount() } catch (err) { el = null }
          if (el) { anchor.setBanner(''); return }
          if (d.mode === 'none') anchor.setBanner('会话标签未挂载：' + d.reason)
          else anchor.setBanner('')
        }
        function sync() {
          if (disposed) return
          var el = null
          try { el = keeper ? anchor.getMount() : null } catch (err) { el = null }
          if (el !== rootEl) {
            if (root) { root.unmount(); root = null }
            rootEl = el
            if (el) { root = ReactDOM.createRoot(el); root.render(e(View)) }
          }
          paint()
        }
        function boot() {
          var k = keeperService(ctx)
          if (!k) {
            paint()
            if (!disposed) retryTimer = setTimeout(function () { retryTimer = null; boot() }, ANCHOR_POLL_MS)
            return null
          }
          keeper = k
          var local = createLocal()
          var bridge = createBridge(ctx, keeper, local)
          View = makeTopBarView(keeper, local, bridge, function () { return hostMenus(ctx) }, function () { return anchor.describe() })
        /* 侧栏点开⇒默认固定（2026-11-25 用户规则）：document 委托监听会话树行的
           click / Enter / Space。行 DOM 自带 data-row-key="session:<id>"（宿主侧栏
           Rows.tsx），是显式手势、非 activeId 推断。操作条/改名 stopPropagation 不
           冒泡到此；archived 行（带 aria-description）不可打开，跳过。宿主行 onClick
           仍照常 openSession，这里只补一条 user-open 纳入（幂等）。搜索行无 id 不覆盖。 */
        var sidebarDisposed = false
        function sidebarRowId(target) {
          if (!target || typeof target.closest !== 'function') return null
          var row = target.closest('[data-row-key^="session:"]')
          if (!row || row.hasAttribute('aria-description')) return null
          var id = (row.getAttribute('data-row-key') || '').slice('session:'.length)
          return id || null
        }
        function onSidebarClick(ev) {
          if (sidebarDisposed) return
          var id = sidebarRowId(ev.target)
          if (id) keeper.manage(id, 'user-open')
        }
        function onSidebarKey(ev) {
          if (sidebarDisposed) return
          if (ev.key !== 'Enter' && ev.key !== ' ') return
          if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return
          /* 与宿主 getTriggerProps 同口径：仅行自身聚焦时触发，不抢占行内按钮。 */
          var row = ev.target && typeof ev.target.closest === 'function' ? ev.target.closest('[data-row-key^="session:"]') : null
          if (!row || ev.target !== row || row.hasAttribute('aria-description')) return
          var id = (row.getAttribute('data-row-key') || '').slice('session:'.length)
          if (id) keeper.manage(id, 'user-open')
        }
        document.addEventListener('click', onSidebarClick)
        document.addEventListener('keydown', onSidebarKey)
        /* 宿主选择跟上点击目标后清乐观高亮。 */
        var unSwitch = keeper.subscribe(function () {
          safeCall(function () {
            var sw = local.getState().switchTo
            if (sw && keeper.getState().activeId === sw) { local.setSwitchTo(null); bridge.settle() }
          })
        })
        anchor.acquire()
        var unSub = anchor.subscribe(function () { safeCall(sync) })
        safeCall(sync)
        return function () {
          sidebarDisposed = true
          document.removeEventListener('click', onSidebarClick)
          document.removeEventListener('keydown', onSidebarKey)
          unSub()
          unSwitch()
          if (root) { root.unmount(); root = null; rootEl = null }
          anchor.release()
          bridge.dispose()
        }
        }
        try { teardown = boot() } catch (err) {
          noteTabsError(err)
          if (!disposed) retryTimer = setTimeout(function () { retryTimer = null; safeCall(function () { teardown = boot() }) }, ANCHOR_POLL_MS)
        }
        return function () {
          disposed = true
          if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
          if (teardown) { teardown(); teardown = null }
          anchor.dispose()
        }
      }
    }
    return api
  }
})
