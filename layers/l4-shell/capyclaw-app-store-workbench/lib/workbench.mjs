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
import { createRegistry, createLocalSource, createHttpSource, createUrlBackend } from './sources.mjs'
import { createStore, defaultStatePath } from './store.mjs'
import { createManifestReader, defaultDataRoots, resolveManifestRoots } from './datadirs.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_UI_DIR = path.join(HERE, '..', 'ui')
const CONTRACT_VERSION = '0.1.0'
/** 在线目录缺省地址（DSH 插件市场索引 format-1；也兼容旧的 {apps:[...]} 目录形状）。
 *  可用 config.catalogUrl / 环境变量 APP_STORE_CATALOG_URL 覆盖，config.catalogUrl === false 关闭。 */
export const DEFAULT_CATALOG_URL = 'https://capyclaw.com/api/client/dsh-market/index.json'
/** 云端安装后端缺省地址（套件 tgz 与 registry.json 同目录）；config.urlBackendBaseUrl 可覆盖。 */
export const DEFAULT_URL_BACKEND_BASE_URL = 'https://capyclaw.com/packages/capyclaw/'
/** 业务错误码 → HTTP 状态：参数/目录类 400；没有可安装包 501；版本不兼容/有依赖者/商店自身/已在进行 409；
 * profile 锁定或被占用 423（可重试）；宿主缺执行端口或 DSH CLI 500；pnpm 失败 / 校验未通过 502；超时 504。 */
const URL_BACKEND_STATUS = {
  BAD_ARGUMENT: 400, DOWNLOAD_FAILED: 400, NO_PACKAGE: 501, NO_BACKEND: 501, ALREADY_INSTALLED: 409, NOT_INSTALLED: 409,
  INCOMPATIBLE_DSH: 409, BUNDLE_REJECTED: 409, DEPENDENTS: 409, STORE_SELF: 409, OP_IN_PROGRESS: 409, INTEGRITY_MISMATCH: 409,
  PROFILE_LOCKED: 423, PROFILE_BUSY: 423, TARBALL_UNREACHABLE: 502,
  NO_EXEC_PORT: 500, DSH_CLI_MISSING: 500, DSH_CLI_FAILED: 502, PNPM_FAILED: 502, VERIFY_FAILED: 502, PLUGIN_MANAGER_FAILED: 502, DSH_CLI_TIMEOUT: 504,
}
/** /api/status 的能力标记（追加 hotApply 表示已接入宿主 pluginManager 热应用）。 */
const SNAPSHOT_CAPABILITIES = ['installNormalize', 'diagnostics', 'ops', 'catalogSchema', 'permissions']

/** 失败响应里要下发的诊断字段（不整段下发 stdout）：让 UI/AI 看到 DSH 原话、是否可重试、怎么修、是否已回滚。 */
function diagnosticsOf(error) {
  const out = {}
  for (const key of ['kind', 'retryable', 'remedy', 'restored', 'diagnosticsLog', 'exitCode', 'detail', 'verify', 'consistency', 'rollback', 'steps', 'pnpmMayStillRun', 'dependents', 'op', 'phase', 'required', 'running', 'application', 'managerError']) {
    if (error?.[key] !== undefined) out[key] = error[key]
  }
  if (error?.stderr) out.stderrTail = String(error.stderr).trim().slice(-1500)
  return out
}

/** 浏览上报地址：只有旧版商店目录（/store/catalog.json、/store/index、/store/）有 /api/view 端点，
 *  映射到同前缀的 api/view；query/hash 原样透传（统计服务按 path 匹配）。
 *  新的 DSH 市场索引（…/api/client/dsh-market/index.json）没有上报端点，返回 null（不要 POST 到错误 URL）。 */
