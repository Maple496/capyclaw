/*
 * @capyclaw/session-keeper 浏览器半：会话保活 + 心跳检测 + 标签纳入规则闸（无 UI）。
 *
 * 规则先行（2026-11-23 重构）：顶栏标签只能经四种来源加入，其余一切自动添加一律禁止——
 *   ① user-open   人为点开（侧栏/标签点击/快捷键打开，主视图在用户手势中切到该会话）
 *   ② user-create 人为创建（标签栏「+」新建会话）
 *   ③ agent       AI 经特定接口派发（capyclaw_open_session / conductor_spawn_subsession，
 *                 宿主侧记录后经固定端点 /capyclaw/session-tabs/agent-pending 送达）
 *   ④ host        宿主探测到的新会话（远程 LiveShare viewer fork、定时任务等不经
 *                 createSession 的路径）：宿主侧 session-watch 差分宿主会话列表发现
 *                 「启动后新出现的非子代理会话」，经固定端点 /capyclaw/session-tabs/host-pending
 *                 送达。这是「远程/后台会话不纳入统一管理」漏洞的修复（2026-11-23）。
 *   唯一纳入闸 = manage(id, source)：source 必须属于白名单，缺失/非法 ⇒ 拒绝并告警。
 *   心跳本身仍不自动纳入任何会话：beat 只判活。④ host 是宿主侧对「新建会话」的显式探测
 *   通道（首拍只 seed 不纳入、子代理 origin==='subagent' 永不占标签），不是心跳自动纳入；
 *   启动恢复（restoration）无用户手势 ⇒ 也不纳入。这是「莫名其妙开标签」的根治。
 *
 * 关闭/留存规则（2026-11-23 补充）：
 *   - 标签只能人为关闭（unmanage）；心跳/重启/升级绝不自动收掉或丢弃标签。
 *   - 运行中的会话一旦是标签就常驻顶栏（不自动消失），跨刷新/重启保留（持久化 v3→v4 迁移）。
 *   - 关闭「运行中」标签的确认提示在消费方 @capyclaw/session-tabs（requestClose/confirmClose）。
 *   - 正因「关闭只由用户、关后不再冒回」，心跳绝不能自动纳入——否则关掉的 running 标签下一拍又复活。
 *
 * 会话独立性（2026-11-23 补充）：新会话不得继承旧会话的状态（模式锁/草稿等）。
 *   根因实锤：宿主 startSession（Ctrl+N/侧栏新建/鲸鱼等入口）会复用同工作区第一个
 *   未归档空白会话作占位符——昨天锁过模式的空白今天被当「新会话」捡回，锁跟着回来。
 *   两道闸：
 *   ① 新建必真新建：包装 uiWorkspace.startSession（cordis 逃生口取裸实例、own-property
 *      覆盖、卸载还原）。调用前记录目录已有 ids；宿主落定的主视图会话若已存在于调用前
 *      ⇒ 是复用 ⇒ sessions.create({cwd:复用会话.cwd}) 铸新会话并 openSession。
 *      带 prompt 的 draft 流不纠正（保宿主语义）；铸新失败回落原结果（按钮永不卡死）。
 *   ② 关空白即归档：人为关闭一个仍空白的会话时顺手归档（uiWorkspace.archiveSession），
 *      宿主复用闸（要求未归档）拒绝它 ⇒ 工作区重开等其它复用路径也捡不到。
 *   有历史的会话绝不归档（留存规则）；归档只发生在用户显式关闭（unmanage），
 *   dispose/重启/prune 一律不归档。inject 含 uiWorkspace（生命周期归档 + 新建闸）。
 *
 * 单一职责：本插件只负责"管理会话"——
 *   对外：唯一接口 ctx.sessionKeeper（cordis service），仅五个成员：
 *         manage(id, source) / unmanage(id) / move(id, toIndex) / subscribe(fn) / getState()。
 *         manage 的第二参 source 是规则闸（见上）；move＝用户排序标签（v0.8 拖拽/Alt+方向键
 *         的唯一落点）：只重排 ids（序真源）+ 落盘 + publish，不碰保活/判活引用。
 *   对内：只做三件事——
 *         1) 保活：对受管会话持有 ctx.sessions.retain(id,{source:'sessionKeeper'})
 *            引用，切走/关闭视图不释放，直到 unmanage 或插件卸载；
 *         2) 心跳：周期（BEAT_MS）轮询 ctx.sessions.list.getSnapshot()，对受管会话
 *            判活 alive / stalled（running 但「最后活动」久无进展）/ missing（目录消失）；
 *            列表变更即时补一拍。心跳只判活、不纳入。
 *         3) 关闭只由用户：标签永不自动收掉，唯一移除路径是 unmanage（用户关标签）
 *            与跨刷新 prune 已消失 id。所有标签都落盘（不再有 auto 内存来源）。
 *            人为点开的识别：主视图（mainView>0）切到新会话且此刻存在用户手势
 *            （navigator.userActivation.isActive）⇒ 以 user-open 纳入。restore 无手势不纳入。
 *            最后活动 = max(durable updatedAt, 实时事件流 liveAt)：updatedAt 只随
 *            落盘消息前进，思考/正文流式块（assistant/live-chunk）经 binding.eventSource
 *            订阅计入 liveAt，避免"屏幕在蹦字却误报停滞"。
 * 不含任何渲染/DOM/标签序 presentation 逻辑；受管集合持久化于 localStorage。
 */
