/**
 * @capyclaw/asset-service —— 通用对象资产仓库。
 *
 * 功能插件不再各自实现 `/assets/<sha256>`、base64 上传、content-type 与缓存头。
 * 资产按 sha256 去重，url 为 `/assets/<id>`。
 *
 * 两种后端：
 *   - workspace：storeClient（ctx.workspace 的 scoped client），资产归当前 work；
 *   - file：本地目录，适合无 workspace 的独立运行/测试。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { send, readBody } from '@capyclaw/plugin-kit/service/http'
import { createServiceApi } from '@capyclaw/plugin-kit/service/api'
import { ASSET_URL_PREFIX } from '@capyclaw/foundation/abi'
import { resolveStrategy } from './strategy.mjs'

export {
  STRATEGY_SPACE,
  STRATEGY_DEFAULTS,
  resolveStrategy,
  setStrategy,
  resetStrategy,
  strategySignature,
  strategyDiff,
} from './strategy.mjs'

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

const ASSET_ID_RE = /^[a-f0-9]{64}$/

function validId(id) {
  return ASSET_ID_RE.test(String(id || ''))
}

function normalizeBuffer(value) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  throw new Error('asset: 数据必须是 Buffer/Uint8Array')
}

/** 基于 ctx.workspace 的 scoped WorkspaceClient。 */
export function createWorkspaceAssetStore({ storeClient, workId = 'main' } = {}) {
  if (!storeClient || typeof storeClient.put !== 'function') throw new Error('createWorkspaceAssetStore 需要 storeClient')
  return {
    kind: 'workspace',
    async put(value, contentType = 'application/octet-stream') {
      const buffer = normalizeBuffer(value)
      const id = sha256(buffer)
      const key = `assets/${id}`
      storeClient.put(workId, key, buffer, { contentType })
      return { id, key, url: `${ASSET_URL_PREFIX}${id}`, size: buffer.length, contentType }
    },
    get(id) {
      if (!validId(id)) return null
      const key = `assets/${id}`
      try {
        const data = storeClient.get(workId, key)
        if (!data) return null
        const meta = storeClient.list(workId).find((item) => item.key === key)
        return { data, contentType: meta?.contentType || 'application/octet-stream' }
      } catch {
        /* 缺失/权限错误按 404 处理，不能把 500 泄漏给资产路由。 */
        return null
      }
    },
    has(id) {
      if (!validId(id)) return false
      const key = `assets/${id}`
      try {
        /* 只判断存在，不把对象字节读出来。 */
        if (typeof storeClient.list === 'function') return storeClient.list(workId).some((item) => item?.key === key)
        return !!storeClient.get(workId, key)
      } catch { return false }
    },
  }
}

