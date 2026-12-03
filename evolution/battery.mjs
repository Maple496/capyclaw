/**
 * 负载电池：一个基因组（= 一套底座内部策略）在**隔离临时目录 + 真实 loopback 端口**上
 * 跑一遍固定工作负载，返回原始样本 + 正确性探针结果。
 *
 * 设计原则（为什么这样测才可信）：
 *   1. **不做推断**：这里只产出原始样本与确定性探针结论；归一化、配对比较、显著性检验
 *      全部留给上层（metrics.mjs / evolve.mjs）。测量与判断分离，才能在同一批样本上
 *      换用不同统计口径而不用重跑。
 *   2. **注入必须可验证**：跑之前解析「实际生效」的策略/调优，和请求的基因组逐基因比对；
 *      不一致就报 `injectionMismatch`。env 注入被静默忽略是这类实验最隐蔽的坑。
 *   3. **正确性探针是硬门槛**：篡改检测、往返一致、HEAD 语义、并发去重这些不是性能指标，
 *      失败即该方案不可用于生产（由上层判 infeasible，不参与性能排名）。
 *   4. **工作集要跨越缓存容量**：单独准备 24 个 1MB 对象并循环读取，让
 *      `verifiedCacheMax`/`metaCache` 的差异真的表现在延迟上，而不是被热缓存掩盖。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'

import {
  createFileAssetStore,
  createAssetRoutes,
} from '../layers/l1-drivers/capyclaw-asset-service/src/index.mjs'
import { resolveStrategy, resetStrategy, setStrategy } from '../layers/l1-drivers/capyclaw-asset-service/src/strategy.mjs'
import {
  createServiceApp,
  createSharedHost,
} from '../layers/l1-drivers/capyclaw-service-host/src/index.mjs'
import { tuning, resetTuning, setTuning } from '../layers/l1-drivers/capyclaw-service-host/src/tuning.mjs'
import { GENE_KEYS, GENE_GROUP } from './spec.mjs'
import { genomeSignature } from './genome.mjs'

const KB = 1024
const MB = 1024 * 1024

const now = () => Number(process.hrtime.bigint()) / 1e6

/* ---------- 轻量统计（只描述样本，不做推断） ---------- */
export function sampleStats(samples) {
  if (samples.length === 0) return { n: 0 }
  const s = [...samples].sort((a, b) => a - b)
  const at = (q) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]
  const sum = s.reduce((a, b) => a + b, 0)
  return {
    n: s.length,
    mean: +(sum / s.length).toFixed(4),
    median: +at(0.5).toFixed(4),
    p90: +at(0.9).toFixed(4),
    p95: +at(0.95).toFixed(4),
    p99: +at(0.99).toFixed(4),
    min: +s[0].toFixed(4),
    max: +s[s.length - 1].toFixed(4),
  }
}

/* ---------- 默认工作负载参数（nScale 可在开发时缩小） ---------- */
function profile(nScale = 1) {
  const n = (x) => Math.max(3, Math.round(x * nScale))
  return {
    assetPut1mbCold: n(12),
    assetPut5mbCold: n(6),
    assetPut1mbDedupe: n(20),
    assetGet1mb: n(24),
    assetGet5mb: n(10),
    assetGet1mbScan: n(36),
    assetStat1mb: n(40),
    httpGet1mb: n(24),
    httpGet5mb: n(10),
    httpHead1mb: n(30),
    staticSmall: n(50),
    staticLarge: n(25),
    dispatchPlain: n(400),
    dispatchSession: n(400),
    dispatch404: n(200),
    dispatchPostOrigin: n(200),
    dispatchSharedSession: n(200),
    /* 并发：连接复用与队列行为 */
    concurrentRounds: n(4),
    concurrentWidth: 8,
  }
}

/** 解析「实际生效」的扁平基因组（用于验证 env 注入是否真的落地）。 */
export function resolveEffectiveGenome() {
  const strategy = resolveStrategy()
  const t = tuning()
  const out = {}
  for (const key of GENE_KEYS) {
    const group = GENE_GROUP[key]
    out[key] = group === 'asset' ? strategy[key] : t[key]
  }
  return out
}

function fakeRes() {
  const out = { status: 0, headers: {}, body: '' }
  const res = {
    out,
    destroyed: false,
    writableEnded: false,
    writeHead(code, headers) { out.status = code; out.headers = headers || {}; return res },
    setHeader(name, value) { out.headers[name] = value },
    end(chunk) { out.body = chunk ? String(chunk) : ''; res.writableEnded = true; return res },
    destroy() { res.destroyed = true },
  }
  return res
}
const fakeReq = (url, method = 'GET', headers = {}) => ({ url, method, headers, socket: {} })

