/**
 * 表面可见性订阅器（表面生命周期标准 §2/§5）——邮件工作台渲染面。
 *
 * 本 UI 无构建、原样拷贝部署（workbench.mjs 的 app.static(uiDir)），不能 import 共享包，
 * 故内联一个最小 visibility 订阅器（纯订阅、无桥）。协议常量真源：
 * layers/l0-foundation/capyclaw-foundation/abi/visibility.mjs —— 改那边必须同步这里
 * （test/ui-visibility.test.mjs 有静态 parity 守护）。
 *
 * 为什么必须由宿主告知：iframe 内 document.hidden 只反映顶层 tab，被宿主藏起来
 * （切到别的页面/别的会话）不会触发 visibilitychange，只有 postMessage 能说明真相。
 *
 * 边界（标准 P1）：这里只停「渲染面」——在途请求与 HTML 正文 iframe；服务端
 * mail_* 工具与 Himalaya 子进程不受 UI 可见性影响，AI 的无头观察/读写照常
 * （headlessObservation 的事实依据）。
 */
(function () {
  'use strict'

  const VISIBILITY_MESSAGE = 'capyclaw:workbench:visibility'
  const VISIBILITY_ACK_MESSAGE = 'capyclaw:workbench:visibility-ack'
  const VISIBILITY_STATES = ['foreground', 'background', 'hidden', 'detached']

  /**
   * 挂上订阅器。hooks 四钩子与清单声明一一对应：
   *   onVisibility(state)  每次收到合法状态都调用（观测/埋点用）
   *   suspendRender()      hidden/detached：停渲染面
   *   resumeRender()       foreground/background：恢复渲染面（background 只是失焦，仍可见）
   *   rehydrate()          foreground：重建渲染面内容（隐藏期间数据可能已过期）
   *
   * @param {{ onVisibility?:Function, suspendRender?:Function, resumeRender?:Function, rehydrate?:Function }} [hooks]
   */
  function attach(hooks) {
    const h = hooks || {}
    let suspended = false
    let disposed = false

    const call = (fn, ...args) => {
      if (typeof fn !== 'function') return
      try { fn(...args) } catch { /* 钩子自身出错不得中断可见性处理 */ }
    }

    /* 幂等：同态重复消息不重复停/起（宿主每次状态变化只发一次，但 ack 超时可能重发）。 */
    function setVisibility(state) {
      const nextSuspend = state === 'hidden' || state === 'detached'
      if (nextSuspend !== suspended) {
        suspended = nextSuspend
        if (nextSuspend) call(h.suspendRender)
        else call(h.resumeRender)
      }
      /* 顺序：先恢复渲染面，再补数据——rehydrate 里会重新画正文。 */
      if (state === 'foreground') call(h.rehydrate)
      call(h.onVisibility, state)
    }

    function onVisibilityMessage(event) {
      /* 只认同源宿主（portal/浮标与本页同 origin）；跨源消息一律丢弃。
         状态按 abi 白名单校验，非法状态丢弃不回 ack（宿主发送前已归一化）。 */
      if (!event || event.origin !== location.origin) return
      const data = event.data
      if (!data || data.type !== VISIBILITY_MESSAGE) return
      if (VISIBILITY_STATES.indexOf(data.state) === -1) return
      setVisibility(data.state)
      try {
        if (event.source) event.source.postMessage({ type: VISIBILITY_ACK_MESSAGE, state: data.state, sid: data.sid }, event.origin)
      } catch { /* 窗已拆卸：忽略 */ }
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
      dispose() {
        if (disposed) return
        disposed = true
        window.removeEventListener('message', onVisibilityMessage)
        window.removeEventListener('pagehide', onPageHide)
      },
    }
  }

  window.CapyclawVisibility = {
    MESSAGE: VISIBILITY_MESSAGE,
    ACK_MESSAGE: VISIBILITY_ACK_MESSAGE,
    STATES: VISIBILITY_STATES,
    attach,
  }
})()