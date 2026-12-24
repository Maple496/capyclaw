/*
 * @capyclaw/session-keeper 浏览器半：顶栏标签的只读投影 + 会话保活 + 心跳判活（无 UI）。
 *
 * 最简规则（2026-11-25 重构，用户要求「用最简的规则，而不是不断加补丁」）：
 *   规则一：标签集合只有一份，只有宿主进程能写。本插件是只读投影。
 *   规则二：只有三个动作能改它，来源白名单 {user-open, user-create, agent}。
 *
 * 这两条是结构约束，不是检查点。因此本插件里【没有】：
 *   - localStorage 持久化、跨窗口三方合并、baseline、storage 事件跟随
 *     （集合不在客户端，多窗口互相覆盖在结构上不可能发生）；
 *   - 心跳自动纳入、用户手势推断（navigator.userActivation）
 *     （客户端没有任何纳入口径，只能把显式意图转交宿主）；
 *   - 对宿主 startSession 的包装/monkey-patch
 *     （不猜宿主新建语义；Ctrl+N 等宿主入口保持原生行为）。
 * 历史事故（心跳自动纳入 / 第四来源 host / 多窗口覆盖复活）都源于「客户端自己
 * 维护一份集合」，收敛真源后这些补丁整段删除，而不是再加一层拦截。
 *
 * 本插件只做三件事：
 *   1) 投影：周期拉宿主 /capyclaw/session-tabs/state，得到权威 ids 与 activeId 判活；
 *   2) 保活：对投影里的会话持有 ctx.sessions.retain 引用，移出投影即释放；
 *   3) 判活：alive / stalled（running 但久无进展）/ missing（目录消失）+ awaiting。
 * 对外仍是唯一接口 ctx.sessionKeeper 五成员，manage/unmanage/move 只是把用户意图
 * 转交宿主对应动作（POST admit/close/move），成功后立即补拉一次投影。
 * 关闭仍只由用户触发；关空白会话顺手归档（独立性闸②，保留）。
 */
