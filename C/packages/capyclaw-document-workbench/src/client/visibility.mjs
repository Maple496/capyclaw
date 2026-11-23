/**
 * iframe 侧可见性订阅器（表面生命周期标准 §4 统一信号通道）。
 *
 * 宿主（portal-hud + window-kit）是表面可见性的唯一真源：iframe 被宿主
 * display:none 时，iframe 内部 document.hidden 并不改变（它只跟随顶层 tab），
 * 所以「被藏起来」只能由宿主经 postMessage 显式告知。本订阅器把宿主信号
 * 转成 onState 回调，交给编辑器适配器去挂起/恢复渲染面。
 *
 * 平面边界（标准 P2/P3）：本模块只服务渲染面。桥接/仲裁面（claimLoop /
 * pump / 心跳 / pushState）与权威/数据面永远在线、与可见性无关——订阅器
 * 不持有也不节流任何桥接定时器。
 *
 * 协议常量唯一真源在 @capyclaw/foundation/abi（visibility.mjs），这里只
 * import + re-export，绝不私设第二份。该 ABI 层是纯 JS（无 node:* 依赖），
 * 保持本文件 browser-safe，可随编辑器客户端一起打进前端 bundle。
 */
import {
  SURFACE_LIFECYCLE_VERSION,
  VISIBILITY_ACK_MESSAGE,
  VISIBILITY_DEFAULTS,
  VISIBILITY_MESSAGE,
  VISIBILITY_STATES,
  isVisibilityState,
  normalizeVisibilityState,
} from '@capyclaw/foundation/abi'

/* 顺带 re-export 协议常量，消费者不必再记一遍 foundation 的子路径。 */
export {
  SURFACE_LIFECYCLE_VERSION,
  VISIBILITY_ACK_MESSAGE,
  VISIBILITY_DEFAULTS,
  VISIBILITY_MESSAGE,
  VISIBILITY_STATES,
  isVisibilityState,
  normalizeVisibilityState,
}

/**
 * 创建可见性订阅器。
 * @param {object} [opts]
 * @param {(state: string, data?: object) => void} [opts.onState] 状态迁移回调（渲染面据此挂起/恢复）
 * @param {Window} [opts.win] 目标窗口，默认 globalThis.window（Node 下缺省则 start 为空操作）
 * @param {boolean} [opts.sendAck] 是否向宿主回执（默认 true；独立打开兜底路径永远无 ack）
 * @returns {{ start: () => void, stop: () => void, readonly state: string }}
 */
export function createVisibilitySubscriber({ onState = () => {}, win = globalThis.window, sendAck = true } = {}) {
  /* 初始前台：宁可多渲染，不可假挂起（与 normalizeVisibilityState 的兜底同向）。 */
  let state = 'foreground'
  let started = false
  /* 登记所有监听，stop() 统一摘除（对称装填/拆卸 P6，不泄漏）。 */
  const listeners = []

  /* 状态迁移：只在变化时更新内部 state 并回调，避免重复信号抖动渲染面。 */
  const transition = (next, data) => {
    if (next === state) return
    state = next
    onState(state, data)
  }

  /* 宿主 → iframe 的可见性信号：同源 + 协议类型双重校验后才认。 */
  const onMessage = (event) => {
    const origin = win && win.location && win.location.origin
    if (event.origin !== origin) return /* 跨源消息一律忽略 */
    const data = event.data
    if (!data || data.type !== VISIBILITY_MESSAGE) return /* 换会话等其他消息正交，不碰 */
    const next = normalizeVisibilityState(data.state) /* 非法/缺省 → foreground */
    transition(next, data)
    /* 回执无条件发（即使状态未变）：宿主靠 ack 确认页面响应了信号，
     * 超过 visibilityAckTimeoutMs 没回执会被判半挂起（标准 §4 兜底）。 */
    if (sendAck && event.source) {
      event.source.postMessage({ type: VISIBILITY_ACK_MESSAGE, state, sid: data.sid }, event.origin)
    }
  }

  /* 独立打开（非嵌入）兜底：没有宿主下发信号，退回 tab 级 visibilitychange。
   * 注意这只是「顶层 tab 可见性」，不是表面可见性——嵌入时绝不走这条路。 */
  const onDocVisibility = () => {
    const doc = win && win.document
    transition(doc && doc.hidden ? 'hidden' : 'foreground')
  }

  function start() {
    if (started || !win || typeof win.addEventListener !== 'function') return
    started = true
    win.addEventListener('message', onMessage)
    listeners.push([win, 'message', onMessage])
    /* win.parent === win ⇔ 顶层独立打开；嵌入（parent !== win）时宿主才是
     * 真源，忽略自身 visibilitychange 作为表面状态（标准 §4 禁止项）。 */
    if (win.parent === win) {
      const doc = win.document
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('visibilitychange', onDocVisibility)
        listeners.push([doc, 'visibilitychange', onDocVisibility])
      }
    }
  }

  function stop() {
    if (!started) return /* 幂等：重复 stop / 未 start 都安全 */
    started = false
    for (const [target, type, handler] of listeners) {
      try { target.removeEventListener(type, handler) } catch { /* ignore */ }
    }
    listeners.length = 0
  }

  return {
    start,
    stop,
    get state() { return state },
  }
}