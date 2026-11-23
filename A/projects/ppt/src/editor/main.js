/**
 * 独立编辑器入口：只做启动/UI 接线。
 * 运行时装载在 runtime.js，租约/轮询/镜像在 session.js。
 *
 * 就地换会话（portal-hud 换会话提速）：收到父窗口 `capyclaw:workbench:session`
 * 消息后只重建 transport/session 并重载 deck，window.PptApp 与 runtime 保持挂载
 * （不重载 4.6MB 的 ppt-full-app bundle）。任何异常回 ack 后整页重载兜底，绝不卡死。
 */
import { applyOp } from '../core/ops.js'
import { shrinkImage } from '../core/ops/browser.js'
import { createEditorSession } from './session.js'
import { createRuntime } from './runtime.js'
import { createTransport } from './transport.js'
import { createManuscriptPanel } from './manuscript-panel.js'
import { renderSheet } from './screenshot.js'
import { createUi } from './ui.js'

const $ = (sel) => document.querySelector(sel)

/* 窗口归属由浮标（portal-hud）决定：它开窗时把会话 id 放进**地址路径**
 * （`/capyclaw/ppt/s/<会话id>/`），这样刷新、复制链接、新标签页打开都不会丢；
 * 旧的 `?session=` 形式继续认，作为没有路径段时的兜底。 */
function sessionFromPath(pathname) {
  var match = String(pathname || '').match(/\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?:\/|$)/)
  return match ? match[1] : ''
}

/* 客户端 id 会被 bridge 的所有权校验卡长度（上限 64 字符），所以只能塞短号：
 * 会话 uuid 前 8 位足够区分「哪扇窗是谁开的」，完整会话 id 走 meta。 */
function shortToken(sid) {
  var text = String(sid || '')
  var match = text.match(/([0-9a-f]{8})-[0-9a-f]{4}/i)
  return match ? match[1].toLowerCase() : text.replace(/[^a-z0-9]/gi, '').slice(0, 8)
}

/* 挂载基路径：当前 pathname 剥掉 /s/<会话>/ 段，保留尾斜杠。
 * 换会话时用它重算 apiBase 与地址，不依赖旧 sid，也不写死端口/挂载点。 */
const MOUNT_BASE = (() => {
  const stripped = String(location.pathname).replace(/\/s\/[A-Za-z0-9][A-Za-z0-9._~-]{0,127}(?=\/|$)/, '')
  return stripped.endsWith('/') ? stripped : stripped + '/'
})()

/* 影子显示器：服务端无头页带 ?shadow=1 加载，礼貌持租约兜底渲染真像素；
 * 真实用户窗口 force 抢占时经 worker 'lost' 让位。用户全程无感。 */
const SHADOW = new URLSearchParams(location.search).get('shadow') === '1'

/* 端点跟着页面自身位置走（embedded 在 /capyclaw/<ns>/，standalone 在 /）。
 * 有会话段：<mount>/s/<sid>/api/…；没有会话段（standalone / ?session=）：保持 baseURI 相对。 */
function computeApiBase(sid) {
  if (sid) return MOUNT_BASE + 's/' + sid + '/api/desktop/works/ppt-bridge'
  return new URL('api/desktop/works/ppt-bridge', document.baseURI).pathname.replace(/\/$/, '')
}

/* 换会话后的地址：保持基路径与尾斜杠；丢掉旧的 ?session=（路径段已承载会话）。 */
function sessionUrl(sid) {
  const params = new URLSearchParams(location.search)
  params.delete('session')
  const query = params.toString()
  return MOUNT_BASE + 's/' + sid + '/' + (query ? '?' + query : '') + location.hash
}

/* bridge 的所有权声明对 id 有硬上限（sanitize 里 maxId = 64），超了整条 claim 会被
 * 判 400、编辑器永远停在「链接编辑器失败」。这里再兜一道截断，免得以后改前缀时又踩。 */
function makeClientId(sid) {
  return ('wb_' + (sid ? shortToken(sid) + '_' : '') +
    Date.now() + '_' + Math.floor(Math.random() * 1e6)).slice(0, 64)
}

/* ---- 可按 sid 重新初始化的会话状态（initSession 统一重算） ---- */
let currentSid = sessionFromPath(location.pathname) ||
  String(new URLSearchParams(location.search).get('session') || '').trim()
let apiBase = computeApiBase(currentSid)
let clientId = makeClientId(currentSid)
let transport = createTransport(apiBase)
let session = null
const OPS_CTX = { apiBase, media: { prepareImage: shrinkImage } }

const ui = createUi()
const runtime = createRuntime()

/* ---- UI 主题（黑白两态，v9 内核） ----
 * 内核提供 setUiTheme/getUiTheme + 'uitheme-change' 事件，自己监听父页 fw:theme、
 * 装载时向父页发 theme-query、认 ?uiTheme= URL 参数；右下角还有自带悬浮切换钮。
 * 宿主权威：初值由本页每次装载决定（?uiTheme= > 本地记忆 > light）；内核不持久化，
 * 持久化是宿主的事。宿主 chrome 配色跟 html[data-theme]（内核设置）走，不另存状态。 */
