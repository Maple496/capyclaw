/**
 * PPT 编辑器会话适配：通用租约/心跳/长轮询/镜像/截图在
 * @capyclaw/document-workbench/client，本文件只提供 PPTist adapter 与快捷命令。
 */
import { createEditorClient } from '@capyclaw/document-workbench/client'
import { parseQuick } from '../core/quick.js'
import { normalizeDeck } from './deck-shape.js'

/* 端点跟着页面自身位置走（embedded 在 /capyclaw/<ns>/，standalone 在 /），
 * 业务代码不写死端口，也不知道基建把它挂在哪。 */
const API_BASE = new URL('api/desktop/works/ppt-bridge', document.baseURI).pathname.replace(/\/$/, '')

/* 渲染面可见性落地（表面生命周期标准 §2/§5）：宿主经共享 client 的 onVisibility
 * 告知表面状态（iframe 内 document.hidden 只反映顶层 tab，被宿主藏起来不会触发
 * visibilitychange，只能靠消息）。hidden/detached → 置全局挂起旗标，图片加载看门狗
 * （index.html）每 tick 开头见旗标即跳过；同时广播 'capyclaw:render-visibility'
 * 供 main.js 等旁路监听（foreground 时补 announceSession）。桥接面（心跳/claim/apply）
 * 不受影响，任何可见性满速。win 参数只为可测，默认当前 window。 */
export function applyRenderVisibility(state, win = window) {
  const suspended = state === 'hidden' || state === 'detached'
  win.__CAPYCLAW_RENDER_SUSPENDED__ = suspended
  if (typeof win.CustomEvent === 'function' && typeof win.dispatchEvent === 'function') {
    win.dispatchEvent(new win.CustomEvent('capyclaw:render-visibility', { detail: { state } }))
  }
  return suspended
}

export function createEditorSession({
  api,
  applyOp,
  opsContext,
  ui,
  renderSheet,
  clientId,
  sessionId = '',
  shadow = false,
  getPptApp = () => window.PptApp,
  apiBase = API_BASE,
  onDeckLoaded = () => {},
}) {
  /* 每会话一份 deck：会话身份不只是标签，服务端按它选 store，所以两扇窗可以
   * 同时各编辑一份稿子。单例键也要跟着会话走——否则第二个窗口看到「别人正在
   * 编辑」就直接进 standby，永远拿不到那份稿子。 */
  const sid = String(sessionId || '').trim()

  /* C 回声抑制：服务端来源的 load 会触发 PptApp 'change'，若原样镜像回服务端
   * 就是一条绕过 op/journal 的私设写路径（回声）。两道闸都与发射时机无关、且绝不
   * 误吞真实用户编辑：
   *   echoBracket——load 执行期间（含同步发射的 change）一律视为回声，finally 必清；
   *   lastLoadedSnapshot——load 完成后记一份内容快照，紧随的异步回声用「内容相等」
   *     判定（真实编辑必然改变内容→放行）；首次真实编辑后清空，后续零开销。 */
  let echoBracket = false
  let lastLoadedSnapshot = null

  const adapter = {
    isMounted() {
      const P = getPptApp()
      return !!(P && P.isMounted && P.isMounted())
    },
    meta() {
      const meta = {
        app: 'pptist-editor',
        capabilities: ['import-pptx', 'save-pptx'],
      }
      if (sid) meta.sessionId = sid
      return meta
    },
    async load(deck, opts) {
      /* 空稿子（服务端是 `{}`）直接交给 PPTist 会被拒，编辑器就留着自己那 4 页示例，
       * 于是「界面有 4 页、工具说 0 页」。这里补成 `{ slides: [] }`，让空就是空。 */
      const doc = normalizeDeck(deck)
      const fromServer = !!(opts && opts.origin === 'server')
      if (fromServer) echoBracket = true
      try {
        await getPptApp().load(doc)
        onDeckLoaded(doc)
        /* C：服务端来源（restore/镜像）记快照，供 onChange 识别 load 后的异步回声。
         * opts 是可选提示，旧调用方不传则不做抑制（向后兼容）。 */
        if (fromServer) {
          try { lastLoadedSnapshot = JSON.stringify(getPptApp().dump()) } catch { lastLoadedSnapshot = null }
        }
      } finally {
        if (fromServer) echoBracket = false
      }
    },
    dump() {
      return getPptApp().dump()
    },
    async apply(commands) {
      const P = getPptApp()
      for (const command of commands || []) await applyOp(P, command, opsContext)
      return (commands || []).length
    },
    async applyUi(commands) {
      const P = getPptApp()
      for (const command of commands || []) await applyOp(P, command, opsContext)
      return (commands || []).length
    },
    onChange(handler) {
      const P = getPptApp()
      if (!P || typeof P.on !== 'function') return null
      const wrapped = (...args) => {
        /* C：load 期间的 change 是回声（括号旗标）；load 后内容未变的 change 也是
         * 回声（快照相等）。内容一旦变化就是真实编辑：放行并清空快照，之后零开销。 */
        if (echoBracket) return
        if (lastLoadedSnapshot !== null) {
          let same = false
          try { same = JSON.stringify(P.dump()) === lastLoadedSnapshot } catch { same = false }
          if (same) return
          lastLoadedSnapshot = null
        }
        handler(...args)
      }
      P.on('change', wrapped)
      return () => {
        try { P.off?.('change', wrapped) } catch { /* ignore */ }
      }
    },
    renderScreenshot(view) {
      /* 服务端可以在截图请求里带渲染选项（只拍第 N 页 / 指定宽度）。 */
      return renderSheet(getPptApp(), view)
    },
  }

  const client = createEditorClient({
    api,
    apiBase,
    clientId,
    sessionId: sid,
    shadow,
    adapter,
    authority: 'server',
    documentKey: 'deck',
    documentPath: '/deck',
    /* 影子不参与 localStorage 单例选举（所有权完全由租约治理），避免误触发 GUI 待命。 */
    storage: shadow ? null : (typeof localStorage !== 'undefined' ? localStorage : null),
    heartbeatWorkerUrl: './heartbeat-worker.js',
    singletonKey: sid ? 'ppt-workbench-singleton@' + sid : 'ppt-workbench-singleton',
    /* 表面可见性回调（共享 client 订阅宿主 visibility 消息后调用）：只挂起渲染面。 */
    onVisibility: (state) => applyRenderVisibility(state),
    onStatus: ui.badge,
    onNote: ui.note,
  })

  async function quick(text) {
    const cmds = parseQuick(text)
    if (!cmds) {
      client.note('快捷栏只认：背景<颜色> / 第N页标题改成X / 加一页 X —— 其它请在 dsh 会话里说')
      return
    }
    try {
      /* 与 agent 写入同一条路径：POST 主端点 → 服务端 runBatch（applyOp + journal
       * + 串行队列）。UI 不再本地直改后镜像回推——写路径单一真源在服务端。
       * 镜像同步交给 watch 循环（server authority 下 seq 变化即拉镜像重渲染）。 */
      const receipt = await client.pushCommands(cmds)
      if (receipt && receipt.error) {
        client.note('快捷执行失败：' + receipt.error)
      } else {
        client.note('已执行（服务端权威）')
      }
    } catch (error) {
      client.note('快捷执行失败：' + String((error && error.message) || error))
    }
  }

  return { ...client, quick }
}
