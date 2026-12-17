/**
 * 商店核心：只依赖 sources.mjs 的两个注册表（信息源 / 安装后端），不依赖具体来源。
 * 状态（已安装记录 + 展示顺序）持久化到 statePath（默认 <profileDir>/plugin-data/app-store/state.json，
 * 数据空间声明 profile:plugin-data/app-store）；首次加载时从旧 ~/.dsh/.capyclaw/app-store-state.json
 * 一次性整体复制迁移（旧文件保留不删）。
 * UI / 工具面 / HTTP 面读同一份核心（单一事实来源）。
 * 数据空间：只信清单 lifecycle.dataDirs 声明（archive/docs/APP-MARKETPLACE.md）——安装时快照声明，
 * 卸载可选 purgeData 只删声明目录，appData 预览体积，purgeData 独立清除数据。
 */
import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { defaultDataRoots, dirBytes, sanitizeDataDirs } from './datadirs.mjs'

/** 默认状态文件：<profileDir>/plugin-data/app-store/state.json。
 * profileDir 由宿主注入（profileContext.dir）；回退 DSH_PROFILE_DIR || ~/.dsh。 */
function defaultStatePath(profileDir) {
  const base = profileDir || process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh')
  return path.join(base, 'plugin-data', 'app-store', 'state.json')
}

/** 旧状态文件位置（只作迁移源；旧文件保留不删）。 */
function legacyStatePath() {
  const base = process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh')
  return path.join(base, '.capyclaw', 'app-store-state.json')
}

/**
 * @param {{ sources: object, backends: object, statePath?: string, profileDir?: string,
 *           legacyStatePath?: string, log?: object,
 *           enabledSources?: string[], enabledBackends?: string[],
 *           readDataDirs?: (id: string) => Promise<Array<{scope: string, path: string}>>,
 *           readSurface?: (id: string) => Promise<string|null>,
 *           dataRoots?: { home: string, profile: string } }} deps
 */
