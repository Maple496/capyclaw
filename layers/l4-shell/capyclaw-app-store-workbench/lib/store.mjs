/**
 * 商店核心：只依赖 sources.mjs 的两个注册表（信息源 / 安装后端），不依赖具体来源。
 * 状态（安装记录 + 展示顺序）持久化到 statePath（默认 <profileDir>/plugin-data/app-store/state.json，
 * 数据空间声明 profile:plugin-data/app-store）；首次加载时从旧 ~/.dsh/.capyclaw/app-store-state.json
 * 一次性整体复制迁移（旧文件保留不删）。
 *
 * 安装状态以 profile 为唯一事实（install-state.mjs）：installed 只由 profile 的 dsh.profile.bundles +
 * node_modules + dependencies 推导；state.json 的安装记录/排序只作历史与展示顺序，**不参与任何判定**
 * （/api/state 的 installed/order 也是经 view 实时从 profile 投影）。
 * 没有模拟安装：启动时清掉旧的 local-demo / simulated 记录（纯历史清理）；没有可安装包的目录条目 → NO_PACKAGE。
 * 预览/安装/卸载/排序的「已装没装」全部经 getApp → view → installStateReader.view（唯一判定入口）。
 * UI / 工具面 / HTTP 面读同一份核心（单一事实来源）。
 * 数据空间：只信清单 lifecycle.dataDirs 声明——安装时快照声明，卸载可选 purgeData 只删声明目录，
 * appData 预览体积，purgeData 独立清除数据。
 */
import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { defaultDataRoots, dirBytes, sanitizeDataDirs } from './datadirs.mjs'
import { createInstallState, scanDependents, storeSelfReason, bundleMatches, packageCandidates } from './install-state.mjs'
import { createHistory } from './history.mjs'
import { validateCatalog } from './catalog-validate.mjs'
import { normalizeDeclaredPermissions, mergePermissions } from './permissions.mjs'

/** 默认状态文件：<profileDir>/plugin-data/app-store/state.json。
 * profileDir 由宿主注入（profileContext.dir）；回退 DSH_PROFILE_DIR || ~/.dsh。 */
export function defaultStatePath(profileDir) {
  const base = profileDir || process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh')
  return path.join(base, 'plugin-data', 'app-store', 'state.json')
}

/** 旧状态文件位置（只作迁移源；旧文件保留不删）。 */
function legacyStatePath() {
  const base = process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh')
  return path.join(base, '.capyclaw', 'app-store-state.json')
}

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra })

/** 目录条目是否带可安装包（install.tarball 或 install.file）。 */
export function hasInstallPackage(app) {
  const spec = app?.install || {}
  return typeof spec.tarball === 'string' && !!spec.tarball || typeof spec.file === 'string' && !!spec.file
}

/**
 * @param {{ sources: object, backends: object, statePath?: string, profileDir?: string,
 *           legacyStatePath?: string, log?: object,
 *           enabledSources?: string[], enabledBackends?: string[],
 *           readDataDirs?: (id: string) => Promise<Array<{scope: string, path: string}>>,
 *           readSurface?: (id: string) => Promise<string|null>,
 *           readPermissions?: (id: string, opts?: { packageName?: string|null }) => Promise<Array<{id: string, title?: string, risk?: string, via?: string|null}>>,
 *           dataRoots?: { home: string, profile: string },
 *           installState?: object, history?: object, fetchImpl?: Function|null,
 *           onView?: (id: string) => void }} deps
 */
