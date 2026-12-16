/**
 * 表面可见性订阅器（浏览器侧，无构建、无依赖）。协议常量真源：
 * layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs —— 改那边必须同步这里
 * （test/visibility-client.test.mjs 钉死两边一致）。
 *
 * 内核经 os.workbench 的呈现面助手在每个工作台挂载点提供本文件：
 *   GET <mountPath>/visibility.js   （lib/workbench/surface.mjs，与 /embed.js 同一机制）
 * 套件 UI 这样接入，不必各自内联一份协议代码：
 *   <script src="visibility.js"></script>
 *   window.CapyclawVisibility && window.CapyclawVisibility.attach({ ...四个钩子 })
 * 独立进程模式（没有内核呈现面）时该脚本不存在、全局对象为 undefined，调用方自行判空。
 * 表面若自带同名文件，以其静态目录为准（静态路由先注册先命中）。
 *
 * 为什么必须由宿主告知：iframe 内 document.hidden 只反映顶层标签页；被宿主藏起来
 * （切到别的工作台 / 别的会话）不会触发 visibilitychange，只有 postMessage 能说明真相。
 *
 * 四个钩子与套件清单 surfaceLifecycle 声明一一对应：
 *   onVisibility(state)  每次收到合法状态都调用（观测/埋点用）
 *   suspendRender()      hidden / detached：停渲染面
 *   resumeRender()       foreground / background：恢复渲染面（background 只是失焦，仍然可见）
 *   rehydrate()          只在从 hidden/detached 回到 foreground 时调用：重建渲染面内容
 *                        （隐藏期间数据可能已过期）；初次 foreground 是宿主的状态同步
 *                        （页面刚装载，还没挂起过），不触发 rehydrate。
 *
 * 边界（表面生命周期标准 P1 / P7）：只有渲染面响应可见性；服务端工具与数据面永远在线，
 * AI 的无头观察/读写不受 UI 可见性影响（清单 headlessObservation 的事实依据）。
 *
 * 就地换会话（2026-12-16 起由内核统一应答）：宿主切会话时给同一扇 iframe 发
 *   { type: 'capyclaw:workbench:session', sid }
 * 本脚本登记即自动处理——更新 window.__CAPYCLAW_SESSION_ID__、把地址里的会话段
 * /s/<old>/ 改写成 /s/<sid>/（history.replaceState，让 document.baseURI 跟着变，
 * 相对 API 请求自动指向新会话）、在 window 上派发 'capyclaw:session' CustomEvent
 * （detail = { sid, changed }）、通知 attach 的 onSession 钩子，
 * 并回 { type: 'capyclaw:workbench:session-ack', sid }。于是任何按标准加载本脚本的表面
 * 都具备「就地换会话」能力，宿主不必再因等不到回执而整页硬重载（那是切会话闪一下的来源）。
 * 表面自己监听同一消息并自行应答也兼容（宿主只认第一份回执）。
 */