function httpAgent(width = 1) {
  return new http.Agent({ keepAlive: true, keepAliveMsecs: 1000, maxSockets: width })
}

function httpRequest(agent, base, method, p) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${p}`, { method, agent }, (res) => {
      let bytes = 0
      res.on('data', (c) => { bytes += c.length })
      res.on('end', () => resolve({ status: res.statusCode, bytes, headers: res.headers }))
    })
    req.on('error', reject)
    req.end()
  })
}

/** 唯一内容生成器：改前 8 字节即可保证 id 唯一，避免 randomBytes 成本混入测量。 */
function uniqueBuffer(baseBuf, i) {
  const b = Buffer.from(baseBuf)
  b.writeUInt32BE((0x5eed0000 + i) >>> 0, 0)
  b.writeUInt32BE(i >>> 0, 4)
  return b
}

/**
 * 跑一遍电池。
 * @param {object} opts
 * @param {object|null} opts.expectedGenome 期望生效的基因组（验证 env 注入）
 * @param {object|null} opts.explicitGenome 显式注入（进程内校准用；null = 走 env）
 * @param {number} opts.nScale 样本量缩放（默认 1）
 * @param {boolean} opts.keepDir 保留临时目录（调试）
 */
export async function runBattery({ expectedGenome = null, explicitGenome = null, nScale = 1, keepDir = false, seed = 1 } = {}) {
  const startedAt = Date.now()
  const P = profile(nScale)
  const samples = {}
  const errors = {}
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-battery-'))
  const storeDir = path.join(root, 'objects')
  const staticDir = path.join(root, 'static')
  const hostDir = path.join(root, 'host')
  fs.mkdirSync(staticDir, { recursive: true })
  fs.mkdirSync(hostDir, { recursive: true })

  /* 大小配置：小文件走缓存热路径，大文件压过 hybrid 阈值 */
  fs.writeFileSync(path.join(staticDir, 'index.html'), `<!doctype html><title>bench</title>${'<p>hello</p>'.repeat(150)}`)
  fs.writeFileSync(path.join(staticDir, 'app.js'), `/* bench */\n${'console.log("line");\n'.repeat(24000)}`)
  const staticSmallBytes = fs.statSync(path.join(staticDir, 'index.html')).size
  const staticLargeBytes = fs.statSync(path.join(staticDir, 'app.js')).size

  let strategy = null
  let tuningPatch = null
  if (explicitGenome) {
    strategy = {}
    tuningPatch = {}
    for (const key of GENE_KEYS) {
      const group = GENE_GROUP[key]
      if (group === 'asset') strategy[key] = explicitGenome[key]
      else tuningPatch[key] = explicitGenome[key]
    }
    resetStrategy()
    resetTuning()
    setStrategy(strategy)
    setTuning(tuningPatch)
  } else {
    /* 走 env 路径（子进程模式）：先触发一次解析，确保 env 被读进来 */
    resolveStrategy()
    tuning()
  }

  const effectiveGenome = resolveEffectiveGenome()
  const requested = expectedGenome || explicitGenome || effectiveGenome
  const mismatches = []
  for (const key of GENE_KEYS) {
    if (requested[key] !== undefined && requested[key] !== effectiveGenome[key]) {
      mismatches.push({ key, requested: requested[key], effective: effectiveGenome[key] })
    }
  }

  const store = createFileAssetStore({ dir: storeDir })
  const app = createServiceApp({ id: 'evo-battery', title: 'Evolution Battery', version: '0.0.0', ledgerFile: null })
  app.use(createAssetRoutes({ assetStore: store }))
  app.static('/ui', staticDir)
  app.get('/api/ping', (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('pong') })
  app.post('/api/echo', (req, res) => { res.writeHead(200); res.end('ok') })

  const child = createServiceApp({ id: 'evo-battery-child', title: 'Child', version: '0.0.0' })
  child.get('/api/ping', (req, res) => { res.writeHead(200); res.end('pong') })
  const shared = createSharedHost({ id: 'evo-battery-shared' })
  shared.mount('/plugins/ppt', child)

  const started = await app.listen({ port: 0, hostDir, lockFile: path.join(hostDir, 'b.lock'), strictPort: true })
  const base = `http://127.0.0.1:${started.port}`
  const agent1 = httpAgent(1)
  const agent8 = httpAgent(P.concurrentWidth)

  const integrity = {}
  let opErrors = 0

  async function measure(name, n, warmup, fn) {
    let errs = 0
    let firstError = null
    for (let i = 0; i < warmup; i++) {
      try { await fn(i, true) } catch { /* 预热失败不计数（首次 stat/缓存冷启动） */ }
    }
    const list = []
    for (let i = 0; i < n; i++) {
      const t0 = now()
      try {
        await fn(i, false)
        list.push(now() - t0)
      } catch (error) {
        errs += 1
        opErrors += 1
        if (!firstError) firstError = String(error && error.message ? error.message : error).slice(0, 200)
      }
    }
    samples[name] = list
    if (errs > 0) errors[name] = { count: errs, first: firstError }
    return sampleStats(list)
  }

  const rssStart = process.memoryUsage().rss

  try {
    /* ---------- 夹具 ---------- */
    const buf1 = crypto.randomBytes(1 * MB)
    const buf5 = crypto.randomBytes(5 * MB)
    const small = crypto.randomBytes(64 * KB)
    const fixed1 = await store.put(buf1, 'image/png')
    const fixed5 = await store.put(buf5, 'application/octet-stream')
    const fixedSmall = await store.put(small, 'image/png')

    /* 工作集：24 个不同 1MB 对象，用于压过校验缓存容量 */
    const WORKING_SET = 24
    const workingIds = []
    for (let i = 0; i < WORKING_SET; i++) {
      const r = await store.put(uniqueBuffer(buf1, i), 'image/png')
      workingIds.push(r.id)
    }

    /* ---------- asset store 层 ---------- */
    await measure('assetPut1mbCold', P.assetPut1mbCold, 2, async (i) => {
      const r = await store.put(uniqueBuffer(buf1, 1000 + i), 'image/png')
      if (!r || !r.id) throw new Error('put 未返回 id')
    })
    await measure('assetPut5mbCold', P.assetPut5mbCold, 1, async (i) => {
      const r = await store.put(uniqueBuffer(buf5, 2000 + i), 'application/octet-stream')
      if (!r || !r.id) throw new Error('put 未返回 id')
    })
    await measure('assetPut1mbDedupe', P.assetPut1mbDedupe, 3, async () => {
      const r = await store.put(buf1, 'image/png')
      if (!r || r.id !== fixed1.id) throw new Error('去重后 id 不一致')
    })
    await measure('assetGet1mb', P.assetGet1mb, 3, async () => {
      const a = store.get(fixed1.id)
      if (!a || a.data.length !== MB) throw new Error('get_1mb 字节数异常')
    })
    await measure('assetGet5mb', P.assetGet5mb, 2, async () => {
      const a = store.get(fixed5.id)
      if (!a || a.data.length !== 5 * MB) throw new Error('get_5mb 字节数异常')
    })
    await measure('assetGet1mbScan', P.assetGet1mbScan, 2, async (i) => {
      const a = store.get(workingIds[i % WORKING_SET])
      if (!a || a.data.length !== MB) throw new Error('scan get 字节数异常')
    })
    await measure('assetStat1mb', P.assetStat1mb, 5, async () => {
      const m = store.stat(fixed1.id)
      if (!m || m.size !== MB) throw new Error('stat 结果异常')
    })

    /* ---------- HTTP：资产 ---------- */
    await measure('httpGet1mb', P.httpGet1mb, 3, async () => {
      const r = await httpRequest(agent1, base, 'GET', `/assets/${fixed1.id}`)
      if (r.status !== 200 || r.bytes !== MB) throw new Error(`http_get_1mb ${r.status}/${r.bytes}`)
    })
    await measure('httpGet5mb', P.httpGet5mb, 2, async () => {
      const r = await httpRequest(agent1, base, 'GET', `/assets/${fixed5.id}`)
      if (r.status !== 200 || r.bytes !== 5 * MB) throw new Error(`http_get_5mb ${r.status}/${r.bytes}`)
    })
    await measure('httpHead1mb', P.httpHead1mb, 5, async () => {
      const r = await httpRequest(agent1, base, 'HEAD', `/assets/${fixed1.id}`)
      if (r.status !== 200) throw new Error(`http_head ${r.status}`)
      if (Number(r.headers['content-length']) !== MB) throw new Error('HEAD content-length 不一致')
    })

    /* ---------- HTTP：静态资源 ---------- */
    await measure('staticSmall', P.staticSmall, 5, async () => {
      const r = await httpRequest(agent1, base, 'GET', '/ui/index.html')
      if (r.status !== 200 || r.bytes !== staticSmallBytes) throw new Error(`static_small ${r.status}/${r.bytes}`)
    })
    await measure('staticLarge', P.staticLarge, 3, async () => {
      const r = await httpRequest(agent1, base, 'GET', '/ui/app.js')
      if (r.status !== 200 || r.bytes !== staticLargeBytes) throw new Error(`static_large ${r.status}/${r.bytes}`)
    })

    /* ---------- dispatch 微基准（fake req/res，不起端口） ---------- */
    const dispatch = async (url, method = 'GET', headers = {}, strip = '') => {
      const res = fakeRes()
      await app.dispatch(fakeReq(url, method, headers), res, strip)
      if (!res.out.status) throw new Error(`dispatch 无响应: ${url}`)
      return res
    }
    await measure('dispatchPlain', P.dispatchPlain, 50, async () => { await dispatch('/api/ping') })
    await measure('dispatchSession', P.dispatchSession, 50, async () => { await dispatch('/s/sess-abc123/api/ping') })
    await measure('dispatch404', P.dispatch404, 30, async () => {
      const res = await dispatch('/nope')
      if (res.out.status !== 404) throw new Error(`404 期望 404 实得 ${res.out.status}`)
    })
    await measure('dispatchPostOrigin', P.dispatchPostOrigin, 30, async () => {
      await dispatch('/api/echo', 'POST', { origin: 'http://127.0.0.1:5173' })
    })
    await measure('dispatchSharedSession', P.dispatchSharedSession, 30, async () => {
      const res = fakeRes()
      await shared.app.dispatch(fakeReq('/plugins/ppt/s/sess-abc123/api/ping'), res, '')
      if (!res.out.status) throw new Error('shared dispatch 无响应')
    })


    /* ---------- 并发：8 路同时取 1MB（尾延迟与连接复用） ---------- */
    await measure('httpConcurrent8x1mb', P.concurrentRounds, 1, async () => {
      const tasks = []
      for (let i = 0; i < P.concurrentWidth; i++) tasks.push(httpRequest(agent8, base, 'GET', `/assets/${fixed1.id}`))
      const rs = await Promise.all(tasks)
      for (const r of rs) if (r.status !== 200 || r.bytes !== MB) throw new Error('并发 GET 异常')
    })

    const rssAfterLoad = process.memoryUsage().rss

    /* ---------- 投递形状探针（确定性，不进计时） ----------
     * 为什么不用「测峰值内存」：`process.memoryUsage().arrayBuffers` 统计的是
     * **尚未被 GC 回收**的分配量，同一进程里前面几十次 1MB/5MB 读取留下的垃圾会让
     * 峰值与「本次探针真正驻留多少」脱钩（实测 hybrid 报 0.43MB、stream 报 64MB，
     * 方向都是错的）。进程内无法可靠测峰值内存，就别测。
     *
     * 改成测**确定性事实**：一次 5MB/1MB 投递到底是以整块 Buffer 交给上层，
     * 还是以流分片交付。前者意味着「每并发一路驻留一个对象大小」，后者意味着
     * 「每路只驻留一个分片」。这是投递方式基因唯一能讲清楚的内存含义，
     * 而且可复现。真正的峰值 RSS 留给 validate.mjs 在独立新进程里测（只有它能测准）。 */
    const delivery = await (async () => {
      const probe = async (id, sizeMB) => {
        const opened = typeof store.open === 'function' ? store.open(id) : null
        if (!opened) return { path: 'get-fallback', shape: 'full-buffer', perRequestMB: sizeMB, maxChunkKB: null }
        if (opened.data) return { path: 'open-bypass', shape: 'full-buffer', perRequestMB: +(opened.data.length / MB).toFixed(2), maxChunkKB: null }
        let maxChunk = 0
        let total = 0
        await new Promise((resolve, reject) => {
          const stream = opened.stream
          stream.on('data', (chunk) => { if (chunk.length > maxChunk) maxChunk = chunk.length; total += chunk.length })
          stream.on('end', resolve)
          stream.on('error', reject)
        })
        if (total !== sizeMB * MB) throw new Error(`投递探针字节数异常: ${total} ≠ ${sizeMB * MB}`)
        return { path: 'open-bypass', shape: 'stream', perRequestMB: 0, maxChunkKB: +(maxChunk / KB).toFixed(1) }
      }
      return { object5MB: await probe(fixed5.id, 5), object1MB: await probe(fixed1.id, 1) }
    })()

    /* ---------- 正确性探针（确定性，不进计时） ---------- */
    /* 1. 往返一致 + 内容寻址 */
    const rt = store.get(fixedSmall.id)
    integrity.roundtrip = rt && rt.data.equals(small) && crypto.createHash('sha256').update(small).digest('hex') === fixedSmall.id
      ? 'ok'
      : 'fail'

    /* 2. 外部篡改检测：同尺寸翻转一个字节，再把 mtime 改掉（模拟磁盘/外部改动） */
    {
      const file = path.join(storeDir, fixedSmall.id)
      const bytes = fs.readFileSync(file)
      bytes[bytes.length - 1] ^= 0xff
      fs.writeFileSync(file, bytes)
      const future = new Date(Date.now() + 5000)
      fs.utimesSync(file, future, future)
      let verdict = 'reject'
      let served = null
      try {
        served = store.get(fixedSmall.id)
      } catch { verdict = 'reject' }
      if (served) {
        /* 返回了内容：内容是否仍等于地址？不等就是「静默放行坏数据」 */
        const ok = crypto.createHash('sha256').update(served.data).digest('hex') === fixedSmall.id
        verdict = ok ? 'ok' : 'served-corrupt'
      }
      integrity.tamper = verdict
      /* 顺带看 HTTP 层：坏对象是否被发出去 */
      const r = await httpRequest(agent1, base, 'GET', `/assets/${fixedSmall.id}`)
      integrity.tamperHttp = r.status === 200 ? 'served-200' : `rejected-${r.status}`
      /* 复原，避免影响后续 */
      fs.writeFileSync(file, small)
    }

    /* 3. HEAD 头部语义 */
    {
      const r = await httpRequest(agent1, base, 'HEAD', `/assets/${fixed1.id}`)
      const okLen = Number(r.headers['content-length']) === MB
      const okType = String(r.headers['content-type'] || '').includes('image/png')
      const okCache = String(r.headers['cache-control'] || '').includes('immutable')
      integrity.head = okLen && okType && okCache ? 'ok' : `bad(len=${okLen},type=${okType},cache=${okCache})`
    }

    /* 4. 并发去重：8 路同时 put 同一份内容 → 同一 id、内容完整、无错 */
    {
      const payload = crypto.randomBytes(256 * KB)
      const rs = await Promise.allSettled(Array.from({ length: 8 }, () => store.put(payload, 'image/png')))
      const ids = new Set(rs.filter((x) => x.status === 'fulfilled').map((x) => x.value.id))
      const got = store.get([...ids][0] || '')
      integrity.concurrentDedupe = rs.every((x) => x.status === 'fulfilled') && ids.size === 1 && got && got.data.equals(payload)
        ? 'ok'
        : `bad(fulfilled=${rs.filter((x) => x.status === 'fulfilled').length},ids=${ids.size})`
    }

    /* 5. 同一内容不同 content-type 的重复 put：记录「先写者胜」还是「后写者胜」 */
    {
      const payload = crypto.randomBytes(32 * KB)
      const a = await store.put(payload, 'image/png')
      await store.put(payload, 'application/octet-stream')
      const m = store.stat(a.id)
      integrity.reDedupeContentType = m && m.contentType === 'image/png' ? 'first-wins' : (m ? 'last-wins' : 'none')
    }

    /* 6. 不可变：重复 put 不得改写已有对象 */
    {
      const before = fs.statSync(path.join(storeDir, fixed1.id)).mtimeMs
      await store.put(buf1, 'image/png')
      const after = fs.statSync(path.join(storeDir, fixed1.id)).mtimeMs
      integrity.immutable = before === after ? 'ok' : 'rewritten'
    }


    const rssEnd = process.memoryUsage().rss

    return {
      ok: true,
      durationMs: Date.now() - startedAt,
      nScale,
      seed,
      requestedSignature: genomeSignature(requested),
      effectiveSignature: genomeSignature(effectiveGenome),
      effectiveGenome,
      injectionMismatch: mismatches,
      samples: Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, v.map((x) => +x.toFixed(4))])),
      stats: Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, sampleStats(v)])),
      errors,
      opErrors,
      integrity,
      rss: {
        startMB: +(rssStart / MB).toFixed(2),
        afterLoadMB: +(rssAfterLoad / MB).toFixed(2),
        endMB: +(rssEnd / MB).toFixed(2),
        growthMB: +((rssEnd - rssStart) / MB).toFixed(2),
        loadGrowthMB: +((rssAfterLoad - rssStart) / MB).toFixed(2),
      },
      sizes: { staticSmallBytes, staticLargeBytes, workingSet: WORKING_SET },
      delivery,
    }
  } finally {
    try { await app.close() } catch { /* 忽略 */ }
    try { await shared.close?.() } catch { /* 忽略 */ }
    agent1.destroy()
    agent8.destroy()
    if (explicitGenome) {
      resetStrategy()
      resetTuning()
    }
    if (!keepDir) {
      try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* 忽略 */ }
    }
  }
}