/**
 * 离线镜像索引 —— manifest 的单一读取/索引实现（mirror.mjs 与 workstore.mjs 共读）。
 *
 * 过去 mirror.mjs 建 exact/byPath/bundles 三索引，workstore.mjs 的 readMirrorCode
 * 又各自 JSON.parse 整份 manifest 找代码包——同一份清单知识维护两处。这里收敛：
 *   - load()：按 manifest mtime 缓存三索引（精确 / 同 path / 同作品任意版本产物）；
 *   - readFile(entry, s)：读快照响应体，≤2MB 小件缓存（>128 条清空），大件现读现发；
 *   - codeFor(workNum, exts)：按作品号取 /js 或 /decorator.js 代码包（bundles O(1) 查找）。
 *
 * 宿主半（plugin.mjs）建一个实例注入 mirror 与 workstore，整份 manifest 只解析一次。
 * 未注入时各消费方也可自建（传 mirrorDir），行为一致。
 */
import fs from 'node:fs'
import path from 'node:path'

export function createMirrorIndex(dir, { log } = {}) {
  const manifestFile = path.join(dir, 'manifest.json')
  const fileDir = path.join(dir, 'files')
  let state = null
  let warned = false

  function load() {
    let stat
    try {
      stat = fs.statSync(manifestFile)
    } catch {
      if (!warned) {
        warned = true
        log?.info?.('offline-ddr0: 没有离线镜像，退回反代上游')
      }
      state = { enabled: false }
      return null
    }
    if (state && state.enabled && state.mtime === stat.mtimeMs) return state
    try {
      const list = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
      const exact = new Map()
      const byPath = new Map()
      const bundles = new Map()
      for (const entry of list) {
        if (!entry || entry.status !== 200 || !entry.file) continue
        exact.set(`${entry.method} ${entry.path}`, entry)
        if (entry.method !== 'GET') continue
        const bare = entry.path.split('?')[0]
        if (!byPath.has(bare)) byPath.set(bare, entry)
        const m = /^\/api\/works\/works\/(\d+)\/version\/\d+\/([a-z.]+)$/.exec(bare)
        if (m) bundles.set(`${m[1]}/${m[2]}`, entry)
      }
      const total = list.reduce((n, e) => n + (e.size || 0), 0)
      state = { enabled: true, mtime: stat.mtimeMs, exact, byPath, bundles, cache: new Map(), count: list.length }
      log?.info?.(`offline-ddr0: 离线镜像就绪 ${list.length} 条 / ${(total / 1048576).toFixed(1)}MB`)
      return state
    } catch (error) {
      log?.error?.(`offline-ddr0: 读取离线镜像清单失败: ${error.message}`)
      state = { enabled: false }
      return null
    }
  }

  function readFile(entry, s = load()) {
    if (!s || !s.enabled || !entry) return null
    const cacheKey = entry.file
    const hit = s.cache.get(cacheKey)
    if (hit) return hit
    let body
    try {
      body = fs.readFileSync(path.join(fileDir, entry.file))
    } catch (error) {
      log?.warn?.(`offline-ddr0: 镜像文件缺失 ${entry.file}: ${error.message}`)
      return null
    }
    // 只缓存 2MB 以下的小件，作品代码现读现发，避免常驻几十 MB。
    if (body.length <= 2 * 1024 * 1024) {
      if (s.cache.size > 128) s.cache.clear()
      s.cache.set(cacheKey, body)
    }
    return body
  }

  /** 按作品号取代码包：exts 依序尝试（如 ['js','decorator.js']），命中非空即返回。 */
  function codeFor(workNum, exts) {
    const s = load()
    if (!s || !s.enabled) return null
    for (const ext of exts) {
      const entry = s.bundles.get(`${workNum}/${ext}`)
      if (!entry) continue
      const buf = readFile(entry, s)
      if (buf && buf.length) return buf
    }
    return null
  }

  return {
    load,
    readFile,
    codeFor,
    get enabled() {
      return Boolean(load()?.enabled)
    },
    stats() {
      const s = load()
      return s && s.enabled ? { entries: s.count, bytes: [...s.exact.values()].reduce((n, e) => n + e.size, 0) } : null
    },
  }
}