/** 本地目录后端：<dir>/<sha256> + <dir>/<sha256>.meta.json。 */
export function createFileAssetStore({ dir, strategy } = {}) {
  if (!dir) throw new Error('createFileAssetStore 需要 dir')
  fs.mkdirSync(dir, { recursive: true })
  /* 内部结构策略（见 strategy.mjs）：默认为生产行为；评估/进化用显式 strategy 注入，
   * 不污染进程级默认值，也不改变任何对外接口。 */
  const S = resolveStrategy(strategy)
  /* 完整性校验缓存（性能优化，2026-11-25）：
   * 内容寻址仓库每次 get 都全量复核 sha256，5MB 对象热读 ~2.7ms 纯哈希（实测占 CPU 30%）。
   * 对象是不可变的：data 文件只由本 store 以「临时文件 + 原子 rename」写入一次，此后永不覆盖，
   * 只可能被 delete/gc 整体移除。因此 (size, mtimeMs) 与上次全量校验时一致 ⇒ 内容未变，
   * 可跳过重哈希；任何写入/截断都会改变 mtime/size，立即回落到全量校验。
   * 这与 editor-host 静态服务的 (size,mtime) 缓存是同一信任模型（见 plugin-kit/service/static.mjs
   * 的读盘策略注释）。首次读取、stat 不匹配、校验失败仍走全量 sha256，篡改对象照样拒绝。
   * LRU 上限 4096 条（每条约百字节），delete/gc 同步失效。 */
  const verified = new Map()
  /* 上限来自策略：0 = 关闭校验缓存（每次都全量校验，等价于 hash-always 的 CPU 成本）。 */
  const VERIFIED_MAX = S.verifiedCacheMax
  const rememberVerified = (id, entry) => {
    if (VERIFIED_MAX <= 0) return
    verified.delete(id)
    verified.set(id, entry)
    while (verified.size > VERIFIED_MAX) verified.delete(verified.keys().next().value)
  }
  const readMeta = (metaFile) => {
    try {
      const st = fs.statSync(metaFile)
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
      return { contentType: meta?.contentType || 'application/octet-stream', size: meta?.size, mtimeMs: st.mtimeMs }
    } catch {
      return null
    }
  }
  /* meta 侧车读取策略（strategy.mjs::metaCache）：
   *   off   —— 每次 stat + 读文件 + JSON.parse（生产默认）
   *   mtime —— 按 meta 文件 mtime 缓存解析结果；meta 被改写 ⇒ mtime 变 ⇒ 自动重读。
   * 命中时省掉 readFileSync+JSON.parse，只留一次 stat；与 verified 校验缓存同一信任模型。 */
  const metaCache = new Map()
  const META_CACHE_MAX = 4096
  const readMetaCached = (metaFile) => {
    if (S.metaCache !== 'mtime') return readMeta(metaFile)
    let st
    try { st = fs.statSync(metaFile) } catch { metaCache.delete(metaFile); return null }
    const hit = metaCache.get(metaFile)
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.value
    const value = readMeta(metaFile)
    if (!value) { metaCache.delete(metaFile); return null }
    metaCache.delete(metaFile)
    metaCache.set(metaFile, { mtimeMs: value.mtimeMs, value })
    while (metaCache.size > META_CACHE_MAX) metaCache.delete(metaCache.keys().next().value)
    return value
  }
  return {
    kind: 'file',
    async put(value, contentType = 'application/octet-stream') {
      const buffer = normalizeBuffer(value)
      const id = sha256(buffer)
      const file = path.join(dir, id)
      const metaFile = file + '.meta.json'
      const existingOk = (() => {
        try { return fs.statSync(file).size === buffer.length } catch { return false }
      })()
      let wroteData = false
      if (!existingOk) {
        /* 落盘策略（strategy.mjs::writeMode/fsync）：
         *   atomic+none —— 临时文件 + rename（生产默认：崩溃不会留下半个可见对象）
         *   direct      —— 直写目标文件（少一次 rename；崩溃可能留下截断对象）
         *   fsync=data  —— 写后 fsync 数据文件（atomic 时先 fsync 临时文件再 rename） */
        const target = S.writeMode === 'direct'
          ? file
          : `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
        if (S.fsync === 'data') {
          const fd = fs.openSync(target, 'w')
          try {
            fs.writeSync(fd, buffer)
            fs.fsyncSync(fd)
          } finally { fs.closeSync(fd) }
        } else {
          fs.writeFileSync(target, buffer)
        }
        if (target !== file) fs.renameSync(target, file)
        wroteData = true
        if (S.metaCache === 'mtime') metaCache.delete(metaFile)
      }
      /* 去重热路径：data 已存在且 meta 的 contentType/size 完全一致时跳过重写。
       * 原实现每次 put 都 write+rename meta（Windows 上 ~0.4ms），重复上传大资产时
       * 这是去重判定路径上除哈希外最大的开销。读一次小 JSON 比对比重写便宜得多；
       * 声明了不同 contentType 时仍照旧覆盖 meta，外部可观察行为不变。
       * 新写入 data 时保持原行为直接写 meta，不做多余读取。 */
      const meta = wroteData ? null : readMetaCached(metaFile)
      /* 去重 meta 策略（strategy.mjs::dedupeMeta）：
       *   skip    —— 读一次小 JSON 比对，一致则不重写（生产默认）
       *   rewrite —— 无条件重写（多一次 tmp+rename，但绝不漏更新） */
      const needMeta = S.dedupeMeta === 'rewrite'
        || wroteData
        || !meta
        || meta.contentType !== contentType
        || meta.size !== buffer.length
      if (needMeta) {
        const metaTmp = `${metaFile}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
        fs.writeFileSync(metaTmp, JSON.stringify({ contentType, size: buffer.length }))
        fs.renameSync(metaTmp, metaFile)
        if (S.metaCache === 'mtime') metaCache.delete(metaFile)
      }
      /* 不在 put 里登记校验缓存：Windows 上路径 stat ~0.14ms/次（bench/probe-stat.mjs
       * 实测），登记要 2 次 stat，会把冷 put 拖慢 ~0.28ms；而首次 get 本来就要 stat，
       * 让它顺带全量校验+登记（与原实现首次读行为完全一致），总工作量不增反减。
       * 冷 put 因此保持与原实现相同的系统调用数。 */
      return { id, key: id, url: `${ASSET_URL_PREFIX}${id}`, size: buffer.length, contentType }
    },
    get(id) {
      if (!validId(id)) return null
      const file = path.join(dir, path.basename(String(id)))
      try {
        const st = fs.statSync(file)
        /* 校验策略（strategy.mjs::verify）：
         *   stat-cache  —— (size,mtime) 未变则跳过全量 sha256（生产默认）
         *   hash-always —— 每次都全量复核（cached 分支不进，直接走下面的 sha256）
         *   trust       —— 完全不复核（最快；放弃内容寻址的完整性承诺，被约束淘汰） */
        const cached = S.verify === 'stat-cache' ? verified.get(id) : null
        if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
          /* 校验状态未变：跳过全量重哈希（见 verified 注释）。data 仍整块读出——
           * get() 的公共契约是返回 Buffer；HTTP 热路径走 open() 流式旁路。 */
          const data = fs.readFileSync(file)
          let contentType = cached.contentType
          const meta = readMetaCached(file + '.meta.json')
          if (meta && meta.mtimeMs !== cached.metaMtimeMs) {
            contentType = meta.contentType
            cached.metaMtimeMs = meta.mtimeMs
            cached.contentType = contentType
          } else if (!meta) {
            contentType = 'application/octet-stream'
          }
          rememberVerified(id, cached)
          return { data, contentType }
        }
        const data = fs.readFileSync(file)
        /* 内容寻址仓库必须复核 hash：截断/篡改的对象不能静默返回。trust 策略显式放弃这条。 */
        if (S.verify !== 'trust' && sha256(data) !== id) {
          console.error(`[asset-service] 对象校验失败，拒绝返回: ${id}`)
          verified.delete(id)
          return null
        }
        const meta = readMetaCached(file + '.meta.json')
        if (S.verify === 'stat-cache') {
          rememberVerified(id, {
            size: st.size,
            mtimeMs: st.mtimeMs,
            metaMtimeMs: meta?.mtimeMs ?? 0,
            contentType: meta?.contentType || 'application/octet-stream',
          })
        }
        return { data, contentType: meta?.contentType || 'application/octet-stream' }
      } catch {
        return null
      }
    },
    /**
     * 只取元信息（size + contentType），不读对象数据、不算哈希。HEAD /assets/<id> 用。
     *  additive：旧 store 没有此方法时路由回落到 get()。
     */
    stat(id) {
      if (!validId(id)) return null
      const file = path.join(dir, path.basename(String(id)))
      try {
        const st = fs.statSync(file)
        if (!st.isFile()) return null
        const meta = readMetaCached(file + '.meta.json')
        return { size: st.size, contentType: meta?.contentType || 'application/octet-stream' }
      } catch {
        return null
      }
    },
    /**
     * 流式读取旁路（additive，HTTP GET 热路径用）：校验缓存命中时返回
     * { size, contentType, data|stream }：≤1MB 直接给 data（整块发送更省），>1MB 给惰性 stream；
     * 缓存未命中（首次读/文件已变）返回 null，调用方回落 get() 走全量校验。
     */
    open(id) {
      if (!validId(id)) return null
      const file = path.join(dir, path.basename(String(id)))
      try {
        const st = fs.statSync(file)
        if (!st.isFile()) return null
        const cached = verified.get(id)
        /* 与 get() 同一校验策略：只有 stat-cache 命中才走旁路；hash-always 返回 null
         * 让调用方回落 get()（那里会全量复核）；trust 直接放行（本策略已放弃完整性）。 */
        const verifiedOk = S.verify === 'trust'
          || (S.verify === 'stat-cache' && cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs)
        if (!verifiedOk) return null
        let contentType
        const meta = readMetaCached(file + '.meta.json')
        if (S.verify === 'stat-cache' && cached) {
          contentType = cached.contentType
          if (meta && meta.mtimeMs !== cached.metaMtimeMs) {
            contentType = meta.contentType
            cached.metaMtimeMs = meta.mtimeMs
            cached.contentType = contentType
          } else if (!meta) {
            contentType = 'application/octet-stream'
          }
          rememberVerified(id, cached)
        } else {
          contentType = meta?.contentType || 'application/octet-stream'
        }
        /* 投递策略（strategy.mjs::delivery/deliveryBufferMaxBytes）：
         *   hybrid —— ≤阈值整块读、更大走 stream（生产默认；bench 实测 1MB 是拐点）
         *   buffer —— 一律整块（少事件循环回合，峰值内存随对象大小上涨）
         *   stream —— 一律惰性 stream（峰值内存低，小对象多一次回合开销） */
        const asBuffer = S.delivery === 'buffer'
          || (S.delivery === 'hybrid' && st.size <= S.deliveryBufferMaxBytes)
        if (asBuffer) return { size: st.size, contentType, data: fs.readFileSync(file) }
        return { size: st.size, contentType, stream: fs.createReadStream(file) }
      } catch {
        return null
      }
    },
    has(id) {
      if (!validId(id)) return false
      try { return fs.existsSync(path.join(dir, path.basename(String(id)))) } catch { return false }
    },
    /** 删除单个对象（data + meta）。内容寻址仓库此前只增不删，磁盘无界增长。 */
    async delete(id) {
      if (!validId(id)) return false
      const file = path.join(dir, path.basename(String(id)))
      let existed = false
      try {
        existed = fs.existsSync(file)
        fs.rmSync(file, { force: true })
        fs.rmSync(file + '.meta.json', { force: true })
      } catch { /* 尽力删除 */ }
      verified.delete(id) /* 校验缓存与删除同步失效 */
      metaCache.delete(file + '.meta.json')
      return existed
    },
    /**
     * 垃圾回收：清崩溃残留的孤儿 .tmp、按 mtime 龄淘汰、按总量 LRU 淘汰。
     * keepIds 里的对象（仍被引用）永不删。返回 {removed, freedBytes, orphanTmpRemoved}。
     */
    async gc({ maxAgeMs = 0, maxBytes = 0, keepIds = [] } = {}) {
      const keep = new Set(keepIds)
      const now = Date.now()
      let removed = 0
      let freedBytes = 0
      let orphanTmpRemoved = 0
      let names
      try { names = fs.readdirSync(dir) } catch { return { removed, freedBytes, orphanTmpRemoved } }
      /* 孤儿 tmp：put 中途崩溃留下的半成品，超过 1h 宽限才清（避免误删在途写入）。 */
      for (const name of names) {
        if (!name.includes('.tmp-')) continue
        const full = path.join(dir, name)
        try {
          const st = fs.statSync(full)
          if (now - st.mtimeMs > 3600000) { fs.rmSync(full, { force: true }); orphanTmpRemoved += 1 }
        } catch { /* 忽略 */ }
      }
      const objects = []
      for (const name of fs.readdirSync(dir)) {
        if (!validId(name)) continue
        const full = path.join(dir, name)
        try { const st = fs.statSync(full); objects.push({ id: name, full, size: st.size, mtime: st.mtimeMs }) } catch { /* 忽略 */ }
      }
      const removeObject = (o) => {
        try {
          fs.rmSync(o.full, { force: true })
          fs.rmSync(o.full + '.meta.json', { force: true })
          removed += 1
          freedBytes += o.size
          verified.delete(o.id) /* gc 淘汰同步失效校验缓存 */
          metaCache.delete(o.full + '.meta.json')
        } catch { /* 忽略 */ }
      }
      if (maxAgeMs > 0) {
        for (const o of objects) {
          if (!keep.has(o.id) && now - o.mtime > maxAgeMs) removeObject(o)
        }
      }
      if (maxBytes > 0) {
        const alive = objects.filter((o) => fs.existsSync(o.full)).sort((a, b) => a.mtime - b.mtime)
        let total = alive.reduce((sum, o) => sum + o.size, 0)
        for (const o of alive) {
          if (total <= maxBytes) break
          if (keep.has(o.id)) continue
          removeObject(o)
          total -= o.size
        }
      }
      return { removed, freedBytes, orphanTmpRemoved }
    },
  }
}