window.__ModuleLoader__.load({
  id: '@capyclaw/session-keeper',
  factory: function (require) {
    var KEY = 'capyclaw.sessionKeeper.v1'
    var SCHEMA = 4            // 持久化结构版本：v4＝规则先行（仅白名单来源、无 auto）。v3 原样迁移保留（重启不丢标签）
    var BEAT_MS = 5000        // 心跳周期
    var STALL_MS = 120000     // running 但最后活动 max(updatedAt, liveAt) 超过该时长无进展 ⇒ stalled（仅提示，不 destructive）
    /* 规则闸白名单：只有这四种来源能把会话加进顶栏标签。其余（含缺失 source）一律拒绝。 */
    var ALLOWED_SOURCES = { 'user-open': true, 'user-create': true, 'agent': true, 'host': true }
    /* AI 派发标签的宿主→客户端固定端点（独立于 capyclaw mountPath，host.mjs 注册）。
       契约：GET 返回 { ids: string[] }（取走即清空）。未安装 capyclaw 时 404 ⇒ 冷却退避。 */
    var AGENT_PENDING_PATH = '/capyclaw/session-tabs/agent-pending'
    var AGENT_POLL_BACKOFF_MS = 30000
    /* 规则④ 宿主新会话探测的宿主→客户端固定端点（与 agent-pending 同构，host.mjs 注册）。
       契约相同：GET 返回 { ids }（取走即清空）。未安装/未启用时 404 ⇒ 冷却退避。 */
    var HOST_PENDING_PATH = '/capyclaw/session-tabs/host-pending'
    var HOST_POLL_BACKOFF_MS = 30000

    function loadPersisted() {
      /* 规则：标签只能人为关闭，重启/升级不得关闭 ⇒ 跨版本保留既有 ids。
         v4＝规则先行结构；v3＝旧结构（ids 同为受管标签序）⇒ 原样迁移保留，绝不因
         升级/刷新丢标签。仅 v1/v2 等更早异形结构或坏数据丢弃。升级后心跳不再自动纳入，
         标签只经四种合法来源增长；既有标签里不想要的由用户手动关（关后不再自动冒回）。 */
      try {
        var p = JSON.parse(localStorage.getItem(KEY) || 'null') || {}
        if ((p.v !== SCHEMA && p.v !== 3) || !Array.isArray(p.ids)) return []
        var seen = {}
        return p.ids.filter(function (x) {
          if (typeof x !== 'string' || seen[x]) return false
          seen[x] = true
          return true
        })
      } catch (err) { return [] }
    }

    /* 用户手势信号（标准浏览器 API）：transient activation 在点击/按键后约 5s 内为真。
       用于区分「人为点开主视图」与「程序化恢复/后台切换」。feature-detect：缺席 ⇒ false，
       此时不自动纳入（标签只能经显式 manage），绝不因缺信号而误加。 */
    function gestureActive() {
      try {
        var ua = typeof navigator !== 'undefined' && navigator.userActivation
        return !!(ua && ua.isActive)
      } catch (err) { return false }
    }

    function createKeeper(ctx) {
      var persisted = loadPersisted()
      /* 上次落盘内容：saveIds 序列化相同则跳过写盘（manage 已存在 id、重复心跳
         等场景不再反复写同一份 localStorage）。初始读一次现值作基准。 */
      var lastSaved = null
      try { lastSaved = localStorage.getItem(KEY) } catch (err) { /* 忽略 */ }
      var listeners = []
      var refs = {}          // id -> ClientSessionReference（保活引用）
      var liveAt = {}        // id -> 实时事件流最后活动时间（含流式思考/正文块）
      var feeds = {}         // id -> {source,un}：eventSource 订阅（绑定换代自动重订）
      var pruned = false
      var lastSig = null
      var prevActiveId = null // 上一拍主视图会话：用于识别「主视图切到新会话」
      var disposed = false   // 卸载后冻结一切副作用：缓存的 service 引用不得再写盘/retain/订阅
      var state = {
        phase: 'pending',
        ids: persisted,
        activeId: null,
        sessions: {},        // id -> {title,running,updatedAt,status,lastBeat,awaiting}
        beatAt: 0
      }

      function saveIds() {
        if (disposed) return
        try {
          var payload = JSON.stringify({ v: SCHEMA, ids: state.ids })
          /* 内容与上次落盘一致 ⇒ 跳过写盘（manage 已存在 id、重复心跳不再反复写同一份）。 */
          if (payload === lastSaved) return
          lastSaved = payload
          localStorage.setItem(KEY, payload)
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

      /* 内部纳入（已过规则闸）：加入 ids + 落盘 + 保活。只由 manage（校验 source 后）
         与心跳的人为手势分支调用；不对外暴露，杜绝绕过白名单的添加。 */
      function enroll(id) {
        if (state.ids.indexOf(id) < 0) state.ids.push(id)
        saveIds()
        retain(id)
      }

      /* ---- 心跳：唯一判活入口（不再自动纳入任何会话） ---- */
      function beat() {
        if (disposed) return
        var snap = readList()
        if (!snap) return
        var now = Date.now()
        var pend = readPending()
        state.phase = snap.phase === 'pending' ? 'pending' : 'ready'
        state.beatAt = now
        // 首个 ready 快照：清理跨刷新已消失的持久化 id
        if (!pruned && state.phase === 'ready') {
          pruned = true
          var alive = state.ids.filter(function (id) { return !!snap.byId[id] })
          if (alive.length !== state.ids.length) { state.ids = alive; saveIds() }
          // 跨刷新还原的受管集合本来就该保活：补上引用
          state.ids.forEach(retain)
        }
        // 当前主视图会话
        var prevActive = prevActiveId
        state.activeId = null
        ;(snap.ids || []).some(function (id) {
          var row = snap.byId[id]
          if (row && row.retainedBy && row.retainedBy.mainView > 0) { state.activeId = id; return true }
          return false
        })
        prevActiveId = state.activeId
        /* 规则①人为点开：主视图在「用户手势」中切到一个尚不是标签的新会话 ⇒ user-open。
           只认「变更 + 手势」：启动恢复（无手势）不纳入；running 后台会话不改主视图，
           永远走不到这里。先更新 prevActiveId 再纳入，避免 manage→beat 重入重复触发。 */
        if (state.activeId && state.activeId !== prevActive && gestureActive()
            && state.ids.indexOf(state.activeId) < 0) {
          enroll(state.activeId)
        }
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

      /* ---- 唯一接口的五个成员 ---- */
      /* 规则闸：source 必须∈白名单。这是顶栏标签的唯一合法添加入口——
         缺失/非法来源（任何想悄悄加标签的旧路径）在此被拒绝并告警。 */
      function manage(id, source) {
        if (disposed) return false
        if (typeof id !== 'string' || !id) return false
        if (!ALLOWED_SOURCES[source]) {
          console.warn('[session-keeper] manage 拒绝：来源非法或缺失（规则：仅 user-open / user-create / agent / host 可加标签）', id, source)
          return false
        }
        enroll(id)
        beat()
        return true
      }
      function unmanage(id) {
        if (disposed) return
        var i = state.ids.indexOf(id)
        if (i >= 0) { state.ids.splice(i, 1); saveIds() }
        forgetFeed(id)
        release(id)
        /* 会话独立性（2026-11-23）：人为关闭时，若会话仍是空白（没有任何轮次/历史），
           顺手归档它。宿主「新建会话」会复用同工作区第一个未归档空白作占位符——
           关掉的空白若不归档，下次「新建」会捡回同一会话实体，连同它身上的模式锁/
           草稿等旧状态（新会话不独立的根因）。归档后宿主复用闸（要求未归档）拒绝它，
           下次新建必是真·新会话。空白无历史，归档不丢任何东西；有历史的会话绝不归档
           （留存规则）。运行中不归档（running 必有轮次，blank 判定已排除，双保险）。
           只在此处（用户显式关闭）归档；dispose/重启/prune 一律不归档。 */
        try {
          var snap = readList()
          var row = snap && snap.byId ? snap.byId[id] : null
          if (row && row.blank && !row.running && ctx.uiWorkspace && typeof ctx.uiWorkspace.archiveSession === 'function') {
            var pr = ctx.uiWorkspace.archiveSession(id)
            if (pr && typeof pr.catch === 'function') pr.catch(function () { /* 归档失败不阻断关闭 */ })
          }
        } catch (err) { /* 归档是尽力而为，失败不影响关标签 */ }
        beat()
      }
      /* v0.8 标签排序：用户拖拽/Alt+方向键的唯一落点。只重排 ids（序真源）+
         落盘 + publish；不 retain/release、不 beat（顺序不影响判活）。 */
      function move(id, toIndex) {
        if (disposed) return false
        var i = state.ids.indexOf(id)
        if (i < 0) return false
        var to = Math.max(0, Math.min(state.ids.length - 1, Math.round(toIndex)))
        if (to === i) return false
        state.ids.splice(i, 1)
        state.ids.splice(to, 0, id)
        saveIds()
        publish()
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

      /* ---- 规则③ AI 派发标签：宿主→客户端固定端点轮询 ----
         capyclaw 宿主在 AI 派发创建会话后把 sessionId 记入队列；这里随周期心跳取走
         并以 agent 来源纳入。防重入 + 失败冷却（未安装 capyclaw 时不空转刷屏）。
         与 beat 分离：manage→beat 不会再触发本轮询，无递归。 */
      var agentPollBusy = false
      var agentPollRetryAt = 0
      function pollAgentTabs() {
        if (disposed || agentPollBusy) return
        if (typeof fetch !== 'function' || typeof location === 'undefined' || !location) return
        if (Date.now() < agentPollRetryAt) return
        agentPollBusy = true
        fetch(location.origin + AGENT_PENDING_PATH, { headers: { 'Accept': 'application/json' } })
          .then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status)
            return res.json()
          })
          .then(function (data) {
            agentPollRetryAt = 0
            var ids = (data && Array.isArray(data.ids)) ? data.ids : []
            ids.forEach(function (id) { if (typeof id === 'string' && id) manage(id, 'agent') })
          })
          .catch(function () { agentPollRetryAt = Date.now() + AGENT_POLL_BACKOFF_MS })
          .then(function () { agentPollBusy = false })
      }

      /* ---- 规则④ 宿主新会话探测：宿主→客户端固定端点轮询 ----
         capyclaw 宿主侧 session-watch 差分宿主会话列表，把启动后新出现的非子代理会话
         （远程 LiveShare fork、定时任务等不走 createSession 的路径）记入队列；这里随周期
         心跳取走并以 host 来源纳入（enroll 会 retain ⇒ materialize 进目录，会话记录可见）。
         防重入 + 失败冷却，与 agent 轮询同构、相互独立。manage→beat 不触发本轮询，无递归。 */
      var hostPollBusy = false
      var hostPollRetryAt = 0
      function pollHostTabs() {
        if (disposed || hostPollBusy) return
        if (typeof fetch !== 'function' || typeof location === 'undefined' || !location) return
        if (Date.now() < hostPollRetryAt) return
        hostPollBusy = true
        fetch(location.origin + HOST_PENDING_PATH, { headers: { 'Accept': 'application/json' } })
          .then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status)
            return res.json()
          })
          .then(function (data) {
            hostPollRetryAt = 0
            var ids = (data && Array.isArray(data.ids)) ? data.ids : []
            ids.forEach(function (id) { if (typeof id === 'string' && id) manage(id, 'host') })
          })
          .catch(function () { hostPollRetryAt = Date.now() + HOST_POLL_BACKOFF_MS })
          .then(function () { hostPollBusy = false })
      }

      /* ---- 会话独立性闸①：新建必真新建（包装宿主 startSession） ----
         宿主 startSession 返回 void（内部 connectBlank 复用工作区首个未归档空白），
         拿不到返回 id ⇒ 用「调用前目录 ids 快照 + 落定主视图会话是否旧 id」判复用。
         cordis 逃生口：服务是 traceable Proxy，Symbol.for('cordis.original') 取裸实例，
         在裸实例上落 own property（读侧 proxy 每次调用现查 ⇒ 全局生效）；闭包用 raw
         不用 this（防 shadow ctx 重绑）。卸载 delete own property 还原原型方法。
         包装失败/服务缺席 ⇒ 静默降级为宿主原行为（fail-open，不阻断新建）。 */
      var startGateRaw = null
      var startGateInstalled = false
      function installStartGate() {
        try {
          var ws = ctx.uiWorkspace
          if (!ws) return
          var raw = ws
          try {
            var orig = ws[Symbol.for('cordis.original')]
            if (orig) raw = orig
          } catch (err) { /* 非 cordis 环境：直接用服务面对象 */ }
          if (!raw || typeof raw.startSession !== 'function' || raw.__capyclawStartGate) return
          var hostStart = raw.startSession
          var hostOpen = typeof raw.openSession === 'function' ? raw.openSession : null
          function mainViewId() {
            var snap = readList()
            if (!snap || !snap.byId) return null
            var ids = snap.ids || Object.keys(snap.byId)
            for (var i = 0; i < ids.length; i++) {
              var row = snap.byId[ids[i]]
              if (row && row.retainedBy && row.retainedBy.mainView > 0) return ids[i]
            }
            return null
          }
          function gatedStart(workspaceId, options) {
            var snapBefore = readList()
            var idsBefore = (snapBefore && Array.isArray(snapBefore.ids)) ? snapBefore.ids.slice() : []
            var priorMain = mainViewId()
            var hasPrompt = !!(options && options.prompt !== undefined)
            var ret = hostStart.apply(raw, arguments)
            /* 带 prompt 的 draft 流（my-works/guizang 等）不纠正：prompt 已落在宿主
               选定的会话上，事后铸新会丢 prompt。普通新建（Ctrl+N/侧栏/鲸鱼）才纠正。 */
            if (hasPrompt || disposed) return ret
            var tries = 0
            function mint(landed) {
              var snapNow = readList()
              var row = snapNow && snapNow.byId ? snapNow.byId[landed] : null
              var req = (row && row.cwd) ? { cwd: row.cwd }
                : (workspaceId !== undefined ? { workspaceId: workspaceId } : {})
              var pr = null
              try { pr = ctx.sessions.create(req) } catch (err) { /* 回落原结果 */ }
              if (pr && typeof pr.then === 'function') {
                pr.then(function (fresh) {
                  if (disposed || !fresh || fresh === landed) return
                  if (hostOpen) { try { hostOpen.call(raw, fresh) } catch (err) { /* 忽略 */ } }
                }).catch(function () { /* 铸新失败：保留宿主结果，按钮不卡死 */ })
              }
            }
            function settle() {
              if (disposed) return
              tries++
              var landed = mainViewId()
              if (landed && landed !== priorMain) {
                /* 主视图已落定。landed 在调用前就存在 ⇒ 宿主把旧会话当「新」交出 ⇒ 铸新。 */
                if (idsBefore.indexOf(landed) >= 0) mint(landed)
                return
              }
              if (tries >= 20) {
                /* 超时（~2s）主视图没变：若目录也没有任何新 id 出现，且当前主视图
                   仍是调用前那个空白 ⇒ 宿主把「当前空白」自己复用交回（Ctrl+N 时人
                   就站在带锁空白上）⇒ 同样铸新。目录长过新 id ⇒ 宿主其实建了别的，
                   不纠正（fail-open）。等满 2s 才判，避免与宿主异步新建竞态双铸。 */
                if (landed && landed === priorMain && idsBefore.indexOf(landed) >= 0) {
                  var snapNow = readList()
                  var nowIds = (snapNow && Array.isArray(snapNow.ids)) ? snapNow.ids : []
                  var grew = false
                  for (var i = 0; i < nowIds.length; i++) {
                    if (idsBefore.indexOf(nowIds[i]) < 0) { grew = true; break }
                  }
                  var row = snapNow && snapNow.byId ? snapNow.byId[landed] : null
                  if (!grew && row && row.blank) mint(landed)
                }
                return
              }
              /* 未落定：短轮询等宿主 connectBlank 完成。 */
              setTimeout(settle, 100)
            }
            setTimeout(settle, 0)
            return ret
          }
          gatedStart.__capyclawStartGate = true
          raw.startSession = gatedStart
          raw.__capyclawStartGate = true
          startGateRaw = raw
          startGateInstalled = true
        } catch (err) { /* fail-open：包装失败不影响宿主新建 */ }
      }
      function uninstallStartGate() {
        if (!startGateInstalled || !startGateRaw) return
        try {
          delete startGateRaw.startSession      // 还原原型方法
          delete startGateRaw.__capyclawStartGate
        } catch (err) { /* 忽略 */ }
        startGateRaw = null
        startGateInstalled = false
      }

      // 装配：暴露唯一接口 + 心跳定时器 + 列表变更即时补一拍
      var provideFn = typeof ctx.provide === 'function'
        ? ctx.provide.bind(ctx)
        : (ctx.reflect && ctx.reflect.provide ? ctx.reflect.provide.bind(ctx.reflect) : null)
      var unprovide = provideFn ? provideFn('sessionKeeper', service) : null
      /* 周期心跳只在页面可见时跑：整页隐藏（切走应用/最小化）后暂停 5s 轮询，
         保活引用与事件驱动补一拍不受影响；回到可见立即补一拍刷新判活。
         用 null 作「无定时器」哨兵（setInterval 返回的 id 不会是 null）。 */
      var timer = null
      function tick() { beat(); pollAgentTabs(); pollHostTabs() }
      function startTimer() {
        if (timer === null && !disposed) timer = setInterval(tick, BEAT_MS)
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
      if (canVis) visDoc.addEventListener('visibilitychange', onVisibility)
      if (!visDoc || !visDoc.hidden) startTimer()
      var list = ctx.sessions && ctx.sessions.list
      var unList = (list && typeof list.subscribe === 'function') ? list.subscribe(beat) : null
      var statusStore = ctx.uiSession && ctx.uiSession.sessionStatus
      var unStatus = (statusStore && typeof statusStore.subscribe === 'function') ? statusStore.subscribe(beat) : null
      installStartGate()
      beat()

      function dispose() {
        if (disposed) return   // 幂等：二次卸载不重复 unprovide/退订
        disposed = true
        stopTimer()
        uninstallStartGate()
        if (canVis) visDoc.removeEventListener('visibilitychange', onVisibility)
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
      inject: ['sessions', 'uiSession', 'uiWorkspace'],
      apply: function (ctx) {
        var keeper = createKeeper(ctx)
        return keeper.dispose
      }
    }
    return api
  }
})