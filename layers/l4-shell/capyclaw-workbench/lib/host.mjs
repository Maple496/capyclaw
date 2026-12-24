/**
 * capyclaw-workbench 宿主装配（标准接口版）：只装「顶栏会话标签真源」这一职责。
 *
 * 职责边界（2026-11-25 用户授权剥壳后未变）：
 *  - tab-store 真源（共享会话状态文件）+ state/admit/close/move 读取与写入面；
 *  - workspace 补登记 reconciler（只整理侧栏归属，不加标签）；
 *  - running reconciler（规则三：真实 running 的会话必进顶栏，宿主-only）。
 *
 * 组合方式（2026-12-03 B2 迁移）：
 *  - `own-server@1`：四条 session-tabs 路由挂宿主网页端口前缀，不再自建 service app；
 *  - `os.sessions` 状态端口：listSessions / agentStatus / listWorkspaces / attachSession，
 *    宿主服务名（sessionQuery/agents/workspaceRegistry）只出现在 foundation 适配器里，
 *    本包不再直接访问。
 *
 * 测试缝：`config.state` 注入内存状态文件；`config.sessions` 注入假状态端口。
 */
import { sessionState } from '@capyclaw/plugin-kit/store/session-state'
import { createTabStore } from './tab-store.mjs'
import { createWorkspaceReconcile } from './workspace-attach.mjs'
import { createRunningReconcile } from './running-tabs.mjs'

export const name = 'capyclaw-workbench'
export const BASE = '/capyclaw/session-tabs'

const ACTIONS = new Set(['admit', 'close', 'move'])
const BODY_LIMIT = 65536

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function readBody(req) {
  return new Promise((resolve) => {
    let text = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      text += chunk
      if (text.length > BODY_LIMIT) { req.destroy(); resolve({}) }
    })
    req.on('end', () => { try { resolve(JSON.parse(text || '{}')) } catch { resolve({}) } })
    req.on('error', () => resolve({}))
  })
}

/** 把 os.sessions 状态端口收成 reconciler 认识的两个形状：agents.get / workspaceRegistry。 */
function adaptSessions(sessions) {
  if (!sessions || typeof sessions.listSessions !== 'function') return null
  return {
    listSessions: () => sessions.listSessions(),
    ...(typeof sessions.sessionTitles === 'function'
      ? { sessionTitles: (ids) => sessions.sessionTitles(ids) }
      : {}),
    /* AgentRegistry 形状：get(id) ⇒ {status}。os.sessions.agentStatus 是同一判据的端口化；
     * 宿主没接 agentStatus 时返回 null，让 reconciler 把 agentsReady=false 暴露出来（不静默）。 */
    agents: () => (typeof sessions.agentStatus !== 'function'
      ? null
      : {
          get: (id) => {
            let status
            try { status = sessions.agentStatus(id) } catch { return undefined }
            return status === undefined ? undefined : { status }
          },
        }),
    /* workspaceRegistry 形状：list() ⇒ [{path, sessionIds, attachSession(id)}]。 */
    workspaces: () => {
      if (typeof sessions.listWorkspaces !== 'function') return null
      return {
        list: () => {
          let list
          try { list = sessions.listWorkspaces() } catch { return null }
          if (!Array.isArray(list)) return null
          return list.map((workspace) => ({
            path: workspace?.path,
            sessionIds: Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : [],
            attachSession: (sessionId) => sessions.attachSession(workspace?.path, sessionId),
          }))
        },
      }
    },
  }
}

/**
 * @param {{config?:object, log?:object, sessions?:object}} deps
 *   sessions = os.sessions 状态端口（可选；缺失时标签真源仍工作，reconciler 优雅降级）。
 */