(function () {
  'use strict'

  var SURFACE_LIFECYCLE_VERSION = '1.0.0'
  var VISIBILITY_MESSAGE = 'capyclaw:workbench:visibility'
  var VISIBILITY_ACK_MESSAGE = 'capyclaw:workbench:visibility-ack'
  var VISIBILITY_STATES = ['foreground', 'background', 'hidden', 'detached']
  var SESSION_MESSAGE = 'capyclaw:workbench:session'
  var SESSION_ACK_MESSAGE = 'capyclaw:workbench:session-ack'
  var SESSION_EVENT = 'capyclaw:session'

  /* ── 就地换会话：脚本一加载就生效，不依赖表面是否已 attach ─────────────── */
  var currentSession = ''
  var sessionHooks = []
  /* sid 形状与宿主 surfaceWindowUrl 的会话段一致：字母数字开头，字母数字 . _ ~ -。 */
  var SID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/

  /* 把地址里的 /s/<old>/ 会话段改成 /s/<sid>/（只改已有会话段；没有段的挂载点不动）。
   * 页面地址与 API_ROOT 都从这个路径派生，改完 document.baseURI、相对 fetch 自然跟到新会话。 */
  function rewriteSessionPath(sid) {
    try {
      var loc = window.location
      if (!loc || typeof loc.pathname !== 'string' || !loc.pathname) return
      var next = loc.pathname.replace(/\/s\/[^/]+(?=\/|$)/, '/s/' + encodeURIComponent(sid))
      if (next === loc.pathname) return
      var hist = window.history
      if (hist && typeof hist.replaceState === 'function') {
        hist.replaceState(hist.state, '', next + (loc.search || '') + (loc.hash || ''))
      }
    } catch (error) { /* 历史不可写：忽略，表面仍可经 onSession 拿 sid */ }
  }

  function notifySession(sid, changed) {
    for (var i = 0; i < sessionHooks.length; i++) {
      var fn = sessionHooks[i]
      if (typeof fn !== 'function') continue
      try { fn(sid, changed) } catch (error) { if (window.console && window.console.error) window.console.error('[CapyclawVisibility] onSession 钩子抛错（已忽略）', error) }
    }
  }

  function onSessionMessage(event) {
    /* 只认同源宿主；sid 必须是非空字符串，否则丢弃不回执。 */
    if (!event || event.origin !== window.location.origin) return
    var data = event.data
    if (!data || data.type !== SESSION_MESSAGE) return
    var sid = typeof data.sid === 'string' ? data.sid : ''
    if (!SID_PATTERN.test(sid)) return
    var changed = currentSession !== sid
    currentSession = sid
    try { window.__CAPYCLAW_SESSION_ID__ = sid } catch (error) { /* 忽略 */ }
    if (changed) {
      rewriteSessionPath(sid)
      var EventCtor = typeof CustomEvent === 'function' ? CustomEvent
        : (window && typeof window.CustomEvent === 'function' ? window.CustomEvent : null)
      if (EventCtor && typeof window.dispatchEvent === 'function') {
        try { window.dispatchEvent(new EventCtor(SESSION_EVENT, { detail: { sid: sid, changed: true } })) } catch (error) { /* 忽略 */ }
      }
      notifySession(sid, true)
    }
    try {
      if (event.source) event.source.postMessage({ type: SESSION_ACK_MESSAGE, sid: sid }, event.origin)
    } catch (error) { /* 窗已拆卸：忽略 */ }
  }

  window.addEventListener('message', onSessionMessage)
  /* 真实卸载（非 bfcache 冻结）：连同会话监听一起摘掉，页面不留任何订阅。 */
  function onSessionPageHide(event) {
    if (event && event.persisted) return
    window.removeEventListener('message', onSessionMessage)
    window.removeEventListener('pagehide', onSessionPageHide)
  }
  window.addEventListener('pagehide', onSessionPageHide)

  /**
   * 挂上订阅器。
   * @param {{ onVisibility?: Function, suspendRender?: Function, resumeRender?: Function, rehydrate?: Function, onSession?: Function }} [hooks]
    * @returns {{ handle: Function, suspended: boolean, disposed: boolean, dispose: Function }}
    */
  function attach(hooks) {
    var h = hooks || {}
    var suspended = false
    /* 是否真的挂起过、回前台需要补数据：只有从 hidden/detached 回来置 true。
       初次 foreground 同步（页面刚装载）为 false，不触发 rehydrate——否则首屏
       加载完成后又被前台通知触发一次二次取数/重绘。 */
    var needRehydrate = false
    var disposed = false
    if (typeof h.onSession === 'function') sessionHooks.push(h.onSession)

    function call(fn, arg) {
      if (typeof fn !== 'function') return
      try { fn(arg) } catch (error) { if (window.console && window.console.error) window.console.error('[CapyclawVisibility] 钩子抛错（已忽略）', error) }
    }

    /* 幂等：同态重复消息不重复停/起（宿主每次状态变化只发一次，但 ack 超时可能重发）。 */
    function setVisibility(state) {
      var nextSuspend = state === 'hidden' || state === 'detached'
      if (nextSuspend !== suspended) {
        suspended = nextSuspend
        if (nextSuspend) call(h.suspendRender)
        else call(h.resumeRender)
      }
      if (nextSuspend) needRehydrate = true
      /* 顺序：先恢复渲染面，再补数据——rehydrate 里会重新画内容。
         仅从挂起态回 foreground 才补数据；未挂起时重复 foreground 只是状态通知。 */
      if (state === 'foreground' && needRehydrate) {
        needRehydrate = false
        call(h.rehydrate)
      }
      call(h.onVisibility, state)
    }

    function onVisibilityMessage(event) {
      /* 只认同源宿主（portal / 浮标与本页同 origin）；跨源消息一律丢弃。
         状态按 abi 白名单校验，非法状态丢弃不回 ack（宿主发送前已归一化）。 */
      if (!event || event.origin !== window.location.origin) return
      var data = event.data
      if (!data || data.type !== VISIBILITY_MESSAGE) return
      if (VISIBILITY_STATES.indexOf(data.state) === -1) return
      setVisibility(data.state)
      try {
        if (event.source) event.source.postMessage({ type: VISIBILITY_ACK_MESSAGE, state: data.state, sid: data.sid }, event.origin)
      } catch (error) { /* 窗已拆卸：忽略 */ }
    }

    /* 真实卸载：摘订阅并停渲染面；bfcache 冻结（persisted）保持原样，
       定时器/请求被冻结而非销毁，恢复时自会续跑。 */
    function onPageHide(event) {
      if (event && event.persisted) return
      disposed = true
      suspended = true
      call(h.suspendRender)
      window.removeEventListener('message', onVisibilityMessage)
      window.removeEventListener('pagehide', onPageHide)
    }

    window.addEventListener('message', onVisibilityMessage)
    window.addEventListener('pagehide', onPageHide)

    return {
      /* 测试/调试入口：直接模拟一次宿主状态。 */
      handle: setVisibility,
      get suspended() { return suspended },
      get disposed() { return disposed },
      dispose: function () {
        if (disposed) return
        disposed = true
        window.removeEventListener('message', onVisibilityMessage)
        window.removeEventListener('pagehide', onPageHide)
        if (typeof h.onSession === 'function') sessionHooks = sessionHooks.filter(function (fn) { return fn !== h.onSession })
      },
    }
  }

  window.CapyclawVisibility = {
    VERSION: SURFACE_LIFECYCLE_VERSION,
    MESSAGE: VISIBILITY_MESSAGE,
    ACK_MESSAGE: VISIBILITY_ACK_MESSAGE,
    STATES: VISIBILITY_STATES,
    SESSION_MESSAGE: SESSION_MESSAGE,
    SESSION_ACK_MESSAGE: SESSION_ACK_MESSAGE,
    SESSION_EVENT: SESSION_EVENT,
    /* 当前会话（宿主最近一次告知的 sid；尚未告知为 ''）。 */
    get session() { return currentSession },
    attach: attach,
  }
})()
