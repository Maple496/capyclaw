/**
 * 信息源层（依赖倒置的核心 seam）。
 *
 * 商店核心（store.mjs）只依赖 CatalogSource / InstallBackend 两个接口，不依赖任何
 * 具体来源。内置 LocalSource（离线 catalog.json，在线不可达时的回退）、HttpSource（在线目录，失败回退本地缓存快照；
 * 支持两种在线响应形状：旧的 `{apps:[...]}` 目录，以及 DSH 插件市场 format-1 索引
 * `{format:1, plugins:[...]}`——后者经 normalizeDshMarketIndex 归一为商店 app，并用包内 catalog.json 富化文字字段）
 * 与 UrlBackend（唯一的安装后端 capyclaw-url：平台只给目录和命令；优先调用宿主注入的
 * pluginManager.installBundle/removeBundle 热应用（DSH 0.3.0-rc.5+ 自带 HMR），
 * pluginManager 缺席时回退 `dsh plugin add <tarball URL>` / `dsh plugin remove <包名>`，
 * 不下载/不存插件本体）；
 * **没有模拟安装后端**：目录里没有可安装包的 app 一律 NO_PACKAGE。
 * 后期接入 npm registry / 社区服务时，实现同接口并 register 进来即可，
 * 商店核心与 UI 一行不改 —— 这就是「后期接入新信息源即变成实时更新的应用商店」。
 *
 * CatalogSource 接口：
 *   { id, title, kind: 'local'|'npm'|'http'|..., description,
 *     async listApps(): Promise<App[]>,          // 全量或增量快照
 *     async getApp(id): Promise<App|null>,
 *     async refresh?(): Promise<void>,           // 可选：拉取最新快照
 *     realtime?: boolean,                        // 是否支持推送/轮询实时刷新
 *     meta?(): object|null }                     // 可选：源自述（url/fetchedAt/stale/error/count）
 *
 * InstallBackend 接口：
 *   { id, title, kind: 'local-path'|'npm'|'url'|...,
 *     canInstall(app): boolean,
 *     async install(app, { report, fetchImpl }): Promise<InstallRecord>,   // 预检 → 宿主 pluginManager（热应用）或 dsh plugin add → 校验
 *     async uninstall(app, record): Promise<{ removed?, warnings?, needsRestart, hotEffectConfirmed, restartReason }>,  // pluginManager 或 dsh plugin remove → 校验
 *
 * App 形状见 lib/catalog.json：id/name/package/version/author/license/icon/color/
 * tagline/intro/tags/capabilities/tools/community/install；
 * 在线目录另给数字字段（本地回退目录只留文字元数据）：views、size {packed,unpacked,files}、
 * publishedAt、engines、statsAt、statsMethod；downloads 也只在在线目录。没有评分字段。
 * intro 是给 AI 读的能力简介（新任务判断「能否靠装这个插件解决」的依据）。
 */
import fs from 'node:fs/promises'
import { existsSync, readFileSync, realpathSync as fsRealpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { readInstalledVersion, readProfileContext, bundleMatches, uniqueNames, STORE_SELF_PACKAGE } from './install-state.mjs'
import { classifyCliFailure } from './cli-diagnostics.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 源/后端注册表：商店核心经它取实现，配置决定启用哪些。 */
export function createRegistry() {
  const items = new Map()
  return {
    register(item) {
      if (!item || !item.id) throw new Error('[app-store] 注册项必须有 id')
      if (items.has(item.id)) throw new Error(`[app-store] 重复注册：${item.id}`)
      items.set(item.id, item)
      return item
    },
    get(id) { return items.get(id) || null },
    list() { return [...items.values()] },
    has(id) { return items.has(id) },
  }
}

/** 内置离线信息源（id 'local'，在线目录的回退）：读包内 lib/catalog.json（只含文字元数据）；refresh 重读文件。 */
export function createLocalSource({ catalogPath } = {}) {
  const file = catalogPath || path.join(HERE, 'catalog.json')
  let cache = null
  async function load() {
    const raw = await fs.readFile(file, 'utf8')
    cache = JSON.parse(raw)
    return cache
  }
  return {
    id: 'local',
    title: '本地目录',
    kind: 'local',
    realtime: false,
    description: '内置离线目录（在线目录不可达时的回退，只含文字元数据）；refresh 重读 catalog.json。',
    async listApps() {
      const data = cache || (await load())
      /* 商店自身（@capyclaw/app-store-suite）不在商店里显示：已退役的独立套件，避免被当成普通 app 重复安装。 */
      return data.apps.filter((app) => app.package !== STORE_SELF_PACKAGE).map((app) => ({ ...app, sourceId: 'local' }))
    },
    async getApp(id) {
      const apps = await this.listApps()
      return apps.find((app) => app.id === id) || null
    },
    async refresh() { await load() },
    meta() { return cache ? cache.source : null },
  }
}

/* ---------- DSH 插件市场索引（format-1）→ 商店 app 归一 ---------- */

const MARKET_SCOPED_NAME = /^@[a-z0-9][a-z0-9._-]*\/([a-z0-9][a-z0-9._-]*)$/
const MARKET_UNSCOPED_NAME = /^[a-z0-9][a-z0-9._-]*$/
const APP_ID_RE = /^[a-z0-9][a-z0-9-]*$/

/**
 * 标准 npm registry 的 tarball 地址：scope 包的文件名去掉 `@scope/` 前缀。
 *   npmTarballUrl('@capyclaw/ppt-suite', '2.5.84')
 *     → 'https://registry.npmjs.org/@capyclaw/ppt-suite/-/ppt-suite-2.5.84.tgz'
 *   npmTarballUrl('left-pad', '1.3.0')
 *     → 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz'
 */
export function npmTarballUrl(name, version, registry = 'https://registry.npmjs.org') {
  if (typeof name !== 'string' || !name.trim()) throw new Error('[app-store] npmTarballUrl 缺少包名')
  if (typeof version !== 'string' || !version.trim()) throw new Error(`[app-store] npmTarballUrl 缺少版本：${name}`)
  const pkg = name.trim()
  const ver = version.trim()
  const base = String(registry || '').replace(/\/+$/, '')
  const slash = pkg.indexOf('/')
  const bare = slash >= 0 ? pkg.slice(slash + 1) : pkg
  return `${base}/${pkg}/-/${bare}-${ver}.tgz`
}

/** 包名 → 商店 app id：去 scope、去尾部 `-suite`；非法/空返回 null。 */
function marketAppId(name) {
  if (typeof name !== 'string' || !name || /\s/.test(name)) return null
  let bare
  if (name.startsWith('@')) {
    const m = MARKET_SCOPED_NAME.exec(name)
    if (!m) return null
    bare = m[1]
  } else {
    if (!MARKET_UNSCOPED_NAME.test(name)) return null
    bare = name
  }
  const id = bare.replace(/-suite$/, '')
  return id && APP_ID_RE.test(id) ? id : null
}

/** 插件里的 title/description 可能是字符串，也可能是 {en,zh} 本地化对象；统一取文本。 */
function marketText(value) {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    for (const key of ['zh', 'en']) if (typeof value[key] === 'string' && value[key]) return value[key]
    for (const item of Object.values(value)) if (typeof item === 'string' && item) return item
  }
  return ''
}

