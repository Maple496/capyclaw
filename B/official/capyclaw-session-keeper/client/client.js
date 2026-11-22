/*
 * @capyclaw/session-keeper 浏览器半：会话保活 + 心跳检测服务（无 UI）。
 *
 * 单一职责：本插件只负责"管理会话"——
 *   对外：唯一接口 ctx.sessionKeeper（cordis service），仅四个成员：
 *         manage(id) / unmanage(id) / subscribe(fn) / getState()。
 *   对内：只做三件事——
 *         1) 保活：对受管会话持有 ctx.sessions.retain(id,{source:'sessionKeeper'})
 *            引用，切走/关闭视图不释放，直到 unmanage 或插件卸载；
 *         2) 心跳：周期（BEAT_MS）轮询 ctx.sessions.list.getSnapshot()，对受管会话
 *            判活 alive / stalled（running 但「最后活动」久无进展）/ missing（目录消失），
 *            并按策略自动纳入 running 与当前主视图会话；列表变更即时补一拍；
 *         3) 归位：受管集合分两种来源——auto（心跳自动纳入）与 user（manage 显式纳入）。
 *            auto 的会话「不再运行、且不是当前视图、且已空闲 IDLE_DROP_MS」就自动收掉
 *            （空闲按最后活动 max(updatedAt, liveAt) 计；并释放保活引用），user 的永不
 *            自动收。auto 只活在内存里、绝不落盘；成为
 *            当前视图也不升级为 user（旧策略会把每个点过的会话永久钉死，越攒越多）。
 *            最后活动 = max(durable updatedAt, 实时事件流 liveAt)：updatedAt 只随
 *            落盘消息前进，思考/正文流式块（assistant/live-chunk）经 binding.eventSource
 *            订阅计入 liveAt，避免"屏幕在蹦字却误报停滞"。
 * 不含任何渲染/DOM/标签序 presentation 逻辑；受管集合里的 user 来源持久化于 localStorage。
 */
