/**
 * capyclaw-workbench cordis 宿主入口（剥壳后：仅顶栏标签真源宿主）。
 *
 * 2026-11-25 用户授权（当前对话明确）：删除 capyclaw 子会话套件的控制面——7 个 capyclaw_*
 * 工具、俄罗斯套娃 UI、能力描述符/呈现面——只保留顶栏标签基础设施：tab-store 真源 +
 * state/admit/close/move 端点 + workspace 补登记 + running reconciler（根 AGENTS.md 三规则）。
 *
 * 不再挂 /capyclaw/capyclaw 前缀、不建 service app、不注册工具/描述符/portal 活动，
 * 故选择墙（portal-hud surfaceRows 三源并集探活）不再出现「CapyClaw 子会话工作台」卡片。
 * 标签端点是 webServer 上的 exact 路由，与任何挂载前缀无关；keeper/tabs 客户端只依赖它们。
 * 公共 safeGet 仍复用 @capyclaw/suite-kit/host（不修改基础设施）。
 */
import { sessionState } from '@capyclaw/plugin-kit/store/session-state'
import { safeGet } from '@capyclaw/suite-kit/host'
import { createSessionPort } from './session-port.mjs'
import { createTabStore } from './tab-store.mjs'
import { createWorkspaceReconcile } from './workspace-attach.mjs'
import { createRunningReconcile } from './running-tabs.mjs'

export const name = 'capyclaw-workbench'
export const inject = ['webServer']