export function viewReportUrl(catalogUrl) {
  if (!catalogUrl || typeof catalogUrl !== 'string') return null
  const q = catalogUrl.search(/[?#]/)
  const base = q < 0 ? catalogUrl : catalogUrl.slice(0, q)
  const tail = q < 0 ? '' : catalogUrl.slice(q)
  let pathname
  try { pathname = new URL(base).pathname } catch { return null }
  const isLegacy = /\/store\/catalog\.json$/.test(pathname) || /\/store\/index$/.test(pathname) || /\/store\/$/.test(pathname)
  if (!isLegacy) return null
  const head = /\/store\/catalog\.json$/.test(pathname) ? base.slice(0, -'catalog.json'.length) : `${base.slice(0, base.lastIndexOf('/') + 1)}`
  return `${head}api/view${tail}`
}

/** 匿名上报一次浏览：fire-and-forget POST {id}，3s 超时，失败静默（永不 reject）。
 *  超时用 Promise.race 兜底：即使 fetchImpl 不响应 AbortSignal 也不会悬挂。 */
export function reportView(url, id, { fetchImpl = globalThis.fetch, timeoutMs = 3000, log = console } = {}) {
  if (!url || typeof fetchImpl !== 'function') return Promise.resolve(false)
  const controller = new AbortController()
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(Object.assign(new Error(`浏览上报超时（${timeoutMs}ms）`), { name: 'AbortError' })) }, timeoutMs)
    timer.unref?.()
  })
  timeout.catch(() => {})
  return Promise.resolve()
    .then(() => Promise.race([
      fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }), signal: controller.signal }),
      timeout,
    ]))
    .then(() => true)
    .catch((e) => { log?.warn?.(`[app-store] 浏览上报失败（忽略）：${e?.message || e}`); return false })
    .finally(() => { if (timer) clearTimeout(timer) })
}

/**
 * 必须同步返回 { app, registry }。
 * @param {{ toolHost: object, serviceHost: object, config?: object, spawn?: Function|null, pluginManager?: object|null }} deps
 */