window.__ModuleLoader__.load({
  id: '@capyclaw/session-keeper',
  factory: function (require) {
    var BEAT_MS = 5000        // 投影/判活周期
    var STALL_MS = 120000     // running 但最后活动 max(updatedAt, liveAt) 超过该时长无进展 ⇒ stalled
    var STATE_PATH = '/capyclaw/session-tabs/state'
    var ACTION_PATH = '/capyclaw/session-tabs/'
    var POLL_BACKOFF_MS = 30000

    /* 0.3 起 inject 不得写成必需项：任一服务缺席 ⇒ 整个插件永久 pending（零标签、零报错，
       2026-12-13 「sessionKeeper 未就绪」事故）。服务一律运行时用 ctx.get 取（Cordis 文档语义：
       get 不要求 inject），缺席就按「这一拍没有列表/状态」降级，插件照常激活。
       同时把只读服务投影到 window.__capyclaw.services，供不依赖 Cordis 服务机制的消费方读取。 */
    var hostWindow = typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null)
    function registry() {
      if (!hostWindow) return null
      var ns = hostWindow.__capyclaw || (hostWindow.__capyclaw = {})
      if (!ns.services) ns.services = {}
      if (!ns.boot) ns.boot = {}
      return ns
    }
    function noteBoot(stage, detail) {
      var ns = registry()
      if (!ns) return
      var b = ns.boot.keeper || (ns.boot.keeper = { loaded: false, applied: false })
      if (stage === 'loaded') b.loaded = true
      if (stage === 'applied') b.applied = true
      if (stage === 'disposed') b.applied = false
      if (stage === 'error') b.lastError = detail ? String(detail) : 'subscriber error'
      if (stage === 'failed') b.error = detail ? String(detail) : 'apply failed'
      b.at = Date.now()
    }
    noteBoot('loaded')

    function createKeeper(ctx) {
      var listeners = []
      var refs = {}          // id -> 保活引用
      var liveAt = {}        // id -> 实时事件流最后活动时间
      var feeds = {}         // id -> {source,un}
      var lastSig = null
      var disposed = false
      var hostTitles = {}    // 宿主 /state 附带的只读标题投影（启动首屏用，DSH 列表就绪后以列表为准）
      /* 可选服务：缺席不阻塞激活，每次用时现取（服务可能晚于本插件就绪）。
         **按路径取**：0.3 的 Cordis traceable 代理按**完整路径**检查 inject，
         `ctx.get('uiSession').sessionStatus` 这一跳会抛
         `cannot get property "uiSession.sessionStatus" without inject`
         （2026-12-13 keeper applied:false 的实测死因）。Cordis 自带的
         `ctx.reflect.get(path, false)` 第二参 false = 不受 inject 门禁，
         缺服务返回 undefined；单段名再退回 ctx.get。 */
      function svcPath(path) {
        if (!ctx || !path) return null
        try {
          var reflect = ctx.reflect
          if (reflect && typeof reflect.get === 'function') {
            var hit = reflect.get(path, false)
            if (hit) return hit
          }
        } catch (err) { /* 老宿主没有 reflect / 该路径未提供 */ }
        try {
          if (typeof ctx.get === 'function') {
            var svc = ctx.get(path)
            if (svc) return svc
          }
        } catch (err) { /* 未提供 */ }
        return null
      }
      /* 取「服务.成员」：先按完整路径直取，再退到服务对象上读成员（成员读取也 try）。 */
      function svcMember(service, member) {
        try {
          if (service && typeof service[member] !== 'undefined') return service[member]
        } catch (err) { /* traceable 代理仍可能按路径拒绝 */ }
        return null
      }
      function snapshotServices() {
        var ns = registry()
        if (!ns || !ns.boot || !ns.boot.keeper) return
        try { ns.boot.keeper.servicesAt = Object.keys(ns.services || {}).sort() } catch (err) { /* 忽略 */ }
      }
      var state = {
        phase: 'pending',
        ids: [],             // 宿主权威投影（客户端不持有真源）
        activeId: null,
        sessions: {},
        beatAt: 0,
        // 宿主附加只读元数据（运行中子代理上卷 {id:{running,subagents}}）。
        // 不是标签集合真源（ids 仍唯一），仅供徽标/关闭确认展示。
        activity: {},
        // 宿主标签服务是否在场（null=还没问到）。只用于把「宿主未就绪」显示出来，
        // 不参与任何集合决策——客户端依旧没有第二份真源。
        hostReady: null
      }

      function sig() {
        var slim = {}
        state.ids.forEach(function (id) {
          var s = state.sessions[id] || {}
          slim[id] = [s.title, s.running, s.updatedAt, s.status, s.awaiting, (s.subagents || []).length, !!s.completed, !!s.completedFailed]
        })
        return JSON.stringify({ ids: state.ids, activeId: state.activeId, sessions: slim, hostReady: state.hostReady })
      }
      function publish() {
        var s = sig()
        if (s === lastSig) return
        lastSig = s
        /* 单个订阅器抛错（0.3 里常见：消费方在订阅器里摸到未注入服务）不得带崩
           发布链，否则后面所有订阅者收不到更新。记在 boot.keeper.lastError 里可见。 */
        listeners.forEach(function (fn) {
          try { fn(state) } catch (err) { recordError(err) }
        })
      }
      function recordError(err) {
        noteBoot('error', err && err.message ? err.message : err)
      }
      function guarded(fn) {
        return function () {
          if (disposed) return
          try { return fn.apply(null, arguments) } catch (err) { recordError(err) }
        }
      }
      function readList() {
        var list = svcPath('sessions.list') || svcMember(svcPath('sessions'), 'list')
        if (list && typeof list.getSnapshot === 'function') return list.getSnapshot()
        return null
      }
      function readPending() {
        var store = svcPath('uiSession.sessionStatus') || svcMember(svcPath('uiSession'), 'sessionStatus')
        if (store && typeof store.getSnapshot === 'function') {
          var snap = store.getSnapshot()
          if (snap && typeof snap.get === 'function') return snap
        }
        return null
      }
      function hostTitle(id) {
        var t = hostTitles[id]
        return (typeof t === 'string' && t && t !== id) ? t : ''
      }
      /** uiSession.sessionStatus 的只读条目（awaiting / completionUnread / completionFailed）。 */
      function sessionStatusOf(pend, id) {
        if (!pend) return null
        try {
          var st = pend.get(id)
          return st || null
        } catch (err) { return null }
      }
      function retain(id) {
        if (refs[id]) return
        try {
          var sessions = svcPath('sessions')
          if (!sessions || typeof sessions.retain !== 'function') return
          refs[id] = sessions.retain(id, { source: 'sessionKeeper' })
        } catch (err) {
          console.warn('[session-keeper] retain failed for', id, err)
        }
      }
      function release(id) {
        var ref = refs[id]
        delete refs[id]
        if (ref && typeof ref.release === 'function') ref.release()
      }
      function watchFeed(id) {
        var sessions = svcPath('sessions')
        var b = null
        /* traceable 代理上读成员可能按路径拒绝：方法读取也放 try，读不到就不订阅实时流。 */
        try {
          b = (sessions && typeof sessions.binding === 'function') ? sessions.binding(id) : null
        } catch (err) { b = null }
        var src = b && b.eventSource
        if (!src || typeof src.subscribe !== 'function') { unwatchFeed(id); return }
        if (feeds[id] && feeds[id].source === src) return
        unwatchFeed(id)
        feeds[id] = {
          source: src,
          un: src.subscribe(function () {
            var snap = typeof src.getSnapshot === 'function' ? src.getSnapshot() : null
            var ch = snap && snap.change
            if (ch && (ch.kind === 'append' || ch.kind === 'settle-assistant')) {
              liveAt[id] = Date.now()
              if (state.sessions[id] && state.sessions[id].status === 'stalled') beat()
            }
          })
        }
      }
      function unwatchFeed(id) {
        var f = feeds[id]
        if (!f) return
        delete feeds[id]
        try { f.un() } catch (err) { /* 绑定已销毁：忽略 */ }
      }
      function forgetFeed(id) {
        unwatchFeed(id)
        delete liveAt[id]
      }

      /* ---- 判活：只读投影里的会话，绝不纳入任何会话 ---- */
      function beat() {
        if (disposed) return
        var snap = readList()
        if (!snap) return
        var now = Date.now()
        var pend = readPending()
        state.phase = snap.phase === 'pending' ? 'pending' : 'ready'
        var listReady = snap.phase !== 'pending'
        state.beatAt = now
        state.activeId = null
        ;(snap.ids || []).some(function (id) {
          var row = snap.byId[id]
          if (row && row.retainedBy && row.retainedBy.mainView > 0) { state.activeId = id; return true }
          return false
        })
        var next = {}
        state.ids.forEach(function (id) {
          var row = snap.byId[id]
          var prev = state.sessions[id]
          if (!row) {
            if (!listReady) {
              /* 本地列表还在加载：不误报 missing，标题未知时留空由 UI 显示占位，不显示会话 id。 */
              next[id] = {
                title: (prev && prev.title) || hostTitle(id) || '',
                running: !!(prev && prev.running),
                updatedAt: (prev && prev.updatedAt) || 0,
                status: 'loading', lastBeat: now,
                awaiting: !!(prev && prev.awaiting),
                completed: !!(prev && prev.completed),
                completedFailed: !!(prev && prev.completedFailed),
                subagents: (prev && prev.subagents) || []
              }
              return
            }
            forgetFeed(id)
            next[id] = {
              /* 真正消失：保留已加载的标题，绝不显示会话 id。 */
              title: (prev && prev.title) || hostTitle(id) || '',
              running: false, updatedAt: (prev && prev.updatedAt) || 0,
              status: 'missing', lastBeat: now, awaiting: false,
              completed: false, completedFailed: false,
              subagents: []
            }
            return
          }
          watchFeed(id)
          var lastAct = Math.max(row.updatedAt || 0, liveAt[id] || 0)
          var stalled = !!row.running && lastAct > 0 && (now - lastAct) > STALL_MS
          var act = (state.activity || {})[id] || {}
          var sst = sessionStatusOf(pend, id)
          var unread = !!(sst && sst.completionUnread)
          /* DSH 的 displayTitle 末级回退是原始 id；不把内部编码露到顶栏。 */
          var rowTitle = (row.displayTitle && row.displayTitle !== id) ? row.displayTitle : ''
          if (!rowTitle && row.title && row.title !== id) rowTitle = row.title
          next[id] = {
            /* 标题优先级：DSH 客户端实时列表 > 宿主只读投影（启动首屏）> 占位。 */
            title: rowTitle || hostTitle(id) || (row.blank ? '新会话' : '会话'),
            running: !!row.running, updatedAt: row.updatedAt || 0,
            status: stalled ? 'stalled' : 'alive', lastBeat: now,
            awaiting: !!(sst && sst.pendingInteraction),
            completed: unread,
            completedFailed: unread && !!sst.completionFailed,
            subagents: Array.isArray(act.subagents) ? act.subagents : []
          }
        })
        state.sessions = next
        publish()
      }

      /* ---- 投影同步：宿主是唯一真源，客户端只采纳 ---- */
      function adopt(ids) {
        state.ids = ids
        Object.keys(refs).forEach(function (id) {
          if (ids.indexOf(id) < 0) { forgetFeed(id); release(id) }
        })
        ids.forEach(retain)
        beat()
      }
      var pollBusy = false
      var retryAt = 0
      function canHttp() {
        return typeof fetch === 'function' && typeof location !== 'undefined' && !!location
      }
      function pullState() {
        if (disposed || pollBusy || !canHttp()) return
        if (Date.now() < retryAt) return
        pollBusy = true
        var opts = { headers: { 'Accept': 'application/json' } }
        try {
          if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') opts.signal = AbortSignal.timeout(8000)
        } catch (err) { /* 老浏览器无 timeout：保持无信号 */ }
        fetch(location.origin + STATE_PATH, opts)
          .then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status)
            return res.json()
          })
          .then(function (data) {
            if (disposed) return
            retryAt = 0
            state.hostReady = true
            state.activity = (data && data.activity && typeof data.activity === 'object') ? data.activity : {}
            hostTitles = (data && data.titles && typeof data.titles === 'object') ? data.titles : {}
            var ids = (data && Array.isArray(data.ids)) ? data.ids.filter(function (x) { return typeof x === 'string' && x }) : []
            adopt(ids)
          })
          .catch(function () {
            if (disposed) return
            retryAt = Date.now() + POLL_BACKOFF_MS
            if (state.hostReady !== false) { state.hostReady = false; publish() }
          })
          .then(function () { pollBusy = false })
      }
      /* 把用户意图转交宿主的三个动作。客户端不做任何本地集合修改。 */
      function post(action, body) {
        if (disposed || !canHttp()) return null
        return fetch(location.origin + ACTION_PATH + action, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body)
        })
          .then(function (res) { return res.json().catch(function () { return {} }) })
          .then(function (out) {
            if (out && out.ok === false) console.warn('[session-keeper] 宿主拒绝', action, out.error)
            pullState()
            return out || {}
          })
          .catch(function () {
            /* 宿主缺席：投影保持原样，不本地兜底；只把「未就绪」显示出来。 */
            if (state.hostReady !== false) { state.hostReady = false; publish() }
            return null
          })
      }

      /* ---- 唯一接口五成员（写入全部转交宿主） ---- */
      function manage(id, source) {
        if (disposed || typeof id !== 'string' || !id) return false
        post('admit', { id: id, source: source })
        return true
      }
      function unmanage(id) {
        if (disposed) return
        var closed = post('close', { id: id })
        if (!closed || typeof closed.then !== 'function') return
        closed.then(function (out) {
          if (disposed || !out || out.ok === false) return
          /* 独立性闸②：人为关闭仍空白的会话顺手归档，宿主空白复用捡不到它。
             有历史的会话绝不归档。这是唯一的客户端生命周期动作。 */
          try {
            var snap = readList()
            var row = snap && snap.byId ? snap.byId[id] : null
            var ws = svcPath('uiWorkspace')
            if (row && row.blank && !row.running && ws && typeof ws.archiveSession === 'function') {
              var pr = ws.archiveSession(id)
              if (pr && typeof pr.catch === 'function') pr.catch(function () { /* 尽力而为 */ })
            }
          } catch (err) { /* 忽略 */ }
        }).catch(function () { /* 宿主缺席不归档 */ })
      }
      function move(id, toIndex) {
        if (disposed || state.ids.indexOf(id) < 0) return false
        post('move', { id: id, toIndex: Math.round(toIndex) })
        return true
      }
      function subscribe(fn) {
        if (disposed) return function () {}
        listeners.push(fn)
        return function () {
          var i = listeners.indexOf(fn)
          if (i >= 0) listeners.splice(i, 1)
        }
      }
      function getState() { return state }

      var service = { manage: manage, unmanage: unmanage, move: move, subscribe: subscribe, getState: getState }

      // 装配：暴露接口 + 周期投影/判活 + 列表变更即时补一拍
      /* 0.3 的客户端 ctx 是受限门面：读未声明的属性会直接抛
         `cannot get property "provide" without inject`，**不会**温和地给 undefined。
         所以这里每一步都必须在 try 里探，任何一处抛出都要落到「没有 provide」，
         由下面的显式全局注册表兜底 —— 否则 createKeeper 整体抛出，连注册表都写不到。 */
      var provideFn = null
      try {
        if (ctx && typeof ctx.provide === 'function') provideFn = ctx.provide.bind(ctx)
      } catch (err) { provideFn = null }
      if (!provideFn) {
        try {
          var reflect = ctx && ctx.reflect
          if (reflect && typeof reflect.provide === 'function') provideFn = reflect.provide.bind(reflect)
        } catch (err) { provideFn = null }
      }
      /* Cordis 服务是双写之一：0.3 客户端里 provide 存在但可能因注入时序不可见，
         所以同时写显式全局注册表（消费方优先 ctx.get，再退这里）。 */
      var unprovide = null
      try { unprovide = provideFn ? provideFn('sessionKeeper', service) : null } catch (err) { unprovide = null }
      var ns = registry()
      if (ns) ns.services.sessionKeeper = service
      snapshotServices()
      var timer = null
      function tick() { beat(); pullState() }
      function startTimer() {
        if (timer === null && !disposed) timer = setInterval(guarded(tick), BEAT_MS)
      }
      function stopTimer() {
        if (timer !== null) { clearInterval(timer); timer = null }
      }
      var visDoc = typeof document !== 'undefined' ? document : null
      function onVisibility() {
        if (disposed) return
        if (visDoc && visDoc.hidden) stopTimer()
        else { startTimer(); tick() }
      }
      var canVis = !!(visDoc && typeof visDoc.addEventListener === 'function')
      var guardedVisibility = guarded(onVisibility)
      if (canVis) visDoc.addEventListener('visibilitychange', guardedVisibility)
      if (!visDoc || !visDoc.hidden) startTimer()
      var sessions = svcPath('sessions')
      var list = svcPath('sessions.list') || svcMember(sessions, 'list')
      var unList = (list && typeof list.subscribe === 'function') ? list.subscribe(guarded(beat)) : null
      var uiSession = svcPath('uiSession')
      var statusStore = svcPath('uiSession.sessionStatus') || svcMember(uiSession, 'sessionStatus')
      var unStatus = (statusStore && typeof statusStore.subscribe === 'function') ? statusStore.subscribe(guarded(beat)) : null
      guarded(beat)()
      pullState()

      function dispose() {
        if (disposed) return
        disposed = true
        stopTimer()
        if (canVis) visDoc.removeEventListener('visibilitychange', guardedVisibility)
        if (typeof unList === 'function') unList()
        if (typeof unStatus === 'function') unStatus()
        Object.keys(refs).forEach(release)
        Object.keys(feeds).forEach(forgetFeed)
        listeners.length = 0
        var ns = registry()
        if (ns && ns.services && ns.services.sessionKeeper === service) delete ns.services.sessionKeeper
        snapshotServices()
        if (typeof unprovide === 'function') unprovide()
      }
      return { service: service, dispose: dispose }
    }

    var api = {
      name: '@capyclaw/session-keeper',
      /* 0.3：inject 必须为空。sessions / uiSession / uiWorkspace 都改成运行时可选获取，
         任一缺席不再让整条标签链 pending（2026-12-13 事故：顶栏零标签且只有红条）。 */
      inject: [],
      apply: function (ctx) {
        var keeper = null
        try {
          keeper = createKeeper(ctx)
        } catch (err) {
          noteBoot('failed', err && err.message ? err.message : err)
          throw err
        }
        noteBoot('applied')
        return function () {
          noteBoot('disposed')
          keeper.dispose()
        }
      }
    }
    return api
  }
})