export function createStore({ sources, backends, statePath, profileDir, legacyStatePath: legacyOverride, log = console, enabledSources, enabledBackends, readDataDirs, readSurface, dataRoots } = {}) {
  if (!sources || !backends) throw new Error('[app-store] 需要 sources 与 backends 注册表')
  const file = statePath || defaultStatePath(profileDir)
  /* 仅走默认路径才做旧→新一次性迁移；显式 statePath（测试/自定义位置）不碰旧文件。 */
  const legacy = statePath ? null : (legacyOverride || legacyStatePath())
  const roots = dataRoots || defaultDataRoots(profileDir)
  const readDirs = typeof readDataDirs === 'function' ? readDataDirs : async () => []
  const readSurf = typeof readSurface === 'function' ? readSurface : async () => null
  const listeners = new Set()
  let state = { installed: {}, order: [], wallOrder: [], wallHidden: [] }
  let loaded = false

  const emit = (event) => { for (const fn of listeners) { try { fn(event) } catch (e) { log.warn?.('[app-store] listener', e) } } }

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
    try {
      state = JSON.parse(await fs.readFile(file, 'utf8'))
      if (!state.installed) state.installed = {}
      if (!Array.isArray(state.order)) state.order = []
      if (!Array.isArray(state.wallOrder)) state.wallOrder = []
      if (!Array.isArray(state.wallHidden)) state.wallHidden = []
    } catch { state = { installed: {}, order: [], wallOrder: [], wallHidden: [] } }
    loaded = true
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

  async function catalog() {
    const lists = await Promise.all(activeSources().map((s) => s.listApps()))
    const merged = new Map()
    for (const list of lists) for (const app of list) if (!merged.has(app.id)) merged.set(app.id, app)
    return [...merged.values()]
  }

  function view(app) {
    const record = state.installed[app.id] || null
    const orderIndex = state.order.indexOf(app.id)
    return { ...app, installed: !!record, installRecord: record, orderIndex: orderIndex < 0 ? null : orderIndex }
  }

  async function listApps({ query, tag, installedOnly } = {}) {
    await load()
    let apps = (await catalog()).map(view)
    if (installedOnly) apps = apps.filter((a) => a.installed)
    if (tag) apps = apps.filter((a) => (a.tags || []).includes(tag))
    if (query) {
      const q = String(query).toLowerCase()
      apps = apps.filter((a) => [a.name, a.id, a.tagline, a.intro, (a.tags || []).join(' '), (a.tools || []).join(' ')]
        .join(' ').toLowerCase().includes(q))
    }
    /* 已安装区按用户拖动的顺序；商店区按目录顺序（下载量降序兜底）。 */
    apps.sort((a, b) => {
      if (a.installed && b.installed) return (a.orderIndex ?? 999) - (b.orderIndex ?? 999)
      if (a.installed !== b.installed) return a.installed ? -1 : 1
      return (b.downloads || 0) - (a.downloads || 0)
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

  async function install(id, { report } = {}) {
    await load()
    const app = await getApp(id)
    if (!app) { const e = new Error(`目录中没有这个 app：${id}`); e.code = 'NOT_FOUND'; throw e }
    if (state.installed[id]) { const e = new Error(`已安装：${id}`); e.code = 'ALREADY_INSTALLED'; throw e }
    const backend = pickBackend(app)
    if (!backend) { const e = new Error(`没有可用安装后端：${id}`); e.code = 'NO_BACKEND'; throw e }
    const record = await backend.install(app, { report: report || (() => {}) })
    /* 快照清单声明的数据目录（只存 scope+相对路径，不存绝对路径）；读不到→[]。 */
    let dataDirs = []
    try { dataDirs = sanitizeDataDirs(await readDirs(id), log) } catch (e) { log.warn?.('[app-store] 读取 dataDirs 失败', e) }
    record.dataDirs = dataDirs
    state.installed[id] = record
    if (!state.order.includes(id)) state.order.push(id)
    await persist()
    emit({ type: 'installed', id })
    return { app: view(app), record }
  }

  /**
   * 数据空间预览：只信清单声明（活读优先；活读为空回退安装时快照）。
   * 目录不存在 exists:false, bytes:0；bytes 为递归求和。
   */
  async function appData(id) {
    await load()
    const record = state.installed[id] || null
    const app = await getApp(id)
    if (!app && !record) { const e = new Error(`没有这个 app：${id}`); e.code = 'NOT_FOUND'; throw e }
    let declared = []
    try { declared = sanitizeDataDirs(await readDirs(id), log) } catch (e) { log.warn?.('[app-store] 读取 dataDirs 失败', e) }
    if (!declared.length && Array.isArray(record?.dataDirs)) declared = sanitizeDataDirs(record.dataDirs, log)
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

  async function uninstall(id, { purgeData = false } = {}) {
    await load()
    const record = state.installed[id]
    if (!record) { const e = new Error(`未安装：${id}`); e.code = 'NOT_INSTALLED'; throw e }
    const app = await getApp(id)
    const backend = backends.get(record.backend)
    if (backend && app) await backend.uninstall(app, record)
    let purged = []
    let totalBytes = 0
    let errors = []
    if (purgeData) {
      const preview = await appData(id)
      ;({ purged, totalBytes, errors } = await purgeDeclared(preview.dirs))
    }
    delete state.installed[id]
    state.order = state.order.filter((x) => x !== id)
    /* 墙孤儿清理：实证墙 id 为 `${id}-workbench`（state.wallOrder），同时尊重 manifest.surface 声明。 */
    let surface = null
    try { surface = await readSurf(id) } catch { /* 读不到按缺省 */ }
    const wallIds = new Set([`${id}-workbench`, ...(surface ? [surface] : [])])
    state.wallOrder = state.wallOrder.filter((x) => !wallIds.has(x))
    state.wallHidden = state.wallHidden.filter((x) => !wallIds.has(x))
    await persist()
    emit({ type: 'uninstalled', id, purged, totalBytes, errors })
    return { id, purged, totalBytes, errors }
  }

  /** 独立「清除数据」（手机同款，与卸载并列）：只删声明目录，不改安装状态。 */
  async function purgeData(id) {
    const preview = await appData(id)
    const { purged, totalBytes, errors } = await purgeDeclared(preview.dirs)
    emit({ type: 'data-purged', id, purged, totalBytes, errors })
    return { id, purged, totalBytes, errors }
  }

  async function setOrder(ids) {
    await load()
    const known = new Set(Object.keys(state.installed))
    const next = (Array.isArray(ids) ? ids : []).filter((id) => known.has(id))
    for (const id of Object.keys(state.installed)) if (!next.includes(id)) next.push(id)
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
      if (typeof source.refresh === 'function') { await source.refresh(); results.push({ id: source.id, refreshed: true }) }
      else results.push({ id: source.id, refreshed: false })
    }
    emit({ type: 'refresh' })
    return { results }
  }

  async function snapshot() {
    await load()
    return {
      installed: state.installed,
      order: state.order,
      wallOrder: state.wallOrder,
      wallHidden: state.wallHidden,
      sources: activeSources().map((s) => ({ id: s.id, title: s.title, kind: s.kind, realtime: !!s.realtime, description: s.description })),
      backends: activeBackends().map((b) => ({ id: b.id, title: b.title, kind: b.kind })),
      statePath: file,
    }
  }

  return {
    listApps, getApp, install, uninstall, appData, purgeData, setOrder, setWallOrder, hideFromWall, unhideFromWall, refreshSources, snapshot,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  }
}