export function createStoreWorkbench({ toolHost, serviceHost, config = {}, spawn = null, pluginManager = null }) {
  if (!toolHost) throw new Error('[app-store] 缺少 toolHost（宿主注入的共享工具面）')
  if (!serviceHost) throw new Error('[app-store] 缺少 serviceHost（宿主注入的共享 HTTP 服务）')
  const mountPath = config.mountPath || '/capyclaw/store'
  const version = config.version || '0.1.0'
  const uiDir = config.uiDir || DEFAULT_UI_DIR
  const log = config.log || console

  /* 清单读取（依赖注入接缝）：清单根只来自 config.manifestRoots 或 CAPYCLAW_APP_MANIFEST_ROOTS；
   * 不做仓库根/兄弟目录探测，没给根时返回空，商店按安装时快照工作。 */
  const manifestRoots = resolveManifestRoots({ manifestRoots: config.manifestRoots })
  const manifestReader = createManifestReader({ manifestRoots, profileDir: config.profileDir || process.env.DSH_PROFILE_DIR || null, log })

  /* 依赖倒置接缝：信息源 / 安装后端注册表。目录 = 在线源（优先）+ 本地源合并；
   * 安装后端只有 capyclaw-url：优先宿主注入的 pluginManager（installBundle/removeBundle，DSH 0.3.0-rc.5+
   * 自带 HMR，applied 即热生效 / restart-required 需重启）；pluginManager 缺席时回退
   * `dsh plugin --profile <p> add <tarball URL>` / `dsh plugin remove <包名>`（CLI 路径需重启 DSH 生效）。
   * 平台只提供目录/命令，不下载、不解压、不存插件本体）。
   * 没有模拟安装后端：目录里没有可安装包的 app → NO_PACKAGE。 */
  const sources = createRegistry()
  /* 在线目录：先注册 → 先到先得去重时在线优先。catalogUrl===false 关闭；缺省走 capyclaw.com。
   * 缓存快照放 statePath 同目录（profile:plugin-data/app-store/catalog-cache.json，属清单声明的数据空间）。 */
  const catalogUrl = config.catalogUrl === false
    ? false
    : (config.catalogUrl || process.env.APP_STORE_CATALOG_URL || DEFAULT_CATALOG_URL)
  let httpSource = null
  if (catalogUrl) {
    const stateFile = config.statePath || defaultStatePath(config.profileDir)
    httpSource = sources.register(createHttpSource({
      url: catalogUrl,
      cachePath: config.catalogCachePath === undefined ? path.join(path.dirname(stateFile), 'catalog-cache.json') : config.catalogCachePath,
      timeoutMs: config.catalogTimeoutMs,
      fetchImpl: config.fetchImpl,
      log,
    }))
  }
  sources.register(createLocalSource({ catalogPath: config.catalogPath }))
  const backends = createRegistry()
  const fetchImpl = config.fetchImpl === undefined ? globalThis.fetch : config.fetchImpl
  /* 云端安装后端：profileDir 与 store 同一规则（宿主注入 → DSH_PROFILE_DIR → ~/.dsh）；
   * 平台不存包——有宿主 pluginManager 时把 tarball URL 交给 installBundle 热应用，缺席时回退 `dsh plugin add`。
   * dshBin 缺省 `dsh`（可用 config.dshBin / 环境 DSH_CLI / DSH_BIN 覆盖；Windows 为 dsh.cmd）。
   * config.urlBackend === false 关闭。 */
  let urlBackend = null
  if (config.urlBackend !== false) {
    const profileDir = config.profileDir || process.env.DSH_PROFILE_DIR || null
    urlBackend = backends.register(createUrlBackend({
      baseUrl: config.urlBackendBaseUrl || DEFAULT_URL_BACKEND_BASE_URL,
      profileDir,
      profile: config.profileName || (profileDir ? path.basename(path.resolve(profileDir)) : undefined),
      pluginManager,
      dshBin: config.dshBin || null,
      dshArgs: Array.isArray(config.dshArgs) ? config.dshArgs : [],
      spawn: spawn || config.spawn || null,
      timeoutMs: config.installTimeoutMs,
      log,
    }))
  }
  const onlineMeta = () => { try { return httpSource ? httpSource.meta() : null } catch { return null } }
  /* 匿名浏览上报：config.reportViews !== false 且在线目录开启时，向 <catalog 源 base>/api/view 上报；
   * 同一页面会话内同一 app 只报一次，失败静默。 */
  const viewUrl = config.reportViews === false ? null : viewReportUrl(catalogUrl || null)
  const reportedViews = new Set()

  const store = createStore({
    sources,
    backends,
    statePath: config.statePath,
    profileDir: config.profileDir,
    enabledSources: config.sources,
    enabledBackends: config.backends,
    readDataDirs: config.readDataDirs || manifestReader.readDataDirs,
    readSurface: config.readSurface || manifestReader.readSurface,
    readPermissions: config.readPermissions || manifestReader.readPermissions,
    dataRoots: config.dataRoots || defaultDataRoots(config.profileDir),
    fetchImpl,
    onView: (id) => {
      if (!viewUrl || reportedViews.has(id)) return
      reportedViews.add(id)
      reportView(viewUrl, id, { fetchImpl, log })
    },
    log,
  })

  const snapshot = () => ({
    suite: 'app-store', mountPath, version, uptimeSeconds: Math.round(process.uptime()), online: onlineMeta(),
    /* installMode：cloud=有 capyclaw-url 安装后端（优先 pluginManager 热应用，缺席回退 dsh plugin add/remove）；none=后端被关闭，只能看目录。 */
    installMode: urlBackend ? 'cloud' : 'none',
    hotApply: Boolean(urlBackend?.hotApply),
    backends: backends.list().map((b) => ({ id: b.id, title: b.title, kind: b.kind })),
    profile: urlBackend?.profile || null,
    dshHome: urlBackend?.dshHome || null,
    viewReport: viewUrl ? { url: viewUrl, enabled: true } : { url: null, enabled: false },
    /* 能力标记（供 UI / 排查确认新代码已加载）：installNormalize=并发互斥+broken 重装+失败自动回滚；diagnostics=失败分类与结构化透出；ops=/api/ops 进行中操作；hotApply=已接入宿主 pluginManager 热应用。 */
    capabilities: [...SNAPSHOT_CAPABILITIES, ...(urlBackend?.hotApply ? ['hotApply'] : [])],
  })

  const registry = toolHost.createRegistry(createStoreCapabilities({ toolHost, store }), { domain: 'app-store', routing: ROUTING })

  const app = serviceHost.createApp({ id: 'app-store-workbench', title: '应用商店', version, contractVersion: CONTRACT_VERSION })
  const guard = (handler) => async (req, res, u) => {
    try {
      await handler(req, res, u)
    } catch (error) {
      const code = error?.code || 'INTERNAL'
      send(req, res, httpStatusFor(code, { BAD_JSON: 400, BODY_TOO_LARGE: 413, CLIENT_ABORTED: 499, NOT_FOUND: 404, ...URL_BACKEND_STATUS }, 502), {
        ok: false, code, error: error?.message || String(error), ...diagnosticsOf(error),
      })
    }
  }

  /* 进行中的安装/卸载（UI 轮询显示真实阶段；同一 app 重复点击会被 OP_IN_PROGRESS 拒绝）。 */
  app.get('/api/ops', guard(async (req, res) => {
    send(req, res, 200, { ok: true, ops: store.inflightOps() })
  }))

  app.get('/api/status', guard(async (req, res) => {
    /* 先确保各源已拉过一次（首次会触发在线 fetch，之后走内存快照），online.count 才有意义。 */
    await store.listApps()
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
    /* catalog：目录规范报告（只列有问题的条目）；UI 可据此标「条目不完整」。 */
    send(req, res, 200, { ok: true, apps, catalog: await store.catalogReport() })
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

  /* 安装/卸载预览（只读）：UI 与工具面在确认前先看「将发生什么」。 */
  const idRoute = (handler) => guard(async (req, res, u) => {
    const p = u?.searchParams || new URL(req.url, 'http://localhost').searchParams
    const id = p.get('id')
    if (!id) { send(req, res, 400, { ok: false, code: 'BAD_ARGUMENT', error: '缺少 id' }); return }
    send(req, res, 200, { ok: true, ...(await handler(id)) })
  })
  app.get('/api/install-preview', idRoute((id) => store.installPreview(id)))
  app.get('/api/uninstall-preview', idRoute((id) => store.uninstallPreview(id)))

  /* 浏览历史：UI 每次打开详情 POST /api/view {id}（记一次 + 可能匿名上报）；GET /api/history 读最近。 */
  app.post('/api/view', guard(async (req, res) => {
    const body = await readBody(req, 64 * 1024)
    if (!body || typeof body.id !== 'string' || !body.id) { send(req, res, 400, { ok: false, code: 'BAD_ARGUMENT', error: 'id 必须是非空字符串' }); return }
    send(req, res, 200, { ok: true, ...(await store.recordView(body.id)) })
  }))
  app.get('/api/history', guard(async (req, res) => {
    send(req, res, 200, { ok: true, ...(await store.history()) })
  }))

  app.post('/api/install', guard(async (req, res) => {
    const body = await readBody(req, 64 * 1024)
    if (!body || typeof body.id !== 'string') { send(req, res, 400, { ok: false, code: 'BAD_ARGUMENT', error: 'id 必须是字符串' }); return }
    const stages = []
    const { app: installed, record } = await store.install(body.id, {
      report: (stage, pct) => stages.push({ stage, pct }),
    })
    send(req, res, 200, {
      ok: true, app: installed, record, stages,
      needsRestart: record.needsRestart !== false,
      hotEffectConfirmed: record.hotEffectConfirmed === true,
      restartReason: record.restartReason || null,
    })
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
        '目录来自在线源（capyclaw.com）+ 本地源合并，同 id 在线优先；appstore_sources 看 stale/error 判断是否在用缓存。',
        '安装/卸载前先跑 appstore_install_preview / appstore_uninstall_preview（只读），把「将发生什么」（包、版本、大小、写入项 / 依赖者、数据目录）给用户确认，再执行 appstore_install / appstore_uninstall。安装与卸载都是写动作，必须先经用户确认。',
        'appstore_install 是真安装：install.backend==="capyclaw-url" 的 app 先预检（HEAD 确认套件包可下载、engines.dsh 兼容），再优先调用宿主 pluginManager.installBundle 热应用（HMR；支持时 applied 立即生效，restart-required 需重启）；宿主不支持热重载时回退 DSH 自己的命令 `dsh plugin --profile <当前 profile> add <套件包地址>`（需重启 DSH 生效）。装后校验（包版本 + 启用列表），以返回的 needsRestart / hotEffectConfirmed / restartReason 为准；卸载优先 pluginManager.removeBundle，缺席时回退 `dsh plugin --profile <当前 profile> remove <包名>`。平台只提供目录与命令，不保存插件本体。没有可安装包的 app 报 NO_PACKAGE，没有模拟安装。',
        '安装状态（installState）以 profile 为唯一事实：enabled/已启用、disabled/已停用（到插件管理里启用，商店不提供启用按钮）、broken/损坏、not-installed、unknown；pending-restart 不再由商店推导（是否需要重启看操作回执 needsRestart / hotEffectConfirmed）。商店的安装记录只说明怎么装的，不决定 installed。',
        '失败按 code 如实上报：NO_PACKAGE（目录条目没有可安装包）、INCOMPATIBLE_DSH（运行中的 DSH 版本不满足 engines.dsh）、DOWNLOAD_FAILED（套件包不可下载）、PLUGIN_MANAGER_FAILED（宿主插件管理器安装/卸载失败，看 managerError/application）、NO_EXEC_PORT（宿主缺 os.exec 端口）、DSH_CLI_MISSING（找不到 dsh 命令，请用户设 DSH_CLI 或加 PATH）、DSH_CLI_FAILED（dsh/pnpm 退出非 0，看 error 里的退出码与 stderr 尾部）、VERIFY_FAILED（命令跑完但装后/卸后校验未通过，未自动回滚）、DEPENDENTS（有其它已启用 bundle 依赖它，卸载被拒）、STORE_SELF（不能卸载商店自身）、DSH_CLI_TIMEOUT（超时，可重试一次）。不要伪造成功。',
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
