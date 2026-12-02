/**
 * 嵌入握手协议（docs/suite-interop-standard.md §C.7 双模呈现）。
 *
 * 双模能力：套件既能独立运行（完整 app），也能作为浏览器壳内的子窗口被高层 AI 编排。
 * 关键拆分：控制面不分模式——高层 AI 始终走同一套能力描述符/工具（ppt_export_pptx 同一接口）；
 * 模式只是呈现层状态。本模块只定义呈现层的握手与事件转发，不承载控制指令。
 *
 * 子窗口是同源本地地址（workbench 挂 /capyclaw/<ns>），iframe 自有套件不受 X-Frame-Options 限制
 * （那只挡外站）。握手：父窗开子窗传 mode=embedded + sessionId/workId；子窗隐藏 standalone chrome、
 * 报 ready、经 bridge 把产物/确认闸事件转发父窗。
 */

export const EMBED_PROTOCOL_VERSION = 1
export const EMBED_MESSAGE_TYPES = Object.freeze({
  init: 'capyclaw:embed:init',
  ready: 'capyclaw:embed:ready',
  event: 'capyclaw:embed:event',
})
export const EMBED_EVENT_KINDS = Object.freeze(['progress', 'artifact', 'confirm', 'login', 'result', 'error'])

/** 只信本地同源（127.0.0.1 / localhost），拒绝任意外部 origin 注入握手。 */
export function isLocalOrigin(origin) {
  return typeof origin === 'string' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)
}

/** 父 → 子：打开子窗口时下发嵌入上下文。 */
export function makeInitMessage({ sessionId, workId = null, parentOrigin, embedPath = null } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('makeInitMessage: sessionId 必填')
  if (!isLocalOrigin(parentOrigin)) throw new Error('makeInitMessage: parentOrigin 必须是本地同源（127.0.0.1/localhost）')
  return Object.freeze({
    type: EMBED_MESSAGE_TYPES.init, protocolVersion: EMBED_PROTOCOL_VERSION,
    mode: 'embedded', sessionId, workId, parentOrigin, embedPath,
  })
}

/** 子 → 父：子窗就绪（已隐藏 standalone chrome，可被编排）。 */
export function makeReadyMessage({ suite, embedPath, workId = null } = {}) {
  if (typeof suite !== 'string' || !suite) throw new Error('makeReadyMessage: suite 必填')
  if (typeof embedPath !== 'string' || !embedPath.startsWith('/')) throw new Error('makeReadyMessage: embedPath 必须以 / 开头')
  return Object.freeze({
    type: EMBED_MESSAGE_TYPES.ready, protocolVersion: EMBED_PROTOCOL_VERSION,
    suite, embedPath, workId,
  })
}

/** 子 → 父：把统一事件（产物/确认闸/登录/进度）转发给父窗会话视图。 */
export function makeEventMessage({ event } = {}) {
  if (!event || !EMBED_EVENT_KINDS.includes(event.kind)) {
    throw new Error(`makeEventMessage: event.kind 必须是 ${EMBED_EVENT_KINDS.join('|')}`)
  }
  return Object.freeze({ type: EMBED_MESSAGE_TYPES.event, protocolVersion: EMBED_PROTOCOL_VERSION, event: Object.freeze({ ...event }) })
}

/**
 * 校验一条握手消息。direction: 'to-child'（只收 init）| 'to-parent'（只收 ready/event）。
 * 返回 {ok, errors}；调用方还须自行核对 event.origin === 可信本地 origin（isLocalOrigin）。
 */
export function validateEmbedMessage(msg, { direction } = {}) {
  const errors = []
  if (!msg || typeof msg !== 'object') return { ok: false, errors: ['消息不是对象'] }
  if (msg.protocolVersion !== EMBED_PROTOCOL_VERSION) errors.push(`protocolVersion 必须是 ${EMBED_PROTOCOL_VERSION}`)
  const allowed = direction === 'to-child'
    ? [EMBED_MESSAGE_TYPES.init]
    : direction === 'to-parent'
      ? [EMBED_MESSAGE_TYPES.ready, EMBED_MESSAGE_TYPES.event]
      : null
  if (!allowed) errors.push(`direction 必须是 to-child|to-parent，收到: ${direction}`)
  else if (!allowed.includes(msg.type)) errors.push(`${direction} 方向不接受消息类型 ${msg.type}`)
  if (msg.type === EMBED_MESSAGE_TYPES.init) {
    if (!msg.sessionId) errors.push('init 缺 sessionId')
    if (!isLocalOrigin(msg.parentOrigin)) errors.push('init.parentOrigin 非本地同源')
  }
  if (msg.type === EMBED_MESSAGE_TYPES.ready) {
    if (!msg.suite) errors.push('ready 缺 suite')
    if (typeof msg.embedPath !== 'string' || !msg.embedPath.startsWith('/')) errors.push('ready.embedPath 必须以 / 开头')
  }
  if (msg.type === EMBED_MESSAGE_TYPES.event) {
    if (!msg.event || !EMBED_EVENT_KINDS.includes(msg.event.kind)) errors.push('event.kind 非法')
  }
  return { ok: errors.length === 0, errors }
}
