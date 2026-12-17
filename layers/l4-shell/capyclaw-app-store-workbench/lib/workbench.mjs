/**
 * 可单测的业务运行时：工具面（registry）+ HTTP 面（service-host app）+ MCP 入口 + 静态 UI。
 * 商店核心只经 sources/backends 注册表消费信息源与安装后端（依赖倒置）。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { httpStatusFor, readBody, send } from '@capyclaw/plugin-kit/service/http'
import { attachMcpRoute, createWorkbenchMcp } from '@capyclaw/suite-kit/mcp'
import { ROUTING } from './routing.mjs'
import { createStoreCapabilities } from './tools.mjs'
import { createRegistry, createLocalDemoSource, createLocalDemoBackend } from './sources.mjs'
import { createStore } from './store.mjs'
import { createManifestReader, defaultDataRoots, resolveRepoRoot } from './datadirs.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_UI_DIR = path.join(HERE, '..', 'ui')
const CONTRACT_VERSION = '0.1.0'

/**
 * 必须同步返回 { app, registry }。
 * @param {{ toolHost: object, serviceHost: object, config?: object }} deps
 */
export function createStoreWorkbench({ toolHost, serviceHost, config = {} }) {
  if (!toolHost) throw new Error('[app-store] 缺少 toolHost（宿主注入的共享工具面）')
  if (!serviceHost) throw new Error('[app-store] 缺少 serviceHost（宿主注入的共享 HTTP 服务）')
  const mountPath = config.mountPath || '/capyclaw/store'
  const version = config.version || '0.1.0'
  const uiDir = config.uiDir || DEFAULT_UI_DIR
  const log = config.log || console

  /* 清单读取（依赖注入接缝）：repoRoot 优先 config，其次 cwd，再从模块位置向上找仓库根。
   * 先工作区真源 layers/l3-suites/<id>/capyclaw.app.json，回退拼装产物 artifacts。 */
  const repoRoot = resolveRepoRoot({ repoRoot: config.repoRoot, moduleDir: HERE })
  const manifestReader = createManifestReader({ repoRoot, log })

  /* 依赖倒置接缝：信息源 / 安装后端注册表。内置本地 demo；配置可换/加实现。 */
  const sources = createRegistry()
  sources.register(createLocalDemoSource({ catalogPath: config.catalogPath }))
  const backends = createRegistry()
  backends.register(createLocalDemoBackend({ stageDelayMs: config.stageDelayMs }))

  const store = createStore({
    sources,
    backends,
    statePath: config.statePath,
    profileDir: config.profileDir,
    enabledSources: config.sources,
    enabledBackends: config.backends,
    readDataDirs: config.readDataDirs || manifestReader.readDataDirs,
    readSurface: config.readSurface || manifestReader.readSurface,
    dataRoots: config.dataRoots || defaultDataRoots(config.profileDir),
    log,
  })

  const snapshot = () => ({ suite: 'app-store', mountPath, version, uptimeSeconds: Math.round(process.uptime()) })

  const registry = toolHost.createRegistry(createStoreCapabilities({ toolHost, store }), { domain: 'app-store', routing: ROUTING })

  const app = serviceHost.createApp({ id: 'app-store-workbench', title: '应用商店', version, contractVersion: CONTRACT_VERSION })
  const guard = (handler) => async (req, res, u) => {
    try {
      await handler(req, res, u)
    } catch (error) {
      const code = error?.code || 'INTERNAL'
      send(req, res, httpStatusFor(code, { BAD_JSON: 400, BODY_TOO_LARGE: 413, CLIENT_ABORTED: 499, NOT_FOUND: 404, ALREADY_INSTALLED: 409, NOT_INSTALLED: 409, NO_BACKEND: 501 }, 502), {
        ok: false, code, error: error?.message || String(error),
      })
    }
  }

  app.get('/api/status', guard(async (req, res) => {
    send(req, res, 200, { ok: true, ...snapshot() })
  }))

  /* 目录：query/tag/installedOnly 过滤；AI 工具面与 UI 读同一份。 */
  app.get('/api/catalog', guard(async (req, res, u) => {
    const p = u?.searchParams || new URL(req.url, 'http://localhost').searchParams
    const apps = await store.listApps({
      query: p.get('query') || undefined,
      tag: p.get('tag') || undefined,
      installedOnly: p.get('installedOnly') === '1',
    })
    send(req, res, 200, { ok: true, apps })
  }))

  app.get('/api/app', guard(async (req, res, u) => {
    const p = u?.searchParams || new URL(req.url, 'http://localhost').searchParams
    const id = p.get('id')
    if (!id) { send(req, res, 400, { ok: false, code: 'BAD_ARGUMENT', error: '缺少 id' }); return }
    const app_ = await store.getApp(id)
    if (!app_) { send(req, res, 404, { ok: false, code: 'NOT_FOUND', error: `目录中没有这个 app：${id}` }); return }
    send(req, res, 200, { ok: true, app: app_ })
  }))

  app.get('/api/state', guard(async (req, res) => {
    send(req, res, 200, { ok: true, ...(await store.snapshot()) })
  }))

  /* 数据空间预览：只信清单声明目录；同 guard 同错误形状（缺 id 400 / 未知 404）。 */
  app.get('/api/app-data', guard(async (req, res, u) => {
    const p = u?.searchParams || new URL(req.url, 'http://localhost').searchParams
    const id = p.get('id')
    if (!id) { send(req, res, 400, { ok: false, code: 'BAD_ARGUMENT', error: '缺少 id' }); return }
    send(req, res, 200, { ok: true, ...(await store.appData(id)) })
  }))

  app.post('/api/install', guard(async (req, res) => {
    const body = await readBody(req, 64 * 1024)
    if (!body || typeof body.id !== 'string') { send(req, res, 400, { ok: false, code: 'BAD_ARGUMENT', error: 'id 必须是字符串' }); return }
    const stages = []
    const { app: installed, record } = await store.install(body.id, {
      report: (stage, pct) => stages.push({ stage, pct }),
    })
    send(req, res, 200, { ok: true, app: installed, record, stages })
  }))

  app.post('/api/uninstall', guard(async (req, res) => {
    const body = await readBody(req, 64 * 1024)
    if (!body || typeof body.id !== 'string') { send(req, res, 400, { ok: false, code: 'BAD_ARGUMENT', error: 'id 必须是字符串' }); return }
    if (body.purgeData !== undefined && typeof body.purgeData !== 'boolean') { send(req, res, 400, { ok: false, code: 'BAD_ARGUMENT', error: 'purgeData 必须是布尔' }); return }
    send(req, res, 200, { ok: true, ...(await store.uninstall(body.id, { purgeData: body.purgeData === true })) })
  }))

  /* 独立清除数据（手机同款）：只删清单声明目录，不卸载。 */
  app.post('/api/purge-data', guard(async (req, res) => {
    const body = await readBody(req, 64 * 1024)
    if (!body || typeof body.id !== 'string') { send(req, res, 400, { ok: false, code: 'BAD_ARGUMENT', error: 'id 必须是字符串' }); return }
    send(req, res, 200, { ok: true, ...(await store.purgeData(body.id)) })
  }))

  app.post('/api/order', guard(async (req, res) => {
    const body = await readBody(req, 64 * 1024)
    if (!body || !Array.isArray(body.order)) { send(req, res, 400, { ok: false, code: 'BAD_ARGUMENT', error: 'order 必须是数组' }); return }
    send(req, res, 200, { ok: true, ...(await store.setOrder(body.order)) })
  }))

  /* 主区展示墙：顺序/隐藏/恢复。与 api/order 同 guard 同错误形状；只改展示，不卸载。 */
  app.post('/api/wall-order', guard(async (req, res) => {
    const body = await readBody(req, 64 * 1024)
    if (!body || !Array.isArray(body.order)) { send(req, res, 400, { ok: false, code: 'BAD_ARGUMENT', error: 'order 必须是数组' }); return }
    send(req, res, 200, { ok: true, ...(await store.setWallOrder(body.order)) })
  }))

  app.post('/api/wall-hide', guard(async (req, res) => {
    const body = await readBody(req, 64 * 1024)
    if (!body || typeof body.id !== 'string' || !body.id) { send(req, res, 400, { ok: false, code: 'BAD_ARGUMENT', error: 'id 必须是非空字符串' }); return }
    send(req, res, 200, { ok: true, ...(await store.hideFromWall(body.id)) })
  }))

  app.post('/api/wall-unhide', guard(async (req, res) => {
    const body = await readBody(req, 64 * 1024)
    if (!body || typeof body.id !== 'string' || !body.id) { send(req, res, 400, { ok: false, code: 'BAD_ARGUMENT', error: 'id 必须是非空字符串' }); return }
    send(req, res, 200, { ok: true, ...(await store.unhideFromWall(body.id)) })
  }))

  app.post('/api/refresh', guard(async (req, res) => {
    send(req, res, 200, { ok: true, ...(await store.refreshSources()) })
  }))

  /* MCP 入口：AI 经 /mcp 调用上面这张工具表（AI 安装通道）。 */
  const mcpHandler = createWorkbenchMcp({
    toolHost,
    registry,
    name: 'app-store-workbench',
    version,
    instructions: {
      title: '应用商店',
      intro: '社区 app-suite 的目录/简介/安装/卸载/展示管理。新任务先读简介判断能否靠安装新插件解决。',
      rules: [
        '安装前先 appstore_catalog / appstore_detail 读 intro 确认匹配；目录没有匹配就说不适用。',
        '当前为本地演示后端：不联网、不影响主系统；真实后端接入后同工具面不变。',
        '已安装 suite 的领域操作直接进对应领域，不要绕商店。',
      ],
    },
  })
  attachMcpRoute(app, mcpHandler, { guard })

  /* 静态 UI 放最后注册：/api/*、/mcp 先注册先命中。 */
  app.static('/', uiDir)

  return {
    app,
    registry,
    mountPath,
    store,
    async close() { try { await app.close() } catch { /* 已关闭 */ } },
  }
}