const THEME_KEY = 'capyclaw-ppt-ui-theme'
function resolveInitialTheme() {
  const fromUrl = new URLSearchParams(location.search).get('uiTheme')
  if (fromUrl === 'dark' || fromUrl === 'light') return fromUrl
  try {
    const saved = localStorage.getItem(THEME_KEY)
    if (saved === 'dark' || saved === 'light') return saved
  } catch { /* 沙箱里存储不可达时退回亮色 */ }
  return 'light'
}
let uiTheme = resolveInitialTheme()
/* 宿主 chrome 先行着色，不等内核挂载：暗色记忆下避免白闪。 */
document.documentElement.setAttribute('data-theme', uiTheme)
function syncTheme(mode) {
  if (mode !== 'dark' && mode !== 'light') return
  uiTheme = mode
  try { localStorage.setItem(THEME_KEY, mode) } catch { /* 忽略 */ }
  const btn = document.querySelector('[data-act="theme"]')
  if (btn) {
    btn.textContent = mode === 'dark' ? '亮色' : '暗色'
    btn.title = mode === 'dark' ? '切换为亮色主题' : '切换为暗色主题'
  }
}

/* 主题事件线：内核悬浮钮 / 父页 fw:theme / URL 参数都汇到 uitheme-change，
 * 宿主只同步按钮文案 + 持久化，不与内核抢状态。
 * 幂等注册：内核 on() 挂在模块级 EventTarget 上，监听器跨 mount 持久；boot 与
 * doSwitch 兜底 mount 都调用本函数，布尔闸防重复。boot 若在 ensureRuntime 处失败
 * （bundle 没加载成功）则此处从未执行，换会话兜底 mount 必须补注册，否则主题事件线断。 */
let themeListenerAttached = false
function attachThemeListener() {
  if (themeListenerAttached) return
  if (!window.PptApp || typeof window.PptApp.on !== 'function') return
  window.PptApp.on('uitheme-change', (d) => syncTheme(d && d.mode))
  themeListenerAttached = true
}

/* 工具调用（MCP）不带会话身份，服务端要靠「用户此刻在看哪个会话的窗口」决定
 * 写进哪一份 deck。加载时报一次，之后每次重新聚焦再报一次；两扇窗并存时，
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

/* 空态里的身份证：会话短号 + 服务端页数 + 真实地址。
 * 「换会话了但窗口没换过来」这类问题，用户一张截图就能对上号。 */
function setEmptyMeta(pages) {
  const box = document.querySelector('[data-empty-meta]')
  if (!box) return
  const who = currentSid ? '会话 ' + shortToken(currentSid) : '会话（地址里没有会话段）'
  box.textContent = who + ' · 服务端 ' + String(pages) + ' 页 · ' + location.pathname
}

function onDeckLoaded(deck) {
  const pages = Array.isArray(deck.slides) ? deck.slides.length : 0
  ui.emptyState(!pages)
  setEmptyMeta(pages)
}

/* 按 sid 重建 transport/session；不碰 window.PptApp / runtime（它们只挂载一次）。 */
function initSession(sid) {
  currentSid = String(sid || '').trim()
  apiBase = computeApiBase(currentSid)
  clientId = makeClientId(currentSid)
  transport = createTransport(apiBase)
  OPS_CTX.apiBase = apiBase
  session = createEditorSession({
    api: transport.api,
    applyOp,
    opsContext: OPS_CTX,
    ui,
    renderSheet,
    sessionId: currentSid,
    clientId,
    apiBase,
    shadow: SHADOW,
    /* 空稿子也要如实显示：否则编辑器会留着自带的示例页，用户在界面上看到 4 页、
     * 工具却报 0 页，两头都「对」但没人相信对方。 */
    onDeckLoaded,
  })
  return session
}

/* 稿件面板先挂：它不依赖编辑器装载成功，编辑器坏了也能改稿。只 mount 一次，
 * 换会话时用 setApiBase 改端点并重载，不重建 DOM。 */