/** 由描述截出 tagline（约 72 字，超出加省略号）。 */
function marketTagline(text, max = 72) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  return `${clean.slice(0, max).trimEnd()}…`
}

function marketVersionTime(v) {
  const raw = v?.publishTimestamp
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) return Number(raw)
  return null
}

function marketIsoTime(unixSeconds) {
  if (typeof unixSeconds !== 'number' || !Number.isFinite(unixSeconds)) return null
  const date = new Date(unixSeconds * 1000)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/** fallbackApps 可传数组（按 id 或 package 匹配）或按 id 建的 Map。 */
function marketFallbackOf(fallbackApps, id, packageName) {
  if (!fallbackApps) return null
  if (fallbackApps instanceof Map) {
    return fallbackApps.get(id) || fallbackApps.get(packageName) || null
  }
  if (Array.isArray(fallbackApps)) {
    return fallbackApps.find((app) => app && app.id === id) || fallbackApps.find((app) => app && app.package === packageName) || null
  }
  return null
}

/**
 * 把 DSH 插件市场索引（format-1：`{format:1, plugins:[{name,title,description?,...,
 * versions:[{version,publishTimestamp,engines?}]}]}`）归一成商店 app 数组。
 * - 包名去 scope、去尾部 `-suite` 得 id，非法/空跳过，按 id 去重先到先得；
 * - 版本按 publishTimestamp（Unix 秒）降序取最新，tarball 用 npmTarballUrl；
 * - 文字字段优先用 fallbackApps（离线 catalog.json）富化，否则取插件 title/description/keywords；
 * - 不产出 downloads/views/stats 等数字字段（宁缺勿造：UI 显示「—」）。
 * 非法输入（非 format 1 或 plugins 非数组）抛 BAD_CATALOG。
 */
export function normalizeDshMarketIndex(data, { sourceId = 'capyclaw-online', fallbackApps = [] } = {}) {
  if (!data || typeof data !== 'object' || data.format !== 1 || !Array.isArray(data.plugins)) {
    const error = new Error('DSH 市场索引不合法：需要 { format: 1, plugins: [...] }')
    error.code = 'BAD_CATALOG'
    throw error
  }
  const apps = []
  const seen = new Set()
  for (const plugin of data.plugins) {
    if (!plugin || typeof plugin !== 'object') continue
    const packageName = typeof plugin.name === 'string' ? plugin.name : ''
    /* 跳过商店自身：@capyclaw/app-store-suite 已退役，商店里不再出现自己（避免重复行/自己装自己）。 */
    if (packageName === STORE_SELF_PACKAGE) continue
    const id = marketAppId(packageName)
    if (!id || seen.has(id)) continue
    const versions = (Array.isArray(plugin.versions) ? plugin.versions : [])
      .map((v, index) => ({ v, index, ts: marketVersionTime(v) }))
      .filter(({ v }) => v && typeof v.version === 'string' && v.version.trim() !== '')
      .sort((a, b) => {
        if (a.ts === null && b.ts === null) return a.index - b.index
        if (a.ts === null) return 1
        if (b.ts === null) return -1
        return (b.ts - a.ts) || (a.index - b.index)
      })
    const latest = versions[0]
    if (!latest) continue /* 没有可安装版本：不是合法目录条目 */
    const version = latest.v.version.trim()
    const fb = marketFallbackOf(fallbackApps, id, packageName)
    const title = marketText(plugin.title).trim()
    const description = marketText(plugin.description)
    const keywords = Array.isArray(plugin.metadata?.keywords)
      ? plugin.metadata.keywords.filter((tag) => typeof tag === 'string' && tag)
      : []
    const enginesDsh = typeof latest.v.engines?.dsh === 'string' && latest.v.engines.dsh.trim()
      ? latest.v.engines.dsh.trim()
      : null
    const install = {
      backend: 'capyclaw-url',
      package: packageName,
      version,
      tarball: npmTarballUrl(packageName, version),
    }
    const app = {
      id,
      name: (typeof fb?.name === 'string' && fb.name) || title || packageName,
      package: packageName,
      version,
      publishedAt: marketIsoTime(latest.ts),
      tagline: (typeof fb?.tagline === 'string' && fb.tagline) || marketTagline(description) || title || packageName,
      intro: (typeof fb?.intro === 'string' && fb.intro) || description || title || packageName,
      tags: Array.isArray(fb?.tags) ? [...fb.tags] : keywords.slice(0, 6),
      capabilities: Array.isArray(fb?.capabilities) ? fb.capabilities : [],
      tools: Array.isArray(fb?.tools) ? fb.tools : [],
      icon: fb?.icon || '🧩',
      color: fb?.color || '#5b9bd5',
      community: fb?.community === true,
      install,
      sourceId,
    }
    if (fb?.license !== undefined && fb?.license !== null) app.license = fb.license
    for (const key of ['author', 'homepage', 'repository']) {
      const value = plugin[key]
      if (value !== undefined && value !== null && value !== '') app[key] = value
    }
    if (enginesDsh) {
      app.engines = { dsh: enginesDsh }
      install.engines = { dsh: enginesDsh }
    }
    seen.add(id)
    apps.push(app)
  }
  return apps
}

/**
 * HTTP 在线信息源：fetch url 拉在线目录（形状同 lib/catalog.json 的 apps 数组），
 * 成功时原子写缓存文件；失败（超时/非 2xx/JSON 不合法）回退缓存快照，标 stale:true。
 * **绝不抛错**：store.catalog() 用 Promise.all 合并所有源，任何一个源抛错都会让整份目录失败，
 * 所以错误一律记在 meta().error 里，由 UI / appstore_sources / /api/status 透出。
 *
 * @param {{ id?: string, title?: string, url: string, cachePath?: string|null,
 *           enrichCatalogPath?: string|string[]|null, timeoutMs?: number,
 *           fetchImpl?: Function, log?: object }} opts
 */
export function createHttpSource({
  id = 'capyclaw-online',
  title = 'CapyClaw 在线目录',
  url,
  cachePath = null,
  enrichCatalogPath = path.join(HERE, 'catalog.json'),
  timeoutMs = 8000,
  fetchImpl = globalThis.fetch,
  log = console,
} = {}) {
  if (!url) throw new Error('[app-store] http 信息源缺少 url')
  if (typeof fetchImpl !== 'function') throw new Error('[app-store] 当前运行时没有 fetch，无法创建 http 信息源')
  let apps = null
  let fetchedAt = null
  let stale = false
  let error = null
  let inflight = null
  let lastGood = null /* 最近一次成功快照：refresh 清缓存后重拉失败时仍可回退，不至于空目录 */
  let enrichApps = null /* 懒加载的本地回退目录 apps（仅 format-1 市场索引富化用；null=禁用/尚未加载） */

  function describe(message) {
    return (message?.code === 'ABORT_ERR' || message?.name === 'AbortError')
      ? `请求超时（${timeoutMs}ms）：${url}`
      : (message?.message || String(message))
  }

  /** 读缓存快照：不存在/不可解析 → null（按「没有缓存」处理）。 */
  async function readCache() {
    if (!cachePath) return null
    try {
      if (!existsSync(cachePath)) return null
      const parsed = JSON.parse(await fs.readFile(cachePath, 'utf8'))
      return Array.isArray(parsed?.apps) ? parsed : null
    } catch (e) {
      log.warn?.(`[app-store] 在线目录缓存不可用 ${cachePath}：${describe(e)}`)
      return null
    }
  }

  /** 原子写缓存：tmp + rename；目录不存在时建；失败只 warn 不影响返回。 */
  async function writeCache(snapshot) {
    if (!cachePath) return
    const tmp = `${cachePath}.tmp-${process.pid}`
    try {
      await fs.mkdir(path.dirname(cachePath), { recursive: true })
      await fs.writeFile(tmp, JSON.stringify(snapshot, null, 2), 'utf8')
      await fs.rename(tmp, cachePath)
    } catch (e) {
      log.warn?.(`[app-store] 在线目录缓存写入失败 ${cachePath}：${describe(e)}`)
      try { await fs.rm(tmp, { force: true }) } catch { /* 忽略 */ }
    }
  }

  /** 懒加载富化用 fallbackApps：enrichCatalogPath 可传文件路径（默认包内 catalog.json）、直接传数组、或 null/false 关闭。 */
  async function loadEnrichApps() {
    if (enrichApps) return enrichApps
    if (enrichCatalogPath === null || enrichCatalogPath === false) return (enrichApps = [])
    if (Array.isArray(enrichCatalogPath)) return (enrichApps = enrichCatalogPath)
    if (typeof enrichCatalogPath !== 'string' || !enrichCatalogPath) return (enrichApps = [])
    try {
      const parsed = JSON.parse(await fs.readFile(enrichCatalogPath, 'utf8'))
      enrichApps = Array.isArray(parsed?.apps) ? parsed.apps : []
    } catch (e) {
      log.warn?.(`[app-store] 本地富化目录不可用 ${enrichCatalogPath}：${describe(e)}`)
      enrichApps = []
    }
    return enrichApps
  }

  async function fetchNow() {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let response
    try {
      response = await fetchImpl(url, { signal: controller.signal, cache: 'no-store' })
    } finally {
      clearTimeout(timer)
    }
    if (!response || !response.ok) {
      const e = new Error(`HTTP ${response?.status ?? '?'}：${url}`)
      e.code = 'BAD_STATUS'
      throw e
    }
    const data = await response.json()
    /* 旧在线目录形状 {apps:[...]}：原样使用（向后兼容）。 */
    if (data && Array.isArray(data.apps)) return data
    /* DSH 插件市场索引 format-1：归一成 app 数组，并用包内 catalog.json（或显式传入的数组）富化文字字段。 */
    if (data && data.format === 1 && Array.isArray(data.plugins)) {
      const fallbackApps = await loadEnrichApps()
      const apps = normalizeDshMarketIndex(data, { sourceId: id, fallbackApps })
      const source = data.source && typeof data.source === 'object' ? data.source : {}
      return { ...data, source: { ...source, format: 1 }, apps }
    }
    const e = new Error('在线目录响应不合法：apps 不是数组，也不是 DSH 市场索引（需要 { apps: [...] } 或 { format: 1, plugins: [...] }）')
    e.code = 'BAD_CATALOG'
    throw e
  }

  /** 拉一次；失败回退缓存/空列表，更新 meta，绝不抛错。并发调用共享同一个 inflight。 */
  function load() {
    if (inflight) return inflight
    inflight = (async () => {
      try {
        const data = await fetchNow()
        apps = data.apps
        fetchedAt = new Date().toISOString()
        lastGood = { apps, fetchedAt }
        stale = false
        error = null
        await writeCache({ source: { ...(data.source || {}), id, url }, fetchedAt, apps })
      } catch (e) {
        const message = describe(e)
        const cached = (await readCache()) || (lastGood ? { ...lastGood, fromMemory: true } : null)
        if (cached) {
          apps = cached.apps
          fetchedAt = cached.fetchedAt || null
          log.warn?.(`[app-store] 在线目录拉取失败，回退${cached.fromMemory ? '内存' : '缓存'}快照：${message}`)
        } else {
          apps = []
          log.warn?.(`[app-store] 在线目录拉取失败且无缓存：${message}`)
        }
        stale = true
        error = message
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  return {
    id,
    title,
    kind: 'http',
    realtime: true,
    description: `在线目录快照：${url}（不可达时回退本地缓存）`,
    async listApps() {
      if (!apps) await load()
      return (apps || []).map((app) => ({ ...app, sourceId: id }))
    },
    async getApp(appId) {
      if (!apps) await load()
      return (apps || []).find((app) => app.id === appId) || null
    },
    /** 清缓存后重新拉取：先删缓存文件，再强制重新 fetch（结果再写回缓存；失败回退最近成功快照）。 */
    async refresh() {
      if (cachePath) { try { await fs.rm(cachePath, { force: true }) } catch { /* 忽略 */ } }
      apps = null
      await load()
    },
    meta() {
      return { url, fetchedAt, stale, error, count: apps ? apps.length : 0 }
    },
  }
}

/* ---------- 安装预检 / 预览 / 校验（纯函数 + 可注入 fetchImpl，单测直测） ---------- */

/** 读运行中的 DSH 版本：DSH_INSTALL_DIR 下的 @deepseek-ai/dsh/package.json，或模块解析；读不到 → null。 */
export function readRunningDshVersion() {
  const candidates = []
  const installDir = process.env.DSH_INSTALL_DIR
  if (installDir) {
    /* DSH_INSTALL_DIR 可能是 node_modules 目录，也可能直接是 @deepseek-ai/dsh 包目录。 */
    candidates.push(path.join(installDir, '@deepseek-ai', 'dsh', 'package.json'), path.join(installDir, 'package.json'))
  }
  try { candidates.push(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')) } catch { /* 解析不到 */ }
  for (const file of candidates) {
    try {
      const version = JSON.parse(readFileSync(file, 'utf8'))?.version
      if (typeof version === 'string' && version) return version
    } catch { /* 试下一个候选 */ }
  }
  return null
}

/**
 * 最小 semver 满足判断（支持 ^ >= <= > < = ~、部分版本、|| 与预发布标签）。
 * @returns {boolean|null} null = range 无法解析（调用方按「无法判断」处理）。
 */
export function satisfiesRange(version, range) {
  const v = parseVersion(version)
  if (!v || typeof range !== 'string' || !range.trim()) return null
  let parsed = false
  let any = false
  for (const alt of range.split('||')) {
    const parts = alt.trim().split(/\s+/).filter(Boolean)
    if (!parts.length) continue
    const comparators = parts.map(parseComparator)
    if (comparators.some((c) => !c)) continue
    parsed = true
    if (comparators.every((c) => c(v))) any = true
  }
  return parsed ? any : null
}

function parseVersion(text) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/.exec(String(text).trim())
  if (!m) return null
  return { major: +m[1], minor: m[2] === undefined ? 0 : +m[2], patch: m[3] === undefined ? 0 : +m[3], pre: m[4] || null }
}
function compareVersions(a, b) {
  for (const k of ['major', 'minor', 'patch']) { if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1 }
  if (a.pre === b.pre) return 0
  if (!a.pre) return 1 /* 无预发布 > 有预发布 */
  if (!b.pre) return -1
  return a.pre < b.pre ? -1 : 1
}
function parseComparator(text) {
  const m = /^(\^|~|>=|<=|>|<|=)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(text)
  if (!m) return null
  const op = m[1] || ''
  const hasMinor = m[3] !== undefined
  const hasPatch = m[4] !== undefined
  const base = { major: +m[2], minor: hasMinor ? +m[3] : 0, patch: hasPatch ? +m[4] : 0, pre: m[5] || null }
  let test
  if (!op) {
    /* 部分版本：1 = >=1.0.0 <2.0.0；1.2 = >=1.2.0 <1.3.0；完整版本 = 精确 */
    if (!hasMinor) test = (v) => v.major === base.major && !v.pre
    else if (!hasPatch) test = (v) => v.major === base.major && v.minor === base.minor && (v.pre ? base.pre === v.pre : true)
    else test = (v) => compareVersions(v, base) === 0
  } else if (op === '^' || op === '~') {
    const upper = op === '^'
      ? (base.major > 0 ? { ...base, minor: 0, patch: 0, pre: null, major: base.major + 1 }
        : base.minor > 0 || !hasMinor ? { ...base, patch: 0, pre: null, minor: base.minor + 1 } : { ...base, pre: null, patch: base.patch + 1 })
      : { ...base, patch: 0, pre: null, minor: base.minor + 1 }
    test = (v) => compareVersions(v, base) >= 0 && compareVersions(v, upper) < 0
  } else {
    const cmp = { '>=': (x) => x >= 0, '<=': (x) => x <= 0, '>': (x) => x > 0, '<': (x) => x < 0, '=': (x) => x === 0 }[op]
    test = (v) => cmp(compareVersions(v, base))
  }
  return (v) => (v.pre && !base.pre ? false : test(v))
}

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra })

/** pluginManager 的错误字段 → 可读文本（对象安全 stringify 并截断，避免 [object Object] 与超大诊断）。 */
function managerText(value, max = 600) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' ? text.slice(0, max) : String(value).slice(0, max)
  } catch { return String(value).slice(0, max) }
}

/** pluginManager 返回的 result.error（或 rejection 的 Error）→ 可读消息。 */
function managerErrorMessage(error, fallback) {
  if (typeof error === 'string') return error || fallback
  if (error && typeof error === 'object') {
    for (const value of [error.message, error.code, error.error?.message, error.error?.code]) {
      const text = managerText(value)
      if (text) return text
    }
    const serialized = managerText(error)
    if (serialized) return serialized
  }
  return fallback
}

/** 宿主插件管理器的结构化错误码 → 商店稳定错误码（只映射明确的兼容/已装两类，其余保持 PLUGIN_MANAGER_FAILED）。 */
function managerFailureCode(error) {
  const raw = typeof error === 'string' ? error : (error && typeof error === 'object' ? (error.code ?? error.error?.code) : '')
  const code = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (code.includes('incompatible')) return 'INCOMPATIBLE_DSH'
  if (code.includes('already-installed') || code.includes('already_installed')) return 'ALREADY_INSTALLED'
  return 'PLUGIN_MANAGER_FAILED'
}

/** 安装包地址：install.tarball，或 baseUrl + install.file。 */
export function resolveTarball(app, baseUrl) {
  const spec = app?.install || {}
  return spec.tarball || (spec.file ? `${baseUrl}${spec.file}` : '')
}

/**
 * 安装预检（不发命令）：
 *  1) 目录条目必须有可安装包 → 否则 NO_PACKAGE；
 *  2) 对 tarball 发 HEAD（超时 headTimeoutMs）确认 200 且 content-length > 0；
 *     确定为 4xx（405 除外）/内容为空 → DOWNLOAD_FAILED；网络错误/超时/405 → 警告不阻断；
 *     content-length 与目录 install.bytes 不一致 → 警告不阻断；
 *  3) 目录条目带 engines.dsh 且能读到运行中的 DSH 版本 → 不满足抛 INCOMPATIBLE_DSH；读不到 → 跳过并注明。
 * @returns {{ tarball: string, head: object|null, engines: object|null, warnings: string[] }}
 */
export async function preflightInstall(app, { baseUrl = 'https://capyclaw.com/packages/capyclaw/', fetchImpl = globalThis.fetch, headTimeoutMs = 8000, readDshVersion = readRunningDshVersion, log = console } = {}) {
  const spec = app?.install || {}
  const tarball = resolveTarball(app, baseUrl)
  if (!tarball) throw fail('NO_PACKAGE', `目录条目没有可安装包（install.backend=${spec.backend || '未声明'}，缺 install.tarball）：${app?.id}`)
  const result = { tarball, head: null, engines: null, warnings: [] }

  if (typeof fetchImpl === 'function') {
    const controller = new AbortController()
    let timer = null
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(Object.assign(new Error(`HEAD 超时（${headTimeoutMs}ms）`), { name: 'AbortError' })) }, headTimeoutMs)
      timer.unref?.()
    })
    timeout.catch(() => {})
    try {
      const res = await Promise.race([fetchImpl(tarball, { method: 'HEAD', signal: controller.signal }), timeout])
      const status = res?.status ?? (res?.ok ? 200 : undefined)
      const rawLength = res?.headers?.get ? res.headers.get('content-length') : res?.headers?.['content-length']
      const contentLength = Number.isFinite(Number(rawLength)) && rawLength !== null && rawLength !== '' && Number(rawLength) > 0 ? Number(rawLength) : null
      if (res?.ok) {
        if (rawLength !== undefined && rawLength !== null && rawLength !== '' && Number(rawLength) === 0) throw fail('DOWNLOAD_FAILED', `套件包内容为空（content-length: 0）：${tarball}`)
        result.head = { status, contentLength }
      } else if (status >= 400 && status < 500 && status !== 405) {
        throw fail('DOWNLOAD_FAILED', `套件包不可下载（HEAD HTTP ${status}）：${tarball}`)
      } else result.warnings.push(`HEAD 未确认（HTTP ${status ?? '?'}），继续安装`)
      if (result.head?.contentLength && Number.isFinite(spec.bytes) && spec.bytes > 0 && result.head.contentLength !== spec.bytes) {
        result.warnings.push(`包体积与目录不一致：目录 ${spec.bytes} 字节，线上 ${result.head.contentLength} 字节`)
      }
    } catch (e) {
      if (e?.code === 'DOWNLOAD_FAILED') throw e
      result.warnings.push(`HEAD 预检失败（${e?.message || e}），未确认包是否可下载`)
      log?.warn?.(`[app-store] HEAD 预检失败 ${tarball}：${e?.message || e}`)
    } finally { if (timer) clearTimeout(timer) }
  } else result.warnings.push('当前运行时没有 fetch，跳过 HEAD 预检')

  const required = app?.engines?.dsh || spec.engines?.dsh || null
  if (required) {
    let running = null
    try { running = typeof readDshVersion === 'function' ? (readDshVersion() ?? null) : null } catch { running = null }
    if (running) {
      const satisfied = satisfiesRange(running, required)
      result.engines = { dsh: required, running, satisfied }
      if (satisfied === false) throw fail('INCOMPATIBLE_DSH', `需要 DSH ${required}，当前运行 ${running}：${app?.id}`, { required, running })
      if (satisfied === null) result.warnings.push(`无法解析 engines.dsh「${required}」，跳过兼容判断`)
    } else {
      result.engines = { dsh: required, running: null, satisfied: null }
      result.warnings.push('读不到运行中的 DSH 版本，跳过 engines.dsh 兼容检查')
    }
  }
  return result
}

