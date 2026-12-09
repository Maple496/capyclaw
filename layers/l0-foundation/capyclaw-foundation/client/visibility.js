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
 *   rehydrate()          foreground：重建渲染面内容（隐藏期间数据可能已过期）
 *
 * 边界（表面生命周期标准 P1 / P7）：只有渲染面响应可见性；服务端工具与数据面永远在线，
 * AI 的无头观察/读写不受 UI 可见性影响（清单 headlessObservation 的事实依据）。
 */
(function () {
  'use strict'

  var SURFACE_LIFECYCLE_VERSION = '1.0.0'
  var VISIBILITY_MESSAGE = 'capyclaw:workbench:visibility'
  var VISIBILITY_ACK_MESSAGE = 'capyclaw:workbench:visibility-ack'
  var VISIBILITY_STATES = ['foreground', 'background', 'hidden', 'detached']

  /**
   * 挂上订阅器。
   * @param {{ onVisibility?: Function, suspendRender?: Function, resumeRender?: Function, rehydrate?: Function }} [hooks]
   * @returns {{ handle: Function, suspended: boolean, disposed: boolean, dispose: Function }}
   */
  function attach(hooks) {
    var h = hooks || {}
    var suspended = false
    var disposed = false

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
      /* 顺序：先恢复渲染面，再补数据——rehydrate 里会重新画内容。 */
      if (state === 'foreground') call(h.rehydrate)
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
      },
    }
  }

  window.CapyclawVisibility = {
    VERSION: SURFACE_LIFECYCLE_VERSION,
    MESSAGE: VISIBILITY_MESSAGE,
    ACK_MESSAGE: VISIBILITY_ACK_MESSAGE,
    STATES: VISIBILITY_STATES,
    attach: attach,
  }
})()
