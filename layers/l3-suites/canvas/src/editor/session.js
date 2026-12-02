/**
 * Canvas 编辑器会话适配：通用租约/心跳/长轮询/镜像/截图在
 * @capyclaw/document-workbench/client，本文件只提供 CanvasApp adapter。
 *
 * authority: 'editor' —— Canvas 是编辑器权威：服务端只排队，
 * 页面把 {cmd,args} 逐条交给 CanvasApp（exec 透传 / 桥层合成命令拦截）。
 */
import { createEditorClient } from '@capyclaw/document-workbench/client'
import { renderSheet } from './screenshot.js'

/* 端点跟着页面自身位置走（embedded 在 /capyclaw/<ns>/，standalone 在 /），
 * 业务代码不写死端口，也不知道基建把它挂在哪。 */
const API_BASE = new URL('api/desktop/works/canvas-bridge', document.baseURI).pathname.replace(/\/$/, '')

/* 渲染面可见性落地（表面生命周期标准 §2/§5）：宿主经共享 client 的 onVisibility
 * 告知表面状态（iframe 内 document.hidden 只反映顶层 tab，被宿主藏起来不会触发
 * visibilitychange，只能靠消息）。hidden/detached → 置全局挂起旗标并广播
 * 'capyclaw:render-visibility'。canvas 内核 rAF 全事件驱动、无空闲循环，隐藏时
 * 本就≈0 开销，旗标供旁路（main.js 归属上报等）与未来渲染面消费；桥接面
 * （心跳/claim/apply）任何可见性满速——每个写都要 live 编辑器，绝不因挂起断流。
 * win 参数只为可测，默认当前 window。 */
export function applyRenderVisibility(state, win = window) {
  const suspended = state === 'hidden' || state === 'detached'
  win.__CAPYCLAW_RENDER_SUSPENDED__ = suspended
  if (typeof win.CustomEvent === 'function' && typeof win.dispatchEvent === 'function') {
    win.dispatchEvent(new win.CustomEvent('capyclaw:render-visibility', { detail: { state } }))
  }
  return suspended
}

/** 桥层合成命令：不透传 exec，在 adapter 里解释。 */
const BRIDGE_HANDLERS = {
  setValue(app, args) { app.load(args[0]) },
  clear(app) { app.load({ header: [], main: [], footer: [] }) },
  appendElementList(app, args) {
    const doc = app.dump().data
    doc.main = (doc.main || []).concat(args[0] || [])
    app.load(doc)
  },
}

export function createEditorSession({
  api,
  ui,
  clientId,
  sessionId = '',
  shadow = false,
  getApp = () => window.CanvasApp,
  apiBase = API_BASE,
  editorRoot = () => document,
}) {
  /* 每会话一份 doc：会话身份不只是标签，服务端按它选 store。单例键也要跟着会话
   * 走（同 ppt）——否则就地换会话/第二扇窗看到「别人正在编辑」就进 standby，
   * 永远拿不到那份稿子。 */
  const sid = String(sessionId || '').trim()
  /* C：回声抑制。服务端镜像（restore/mirror）load 进内核会触发 change，若原样
   * 回推就把「服务端刚给的稿」又写回服务端（无害但 noisy，且抬高 state_seq）。
   * 用「内容相等」判定回声：真实编辑必然改变内容，绝不会被误吞。
   *   - load 期间同步发射的 change 由 echoBracket 挡（finally 必清，不 sticky）；
   *   - load 之后异步发射的回声由 lastLoadedSnapshot 内容相等挡。 */
  let echoBracket = false
  let lastLoadedSnapshot = null
  const adapter = {
    isMounted() {
      const app = getApp()
      return !!(app && app.isMounted && app.isMounted())
    },
    meta() {
      const meta = { app: 'canvas-editor', capabilities: ['block-write', 'exec-commands', 'table', 'image'] }
      if (sid) meta.sessionId = sid
      return meta
    },
    async load(doc, opts) {
      const fromServer = !!(opts && opts.origin === 'server')
      if (fromServer) echoBracket = true
      try {
        await getApp().load(doc)
        if (fromServer) {
          try { lastLoadedSnapshot = JSON.stringify(adapter.dump()) } catch { lastLoadedSnapshot = null }
        }
      } finally {
        if (fromServer) echoBracket = false
      }
    },
    dump() {
      return getApp().dump().data
    },
    async apply(commands) {
      const app = getApp()
      let applied = 0
      for (const command of commands || []) {
        const { cmd, args = [] } = command
        const bridge = BRIDGE_HANDLERS[cmd]
        if (bridge) {
          bridge(app, args)
        } else {
          await app.exec(cmd, ...args)
        }
        applied += 1
      }
      return applied
    },
    async applyUi(commands) {
      return adapter.apply(commands)
    },
    onChange(handler) {
      const app = getApp()
      if (!app || typeof app.on !== 'function') return null
      /* C：回声闸——服务端 load 期间/内容未变的 change 不回推；真实编辑放行。 */
      const wrapped = (...args) => {
        if (echoBracket) return
        if (lastLoadedSnapshot !== null) {
          let same = false
          try { same = JSON.stringify(adapter.dump()) === lastLoadedSnapshot } catch { same = false }
          if (same) return
          lastLoadedSnapshot = null
        }
        handler(...args)
      }
      const offs = []
      /* 通道一：门面 'change' —— load()/exec() 等 API 路径会触发 */
      app.on('change', wrapped)
      offs.push(() => {
        try { app.off?.('change', wrapped) } catch { /* ignore */ }
      })
      /* 通道二：内核 eventBus 'contentChange' —— 用户在页面里手工键入/编辑
       * 不经过门面命令拦截器，只发内核事件；不订阅则用户编辑永远不回推镜像。 */
      const hookKernel = () => {
        const bus = (typeof window !== 'undefined' && window.editor && window.editor.eventBus) || null
        if (!bus || typeof bus.on !== 'function') return false
        bus.on('contentChange', wrapped)
        offs.push(() => {
          try { bus.off?.('contentChange', wrapped) } catch { /* ignore */ }
        })
        return true
      }
      if (!hookKernel()) {
        /* mount 未完成时 window.editor 尚不存在：ready 后补挂 */
        const onReady = () => { hookKernel() }
        app.on('ready', onReady)
        offs.push(() => {
          try { app.off?.('ready', onReady) } catch { /* ignore */ }
        })
      }
      return () => {
        for (const off of offs) {
          try { off() } catch { /* ignore */ }
        }
      }
    },
    renderScreenshot() {
      return renderSheet(editorRoot)
    },
  }

  const client = createEditorClient({
    api,
    apiBase,
    clientId,
    sessionId: sid,
    shadow,
    adapter,
    authority: 'editor',
    documentKey: 'doc',
    documentPath: '/doc',
    storage: shadow ? null : (typeof localStorage !== 'undefined' ? localStorage : null),
    heartbeatWorkerUrl: './heartbeat-worker.js',
    singletonKey: sid ? 'canvas-workbench-singleton@' + sid : 'canvas-workbench-singleton',
    /* 表面可见性回调（共享 client 订阅宿主 visibility 消息后调用）：只挂起渲染面。 */
    onVisibility: (state) => applyRenderVisibility(state),
    onStatus: ui.badge,
    onNote: ui.note,
  })

  return client
}