/** 安装预览（只读）：将发生什么。dataDirs 为 [{scope,path}]（活读清单声明）。 */
export function buildInstallPreview(app, { baseUrl = 'https://capyclaw.com/packages/capyclaw/', profileDir = null, dataDirs = [] } = {}) {
  const spec = app?.install || {}
  const pkg = spec.package || app?.package || null
  const required = app?.engines?.dsh || spec.engines?.dsh || null
  return {
    app,
    package: pkg,
    version: spec.version || app?.version || null,
    tarball: resolveTarball(app, baseUrl) || null,
    bytes: Number.isFinite(spec.bytes) ? spec.bytes : null,
    unpacked: app?.size?.unpacked ?? spec.unpacked ?? null,
    profile: profileDir || null,
    engines: required ? { dsh: required, running: readRunningDshVersion() } : null,
    dataDirs: Array.isArray(dataDirs) ? dataDirs : [],
    tools: app?.tools || [],
    capabilities: app?.capabilities || [],
    writes: ['node_modules/<pkg>', 'package.json dependencies', 'dsh.profile.bundles'],
  }
}

/**
 * 安装后校验：node_modules/<pkg>/package.json 存在且 version 等于目录版本；
 * bundle 出现在 profile package.json 的 dsh.profile.bundles 中。不通过 → problems 列出实际查到的值（不回滚）。
 */