/** 防止 text/html / svg 在 loopback 同源执行脚本；图片仍按原 MIME 内联。
 *  安全类型保留原始参数（charset 等），不再一刀切剥掉——否则文本资产 charset 丢失。 */
function safeContentType(type) {
  const raw = String(type || '').replace(/[\r\n]/g, '').trim()
  const base = raw.split(';')[0].trim().toLowerCase() || 'application/octet-stream'
  if (base === 'text/html' || base === 'application/xhtml+xml' || base === 'image/svg+xml') {
    return 'text/plain; charset=utf-8'
  }
  return raw || 'application/octet-stream'
}

/**
 * service-host 兼容的资产路由。
 * GET/HEAD `/assets/<id>`（同时兼容 `<basePath>/assets/<id>`）；
 * POST `/assets` 或 `<basePath>/assets`（JSON: { data: base64, contentType }）。
 */
export function createAssetRoutes({ assetStore, basePath = '', maxUploadBytes = 10 * 1024 * 1024 } = {}) {
  const prefix = basePath === '/' ? '' : String(basePath || '').replace(/\/+$/, '')
  const getPrefixes = [ASSET_URL_PREFIX, prefix ? `${prefix}${ASSET_URL_PREFIX}` : null].filter(Boolean)
  const postPaths = new Set(['/assets', prefix ? `${prefix}/assets` : null].filter(Boolean))
  return async function assetRoutes(req, res, u) {
    const p = u.pathname
    if (req.method === 'GET' || req.method === 'HEAD') {
      const getPrefix = getPrefixes.find((candidate) => p.startsWith(candidate))
      if (getPrefix) {
        if (!assetStore) { send(req, res, 404, { error: 'asset store unavailable' }); return true }
        let id
        try { id = decodeURIComponent(p.slice(getPrefix.length)) } catch {
          /* 畸形百分号编码（如 /assets/%zz）：decodeURIComponent 抛 URIError，
           * 不包会一路冒成 500。这是客户端错误，回 400。 */
          send(req, res, 400, { error: 'malformed asset id encoding' }); return true
        }
        if (!validId(id)) { send(req, res, 404, { error: 'asset not found' }); return true }
        /* 不可变对象的响应头：GET/HEAD 完全一致（与原实现逐字节相同）。 */
        const assetHeaders = (contentType, size) => ({
          'content-type': safeContentType(contentType),
          'content-length': size,
          'cache-control': 'public, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
        })
        if (req.method === 'HEAD') {
          /* HEAD 快路径：只 stat+meta，不读对象数据、不算哈希（原实现为头部付全量读+哈希）。
           * additive：旧 store 没有 stat() 时回落 get()。 */
          const meta = typeof assetStore.stat === 'function' ? assetStore.stat(id) : null
          if (meta) { res.writeHead(200, assetHeaders(meta.contentType, meta.size)); res.end(); return true }
          const asset = assetStore.get(id)
          if (!asset) { send(req, res, 404, { error: 'asset not found' }); return true }
          res.writeHead(200, assetHeaders(asset.contentType, asset.data.length))
          res.end()
          return true
        }
        /* GET 热路径：校验缓存命中时走 open() 旁路——小对象（≤1MB）整块发送、大对象
         * 流式 pipe（避免每请求整块分配大 Buffer）；冷路径（首次读/文件已变）或旧 store
         * 回落 get() 全量校验 + 整块响应。 */
        const opened = typeof assetStore.open === 'function' ? assetStore.open(id) : null
        if (opened) {
          res.writeHead(200, assetHeaders(opened.contentType, opened.size))
          if (opened.data) { res.end(opened.data); return true }
          const stream = opened.stream
          stream.on('error', () => { res.destroy() })
          res.on('close', () => { if (!stream.destroyed) stream.destroy() })
          stream.pipe(res)
          return true
        }
        const asset = assetStore.get(id)
        if (!asset) { send(req, res, 404, { error: 'asset not found' }); return true }
        res.writeHead(200, assetHeaders(asset.contentType, asset.data.length))
        res.end(asset.data)
        return true
      }
    }
    if (postPaths.has(p) && req.method === 'POST') {
      if (!assetStore) { send(req, res, 503, { error: 'asset store unavailable' }); return true }
      let body
      try { body = await readBody(req, maxUploadBytes) } catch (error) {
        const status = error?.code === 'BODY_TOO_LARGE' ? 413 : 400
        send(req, res, status, { error: String(error.message || error) })
        return true
      }
      if (!body || typeof body.data !== 'string' || !body.data) {
        send(req, res, 400, { error: '缺少图片数据' })
        return true
      }
      const buffer = Buffer.from(body.data, 'base64')
      /* 严格 base64：非法字符 / 错误填充 / 非规范编码一律 400，不再宽松解码把损坏
       * 字节静默入库（B 轴 P0-7）。round-trip 比对同时挡住非规范填充位。 */
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(body.data) || body.data.length % 4 !== 0 || buffer.toString('base64') !== body.data) {
        send(req, res, 400, { error: '图片数据不是合法 base64' })
        return true
      }
      if (!buffer.length) { send(req, res, 400, { error: '图片数据为空' }); return true }
      const asset = await assetStore.put(buffer, body.contentType || 'application/octet-stream')
      /* 回给与 GET 一致的 sanitized content-type（保留 charset、script 类转 text/plain）。 */
      send(req, res, 200, { ok: true, ...asset, contentType: safeContentType(asset.contentType) })
      return true
    }
    return false
  }
}

