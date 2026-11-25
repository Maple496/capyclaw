/**
 * capyclaw-workbench cordis 宿主入口：把可单测核心接进 DSH。
 * 公共胶水（safeGet/断言/缺服务降级/probe 兜底/__host__/portal/工具注册/描述符/逆序释放）
 * 收敛到 @capyclaw/suite-kit/host 的 mountSuiteWorkbench（P1-9）；本文件只保留 capyclaw 差异：
 * sessionPort/tabStore 装配、顶栏标签真源端点（state/admit/close/move）、__host__.available 字段。
 */
import { mountSuiteWorkbench } from '@capyclaw/suite-kit/host'
import { createSessionPort } from './session-port.mjs'
import { createTabStore } from './tab-store.mjs'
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
      // 顶栏标签唯一真源（规则一：只有一份、只有宿主能写）。窗口只读投影 +
      // admit/close/move 三个动作，来源白名单在 tab-store 内校验。
      const tabStore = createTabStore({
        getMeta: (...a) => { const ws = safeGet(ctx, 'workStore'); return ws && typeof ws.getMeta === 'function' ? ws.getMeta(...a) : null },
        setMeta: (...a) => { const ws = safeGet(ctx, 'workStore'); return ws && typeof ws.setMeta === 'function' ? ws.setMeta(...a) : null },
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

      // 规则先行（2026-11-24）：曾短暂装配的 session-watch（规则④ host 探测）已移除——
      // 它把每个运行中的后台/定时/远程会话都自动加成顶栏标签，违背「标签只经
      // 用户点开/创建/AI 特定接口加入」的规则。
      // 2026-11-25：真源收敛到宿主后，AI 派发也不再经 agent-pending 队列中转，
      // createSession 成功即 admit(id,'agent')。宿主侧只有 tabStore 一个写入者。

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

      return { sessionPort, tabStore }
    },

    createWorkbench: ({ toolHost, serviceHost, extra, config, mountPath }) => createCapyclawWorkbench({
      toolHost, serviceHost, sessionPort: extra.sessionPort,
      config: { mountPath, guiUrl: config.guiUrl || '/', version: config.version || '0.1.0' },
    }),

    hostInfo: (workbench, { sessionPort }) => ({ available: sessionPort.services }),

    routes: ({ webServer, extra, push }) => {
      const { sessionPort, tabStore } = extra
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
      const offState = webServer.register({
        kind: 'exact', path: '/capyclaw/session-tabs/state',
        handler: (req, res) => {
          if (req.method !== 'GET') return json(res, 405, { error: 'GET only' })
          json(res, 200, tabStore.list())
        },
      })
      if (typeof offState === 'function') push(offState)
      // 三个写入动作（唯一入口）。admit 的来源白名单在 tab-store 内校验。
      for (const action of ['admit', 'close', 'move']) {
        const off = webServer.register({
          kind: 'exact', path: `/capyclaw/session-tabs/${action}`,
          handler: async (req, res) => {
            if (req.method !== 'POST') return json(res, 405, { error: 'POST only' })
            const body = await readBody(req)
            const out = action === 'admit'
              ? tabStore.admit(body.id, body.source)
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
    },
  })
}