export async function verifyInstalled(app, record, { profileDir = null } = {}) {
  const spec = app?.install || {}
  const pkg = record?.package || spec.package || app?.package || null
  const expected = spec.version || record?.version || app?.version || null
  const actual = pkg ? readInstalledVersion(profileDir, pkg) : null
  let profileState
  try { profileState = await readProfileContext(profileDir) } catch (e) { profileState = { ok: false, error: e?.message || String(e) } }
  const suite = spec.suite || record?.suite || null
  const candidates = uniqueNames([pkg, spec.package, app?.package, record?.suite, spec.suite])
  const bundles = profileState.ok ? profileState.bundles.filter((b) => bundleMatches(b, candidates, suite)) : []
  const problems = []
  if (!pkg) problems.push('目录条目缺 package 名')
  else if (!actual) problems.push(`profile 的 node_modules 里没有 ${pkg}/package.json`)
  else if (expected && actual !== expected) problems.push(`版本不符：目录 ${expected}，实际 ${actual}`)
  if (!profileState.ok) problems.push(`读不到 profile 的 package.json（${profileDir ?? '未提供 profileDir'}）`)
  else if (!bundles.length) problems.push(`dsh.profile.bundles 里没有 ${pkg}（启用列表共 ${profileState.bundles.length} 个 bundle）`)
  return { ok: problems.length === 0, package: pkg, expectedVersion: expected, actualVersion: actual, bundles, problems }
}