export function createWorkbenchHost({ config = {}, log = console, sessions = null } = {}) {
  const state = config.state ?? sessionState()
  const tabStore = createTabStore({
    getMeta: (...args) => state.getMeta(...args),
    setMeta: (...args) => state.setMeta(...args),
  })

  const port = adaptSessions(sessions ?? config.sessions)
  const disposers = []
  let released = false
  const release = () => {
    if (released) return
    released = true
    for (const dispose of disposers.splice(0).reverse()) { try { dispose() } catch { /* 忽略重复释放 */ } }
  }

  const listSessions = port
    ? port.listSessions
    : async () => {
        const error = new Error('当前宿主未提供 os.sessions 能力，无法列出会话')
        error.code = 'SESSION_SERVICE_UNAVAILABLE'
        throw error
      }

  const workspaceReconcile = createWorkspaceReconcile({
    listSessions,
    workspaceRegistry: port ? port.workspaces : () => null,
  })
  workspaceReconcile.start()
  disposers.push(() => workspaceReconcile.stop())

  const runningReconcile = createRunningReconcile({
    listSessions,
    agents: port ? port.agents : () => null,
    admit: (id) => tabStore.admit(id, 'running'),
  })
  runningReconcile.start()
  disposers.push(() => runningReconcile.stop())

  const handle = (req, res) => {
    try {
    const pathPart = String(req.url || '').split('?')[0].split('#')[0]
    const suffix = pathPart.startsWith(BASE) ? pathPart.slice(BASE.length) : null

    if (suffix === '/state') {
      if (req.method !== 'GET') return json(res, 405, { error: 'GET only' })
      /* 只读投影：ids/rev 是唯一真源；titles/activity 是附加只读元数据，不是第二份标签集合。 */
      const send = (out) => {
        const latest = tabStore.list()
        const titles = {}
        if (out && typeof out === 'object') {
          for (const id of latest.ids) {
            if (typeof out[id] === 'string' && out[id]) titles[id] = out[id]
          }
        }
        json(res, 200, {
          ...latest,
          titles,
          activity: runningReconcile.getActivity(),
          running: runningReconcile.getStatus(),
        })
      }
      if (!port || typeof port.sessionTitles !== 'function') return send({})
      return Promise.resolve().then(() => port.sessionTitles(tabStore.list().ids)).then(send, () => send({}))
    }

    const action = suffix && suffix.startsWith('/') ? suffix.slice(1) : null
    if (ACTION_OK(action)) {
      if (req.method !== 'POST') return json(res, 405, { error: 'POST only' })
      return readBody(req).then((body) => {
        const out = dispatch(action, body)
        json(res, out.ok ? 200 : 400, out)
      }).catch((error) => {
        /* 同步文件锁超时/状态文件损坏等：必须回 500，不能让请求悬挂。 */
        try { log?.warn?.(`[workbench] ${action} 失败：${error?.message || error}`) } catch { /* 忽略 */ }
        if (!res.headersSent) json(res, 500, { ok: false, error: String(error?.message || error) })
        else try { res.end() } catch { /* 忽略 */ }
      })
    }

    return json(res, 404, { error: 'not found' })
    } catch (error) {
      try { log?.warn?.(`[workbench] 请求处理失败：${error?.message || error}`) } catch { /* 忽略 */ }
      try {
        if (!res.headersSent) json(res, 500, { ok: false, error: String(error?.message || error) })
        else res.end()
      } catch { /* 连接已断开 */ }
      return undefined
    }
  }

  function ACTION_OK(action) {
    return typeof action === 'string' && ACTIONS.has(action)
  }

  function dispatch(action, body) {
    if (!body || typeof body !== 'object') return { ok: false, error: '请求体必须是 JSON 对象' }
    if (action === 'admit') {
      /* running 是宿主内部专用来源（规则三）：HTTP admit 端点拒绝客户端提交，避免第二入口。 */
      if (body.source === 'running') return { ok: false, error: 'running 来源仅宿主内部使用，客户端不可提交' }
      return tabStore.admit(body.id, body.source)
    }
    if (action === 'close') return tabStore.close(body.id)
    return tabStore.move(body.id, body.toIndex)
  }

  return { tabStore, handle, dispose: release }
}
