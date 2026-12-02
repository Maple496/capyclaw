/**
 * 嵌入握手客户端（浏览器侧，无构建、无依赖）。镜像 src/embed.mjs 的协议常量。
 * 套件 UI 以 <script src="./embed.js"> 引入；被父窗以 mode=embedded 打开时隐藏 standalone chrome、
 * 报 ready，并经 CapyclawEmbed.sendEvent 把统一事件转发父窗。控制面不分模式（标准 §C.7）。
 */
(function () {
  var VERSION = 1
  var TYPES = { init: 'capyclaw:embed:init', ready: 'capyclaw:embed:ready', event: 'capyclaw:embed:event' }
  var KINDS = ['progress', 'artifact', 'confirm', 'login', 'result', 'error']
  function isLocalOrigin(o) { return typeof o === 'string' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(o) }
  var state = { mode: 'standalone', suite: '', sessionId: null, workId: null, parentOrigin: null, embedPath: location.pathname }
  function post(msg) { if (state.parentOrigin && window.parent !== window) window.parent.postMessage(msg, state.parentOrigin) }
  function sendEvent(event) {
    if (!event || KINDS.indexOf(event.kind) === -1) return false
    post({ type: TYPES.event, protocolVersion: VERSION, event: event })
    return true
  }
  function ready() { post({ type: TYPES.ready, protocolVersion: VERSION, suite: state.suite, embedPath: state.embedPath, workId: state.workId }) }
  window.addEventListener('message', function (ev) {
    var msg = ev.data
    if (!msg || msg.type !== TYPES.init || msg.protocolVersion !== VERSION) return
    if (!isLocalOrigin(ev.origin)) return           // 只信本地同源，拒外部注入
    if (!msg.sessionId) return
    state.mode = 'embedded'; state.sessionId = msg.sessionId; state.workId = msg.workId || null; state.parentOrigin = ev.origin
    document.body.classList.add('capyclaw-embedded')
    document.dispatchEvent(new CustomEvent('capyclaw:embed:mode', { detail: Object.assign({}, state) }))
    ready()
  })
  window.CapyclawEmbed = {
    get state() { return Object.assign({}, state) },
    setSuite: function (s) { state.suite = s },
    sendEvent: sendEvent,
    isEmbedded: function () { return state.mode === 'embedded' },
  }
})()
