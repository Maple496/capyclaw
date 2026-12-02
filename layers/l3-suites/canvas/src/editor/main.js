/**
 * Canvas 编辑器入口：装载内核 → 挂载 → 镜像恢复 → claim → 长轮询。
 * 内核（CanvasApp）来自同目录 canvas-full-app.js（<script> 先行加载）。
 *
 * 就地换会话（portal-hud 换会话提速）：收到父窗口 `capyclaw:workbench:session`
 * 消息后只重建 transport/session 并重载 doc，window.CanvasApp 保持挂载
 * （不重载 canvas-full-app bundle）。任何异常回 ack 后整页重载兜底，绝不卡死。
 * 语义照抄 ppt main.js 的 doSwitch/requestSwitch/message 监听。
 */
import { createEditorSession } from './session.js'
import { createTransport } from './transport.js'
import { createUi } from './ui.js'

/* 端点跟着页面自身位置走（embedded 在 /capyclaw/<ns>/，standalone 在 /），
 * 业务代码不写死端口，也不知道基建把它挂在哪。
 * 会话隔离（F1b）：页面被开在 /s/<sid>/ 下时 baseURI 自带会话段，apiBase 随之
 * 带上 /s/<sid>——镜像/认领/长轮询都只落在本会话那份 doc。 */
const SESSION_PATH = /\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/
const sessionFromPath = (pathname) => { const m = SESSION_PATH.exec(pathname || ''); return m ? m[1] : '' }

/* 挂载基路径：当前 pathname 剥掉 /s/<会话>/ 段，保留尾斜杠。
 * 换会话时用它重算 apiBase 与地址，不依赖旧 sid，也不写死端口/挂载点。 */
const MOUNT_BASE = (() => {
  const stripped = String(location.pathname).replace(/\/s\/[A-Za-z0-9][A-Za-z0-9._~-]{0,127}(?=\/|$)/, '')
  return stripped.endsWith('/') ? stripped : stripped + '/'
})()

/* 影子显示器模式：服务端无头 Chromium 以 ?shadow=1 加载编辑器。
 * 礼貌 claim（不抢占）、不写单例键，被真实窗口抢占时经租约 'lost' 自动让位。 */
const SHADOW = new URLSearchParams(location.search).get('shadow') === '1'
const $ = (sel) => document.querySelector(sel)

/* 有会话段：<mount>/s/<sid>/api/…；没有会话段（standalone）：保持 baseURI 相对。 */
function computeApiBase(sid) {
  if (sid) return MOUNT_BASE + 's/' + sid + '/api/desktop/works/canvas-bridge'
  return new URL('api/desktop/works/canvas-bridge', document.baseURI).pathname.replace(/\/$/, '')
}

/* 换会话后的地址：保持基路径与尾斜杠；丢掉旧的 ?session=（路径段已承载会话）。 */
function sessionUrl(sid) {
  const params = new URLSearchParams(location.search)
  params.delete('session')
  const query = params.toString()
  return MOUNT_BASE + 's/' + sid + '/' + (query ? '?' + query : '') + location.hash
}

/* ---- 可按 sid 重新初始化的会话状态（initSession 统一重算） ---- */
let currentSid = sessionFromPath(location.pathname)
let apiBase = computeApiBase(currentSid)
let transport = createTransport(apiBase)
let session = null
const ui = createUi()

/* 按 sid 重建 transport/session；不碰 window.CanvasApp（它只挂载一次）。 */
function initSession(sid) {
  currentSid = String(sid || '').trim()
  apiBase = computeApiBase(currentSid)
  transport = createTransport(apiBase)
  session = createEditorSession({
    api: transport.api,
    ui,
    clientId: 'cw_' + Date.now() + '_' + Math.floor(Math.random() * 1e6),
    sessionId: currentSid,
    apiBase,
    shadow: SHADOW,
  })
  return session
}

/* 工具调用（MCP）不带会话身份，服务端要靠「用户此刻在看哪个会话的窗口」决定
 * 写进哪一份 doc。加载时报一次，之后每次重新聚焦再报一次；两扇窗并存时，
 * 归到最后点的那扇。读的是可变 currentSid/apiBase，换会话后自动跟新。 */
function announceSession() {
  if (!currentSid) return
  fetch(apiBase + '/activate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: currentSid }),
    keepalive: true,
  }).catch(() => { /* 归属上报失败不影响编辑 */ })
}
window.addEventListener('focus', announceSession)
document.addEventListener('visibilitychange', () => { if (!document.hidden) announceSession() })
/* 表面可见性回到前台（session.js 的 onVisibility 广播）也补一次归属上报：
 * iframe 被宿主藏起再亮出不会触发 document.visibilitychange，这条事件线兜住它。 */
window.addEventListener('capyclaw:render-visibility', (e) => {
  if (e && e.detail && e.detail.state === 'foreground') announceSession()
})

initSession(currentSid)
announceSession()

function removeVeil() {
  const veil = $('[data-veil]')
  if (veil) { veil.style.opacity = '0'; setTimeout(() => veil.remove(), 260) }
}

