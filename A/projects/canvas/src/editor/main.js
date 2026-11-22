/**
 * Canvas 编辑器入口：装载内核 → 挂载 → 镜像恢复 → claim → 长轮询。
 * 内核（CanvasApp）来自同目录 canvas-full-app.js（<script> 先行加载）。
 */
import { createEditorSession } from './session.js'
import { createTransport } from './transport.js'
import { createUi } from './ui.js'

/* 端点跟着页面自身位置走（embedded 在 /capyclaw/<ns>/，standalone 在 /），
 * 业务代码不写死端口，也不知道基建把它挂在哪。
 * 会话隔离（F1b）：页面被开在 /s/<sid>/ 下时 baseURI 自带会话段，API_BASE 随之
 * 带上 /s/<sid>——镜像/认领/长轮询都只落在本会话那份 doc。 */
const API_BASE = new URL('api/desktop/works/canvas-bridge', document.baseURI).pathname.replace(/\/$/, '')
const SESSION_PATH = /\/s\/([A-Za-z0-9][A-Za-z0-9._~-]{0,127})(?=\/|$)/
const sessionFromPath = (pathname) => { const m = SESSION_PATH.exec(pathname || ''); return m ? m[1] : '' }
const sid = sessionFromPath(location.pathname)
/* 影子显示器模式：服务端无头 Chromium 以 ?shadow=1 加载编辑器。
 * 礼貌 claim（不抢占）、不写单例键，被真实窗口抢占时经租约 'lost' 自动让位。 */
const SHADOW = new URLSearchParams(location.search).get('shadow') === '1'
const $ = (sel) => document.querySelector(sel)

const transport = createTransport(API_BASE)
const ui = createUi()
const session = createEditorSession({
  api: transport.api,
  ui,
  clientId: 'cw_' + Date.now() + '_' + Math.floor(Math.random() * 1e6),
  sessionId: sid,
  shadow: SHADOW,
})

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
      const veil = $('[data-veil]')
      if (SHADOW) {
        /* 影子：跳过阻塞式 ensureLinked/activate，直接进 claimLoop——
         * 从首刻 pump，租约空才礼貌 claim；真实窗口在线时自动让位。 */
        if (veil) { veil.style.opacity = '0'; setTimeout(() => veil.remove(), 260) }
        session.claimLoop()
      } else {
        await session.ensureLinked()
        await session.activate()
        if (veil) { veil.style.opacity = '0'; setTimeout(() => veil.remove(), 260) }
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

/* ---- 接线 ---- */
/* bfcache 恢复（event.persisted=true）时页面只是被冻结并未真正卸载，
   不能释放租约——否则前进/后退回到本页会丢失编辑权。仅真实卸载才 release。 */
window.addEventListener('pagehide', (event) => {
  if (event && event.persisted) return
  session.release()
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