export function createAssetHost(config = {}) {
  const defaultStore = config.storeClient
    ? createWorkspaceAssetStore({ storeClient: config.storeClient, workId: config.workId })
    : config.dir
      ? createFileAssetStore({ dir: config.dir, strategy: config.strategy })
      : null

  /* 能力标签如实申报：gc/delete 仅当底层 store 支持时才 advertise（file store 有，
   * workspace store 无），避免「声明满足、活实例缺方法」。 */
  const tags = ['workspace-store', 'file-store', 'routes', 'sha256', 'mount']
  if (typeof defaultStore?.gc === 'function') tags.push('gc')
  if (typeof defaultStore?.delete === 'function') tags.push('delete')

  return {
    api: createServiceApi('assets', '1.0.0', tags),
    version: '0.1.0',
    createStore: createWorkspaceAssetStore,
    createFileStore: createFileAssetStore,
    routes: createAssetRoutes,
    store: defaultStore,
    /**
     * 每个 service-host app 只挂一次资产路由，避免多个插件重复争抢 /assets。
     * @param {object} hostApp createServiceApp() 返回值
     * @param {{ store?: object, basePath?: string }} options
     */
    mount(hostApp, { store = defaultStore, basePath = '' } = {}) {
      if (!hostApp || typeof hostApp.use !== 'function') throw new Error('assets.mount 需要 service-host app')
      if (!store) throw new Error('assets.mount: 没有可用 store')
      if (hostApp.__dshAssetsMounted) return () => {}
      hostApp.__dshAssetsMounted = true
      const unuse = hostApp.use(createAssetRoutes({ assetStore: store, basePath }))
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        /* 真正卸载路由；否则热重载后旧 store 仍会抢答 /assets。 */
        if (typeof unuse === 'function') unuse()
        hostApp.__dshAssetsMounted = false
      }
    },
    async put(value, contentType) {
      if (!defaultStore) throw new Error('asset-service: 未配置 storeClient/dir')
      return defaultStore.put(value, contentType)
    },
    get(id) {
      if (!defaultStore) throw new Error('asset-service: 未配置 storeClient/dir')
      return defaultStore.get(id)
    },
    async delete(id) {
      if (typeof defaultStore?.delete !== 'function') throw new Error('asset-service: 当前 store 不支持 delete')
      return defaultStore.delete(id)
    },
    async gc(options) {
      if (typeof defaultStore?.gc !== 'function') throw new Error('asset-service: 当前 store 不支持 gc')
      return defaultStore.gc(options)
    },
  }
}