export function createStore({ sources, backends, statePath, profileDir, legacyStatePath: legacyOverride, log = console, enabledSources, enabledBackends, readDataDirs, readSurface, readPermissions, dataRoots, installState, history, fetchImpl = globalThis.fetch, onView } = {}) {
  if (!sources || !backends) throw new Error('[app-store] 需要 sources 与 backends 注册表')
  const file = statePath || defaultStatePath(profileDir)
  /* 仅走默认路径才做旧→新一次性迁移；显式 statePath（测试/自定义位置）不碰旧文件。 */
  const legacy = statePath ? null : (legacyOverride || legacyStatePath())
  const roots = dataRoots || defaultDataRoots(profileDir)
  const readDirs = typeof readDataDirs === 'function' ? readDataDirs : async () => []
  const readSurf = typeof readSurface === 'function' ? readSurface : async () => null
  const readPerms = typeof readPermissions === 'function' ? readPermissions : null
  const installStateReader = installState || createInstallState({ profileDir: profileDir || null, log })
  const historyStore = history || createHistory({ filePath: path.join(path.dirname(file), 'history.json'), log })
  const listeners = new Set()
  let state = { installed: {}, order: [], wallOrder: [], wallHidden: [] }
  let loaded = false

  const emit = (event) => { for (const fn of listeners) { try { fn(event) } catch (e) { log.warn?.('[app-store] listener', e) } } }

  /** 一次性迁移：清掉模拟安装时代的记录（backend 'local-demo' 或 simulated:true）。返回被清掉的 id。 */
  function dropSimulatedRecords() {
    const dropped = []
    for (const [id, record] of Object.entries(state.installed || {})) {
      if (record && (record.backend === 'local-demo' || record.simulated === true)) dropped.push(id)
    }
    for (const id of dropped) delete state.installed[id]
    if (dropped.length) state.order = state.order.filter((id) => !dropped.includes(id))
    return dropped
  }

  async function load() {
    if (loaded) return state
    /* 启动时一次性迁移：新文件不存在且旧文件存在 → 整体复制（registry 键一个不丢）；旧文件保留。 */
    if (legacy) {
      try {
        if (!existsSync(file) && existsSync(legacy)) {
          await fs.mkdir(path.dirname(file), { recursive: true })
          await fs.copyFile(legacy, file)
          log.info?.(`[app-store] 已迁移状态文件 ${legacy} → ${file}（旧文件保留）`)
        }
      } catch (e) { log.warn?.('[app-store] 状态文件迁移失败（按现有状态继续）：', e?.message || e) }
    }
    let hadFile = false
    try {
      state = JSON.parse(await fs.readFile(file, 'utf8'))
      hadFile = true
    } catch { state = { installed: {}, order: [], wallOrder: [], wallHidden: [] } }
    if (!state || typeof state !== 'object') state = {}
    if (!state.installed) state.installed = {}
    if (!Array.isArray(state.order)) state.order = []
    if (!Array.isArray(state.wallOrder)) state.wallOrder = []
    if (!Array.isArray(state.wallHidden)) state.wallHidden = []
    loaded = true
    const dropped = dropSimulatedRecords()
    if (dropped.length) {
      log.info?.(`[app-store] 已清除模拟安装时代的安装记录：${dropped.join(', ')}`)
      try { await persist() } catch (e) { log.warn?.('[app-store] 清除模拟安装记录后写回失败：', e?.message || e) }
    }
    return state
  }

  async function persist() {
    await fs.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8')
    await fs.rename(tmp, file)
  }

  function activeSources() {
    const all = sources.list()
    if (!enabledSources || !enabledSources.length) return all
    return all.filter((s) => enabledSources.includes(s.id))
  }

  function activeBackends() {
    const all = backends.list()
    if (!enabledBackends || !enabledBackends.length) return all
    return all.filter((b) => enabledBackends.includes(b.id))
  }

  /** 最近一次合并目录的规范校验报告（catalog() 每次刷新；只报告不拦截）。 */
  let lastCatalogReport = null

  async function catalog() {
    const lists = await Promise.all(activeSources().map((s) => s.listApps()))
    const merged = new Map()
    for (const list of lists) for (const app of list) if (!merged.has(app.id)) merged.set(app.id, app)
    const apps = [...merged.values()]
    lastCatalogReport = validateCatalog(apps)
    return apps
  }

  /** 目录规范报告：{ schema, entries, errorCount, warningCount, issues:[{id, sourceId, errors, warnings}] }（只列有问题的条目）。 */
  async function catalogReport() {
    await load()
    await catalog()
    return lastCatalogReport
  }

  /**
   * 唯一投影入口：installed / installState 只由 installStateReader（profile 真源）给出；
   * state.installed 只投影为 installRecord（展示「怎么装的」），绝不参与判定。
   * 读不到 profile → 'unknown'、installed:false（不报错）。每次实时读 profile，无缓存。
   */
  async function view(app) {
    const record = state.installed[app.id] || null
    let computed
    try { computed = await installStateReader.view(app) }
    catch (e) {
      log.warn?.('[app-store] 计算安装状态失败', app.id, e?.message || e)
      computed = { installState: 'unknown', installed: false }
    }
    const orderIndex = state.order.indexOf(app.id)
    return { ...app, ...computed, installRecord: record, orderIndex: orderIndex < 0 ? null : orderIndex }
  }

  /** 已安装 id 集合的唯一来源（profile 真源）：只经 view/listApps 的 computed.installed，不读 state.installed。 */
  async function installedIds() {
    return (await listApps({ installedOnly: true })).map((a) => a.id)
  }

  async function listApps({ query, tag, installedOnly } = {}) {
    await load()
    let apps = await Promise.all((await catalog()).map(view))
    if (installedOnly) apps = apps.filter((a) => a.installed)
    if (tag) apps = apps.filter((a) => (a.tags || []).includes(tag))
    if (query) {
      const q = String(query).toLowerCase()
      apps = apps.filter((a) => [a.name, a.id, a.tagline, a.intro, (a.tags || []).join(' '), (a.tools || []).join(' ')]
        .join(' ').toLowerCase().includes(q))
    }
    /* 已安装区按用户拖动的顺序；商店区：下载量降序 → 浏览量降序 → 名称（缺字段的排后面）。 */
    const metric = (a, key) => (a[key] === null || a[key] === undefined || !Number.isFinite(Number(a[key])) ? -1 : Number(a[key]))
    apps.sort((a, b) => {
      if (a.installed && b.installed) return (a.orderIndex ?? 999) - (b.orderIndex ?? 999)
      if (a.installed !== b.installed) return a.installed ? -1 : 1
      return (metric(b, 'downloads') - metric(a, 'downloads')) || (metric(b, 'views') - metric(a, 'views')) || String(a.name || a.id).localeCompare(String(b.name || b.id))
    })
    return apps
  }

  async function getApp(id) {
    await load()
    for (const source of activeSources()) {
      const app = await source.getApp(id)
      if (app) return view(app)
    }
    return null
  }

  function pickBackend(app) {
    const wanted = app?.install?.backend
    const pool = activeBackends()
    return (wanted && pool.find((b) => b.id === wanted && b.canInstall(app))) || pool.find((b) => b.canInstall(app)) || null
  }

  async function declaredDataDirs(id, record) {
    let declared = []
    try { declared = sanitizeDataDirs(await readDirs(id), log) } catch (e) { log.warn?.('[app-store] 读取 dataDirs 失败', e) }
    if (!declared.length && Array.isArray(record?.dataDirs)) declared = sanitizeDataDirs(record.dataDirs, log)
    return declared
  }

  /* ---------- 安装：预览 → 预检 → dsh plugin add → 校验 → 记录 ---------- */

  /**
   * 权限声明（安装预览用）：目录 permissions 字段优先（source=catalog），再并入套件清单推导（source=manifest，via=成员名）。
   * 两者都没有 → declared:false，预览与 UI 必须如实说「未声明」，不能当成「没有权限」。
   */
  async function resolvePermissions(app, record) {
    const fromCatalog = normalizeDeclaredPermissions(app.permissions).map((p) => ({ ...p, source: 'catalog' }))
    const fromManifest = []
    if (readPerms) {
      const pkg = record?.package || app.install?.package || app.package || null
      try { for (const p of await readPerms(app.id, { packageName: pkg })) fromManifest.push({ ...p, source: 'manifest' }) }
      catch (e) { log.warn?.('[app-store] 读取权限声明失败', app.id, e?.message || e) }
    }
    const list = mergePermissions(fromCatalog, fromManifest)
    const hasCatalog = list.some((p) => p.source === 'catalog')
    const hasManifest = list.some((p) => p.source === 'manifest')
    const note = hasCatalog && hasManifest ? '来自目录 permissions 与套件清单 requires.capabilities'
      : hasCatalog ? '来自目录 permissions 字段'
        : hasManifest ? '由套件清单的 requires.capabilities 推导（目录未声明 permissions）'
          : '目录与套件清单都没有声明权限'
    return { list, declared: list.length > 0, note }
  }

  /** 安装预览（只读，不发命令、不联网）：将发生什么。没有可安装包 → installable:false + code NO_PACKAGE。 */
  async function installPreview(id) {
    await load()
    const app = await getApp(id)
    if (!app) throw fail('NOT_FOUND', `目录中没有这个 app：${id}`)
    const backend = pickBackend(app)
    const record = state.installed[id] || null
    const dataDirs = await declaredDataDirs(id, record)
    const permissions = await resolvePermissions(app, record)
    let code = null
    if (!hasInstallPackage(app)) code = 'NO_PACKAGE'
    /* 已装（enabled）→ ALREADY_INSTALLED；disabled（未启用）/ broken（包丢失）可重新安装启用，不拦。 */
    else if (app.installed && app.installState !== 'disabled' && app.installState !== 'broken') code = 'ALREADY_INSTALLED'
    else if (!backend) code = 'NO_BACKEND'
    let preview
    if (typeof backend?.preview === 'function') {
      preview = await backend.preview(app, { dataDirs })
    } else {
      const spec = app.install || {}
      preview = {
        app, package: spec.package || app.package || null, version: spec.version || app.version || null, tarball: spec.tarball || null,
        bytes: Number.isFinite(spec.bytes) ? spec.bytes : null, unpacked: app.size?.unpacked ?? spec.unpacked ?? null, profile: profileDir || null,
        engines: app.engines?.dsh ? { dsh: app.engines.dsh } : null, dataDirs, tools: app.tools || [], capabilities: app.capabilities || [],
        writes: ['node_modules/<pkg>', 'package.json dependencies', 'dsh.profile.bundles'],
      }
    }
    const hotApply = typeof preview?.hotApply === 'boolean' ? preview.hotApply : backend?.hotApply === true
    return { ...preview, hotApply, dataDirs, permissions: permissions.list, permissionsDeclared: permissions.declared, permissionsNote: permissions.note, installable: !code, code }
  }

  /* ---------- 并发互斥：同一 app 的安装/卸载同时只允许一个；不同 app 串行排队（DSH 的 profile 锁本来就会串行化，
   * 这里提前排队避免每个请求白等 120s 锁超时）。进行中的操作记录阶段，供 API/UI 查询。 ---------- */
  const inflight = new Map() /* id → { op, phase, startedAt, promise } */
  let queue = Promise.resolve()
  const queueRun = (fn) => { const next = queue.then(fn, fn); queue = next.catch(() => {}); return next }
  function beginOp(id, op) {
    const running = inflight.get(id)
    if (running) {
      throw fail('OP_IN_PROGRESS', `${running.op === 'install' ? '安装' : '卸载'}正在进行中（${running.phase || '开始'}，已 ${Math.round((Date.now() - running.startedAt) / 1000)}s），请等待它结束：${id}`, { op: running.op, phase: running.phase, startedAt: running.startedAt })
    }
    const entry = { op, phase: '排队中', startedAt: Date.now(), promise: null }
    inflight.set(id, entry)
    return entry
  }
  function endOp(id) { inflight.delete(id) }

  async function install(id, { report } = {}) {
    await load()
    const app = await getApp(id)
    if (!app) { throw fail('NOT_FOUND', `目录中没有这个 app：${id}`) }
    if (!hasInstallPackage(app)) { throw fail('NO_PACKAGE', `目录条目没有可安装包（install.backend=${app.install?.backend || '未声明'}，缺 install.tarball）：${id}`) }
    /* 已安装但不可用的两种状态都允许「重新安装」：
     *   broken（bundle 在启用列表但包丢失）→ 先摘掉残留声明再装；
     *   disabled（包在 node_modules/dependencies 但未启用）→ 直接重新装（pnpm add 会补回 dependencies + bundles + node_modules）。
     * enabled 仍是 ALREADY_INSTALLED。 */
    const reinstall = app.installed && (app.installState === 'broken' || app.installState === 'disabled')
    if (app.installed && !reinstall) { throw fail('ALREADY_INSTALLED', `已安装（${app.installState}）：${id}`) }
    const backend = pickBackend(app)
    if (!backend) { throw fail('NO_BACKEND', `没有可用安装后端：${id}`) }
    const entry = beginOp(id, 'install')
    const run = async () => {
      entry.phase = app.installState === 'broken' ? '清理残留后重装' : (app.installState === 'disabled' ? '重新启用' : '预检')
      if (app.installState === 'broken') {
        /* broken：包已不在 node_modules，只需摘掉 profile 里的启用/依赖项（pnpm remove 对缺失目录容忍），再走正常安装。 */
        const pkg = app.install?.package || app.package
        try { await backend.uninstall(app, { package: pkg }) } catch (e) { log.warn?.(`[app-store] broken 重装前清理失败（继续尝试安装）：${e?.message || e}`) }
        delete state.installed[id]
      }
      const wrappedReport = (stage, pct, extra) => { entry.phase = stage; report?.(stage, pct, extra) }
      try {
        const record = await backend.install(app, { report: wrappedReport, fetchImpl })
        entry.phase = '记录安装'
        /* 快照清单声明的数据目录（只存 scope+相对路径，不存绝对路径）；读不到→[]。 */
        record.dataDirs = await declaredDataDirs(id, null)
        if (reinstall) record.reinstalled = true
        state.installed[id] = record
        if (!state.order.includes(id)) state.order.push(id)
        /* 重新安装的工作台自动回到主区展示墙：之前被「从主区移除」的，不能因为重装还留在「已隐藏」里。 */
        const wallIds = new Set(await wallIdsFor(id))
        state.wallHidden = state.wallHidden.filter((x) => !wallIds.has(x))
        await persist()
        emit({ type: 'installed', id })
        return { app: await getApp(id), record }
      } finally { endOp(id) }
    }
    entry.promise = queueRun(run)
    return entry.promise
  }

  /** 进行中的安装/卸载（API/UI 轮询用）：[{ id, op, phase, elapsedMs }]。 */
  function inflightOps() {
    const now = Date.now()
    return [...inflight.entries()].map(([id, e]) => ({ id, op: e.op, phase: e.phase, elapsedMs: now - e.startedAt }))
  }

  /* ---------- 卸载：预览（依赖者/受保护）→ dsh plugin remove → 校验 → 清理 ---------- */

  async function wallIdsFor(id) {
    /* 墙孤儿清理：实证墙 id 为 `${id}-workbench`（state.wallOrder），同时尊重 manifest.surface 声明。 */
    let surface = null
    try { surface = await readSurf(id) } catch { /* 读不到按缺省 */ }
    return [...new Set([`${id}-workbench`, ...(surface ? [surface] : [])])]
  }

  /**
   * 卸载预览（只读）：目标包、依赖者（profile 启用列表里其它 bundle 的依赖/requires/dsh-suite.json 引用它）、
   * 受保护（商店自身 STORE_SELF / 有依赖者 DEPENDENTS）、数据目录体积、将移除什么。
   */
  async function uninstallPreview(id) {
    await load()
    const app = await getApp(id)
    if (!app) throw fail('NOT_FOUND', `目录中没有这个 app：${id}`)
    if (!app.installed) throw fail('NOT_INSTALLED', `未安装：${id}`)
    const record = state.installed[id] || null
    const pkg = record?.package || app.install?.package || app.package || null
    const data = await appData(id)
    let profileState
    try { profileState = await installStateReader.context() } catch (e) { profileState = { ok: false, error: e?.message || String(e) } }
    const suite = app.install?.suite || record?.suite || null
    const targetBundles = profileState.ok ? profileState.bundles.filter((b) => bundleMatches(b, [pkg], suite)) : []
    let dependents = []
    if (profileState.ok && pkg) {
      try { dependents = await scanDependents(profileState, { package: pkg, suite, excludeBundles: targetBundles }) }
      catch (e) { log.warn?.('[app-store] 依赖者扫描失败', e?.message || e) }
    }
    /* 受保护：包名候选（记录 / 目录 install.package / app.package）任一是商店自身即 STORE_SELF。 */
    const reason = [pkg, ...packageCandidates(app, record)].some((name) => storeSelfReason(name)) ? 'STORE_SELF' : (dependents.length ? 'DEPENDENTS' : null)
    const backend = (record && backends.get(record.backend)) || pickBackend(app)
    /* 本地 link: 开发包卸载走本地链接分支（不走 pluginManager），即便后端接入了宿主管理器也不算热卸载。 */
    const depSpec = profileState.ok ? profileState.dependencies?.[pkg] : null
    const isLinked = typeof depSpec === 'string' && depSpec.startsWith('link:')
    const hotApply = !isLinked && backend?.hotApply === true
    return {
      id, app, package: pkg, version: record?.version || app.version || null,
      profile: profileState.profileDir || profileDir || null, profileReadable: !!profileState.ok,
      enabledBundles: targetBundles, dependents, protected: !!reason, reason,
      dataDirs: data.dirs, totalBytes: data.totalBytes,
      wallIds: await wallIdsFor(id),
      removes: [`node_modules/${pkg}`, 'package.json dependencies', 'dsh.profile.bundles'],
      hotApply,
      needsRestartNote: '支持 HMR 热重载时立即生效；否则重启 DSH 后生效',
    }
  }

  async function uninstall(id, { purgeData = false } = {}) {
    await load()
    const preview = await uninstallPreview(id)
    if (preview.protected) {
      const detail = preview.reason === 'STORE_SELF'
        ? '不能卸载应用商店自身'
        : `以下已启用的 bundle 依赖 ${preview.package}：${preview.dependents.map((d) => `${d.bundle}${d.via?.length ? `（${d.via.join('/')}）` : ''}`).join('、')}`
      throw fail(preview.reason, `卸载被拒绝（${preview.reason}）：${detail}`, { dependents: preview.dependents })
    }
    const entry = beginOp(id, 'uninstall')
    const run = async () => {
      try {
        const { app } = preview
        const record = state.installed[id]
        const backend = (record && backends.get(record.backend)) || pickBackend(app)
        entry.phase = preview.hotApply ? '调用宿主插件管理器卸载' : (backend?.hotApply ? '本地链接卸载' : '运行 dsh plugin remove')
        let result = {}
        if (backend) result = await backend.uninstall(app, record || { package: preview.package }) || {}
        else if (preview.profileReadable) throw fail('NO_BACKEND', `该 app 在 profile 里但没有可用的卸载后端：${id}`)
        entry.phase = '清理商店记录'
        let purged = []
        let totalBytes = 0
        let errors = []
        if (purgeData) {
          ;({ purged, totalBytes, errors } = await purgeDeclared(preview.dataDirs))
        }
        delete state.installed[id]
        state.order = state.order.filter((x) => x !== id)
        const wallIds = new Set(preview.wallIds)
        state.wallOrder = state.wallOrder.filter((x) => !wallIds.has(x))
        state.wallHidden = state.wallHidden.filter((x) => !wallIds.has(x))
        await persist()
        emit({ type: 'uninstalled', id, purged, totalBytes, errors })
        return {
          id, purged, totalBytes, errors,
          removed: result.removed || [`plugin:${preview.package}`], warnings: result.warnings || [],
          command: result.command || null,
          application: result.application ?? null,
          /* 以安装后端回执为准：pluginManager applied=热生效；restart-required / 回退 CLI / link 包需重启。 */
          needsRestart: result.needsRestart !== false,
          hotEffectConfirmed: result.hotEffectConfirmed === true,
          restartReason: result.restartReason || null,
        }
      } finally { endOp(id) }
    }
    entry.promise = queueRun(run)
    return entry.promise
  }

  /**
   * 数据空间预览：只信清单声明（活读优先；活读为空回退安装时快照）。
   * 目录不存在 exists:false, bytes:0；bytes 为递归求和。
   */
  async function appData(id) {
    await load()
    const record = state.installed[id] || null
    let app = null
    try { app = await getApp(id) } catch { app = null }
    if (!app && !record) { throw fail('NOT_FOUND', `没有这个 app：${id}`) }
    const declared = await declaredDataDirs(id, record)
    const dirs = []
    let totalBytes = 0
    for (const d of declared) {
      const abs = path.resolve(roots[d.scope], d.path)
      let exists = false
      let bytes = 0
      try {
        const st = await fs.stat(abs)
        exists = true
        bytes = st.isDirectory() ? await dirBytes(abs) : (st.isFile() ? st.size : 0)
      } catch { /* 不存在 */ }
      dirs.push({ scope: d.scope, path: d.path, abs, exists, bytes })
      totalBytes += bytes
    }
    return { id, dirs, totalBytes }
  }

  /** 逐目录删除声明目录：缺失跳过；单目录失败记 errors 不中断其余。只删声明过的目录。 */
  async function purgeDeclared(dirs) {
    const purged = []
    const errors = []
    let totalBytes = 0
    for (const d of dirs) {
      if (!d.exists) continue
      try {
        const st = await fs.stat(d.abs)
        if (!st.isDirectory()) { errors.push({ path: d.path, error: '不是目录，跳过' }); continue }
        await fs.rm(d.abs, { recursive: true, force: true })
        purged.push({ scope: d.scope, path: d.path, bytes: d.bytes })
        totalBytes += d.bytes
      } catch (e) { errors.push({ path: d.path, error: e?.message || String(e) }) }
    }
    return { purged, totalBytes, errors }
  }

  /** 独立「清除数据」（手机同款，与卸载并列）：只删声明目录，不改安装状态。 */
  async function purgeData(id) {
    const preview = await appData(id)
    const { purged, totalBytes, errors } = await purgeDeclared(preview.dirs)
    emit({ type: 'data-purged', id, purged, totalBytes, errors })
    return { id, purged, totalBytes, errors }
  }

  /* ---------- 浏览历史 ---------- */

  /** 记一次查看（UI 每次打开详情调一次）；onView 回调用于匿名上报（由运行时决定是否上报）。 */
  async function recordView(id) {
    await load()
    const app = await getApp(id)
    if (!app) throw fail('NOT_FOUND', `目录中没有这个 app：${id}`)
    const entry = await historyStore.recordView(id)
    try { onView?.(id) } catch { /* 上报失败静默 */ }
    return { id, ...entry, recent: await historyStore.recent() }
  }

  async function historySnapshot() {
    return historyStore.snapshot()
  }

  /**
   * 已安装区顺序：known 集合 = profile 真源的已安装 id（仅此一份）；state.json 残存记录不算。
   * 给出的排列里只保留 known；known 中未列出的按原 order 位置追加末尾。order 只存 known 的排列。
   */
  async function setOrder(ids) {
    await load()
    const known = new Set(await installedIds())
    const next = []
    for (const id of Array.isArray(ids) ? ids : []) if (known.has(id) && !next.includes(id)) next.push(id)
    for (const id of state.order) if (known.has(id) && !next.includes(id)) next.push(id)
    for (const id of known) if (!next.includes(id)) next.push(id)
    state.order = next
    await persist()
    emit({ type: 'order', order: next })
    return { order: next }
  }

  /* 主区展示墙（portal-hud）顺序/隐藏：与已安装区独立——surface id 来自宿主注册表，
   * 商店不校验成员资格，只持久化给定的 id 序列（去重、保序）。 */
  async function setWallOrder(ids) {
    await load()
    const next = []
    for (const id of Array.isArray(ids) ? ids : []) {
      if (typeof id === 'string' && id && !next.includes(id)) next.push(id)
    }
    state.wallOrder = next
    await persist()
    emit({ type: 'wall-order', order: next })
    return { wallOrder: next }
  }

  async function hideFromWall(id) {
    await load()
    if (!state.wallHidden.includes(id)) {
      state.wallHidden.push(id)
      await persist()
      emit({ type: 'wall-hide', id })
    }
    return { id, wallHidden: state.wallHidden }
  }

  async function unhideFromWall(id) {
    await load()
    if (state.wallHidden.includes(id)) {
      state.wallHidden = state.wallHidden.filter((x) => x !== id)
      await persist()
      emit({ type: 'wall-unhide', id })
    }
    return { id, wallHidden: state.wallHidden }
  }

  async function refreshSources() {
    await load()
    const results = []
    for (const source of activeSources()) {
      if (typeof source.refresh === 'function') {
        try {
          await source.refresh()
          const meta = typeof source.meta === 'function' ? source.meta() : undefined
          results.push(meta ? { id: source.id, refreshed: true, meta } : { id: source.id, refreshed: true })
        }
        catch (e) { log.warn?.('[app-store] 刷新源失败', source.id, e); results.push({ id: source.id, refreshed: false, error: e?.message || String(e) }) }
      }
      else results.push({ id: source.id, refreshed: false })
    }
    emit({ type: 'refresh' })
    return { results }
  }

  /**
   * 快照：installed / order 都由 profile 真源投影（经 view → installStateReader，同一入口）。
   * state.json 里的安装记录只作历史（installRecords / installHistory），不在这里当「已安装」。
   */
  async function snapshot() {
    await load()
    let profile = { dir: profileDir || null, readable: false }
    try { const profileState = await installStateReader.context(); profile = { dir: profileState.profileDir || null, readable: !!profileState.ok, reason: profileState.ok ? null : profileState.reason } } catch { /* 保持 unreadable */ }
    const apps = await Promise.all((await catalog()).map(view))
    const installedMap = {}
    for (const a of apps) if (a.installed) installedMap[a.id] = { installState: a.installState }
    /* order 投影：只保留此刻确实已安装的 id；known 中未出现在 order 的按目录顺序追加（与 listApps 排序一致）。 */
    const order = []
    for (const id of state.order) if (installedMap[id] && !order.includes(id)) order.push(id)
    for (const a of apps) if (installedMap[a.id] && !order.includes(a.id)) order.push(a.id)
    return {
      installed: installedMap,
      order,
      wallOrder: state.wallOrder,
      wallHidden: state.wallHidden,
      /* 历史记录（怎么装的）：只供展示，不代表已安装。 */
      installRecords: state.installed,
      /* 安装状态的来源：profile 可读与否（不可读时所有 app 为 unknown）。 */
      installStateSource: profile,
      sources: activeSources().map((s) => ({ id: s.id, title: s.title, kind: s.kind, realtime: !!s.realtime, description: s.description, ...(typeof s.meta === 'function' ? { meta: s.meta() } : {}) })),
      backends: activeBackends().map((b) => ({ id: b.id, title: b.title, kind: b.kind })),
      statePath: file,
    }
  }

  return {
    listApps, getApp, install, installPreview, uninstall, uninstallPreview, inflightOps, appData, purgeData, recordView, history: historySnapshot,
    setOrder, setWallOrder, hideFromWall, unhideFromWall, refreshSources, snapshot, catalogReport,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  }
}
