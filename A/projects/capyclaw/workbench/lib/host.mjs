/**
 * capyclaw-workbench cordis 宿主入口：把可单测核心接进 DSH。
 * 公共胶水（safeGet/断言/缺服务降级/probe 兜底/__host__/portal/工具注册/描述符/逆序释放）
 * 收敛到 @capyclaw/suite-kit/host 的 mountSuiteWorkbench（P1-9）；本文件只保留 capyclaw 差异：
 * sessionPort 装配、AI 派发 session-tabs drain 端点、__host__.available 字段。
 */
import { mountSuiteWorkbench } from '@capyclaw/suite-kit/host'
import { createSessionPort } from './session-port.mjs'
import { createWorkspaceReconcile } from './workspace-attach.mjs'
import { createCapyclawWorkbench } from './workbench.mjs'
import { CAPYCLAW_DESCRIPTORS } from './descriptors.mjs'

export const name = 'capyclaw-workbench'
export const inject = ['webServer']

export function apply(ctx, config = {}) {
  return mountSuiteWorkbench(ctx, config, {
    ns: name,
    suite: 'capyclaw',
    mountPath: '/capyclaw/capyclaw',
    title: 'CapyClaw 子会话工作台',
    descriptors: CAPYCLAW_DESCRIPTORS,

    prepare: ({ ctx, safeGet, log, push }) => {
      // 服务懒解析：工作台装配可能早于 sessionController/workspaceRegistry 注册，
      // 一次性 safeGet 会把缺席定格成永久 false（2026-11-23 重启后补登记/创建静默失效
      // 的教训）。这里传零参解析函数，端口在每次调用时现取，服务晚注册也能用上。
      const sessionPort = createSessionPort({
        sessionController: () => safeGet(ctx, 'sessionController'),
        sessionQuery: () => safeGet(ctx, 'sessionQuery'),
        sessions: () => safeGet(ctx, 'sessions'),
        settings: () => safeGet(ctx, 'settings'),
        workspaceRegistry: () => safeGet(ctx, 'workspaceRegistry'),
      })

      // 规则先行（2026-11-24）：曾短暂装配的 session-watch（规则④ host 探测）已移除——
      // 它把每个运行中的后台/定时/远程会话都自动加成顶栏标签，违背「标签只经
      // 用户点开/创建/AI 特定接口加入」的规则。顶栏纳入只留 agent-pending 一条宿主通道。

      // 工作区登记（周期补登记）：远程「只传 cwd」创建的会话 DSH 不登记工作区成员，
      // 落「未分组」、不出现在对应工作区清单。这里把运行中、非子代理、未被任何工作区
      // 认领的会话按 cwd 补登记进匹配的已存在工作区（不新建工作区）。带 handled 集合：
      // 已登记/已认领的不重纳（尊重用户手动移出）；冷转 live 的会话变 live 后被捕捉。
      // workspaceRegistry 懒解析，晚注册也不丢。
      const workspaceReconcile = createWorkspaceReconcile({
        listSessions: () => sessionPort.listSessions(),
        workspaceRegistry: () => safeGet(ctx, 'workspaceRegistry'),
      })
      workspaceReconcile.start()
      push(() => workspaceReconcile.stop())
      return { sessionPort }
    },

    createWorkbench: ({ toolHost, serviceHost, extra, config, mountPath }) => createCapyclawWorkbench({
      toolHost, serviceHost, sessionPort: extra.sessionPort,
      config: { mountPath, guiUrl: config.guiUrl || '/', version: config.version || '0.1.0' },
    }),

    hostInfo: (workbench, { sessionPort }) => ({ available: sessionPort.services }),

    routes: ({ webServer, extra, push }) => {
      const { sessionPort } = extra
      // 规则③（AI 派发标签）宿主→客户端固定端点：路径独立于 mountPath，客户端 keeper
      // 以固定路径周期轮询，取走 AI 派发创建的会话 id 并以 'agent' 来源纳入顶栏标签。
      // GET 返回 { ids }（取走即清空）。这是 AI 加标签的唯一合法通道（心跳不自动纳入）。
      const offAgent = webServer.register({
        kind: 'exact', path: '/capyclaw/session-tabs/agent-pending',
        handler: (req, res) => {
          if (req.method !== 'GET') {
            res.writeHead(405, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'GET only' }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          res.end(JSON.stringify(sessionPort.drainAgentTabs()))
        },
      })
      if (typeof offAgent === 'function') push(offAgent)
    },
  })
}