const manuscriptPanel = createManuscriptPanel({ apiBase, note: (text) => ui.note(text) })
manuscriptPanel.mount()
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
      await runtime.ensureRuntime()
      /* 主题事件线（幂等）：boot 失败时这里也要挂上，见 attachThemeListener 注释。 */
      attachThemeListener()
      /* 先挂载/镜像，再 claim：owner 出现时页面已经能处理 ui 队列。
       * 反过来的顺序会让“新开页面 + 立刻 push import op”存在竞态：
       * restore() 把 lastUiSeq 记成已包含该 op，导致 op 永远不被执行。 */
      await window.PptApp.mount(box, { uiTheme })
      syncTheme(typeof window.PptApp.getUiTheme === 'function' ? window.PptApp.getUiTheme() : uiTheme)
      runtime.wrapAssetExport()
      await session.restore()
      if (SHADOW) {
        /* 影子：不做阻塞式 ensureLinked（真实窗口持租约时会无限礼貌重试而卡住），
         * 直接进 claimLoop——它从第一刻就 pump 内容，租约空出来才礼貌 claim 并 activate。 */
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
      if (note) note.innerHTML = '编辑器装载失败：' + esc(String((e && e.message) || e)) +
        '<br><button data-act="retry" style="margin-top:8px">重试</button>'
    }
  },

  get note() { return session.note },
  get badge() { return session.badge },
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
    /* D 确定性停机：await old.stop() 排水在飞 pump/shoot（stop 内 abort 在飞请求），
     * 确知旧 client 安静后再 restore 新会话——取代旧的「睡 3.5s 再 re-assert」补丁。
     * 停妥再释放旧租约，让新会话能立刻 claim。 */
    const old = session
    if (old) {
      try { await old.stop() } catch { /* ignore */ }
      try { old.release() } catch { /* ignore */ }
    }
    initSession(sid)
    await withTimeout((async () => {
      /* 正常已挂载：ensureRuntime 立即返回、isMounted 为真跳过 mount，不重载 bundle。
       * 仅当_boot 失败_没挂载时才补 mount，保证换会话后编辑器可用。 */
      await runtime.ensureRuntime()
      /* 兜底 mount 路径同样补注册主题监听（幂等）：boot 在 ensureRuntime 失败时
       * 监听从未挂上，这里 ensureRuntime 成功后必须补，否则换会话后主题事件线断。 */
      attachThemeListener()
      if (!window.PptApp.isMounted()) {
        await window.PptApp.mount($('[data-editor]'), { uiTheme })
        runtime.wrapAssetExport()
      }
      await session.restore()
      await session.ensureLinked()
      await session.activate()
    })(), SWITCH_TIMEOUT_MS)
    /* claimLoop 是无限循环，与 boot 一样 fire-and-forget，不能 await。 */
    session.claimLoop()
    manuscriptPanel.setApiBase(apiBase)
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
/* bfcache 恢复（event.persisted=true）时页面只是被冻结并未真正卸载，不能释放租约，
   否则前进/后退回到本页会丢失编辑权。仅真实卸载才 release。 */
window.addEventListener('pagehide', (event) => {
  if (event && event.persisted) return
  if (session) session.release()
})
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-act]')
  if (!t) return
  const P = window.PptApp
  const need = () => {
    if (!P || !P.isMounted()) { session.note('编辑器未就绪'); return null }
    return P
  }
  const act = t.dataset.act
  if (act === 'retry') { location.reload(); return }
  if (act === 'pptx') {
    const a = need()
    if (a) {
      fetch(apiBase + '/save-pptx', { method: 'POST' })
        .then(async (response) => {
          const body = await response.json().catch(() => ({}))
          if (response.ok && body.ok) {
            session.note('已保存回 ' + body.path + (body.backup ? '（备份 ' + body.backup + '）' : ''))
          } else {
            session.note('保存失败：' + (body.error || ('HTTP ' + response.status)))
          }
        })
        .catch((error) => session.note('保存失败：' + String((error && error.message) || error)))
    }
  }
  if (act === 'json') { const a = need(); if (a) a.saveJSON() }
  if (act === 'present') { const a = need(); if (a) a.present(0) }
  if (act === 'exit-present') { const a = need(); if (a) a.exitPresent() }
  if (act === 'theme') {
    const a = need()
    if (a) {
      if (typeof a.setUiTheme === 'function') a.setUiTheme(a.getUiTheme() === 'dark' ? 'light' : 'dark')
      else session.note('当前内核不支持主题切换')
    }
  }
  if (act === 'quick') {
    const q = $('[data-quick]')
    if (q && q.value.trim()) session.quick(q.value.trim())
  }
})
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return
  const q = e.target.closest && e.target.closest('[data-quick]')
  if (q && q.value.trim()) { e.preventDefault(); session.quick(q.value.trim()) }
})

/* 调试句柄：诊断工作循环（生产可保留，不暴露敏感信息）。
 * session/manuscriptPanel/状态都用 getter 取「当前」一份，换会话后不指向旧 client。 */
window.__PPT_DEBUG = {
  get state() {
    const { shotCache, ...rest } = session.state
    return { ...rest, shotCache: shotCache ? '[cached]' : null, heartbeatWorker: !!session.state.heartbeatWorker }
  },
  get session() { return session },
  get manuscriptPanel() { return manuscriptPanel },
  get currentSid() { return currentSid },
  get uiTheme() { return uiTheme },
  get apiBase() { return apiBase },
  Studio,
  switchSession: (sid) => requestSwitch(sid),
}

Studio.bootEditor()