/** 卸载后校验：node_modules 里包必须已不存在；仍留在启用列表也算未通过。 */
export async function verifyRemoved(packageName, { profileDir = null } = {}) {
  let stillInstalled = false
  let profileState
  try { profileState = await readProfileContext(profileDir) } catch (e) { profileState = { ok: false, error: e?.message || String(e) } }
  try { stillInstalled = !!(packageName && profileDir) && existsSync(path.join(profileDir, 'node_modules', ...String(packageName).split('/'), 'package.json')) } catch { stillInstalled = false }
  const stillEnabled = profileState.ok && !!packageName && profileState.bundles.some((b) => bundleMatches(b, [packageName]))
  const problems = []
  if (stillInstalled) problems.push(`${packageName} 仍在 node_modules`)
  if (stillEnabled) problems.push(`${packageName} 仍在 dsh.profile.bundles`)
  if (!profileState.ok) problems.push(`读不到 profile 的 package.json，无法确认启用列表（${profileDir ?? '未提供 profileDir'}）`)
  return { ok: problems.length === 0, package: packageName, stillInstalled, stillEnabled, problems }
}

/**
 * 云端安装后端（capyclaw-url）——平台只提供线上清单，**不下载、不解压、不保存插件本体**。
 * 安装 = 跑一条 DSH 自己的命令：`dsh plugin --profile <profile> add <tarball URL>`
 * （DSH 的 `dsh plugin` 把参数转给 pnpm，包落到 profile 的 node_modules 并写进
 * dependencies / dsh.profile.bundles；装完需重启 DSH 生效）。
 * 卸载 = `dsh plugin --profile <profile> remove <package 名>`。
 * 子进程只走宿主注入的内核端口 os.exec.spawn（app 不直连 child_process）。
 *
 * 目录条目给的是 tarball URL（`install.tarball` 或 `baseUrl + install.file`）；守护规则：
 *   - 必须有 tarball（否则 DOWNLOAD_FAILED/目录缺地址）；
 *   - CLI 可执行文件缺省从 DSH_DSH_BIN / DSH_CLI / 环境查找 `dsh`（Windows 用 dsh.cmd）；
 *     找不到或宿主没有 os.exec.spawn → NO_EXEC_PORT / DSH_CLI_MISSING（显式失败，不偷偷回退）。
 * 命令退出码 / 输出原样落在 error.message；退出非 0 抛 DSH_CLI_FAILED（带退出码与 stderr 尾部）。
 *
 * @param {{ id?: string, title?: string, kind?: string, baseUrl?: string, pluginManager?: object|null,
 *           profileDir: string, profile?: string, dshBin?: string|null, dshArgs?: string[],
 *           spawn?: Function|null, timeoutMs?: number, log?: object }} opts
 */