window.__ModuleLoader__.load({
  id: '@capyclaw/session-keeper',
  factory: function (require) {
    var KEY = 'capyclaw.sessionKeeper.v1'
    var SCHEMA = 3            // 持久化结构版本：v3 起只落盘 user 来源；旧结构一律丢弃
    var BEAT_MS = 5000        // 心跳周期
    var STALL_MS = 120000     // running 但最后活动 max(updatedAt, liveAt) 超过该时长无进展 ⇒ stalled（仅提示，不 destructive）
    var CLOSED_TTL = 5000     // unmanage 后的宽限：期间心跳不自动重新纳入（给 cancel 留时间）
    var IDLE_DROP_MS = 30000  // auto 标签在「不再运行」后仍保留的宽限，避免刚跑完的标签瞬移消失

    function loadPersisted() {
      /* 只还原 user 来源（v3 起 auto 不落盘）。旧结构（v1/v2 或坏数据）直接丢弃：
         那两版把「曾经 running / 曾经看过」的会话都堆在 ids 里，还原即一次弹回
         几十个历史标签——这是必须一次性清掉的脏数据，宁可空标签条。 */
      try {
        var p = JSON.parse(localStorage.getItem(KEY) || 'null') || {}
        if (p.v !== SCHEMA || !Array.isArray(p.ids)) return []
        var seen = {}
        return p.ids.filter(function (x) {
          if (typeof x !== 'string' || seen[x]) return false
          seen[x] = true
          return true
        })
      } catch (err) { return [] }
    }

    function createKeeper(ctx) {
      var persisted = loadPersisted()
      var listeners = []
      var refs = {}          // id -> ClientSessionReference（保活引用）
      var closedAt = {}      // id -> unmanage 时间戳（宽限窗）
      var liveAt = {}        // id -> 实时事件流最后活动时间（含流式思考/正文块）
      var feeds = {}         // id -> {source,un}：eventSource 订阅（绑定换代自动重订）
      var pruned = false
      var lastSig = null
      var disposed = false   // 卸载后冻结一切副作用：缓存的 service 引用不得再写盘/retain/订阅
      var state = {
        phase: 'pending',
        ids: persisted,
        auto: {},            // id -> true：本次运行里心跳自动纳入（只存内存，绝不落盘）
        activeId: null,
        sessions: {},        // id -> {title,running,updatedAt,status,lastBeat,awaiting}
        beatAt: 0
      }

      function saveIds() {
        if (disposed) return
        try {
          var ids = state.ids.filter(function (id) { return !state.auto[id] })
          localStorage.setItem(KEY, JSON.stringify({ v: SCHEMA, ids: ids }))
        } catch (err) { /* 隐私模式等：忽略 */ }
      }
      function sig() {
        var slim = {}
        state.ids.forEach(function (id) {
          var s = state.sessions[id] || {}
          slim[id] = [s.title, s.running, s.updatedAt, s.status, s.awaiting]
        })
        return JSON.stringify({ ids: state.ids, activeId: state.activeId, sessions: slim })
      }
      function publish() {
        var s = sig()
        if (s === lastSig) return
        lastSig = s
        listeners.forEach(function (fn) { fn(state) })
      }
      function readList() {
        var list = ctx.sessions && ctx.sessions.list
        // 宿主 createSnapshotStore 表面仅 {getSnapshot,subscribe,update,set}
        if (list && typeof list.getSnapshot === 'function') return list.getSnapshot()
        return null
      }
      /* 等待用户操作信号：宿主 uiSession.sessionStatus 的 per-session
         pendingInteraction（问题卡/审批卡等经 registerPendingInteraction 发布）。
         宿主缺席时降级为 false，不影响判活主链路。 */
      function readPending() {
        var us = ctx.uiSession
        var store = us && us.sessionStatus
        if (store && typeof store.getSnapshot === 'function') {
          var snap = store.getSnapshot()
          if (snap && typeof snap.get === 'function') return snap
        }
        return null
      }
      function isAwaiting(pend, id) {
        if (!pend) return false
        var st = pend.get(id)
        return !!(st && st.pendingInteraction)
      }
      function retain(id) {
        if (refs[id]) return
        try {
          refs[id] = ctx.sessions.retain(id, { source: 'sessionKeeper' })
        } catch (err) {
          console.warn('[session-keeper] retain failed for', id, err)
        }
      }
      function release(id) {
        var ref = refs[id]
        delete refs[id]
        if (ref && typeof ref.release === 'function') ref.release()
      }
      /* 实时活动信号：binding.eventSource 的每次 live 尾部变更（append /
         settle-assistant）都算主机进展——append 里含 assistant/live-chunk
         流式思考/正文块。replace/prepend 属历史装载与重连 machinery，不计。
         宿主无 binding/eventSource 时降级：仅用 durable updatedAt。 */
      function watchFeed(id) {
        var sessions = ctx.sessions
        var b = (sessions && typeof sessions.binding === 'function') ? sessions.binding(id) : null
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
              // 已误报停滞的会话收到第一个流式块时立即回蓝，不等下一拍
              if (state.sessions[id] && state.sessions[id].status === 'stalled') beat()
            }
          })
        }
      }
      function unwatchFeed(id) {
        var f = feeds[id]
        if (!f) return
        delete feeds[id]
        try { f.un() } catch (err) { /* 绑定已销毁等：忽略 */ }
      }
      function forgetFeed(id) {
        unwatchFeed(id)
        delete liveAt[id]
      }

      /* ---- 心跳：唯一判活入口 ---- */
      function beat() {
        if (disposed) return
        var snap = readList()
        if (!snap) return
        var now = Date.now()
        // 宽限窗条目只进不出：清扫已过期的，避免长会话里 closedAt 无界增长
        Object.keys(closedAt).forEach(function (id) {
          if (now - closedAt[id] >= CLOSED_TTL) delete closedAt[id]
        })
        var pend = readPending()
        state.phase = snap.phase === 'pending' ? 'pending' : 'ready'
        state.beatAt = now
        var idsChanged = false
        // 首个 ready 快照：清理跨刷新已消失的持久化 id
        if (!pruned && state.phase === 'ready') {
          pruned = true
          var alive = state.ids.filter(function (id) { return !!snap.byId[id] })
          if (alive.length !== state.ids.length) { state.ids = alive; idsChanged = true }
          // 跨刷新还原的受管集合本来就该保活：补上引用（此前只有自动纳入/manage 才 retain）
          state.ids.forEach(retain)
        }
        // 保活策略：running 与当前主视图会话自动纳入（宽限窗内除外）；auto 不进持久化
        ;(snap.ids || []).forEach(function (id) {
          var row = snap.byId[id]
          if (!row) return
          var want = !!row.running || (row.retainedBy && row.retainedBy.mainView > 0)
          if (!want) return
          if (state.ids.indexOf(id) >= 0) return
          if (closedAt[id] && now - closedAt[id] < CLOSED_TTL) return
          state.ids.push(id)
          state.auto[id] = true
          retain(id)
        })
        // 归位：auto 会话「不再运行 + 不是当前视图 + 空闲超宽限」⇒ 自动收掉；
        // 成为当前视图不再升级为 user（那会把每个点过的会话永久钉死）。
        var dropped = []
        state.ids.forEach(function (id) {
          if (!state.auto[id]) return
          var row = snap.byId[id]
          if (!row) { dropped.push(id); return }
          if (row.running) return
          if (row.retainedBy && row.retainedBy.mainView > 0) return
          // 空闲判据与判活一致：max(updatedAt, liveAt)。durable 写滞后时
          // 刚结束的流式活动（liveAt 新鲜）不应导致提前收掉。
          var lastAct = Math.max(row.updatedAt || 0, liveAt[id] || 0)
          if (now - lastAct < IDLE_DROP_MS) return
          dropped.push(id)
        })
        if (dropped.length) {
          state.ids = state.ids.filter(function (id) { return dropped.indexOf(id) < 0 })
          dropped.forEach(function (id) { delete state.auto[id]; forgetFeed(id); release(id) })
        }
        if (idsChanged) saveIds()
        // 当前主视图会话
        state.activeId = null
        ;(snap.ids || []).some(function (id) {
          var row = snap.byId[id]
          if (row && row.retainedBy && row.retainedBy.mainView > 0) { state.activeId = id; return true }
          return false
        })
        // 受管会话判活
        var next = {}
        state.ids.forEach(function (id) {
          var row = snap.byId[id]
          var prev = state.sessions[id]
          if (!row) {
            forgetFeed(id)
            next[id] = {
              title: (prev && prev.title) || id,
              running: false, updatedAt: (prev && prev.updatedAt) || 0,
              status: 'missing', lastBeat: now, awaiting: false
            }
            return
          }
          var title = row.displayTitle || row.title || (row.blank ? '新会话' : '会话')
          watchFeed(id)
          var lastAct = Math.max(row.updatedAt || 0, liveAt[id] || 0)
          var stalled = !!row.running && lastAct > 0 && (now - lastAct) > STALL_MS
          next[id] = {
            title: title, running: !!row.running, updatedAt: row.updatedAt || 0,
            status: stalled ? 'stalled' : 'alive', lastBeat: now,
            awaiting: isAwaiting(pend, id)
          }
        })
        state.sessions = next
        publish()
      }

      /* ---- 唯一接口的四个成员 ---- */
      function manage(id) {
        if (disposed) return false
        if (typeof id !== 'string' || !id) return false
        delete closedAt[id]
        delete state.auto[id]      // 显式纳入 ⇒ user 标签，此后不再被自动收
        if (state.ids.indexOf(id) < 0) { state.ids.push(id) }
        saveIds()
        retain(id)
        beat()
        return true
      }
      function unmanage(id) {
        if (disposed) return
        var i = state.ids.indexOf(id)
        if (i >= 0) { state.ids.splice(i, 1); saveIds() }
        delete state.auto[id]
        closedAt[id] = Date.now()
        forgetFeed(id)
        release(id)
        beat()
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

      var service = { manage: manage, unmanage: unmanage, subscribe: subscribe, getState: getState }

      // 装配：暴露唯一接口 + 心跳定时器 + 列表变更即时补一拍
      var provideFn = typeof ctx.provide === 'function'
        ? ctx.provide.bind(ctx)
        : (ctx.reflect && ctx.reflect.provide ? ctx.reflect.provide.bind(ctx.reflect) : null)
      var unprovide = provideFn ? provideFn('sessionKeeper', service) : null
      var timer = setInterval(beat, BEAT_MS)
      var list = ctx.sessions && ctx.sessions.list
      var unList = (list && typeof list.subscribe === 'function') ? list.subscribe(beat) : null
      var statusStore = ctx.uiSession && ctx.uiSession.sessionStatus
      var unStatus = (statusStore && typeof statusStore.subscribe === 'function') ? statusStore.subscribe(beat) : null
      beat()

      function dispose() {
        if (disposed) return   // 幂等：二次卸载不重复 unprovide/退订
        disposed = true
        clearInterval(timer)
        if (typeof unList === 'function') unList()
        if (typeof unStatus === 'function') unStatus()
        Object.keys(refs).forEach(release)
        Object.keys(feeds).forEach(forgetFeed)
        listeners.length = 0
        if (typeof unprovide === 'function') unprovide()
      }
      return { service: service, dispose: dispose }
    }

    var api = {
      name: '@capyclaw/session-keeper',
      inject: ['sessions', 'uiSession'],
      apply: function (ctx) {
        var keeper = createKeeper(ctx)
        return keeper.dispose
      }
    }
    return api
  }
})
