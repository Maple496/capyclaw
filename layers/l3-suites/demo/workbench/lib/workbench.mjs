/**
 * 可单测的业务运行时：工具面（registry）+ HTTP 面（service-host app）+ MCP 入口 + 静态 UI。
 * 不碰宿主 ctx——挂载、端口、台账由 @capyclaw/suite-kit/host 与内核 workbench@1 适配器负责。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { httpStatusFor, readBody, send } from '@capyclaw/plugin-kit/service/http'
import { attachMcpRoute, createWorkbenchMcp } from '@capyclaw/suite-kit/mcp'
import { ROUTING } from './routing.mjs'
import { createDemoCapabilities, textStats } from './tools.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_UI_DIR = path.join(HERE, '..', 'ui')
const CONTRACT_VERSION = '0.1.0'

/**
 * 必须同步返回 { app, registry }：@capyclaw/suite-kit/host 同步校验这个形状，
 * 随后才由它调用应用对象的 listen 方法。需要异步初始化时放进 app 对象的方法里，不要把本函数变成 async。
 * @param {{ toolHost: object, serviceHost: object, config?: { mountPath?: string, version?: string, uiDir?: string } }} deps
 */
export function createDemoWorkbench({ toolHost, serviceHost, config = {} }) {
  if (!toolHost) throw new Error('[demo] 缺少 toolHost（宿主注入的共享工具面）')
  if (!serviceHost) throw new Error('[demo] 缺少 serviceHost（宿主注入的共享 HTTP 服务）')
  const mountPath = config.mountPath || '/capyclaw/demo'
  const version = config.version || '0.1.0'
  const uiDir = config.uiDir || DEFAULT_UI_DIR

  /* 状态快照：HTTP 面、工具面、UI 读的是同一份数据（单一事实来源）。 */
  const snapshot = () => ({ suite: 'demo', mountPath, version, uptimeSeconds: Math.round(process.uptime()) })

  /* 工具面：能力 → 工具表；domain 与路由卡在这里一次交清。 */
  const registry = toolHost.createRegistry(createDemoCapabilities({ toolHost, snapshot }), { domain: 'demo', routing: ROUTING })

  /* HTTP 面：业务路由统一包一层 guard，错误一律是 { ok:false, code } JSON。 */
  const app = serviceHost.createApp({ id: 'demo-workbench', title: '演示工作台', version, contractVersion: CONTRACT_VERSION })
  const guard = (handler) => async (req, res, u) => {
    try {
      await handler(req, res, u)
    } catch (error) {
      const code = error?.code || 'INTERNAL'
      /* 自己产生的错误码在这里一次映射完；未知错误落 502，避免把内部异常当 400 传出去。 */
      send(req, res, httpStatusFor(code, { BAD_JSON: 400, BODY_TOO_LARGE: 413, CLIENT_ABORTED: 499 }, 502), {
        ok: false, code, error: error?.message || String(error),
      })
    }
  }
  app.get('/api/status', guard(async (req, res) => {
    send(req, res, 200, { ok: true, ...snapshot() })
  }))
  app.post('/api/stats', guard(async (req, res) => {
    const body = await readBody(req, 1024 * 1024)
    if (!body || typeof body.text !== 'string') {
      send(req, res, 400, { ok: false, code: 'BAD_ARGUMENT', error: 'text 必须是字符串' })
      return
    }
    if (body.text.length > 100000) {
      send(req, res, 413, { ok: false, code: 'TEXT_TOO_LARGE', error: 'text 超过 100000 字符' })
      return
    }
    send(req, res, 200, { ok: true, ...textStats(body.text) })
  }))

  /* MCP 入口：AI 经 /mcp 调用上面这张工具表。 */
  const mcpHandler = createWorkbenchMcp({
    toolHost,
    registry,
    name: 'demo-workbench',
    version,
    instructions: {
      title: '演示工作台',
      intro: '演示工作台：脚手架生成的最小工作台。',
      rules: ['只做本领域的事；状态快照用 demo_ping 取。'],
    },
  })
  attachMcpRoute(app, mcpHandler, { guard })

  /* 静态 UI 放最后注册：/api/*、/mcp 先注册先命中。
     embed.js 与 visibility.js 由内核呈现面提供（适配器在 setup 之后挂载），UI 目录不要自带同名文件。 */
  app.static('/', uiDir)

  return { app, registry, mountPath, async close() { try { await app.close() } catch { /* 已关闭 */ } } }
}