export function createUrlBackend({
  id = 'capyclaw-url',
  title = 'CapyClaw 云端安装',
  kind = 'url',
  baseUrl = 'https://capyclaw.com/packages/capyclaw/',
  pluginManager = null,
  profileDir,
  profile = null,
  dshBin = null,
  dshArgs = [],
  spawn: spawnFn = null,
  timeoutMs = 180000,
  log = console,
} = {}) {
  if (!profileDir) throw new Error('[app-store] url 安装后端缺少 profileDir')
  if (spawnFn !== null && typeof spawnFn !== 'function') throw new Error('[app-store] url 安装后端的 spawn 必须是函数（宿主内核端口 os.exec.spawn）')
  const profileName = profile || path.basename(path.resolve(profileDir))
  const dshHome = path.dirname(path.dirname(path.resolve(profileDir)))
  const cli = dshBin || process.env.DSH_CLI || process.env.DSH_BIN || 'dsh'
  const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra })
  /* 宿主注入的插件管理器（Cordis 服务 pluginManager）：同时具备安装/卸载方法才启用热应用，否则回退 CLI。 */
  const manager = pluginManager && typeof pluginManager.installBundle === 'function' && typeof pluginManager.removeBundle === 'function'
    ? pluginManager
    : null

  /** 跑一条 `dsh plugin --profile <p> ...args`，收集 stdout/stderr；退出非 0 抛 DSH_CLI_FAILED。 */
  function runDsh(args, { label, report } = {}) {
    return new Promise((resolve, reject) => {
      if (typeof spawnFn !== 'function') { reject(fail('NO_EXEC_PORT', '云端安装需要宿主注入内核端口 os.exec.spawn')); return }
      const argv = ['plugin', '--profile', profileName, ...dshArgs, ...args]
      report?.(label, 10, { command: `dsh ${argv.join(' ')}` })
      let child
      /* Windows：Node 的 spawn 不能直接起 .cmd/.bat（EINVAL），经 cmd.exe /d /s /c "<cli>" ... 包装；
       * 非 .cmd（真实 exe / dsh）或非 Windows 直接起。shell 只在这里的内部固定命令上用，参数不拼 shell 字符串。 */
      const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(String(cli))
      const spawnCmd = isWinCmd ? (process.env.ComSpec || 'cmd.exe') : cli
      /* cmd /s /c 的规则：整段命令用外层引号包住，内部路径再加引号；verbatim 避免 Node 再加一层引号。 */
      const quoteArg = (a) => (/[\s"&|<>^()]/.test(a) ? `"${String(a).replace(/"/g, '\\"')}"` : a)
      const spawnArgv = isWinCmd ? ['/d', '/s', '/c', `""${cli}" ${argv.map(quoteArg).join(' ')}"`] : argv
      try { child = spawnFn(spawnCmd, spawnArgv, { cwd: profileDir, env: { ...process.env, DSH_HOME: dshHome }, windowsHide: true, windowsVerbatimArguments: isWinCmd, stdio: ['ignore', 'pipe', 'pipe'] }) }
      catch (error) {
        if (error?.code === 'ENOENT') { reject(fail('DSH_CLI_MISSING', `找不到 DSH CLI（${cli}）：请设置环境变量 DSH_CLI 指向 dsh/dsh.cmd，或把 dsh 加入 PATH`)); return }
        reject(fail('DSH_CLI_FAILED', `启动 DSH CLI 失败：${error?.message || error}`, { cause: error })); return
      }
      const out = []; const errOut = []
      let settled = false
      const finish = (fn) => { if (settled) return; settled = true; clearTimeout(timer); fn() }
      const timer = setTimeout(() => {
        /* 只杀掉包装进程（cmd.exe / dsh），pnpm 子树可能仍在写 profile：调用方据此决定是否回滚、并提示稍后核对。 */
        try { child.kill?.('SIGKILL') } catch { /* ignore */ }
        finish(() => reject(fail('DSH_CLI_TIMEOUT', `dsh ${args[0]} 超时 ${timeoutMs}ms：${args.join(' ')}。pnpm 可能仍在后台运行，请稍后在商店刷新查看状态，不要立即重复安装。`, { kind: 'timeout', retryable: true, remedy: '网络较慢导致超时。等 1 分钟后刷新商店看是否已装上；若仍显示未安装再重试一次。', pnpmMayStillRun: true })))
      }, timeoutMs)
      child.on('error', (error) => finish(() => {
        if (error?.code === 'ENOENT') reject(fail('DSH_CLI_MISSING', `找不到 DSH CLI（${cli}）：请设置环境变量 DSH_CLI 指向 dsh/dsh.cmd，或把 dsh 加入 PATH`))
        else reject(fail('DSH_CLI_FAILED', `DSH CLI 出错：${error?.message || error}`, { cause: error }))
      }))
      child.stdout?.on('data', (chunk) => {
        out.push(chunk)
        const text = String(chunk)
        if (/resolved|downloaded|added|Progress/.test(text)) report?.(label, 60)
      })
      child.stderr?.on('data', (chunk) => errOut.push(chunk))
      child.on('close', (code) => {
        const stdout = Buffer.concat(out).toString('utf8')
        const stderr = Buffer.concat(errOut).toString('utf8')
        finish(() => {
          if (code === 0) { report?.(label, 90); resolve({ code, stdout, stderr }) }
          else {
            /* 退出非 0：用诊断分类器把 DSH/pnpm 原文归类为稳定错误码（可重试/不可重试/remedy），不再一律 DSH_CLI_FAILED。 */
            const diag = classifyCliFailure({ stdout, stderr, exitCode: code })
            const message = `dsh ${args[0]} 失败（exit ${code}，${diag.code}${diag.restored ? '，DSH 已自动回滚 profile' : ''}）：${diag.detail.slice(-600)}`
            reject(fail(diag.code, message, { exitCode: code, stdout, stderr, ...diag, cause: undefined }))
          }
        })
      })
    })
  }

  /** profile 快照（安装/卸载前）：dependencies 里有没有该包、bundles 里有没有、node_modules 里有没有。用于失败后判断是否半成品。 */
  async function profileSnapshot(pkg, suite) {
    let profileState
    try { profileState = await readProfileContext(profileDir) } catch (e) { profileState = { ok: false, error: e?.message || String(e) } }
    if (!profileState.ok) return { ok: false, error: profileState.error }
    const candidates = uniqueNames([pkg, suite])
    let present = false
    try { present = !!pkg && existsSync(path.join(profileDir, 'node_modules', ...String(pkg).split('/'), 'package.json')) } catch { present = false }
    return {
      ok: true,
      inDependencies: !!pkg && Object.prototype.hasOwnProperty.call(profileState.dependencies || {}, pkg),
      inBundles: profileState.bundles.some((b) => bundleMatches(b, candidates, suite)),
      inNodeModules: present,
    }
  }

  /**
   * 失败后一致性检查：三处（dependencies / bundles / node_modules）必须「全有」或「全无」。
   * 半成品（例如 DSH 已 restored package.json 但 node_modules 没装上）→ 返回 problems，由调用方决定回滚/提示。
   */
  function consistencyProblems(snap) {
    if (!snap?.ok) return ['读不到 profile 的 package.json，无法确认状态']
    const states = [snap.inDependencies, snap.inBundles, snap.inNodeModules]
    const all = states.every(Boolean); const none = states.every((s) => !s)
    if (all || none) return []
    const where = [snap.inDependencies && 'dependencies', snap.inBundles && 'bundles', snap.inNodeModules && 'node_modules'].filter(Boolean)
    return [`profile 处于半成品状态（只在 ${where.join(' / ')} 里有记录）`]
  }

  return {
    id,
    title,
    kind,
    hotApply: !!manager,
    profile: profileName,
    dshHome,
    canInstall(app) { return app?.install?.backend === 'capyclaw-url' && !!(app.install.tarball || app.install.file) },
    /** 安装预览（只读）：包/版本/大小/写入项，不发命令。 */
    preview(app, { dataDirs = [] } = {}) { return { ...buildInstallPreview(app, { baseUrl, profileDir, dataDirs }), hotApply: !!manager } },

    /** 安装 = 预检（NO_PACKAGE / DOWNLOAD_FAILED / INCOMPATIBLE_DSH）→ 宿主 pluginManager.installBundle（热应用）；
     *  未注入 pluginManager 时回退 dsh plugin add。成功后校验，不通过用 removeBundle / dsh plugin remove 回滚。 */
    async install(app, { report = () => {}, fetchImpl = globalThis.fetch } = {}) {
      const spec = app?.install || {}
      const t0 = Date.now()
      const steps = []
      report('预检', 5)
      const pre = await preflightInstall(app, { baseUrl, fetchImpl, log })
      const tarball = pre.tarball
      steps.push({ step: 'preflight', ok: true, head: pre.head, engines: pre.engines, warnings: pre.warnings })
      const pkg = spec.package || app?.package
      const version = spec.version || app?.version

      /* 优先宿主插件管理器（DSH 0.3.0-rc.5+）：installBundle 直接热应用（HMR），不经过 spawn。 */
      if (manager) {
        report('使用宿主插件管理器安装', 10)
        const options = { enabled: true }
        if (pkg && version) options.expected = { name: pkg, version }
        let result
        try {
          result = await manager.installBundle(tarball, options)
        } catch (e) {
          throw fail('PLUGIN_MANAGER_FAILED', `宿主插件管理器安装失败：${e?.message || e}`, { cause: e, steps, kind: 'plugin-manager' })
        }
        const application = result?.application
        if (application === 'failed' || application === 'cancelled') {
          throw fail(managerFailureCode(result?.error), managerErrorMessage(result?.error, '宿主插件管理器安装失败'), { steps, application, managerError: result?.error ?? null, kind: 'plugin-manager' })
        }
        if (application !== 'applied' && application !== 'restart-required') {
          throw fail('PLUGIN_MANAGER_FAILED', managerErrorMessage(result?.error, `宿主插件管理器安装失败：未知的 application 状态（${application ?? 'missing'}）`), { steps, application: application ?? null, managerError: result?.error ?? null, kind: 'plugin-manager' })
        }
        steps.push({
          step: 'plugin-manager', ok: true, application,
          restartReason: result.restartReason || null,
          warnings: Array.isArray(result.warnings) ? result.warnings : [],
          durationMs: Date.now() - t0,
        })
        report('校验', 95)
        const verify = await verifyInstalled(app, { package: pkg, version }, { profileDir })
        steps.push({ step: 'verify', ok: verify.ok, ...verify })
        if (!verify.ok) {
          /* 管理器报告已应用但 profile 三处不齐：用同一管理器回滚，回滚结果随错误返回。 */
          let rollback
          try {
            const removed = await manager.removeBundle(pkg)
            rollback = { ok: removed?.application === 'applied' || removed?.application === 'restart-required', application: removed?.application ?? null }
            if (!rollback.ok) rollback.error = managerErrorMessage(removed?.error, `宿主插件管理器回滚未生效（application=${removed?.application ?? 'unknown'}）`)
          } catch (e2) { rollback = { ok: false, error: e2?.message || String(e2) } }
          throw fail('VERIFY_FAILED', `安装后校验未通过：${verify.problems.join('；')}${rollback.ok ? '（已回滚）' : '（回滚失败，请重启 DSH 后重试）'}`, { verify, steps, rollback, application, kind: 'plugin-manager' })
        }
        report('完成', 100)
        return {
          appId: app?.id,
          version,
          backend: id,
          installedAt: new Date().toISOString(),
          package: pkg,
          suite: spec.suite || pkg,
          tarball,
          profile: profileDir,
          command: `plugin-manager install ${tarball}`,
          stdout: '',
          stderr: '',
          durationMs: Date.now() - t0,
          application,
          needsRestart: application !== 'applied',
          hotEffectConfirmed: application === 'applied',
          restartReason: result.restartReason || null,
          warnings: Array.isArray(result.warnings) ? result.warnings : [],
          verify,
          steps,
        }
      }

      const before = await profileSnapshot(pkg, spec.suite || pkg)
      report('运行 dsh plugin add', 10)
      let run
      try {
        run = await runDsh(['add', tarball], { label: '运行 dsh plugin add', report })
      } catch (error) {
        /* 失败：检查 profile 是否半成品；若是且 DSH 没自己回滚，尝试 `dsh plugin remove` 收尾（失败只记 warning，不掩盖原始错误）。 */
        const after = await profileSnapshot(pkg, spec.suite || pkg)
        const problems = consistencyProblems(after)
        const changed = before.ok && after.ok && (before.inDependencies !== after.inDependencies || before.inBundles !== after.inBundles || before.inNodeModules !== after.inNodeModules)
        let rollback = null
        if (problems.length && !error.restored) {
          try { await runDsh(['remove', pkg], { label: '回滚' }); rollback = { ok: true, command: `dsh plugin --profile ${profileName} remove ${pkg}` } }
          catch (e2) { rollback = { ok: false, error: e2?.message || String(e2) }; problems.push(`自动回滚失败：${e2?.message || e2}`) }
        }
        Object.assign(error, { consistency: { before, after, problems, changed, rollback }, steps })
        throw error
      }
      const { stdout, stderr } = run
      steps.push({ step: 'run', ok: true, command: `dsh plugin --profile ${profileName} add ${tarball}`, durationMs: Date.now() - t0 })
      report('校验', 95)
      const verify = await verifyInstalled(app, { package: pkg, version }, { profileDir })
      steps.push({ step: 'verify', ok: verify.ok, ...verify })
      if (!verify.ok) {
        /* 命令退出 0 但三处不齐：这是半成品。自动回滚（remove），回滚结果随错误一起返回。 */
        const after = await profileSnapshot(pkg, spec.suite || pkg)
        let rollback = null
        try { await runDsh(['remove', pkg], { label: '回滚' }); rollback = { ok: true, command: `dsh plugin --profile ${profileName} remove ${pkg}` } }
        catch (e2) { rollback = { ok: false, error: e2?.message || String(e2) } }
        throw fail('VERIFY_FAILED', `安装后校验未通过：${verify.problems.join('；')}${rollback?.ok ? '（已自动回滚）' : '（自动回滚失败，请重启 DSH 后重试）'}`, { verify, steps, rollback, consistency: { before, after, problems: verify.problems }, stdout: stdout.trim().slice(-2000), stderr: stderr.trim().slice(-2000) })
      }
      report('完成', 100)
      return {
        appId: app?.id,
        version,
        backend: id,
        installedAt: new Date().toISOString(),
        package: pkg,
        suite: spec.suite || pkg,
        tarball,
        profile: profileDir,
        command: `dsh plugin --profile ${profileName} add ${tarball}`,
        stdout: stdout.trim().slice(-2000),
        stderr: stderr.trim().slice(-2000),
        durationMs: Date.now() - t0,
        needsRestart: true,
        hotEffectConfirmed: false,
        restartReason: 'no-plugin-manager',
        verify,
        steps,
      }
    },

    /**
     * 卸载：区分两种安装来源——
     *  a) `dependencies[pkg]` 以 `link:` 开头（本地套件、开发态 link 安装）：pnpm 不管理 link 依赖，
     *     `dsh plugin remove` 只摘声明、不删 junction（会留 node_modules/<pkg> 让 verifyRemoved 判半成品）。
     *     所以走「本地链接卸载」：删 dependencies 条目、从 dsh.profile.bundles 摘掉、删除 junction 符号链接本身
     *     （只删链接，不删目标目录），写回 package.json；不走 dsh CLI。
     *  b) 其余（tgz / registry）：优先宿主 pluginManager.removeBundle(pkg)（热卸载），缺席时回退
     *     `dsh plugin --profile <p> remove <pkg>`（pnpm remove + DSH 重建 bundles），再校验。
     * 只移除插件本身；其它插件不受影响。平台不保存插件本体，不删任何 app 数据（dataDirs 仍由 store.purgeData 管）。
     */
    async uninstall(app, record) {
      const pkg = record?.package || app?.package || app?.install?.package
      if (!pkg) throw fail('BAD_ARGUMENT', '卸载缺少 package 名')
      const t0 = Date.now()
      const profileFile = path.join(profileDir, 'package.json')
      let pkgJson = null
      try { pkgJson = JSON.parse(await fs.readFile(profileFile, 'utf8')) } catch { pkgJson = null }
      const depSpec = pkgJson?.dependencies?.[pkg]
      const isLinked = typeof depSpec === 'string' && depSpec.startsWith('link:')
      if (isLinked) {
        /* 本地 link 卸载：直接改 profile 声明 + 删除 junction，不经 pnpm。先备份。 */
        const backup = `${profileFile}.bak-uninstall-${Date.now()}`
        try { await fs.copyFile(profileFile, backup) } catch { /* 备份失败不阻断 */ }
        if (pkgJson.dependencies) delete pkgJson.dependencies[pkg]
        const bundles = pkgJson?.dsh?.profile?.bundles
        if (Array.isArray(bundles)) pkgJson.dsh.profile.bundles = bundles.filter((b) => !bundleMatches(b, [pkg]))
        await fs.writeFile(profileFile, JSON.stringify(pkgJson, null, 2) + '\n', 'utf8')
        const linkPath = path.join(profileDir, 'node_modules', ...String(pkg).split('/'))
        let removedLink = false
        try {
          const st = await fs.lstat(linkPath)
          /* 识别它是不是「指向 link: 目标的链接」：
           *  - POSIX / 普通 Windows 符号链接：lstat.isSymbolicLink() 为真；
           *  - 本机 Windows junction：lstat 把 junction 报成目录、readlink 报 EINVAL、realpath 返回自身；
           *    但 stat(link) 与 stat(target) 是同一个文件对象（同 dev+ino）。目标就是 dependencies 里的 link: 路径。
           * 只删链接本身，不删目标目录。 */
          let isLink = st.isSymbolicLink()
          if (!isLink && st.isDirectory()) {
            const target = depSpec.slice('link:'.length)
            try {
              const s1 = await fs.stat(linkPath); const s2 = await fs.stat(target)
              isLink = s1.ino === s2.ino && s1.dev === s2.dev
            } catch { isLink = false }
          }
          if (isLink) {
            try { await fs.rm(linkPath, { force: true, recursive: true }) }
            catch { try { rmdirSync(linkPath) } catch { /* 留给 verify 报 */ } }
            removedLink = !existsSync(linkPath)
          }
        } catch { /* 不存在或不是链接：保留 */ }
        const verify = await verifyRemoved(pkg, { profileDir })
        if (!verify.ok) {
          throw fail('VERIFY_FAILED', `卸载后校验未通过：${verify.problems.join('；')}`, { verify, kind: 'local-link' })
        }
        return {
          removed: [`plugin:${pkg}`, ...(removedLink ? ['link'] : [])], warnings: [], command: `local-link remove ${pkg}`,
          stdout: '', stderr: '', durationMs: Date.now() - t0,
          needsRestart: true, hotEffectConfirmed: false, restartReason: 'linked-package', verify, localLink: true, backup,
        }
      }
      if (manager) {
        let result
        try {
          result = await manager.removeBundle(pkg)
        } catch (e) {
          throw fail('PLUGIN_MANAGER_FAILED', `宿主插件管理器卸载失败：${e?.message || e}`, { cause: e, kind: 'plugin-manager' })
        }
        const application = result?.application
        if (application === 'failed' || application === 'cancelled') {
          throw fail('PLUGIN_MANAGER_FAILED', managerErrorMessage(result?.error, '宿主插件管理器卸载失败'), { application, managerError: result?.error ?? null, kind: 'plugin-manager' })
        }
        if (application !== 'applied' && application !== 'restart-required') {
          throw fail('PLUGIN_MANAGER_FAILED', managerErrorMessage(result?.error, `宿主插件管理器卸载失败：未知的 application 状态（${application ?? 'missing'}）`), { application: application ?? null, managerError: result?.error ?? null, kind: 'plugin-manager' })
        }
        const verify = await verifyRemoved(pkg, { profileDir })
        if (!verify.ok) {
          throw fail('VERIFY_FAILED', `卸载后校验未通过：${verify.problems.join('；')}`, { verify, application, kind: 'plugin-manager' })
        }
        return {
          removed: [`plugin:${pkg}`], warnings: Array.isArray(result.warnings) ? result.warnings : [], command: `plugin-manager remove ${pkg}`,
          stdout: '', stderr: '', durationMs: Date.now() - t0, verify,
          application,
          needsRestart: application !== 'applied',
          hotEffectConfirmed: application === 'applied',
          restartReason: result.restartReason || null,
        }
      }
      const { stdout, stderr } = await runDsh(['remove', pkg], { label: '运行 dsh plugin remove' })
      const verify = await verifyRemoved(pkg, { profileDir })
      if (!verify.ok) {
        throw fail('VERIFY_FAILED', `卸载后校验未通过：${verify.problems.join('；')}`, { verify, stdout: stdout.trim().slice(-2000), stderr: stderr.trim().slice(-2000) })
      }
      return {
        removed: [`plugin:${pkg}`], warnings: [], command: `dsh plugin --profile ${profileName} remove ${pkg}`,
        stdout: stdout.trim().slice(-2000), stderr: stderr.trim().slice(-2000), durationMs: Date.now() - t0,
        /* 回退 CLI：DSH 重建 composition 需重启；热生效未确认。 */
        needsRestart: true, hotEffectConfirmed: false, restartReason: 'no-plugin-manager', verify,
      }
    },
  }
}

/**
 * 预留的 npm registry 后端占位（不注册、仅声明接口形状）：接 npm 时实现 canInstall/install/uninstall。
 * 真实安装现在由 createUrlBackend（capyclaw-url）承担；两者同接口，register 进来即可被商店核心选用。
 */
export const NPM_BACKEND_CONTRACT = {
  id: 'npm',
  title: 'npm registry 安装',
  kind: 'npm',
  canInstall: '(app) => boolean',
  install: '(app, { report }) => Promise<InstallRecord>',
  uninstall: '(app, record) => Promise<void>',
}
