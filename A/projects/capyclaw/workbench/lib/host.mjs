/**
 * capyclaw-workbench cordis 宿主入口：把可单测核心接进 DSH。
 * 公共胶水（safeGet/断言/缺服务降级/probe 兜底/__host__/portal/工具注册/描述符/逆序释放）
 * 收敛到 @capyclaw/suite-kit/host 的 mountSuiteWorkbench（P1-9）；本文件只保留 capyclaw 差异：
 * sessionPort/session-watch 装配、两个固定 session-tabs drain 端点、__host__.available 字段。
 */
import { mountSuiteWorkbench } from '@capyclaw/suite-kit/host'
import { createSessionPort } from './session-port.mjs'
import { createSessionWatch } from './session-watch.mjs'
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
      const workspaceRegistry = safeGet(ctx, 'workspaceRegistry')
      const sessionPort = createSessionPort({
        sessionController: safeGet(ctx, 'sessionController'),
        sessionQuery: safeGet(ctx, 'sessionQuery'),
        sessions: safeGet(ctx, 'sessions'),
        settings: safeGet(ctx, 'settings'),
        workspaceRegistry,
      })
      if (!sessionPort.available) log.warn('宿主没有 sessionController：会话工具将返回 unavailable（设置/呈现仍可用）')

      // 规则④（宿主新会话探测）：周期差分宿主会话列表，把运行中（live）的非子代理会话
      // （远程 LiveShare fork、定时任务等不走 createSession 的路径，含启动前就在跑的）
      // 入队，供下方 host-pending 端点取走。没有 sessionQuery 时不启动（无权威列表可差分）。
      if (sessionPort.services.sessionQuery) {
        const sessionWatch = createSessionWatch({
          listSessions: () => sessionPort.listSessions(),
          enqueue: (ids) => sessionPort.noteHostTabs(ids),
        })
        sessionWatch.start()
        push(() => sessionWatch.stop())
      }

      // 工作区登记（启动时一次性补登记）：远程「只传 cwd」创建的会话 DSH 不登记工作区
      // 成员，落「未分组」、不出现在对应工作区清单。这里把运行中、非子代理、未被任何
      // 工作区认领的会话按 cwd 补登记进匹配的已存在工作区（不新建工作区）。首次成功即停，
      // 不持续干扰用户手动移出。没有 sessionQuery/workspaceRegistry 时不启动。
      if (sessionPort.services.sessionQuery && sessionPort.services.workspaceRegistry) {
        const workspaceReconcile = createWorkspaceReconcile({
          listSessions: () => sessionPort.listSessions(),
          workspaceRegistry,
        })
        workspaceReconcile.start()
        push(() => workspaceReconcile.stop())
      }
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

      // 规则④（宿主新会话探测）宿主→客户端固定端点：与 agent-pending 同构。客户端 keeper
      // 以固定路径周期轮询，取走宿主探测到的新会话 id（远程 fork/定时任务等）并以 'host'
      // 来源纳入顶栏标签。GET 返回 { ids }（取走即清空）。
      const offHost = webServer.register({
        kind: 'exact', path: '/capyclaw/session-tabs/host-pending',
        handler: (req, res) => {
          if (req.method !== 'GET') {
            res.writeHead(405, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'GET only' }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          res.end(JSON.stringify(sessionPort.drainHostTabs()))
        },
      })
      if (typeof offHost === 'function') push(offHost)
    },
  })
}