const Studio = {
  async bootEditor() {
    const box = $('[data-editor]')
    try {
      if (typeof window.CanvasApp === 'undefined') throw new Error('canvas-full-app.js 未加载')
      /* 内核约定：window.onload 是引导函数（在注入的宿主 HTML 里查询
       * .editor 并 new 实例 → window.editor）。mount 内部会调用它，所以
       * 只需保证它是函数；切勿提前手动调用——宿主 HTML 由 mount 注入。 */
      if (typeof window.onload !== 'function') window.onload = function () {}
      await window.CanvasApp.mount(box, { width: 794, height: 1123, mode: 'edit', pageMode: 'paging' })
      /* 先镜像再 claim：owner 出现时页面已能处理指令队列 */
      await session.restore()
      if (SHADOW) {
        /* 影子：跳过阻塞式 ensureLinked/activate，直接进 claimLoop——
         * 从首刻 pump，租约空才礼貌 claim；真实窗口在线时自动让位。 */
        removeVeil()
        session.claimLoop()
      } else {
        await session.ensureLinked()
        await session.activate()
        removeVeil()
        session.claimLoop()
      }
    } catch (e) {
      const note = $('[data-editor-note]')
      if (note) note.innerHTML = '编辑器装载失败：' + esc(String((e && e.message) || e))
        + '<br><button data-act="retry" style="margin-top:8px">重试</button>'
    }
  },
}

function esc(s) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
}

/* ---- 就地换会话 ---- */
/* ensureLinked 是无限重试循环（不抛异常），桥不可达时会一直转；用超时把它变成
 * 可失败的 Promise，超时即走整页重载兜底，保证「绝不卡死」。 */
const SWITCH_TIMEOUT_MS = 15000
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('切换会话超时（' + ms + 'ms）')), ms)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

let switchChain = Promise.resolve()
async function doSwitch(sid, ack) {
  if (sid === currentSid) { ack(); return }
  const url = sessionUrl(sid)
  try {
    /* 确定性停机：await old.stop() 排水在飞 pump/shoot（stop 内 abort 在飞请求），
     * 确知旧 client 安静后再 restore 新会话。停妥再释放旧租约，让新会话能立刻 claim。 */
    const old = session
    if (old) {
      try { await old.stop() } catch { /* ignore */ }
      try { old.release() } catch { /* ignore */ }
    }
    initSession(sid)
    await withTimeout((async () => {
      /* 内核没加载成功（boot 失败）时换会话救不回来，抛错走整页重载兜底。 */
      if (typeof window.CanvasApp === 'undefined') throw new Error('canvas-full-app.js 未加载')
      if (typeof window.onload !== 'function') window.onload = function () {}
      /* 正常已挂载：isMounted 为真跳过 mount，不重载 bundle。
       * 仅当 boot 失败没挂载时才补 mount，保证换会话后编辑器可用。 */
      if (!window.CanvasApp.isMounted || !window.CanvasApp.isMounted()) {
        await window.CanvasApp.mount($('[data-editor]'), { width: 794, height: 1123, mode: 'edit', pageMode: 'paging' })
      }
      await session.restore()
      await session.ensureLinked()
      await session.activate()
    })(), SWITCH_TIMEOUT_MS)
    /* claimLoop 是无限循环，与 boot 一样 fire-and-forget，不能 await。 */
    session.claimLoop()
    history.replaceState(null, '', url)
    removeVeil()
    announceSession()
    ack()
  } catch (error) {
    /* 任何异常：先回 ack 再整页重载兜底，绝不卡死。 */
    ack()
    location.replace(url)
  }
}

function requestSwitch(sid, ack) {
  const target = String(sid || '').trim()
  if (!target) return Promise.resolve()
  /* 串行化：连续多条换会话消息按序处理，避免并发 stop/claim 竞态。 */
  switchChain = switchChain.then(() => doSwitch(target, ack || (() => {})))
  return switchChain
}

window.addEventListener('message', (ev) => {
  if (ev.origin !== location.origin) return
  const data = ev.data
  if (!data || data.type !== 'capyclaw:workbench:session') return
  const sid = String(data.sid || '').trim()
  if (!sid) return
  const source = ev.source
  const origin = ev.origin
  requestSwitch(sid, () => {
    try {
      if (source) source.postMessage({ type: 'capyclaw:workbench:session-ack', sid }, origin)
    } catch { /* 父窗口已关闭等场景忽略 */ }
  })
})

/* ---- 接线 ---- */
/* bfcache 恢复（event.persisted=true）时页面只是被冻结并未真正卸载，
   不能释放租约——否则前进/后退回到本页会丢失编辑权。仅真实卸载才 release。 */
window.addEventListener('pagehide', (event) => {
  if (event && event.persisted) return
  if (session) session.release()
})
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-act]')
  if (!t) return
  const act = t.dataset.act
  const app = window.CanvasApp
  if (act === 'retry') { location.reload(); return }
  if (!app || !app.isMounted || !app.isMounted()) { session.note('编辑器未就绪'); return }
  if (act === 'print') app.print()
  if (act === 'undo') app.undo()
  if (act === 'redo') app.redo()
  if (act === 'continuous' || act === 'paging') app.setPageMode(act)
})

Studio.bootEditor()