export function apply(ctx, config = {}) {
  const log = {
    info: (...a) => (ctx.logger?.info ? ctx.logger.info(...a) : console.log('[capyclaw]', ...a)),
    warn: (...a) => (ctx.logger?.warn ? ctx.logger.warn(...a) : console.warn('[capyclaw]', ...a)),
  }
  const disposers = []
  const push = (d) => { if (typeof d === 'function') disposers.push(d) }
  let released = false
  const releaseAll = () => {
    if (released) return
    released = true
    for (const d of disposers.splice(0).reverse()) { try { d() } catch { /* 忽略重复释放 */ } }
  }

  // 服务懒解析：装配可能早于 sessionController/workspaceRegistry 注册，一次性 safeGet
  // 会把缺席定格成永久 false（2026-11-23 重启后补登记/创建静默失效的教训）。传零参解析
  // 函数，端口在每次调用时现取，服务晚注册也能用上。
  // 顶栏标签唯一真源（规则一：只有一份、只有宿主能写）。窗口只读投影 + admit/close/move
  // 三个动作，来源白名单在 tab-store 内校验。
  // config.state 只是测试缝（注入假状态文件，免得用例读写真实 <DSH_HOME>）；
  // 生产永远走 sessionState()，它不是第二份真源。
  const state = config.state ?? sessionState()
  const tabStore = createTabStore({
    getMeta: (...a) => state.getMeta(...a),
    setMeta: (...a) => state.setMeta(...a),
  })
  const sessionPort = createSessionPort({
    // 规则③：AI 派发直接写真源，无「队列 + 客户端轮询」中转。
    admitTab: () => (id, source) => tabStore.admit(id, source),
    sessionController: () => safeGet(ctx, 'sessionController'),
    sessionQuery: () => safeGet(ctx, 'sessionQuery'),
    sessions: () => safeGet(ctx, 'sessions'),
    settings: () => safeGet(ctx, 'settings'),
    workspaceRegistry: () => safeGet(ctx, 'workspaceRegistry'),
  })

  // 工作区登记（周期补登记）：远程「只传 cwd」创建的会话 DSH 不登记工作区成员，落「未分组」。
  // 把运行中、非子代理、未被任何工作区认领的会话按 cwd 补登记进匹配的已存在工作区（不新建）。
  // 带 handled 集合：已登记/已认领的不重纳（尊重用户手动移出）；冷转 live 的会话变 live 后被捕捉。
  // 只整理侧栏归属，不加顶栏标签（根 AGENTS.md）。workspaceRegistry 懒解析，晚注册也不丢。
  const workspaceReconcile = createWorkspaceReconcile({
    listSessions: () => sessionPort.listSessions(),
    workspaceRegistry: () => safeGet(ctx, 'workspaceRegistry'),
  })
  workspaceReconcile.start()
  push(() => workspaceReconcile.stop())

  // 运行中会话 ⇒ 顶栏（2026-11-25 用户规则三）：宿主-only reconciler，按宿主 agents 服务的
  // AgentStatus 真实判活（ctx.agents.get(id)?.status === 'running'；宿主 Session 没有
  // getSnapshot()，那是 renderer 投影 API——2026-11-26 修正），admit(id,'running')。
  // 子代理/冷会话排除；admit 幂等，停止后不再纳入（标签只人为关）。
  // 2026-11-25 扩展（用户授权）：父会话本身空闲但有运行中子代理（上卷）也按 running 纳入；
  // reconciler 另产只读 activity 投影（{id:{running,subagents}}）随 state 端点附加下发。
  // 与已移除的 session-watch 不同：按真实 running 判定、无客户端轮询通道、HTTP admit 拒客户端 running。
  const runningReconcile = createRunningReconcile({
    listSessions: () => sessionPort.listSessions(),
    // agents = 宿主 AgentRegistry（get(sessionId) ⇒ live Agent，status 'idle'|'running'）。
    // 这是 DSH 内部（archive-admission / api-session-controller）一致的判活依据；
    // 懒解析，服务晚注册也不丢。
    agents: () => safeGet(ctx, 'agents'),
    admit: (id) => tabStore.admit(id, 'running'),
  })
  runningReconcile.start()
  push(() => runningReconcile.stop())

  const webServer = safeGet(ctx, 'webServer')
  if (!webServer || typeof webServer.register !== 'function') {
    log.warn('capyclaw-workbench: 缺少 webServer 服务，顶栏标签端点未注册（reconciler 仍写真源）')
    return releaseAll
  }

  const json = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }
  const readBody = (req) => new Promise((resolve) => {
    let text = ''
    req.setEncoding('utf8')
    req.on('data', (c) => { text += c; if (text.length > 65536) { req.destroy(); resolve({}) } })
    req.on('end', () => { try { resolve(JSON.parse(text || '{}')) } catch { resolve({}) } })
    req.on('error', () => resolve({}))
  })
  // 只读投影：所有窗口轮询这一份，客户端不再自存标签集合。
  // activity 为附加只读元数据（运行中子代理上卷），不是第二份标签真源；ids/rev 仍唯一真源。
  // running 为 reconciler 自检（{ready,agentsReady,scanned,active,at}）：agentsReady=false 说明
  // 宿主 agents 服务没解析出来、判活恒 false——让静默失效可见（2026-11-26 教训）。
  const offState = webServer.register({
    kind: 'exact', path: '/capyclaw/session-tabs/state',
    handler: (req, res) => {
      if (req.method !== 'GET') return json(res, 405, { error: 'GET only' })
      json(res, 200, {
        ...tabStore.list(),
        activity: runningReconcile.getActivity(),
        running: runningReconcile.getStatus(),
      })
    },
  })
  if (typeof offState === 'function') push(offState)
  // 三个写入动作（唯一入口）。admit 的来源白名单在 tab-store 内校验；
  // running 是宿主内部专用来源（running-tabs reconciler），客户端不可提交。
  for (const action of ['admit', 'close', 'move']) {
    const off = webServer.register({
      kind: 'exact', path: `/capyclaw/session-tabs/${action}`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'POST only' })
        const body = await readBody(req)
        const out = action === 'admit'
          ? (body.source === 'running'
              ? { ok: false, error: 'running 来源仅宿主内部使用，客户端不可提交' }
              : tabStore.admit(body.id, body.source))
          : action === 'close'
            ? tabStore.close(body.id)
            : tabStore.move(body.id, body.toIndex)
        json(res, out.ok ? 200 : 400, out)
      },
    })
    if (typeof off === 'function') push(off)
  }
  // 注：AI 派发（规则③）不再需要 agent-pending drain 端点——createSession 成功后
  // 宿主直接 tabStore.admit(id,'agent')，窗口下一次拉投影即可看到。

  log.info('capyclaw-workbench 已挂载顶栏标签真源端点 /capyclaw/session-tabs/{state,admit,close,move}')
  return releaseAll
}
