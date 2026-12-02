// 抓取 ddr0 离线镜像（mirror/）：把真源站的列表、作品详情、作品代码抄到本地。
//
// 用法（在插件根目录）：
//   node scripts/capture-mirror.mjs <sessionToken>
//   DSH_DDR0_SESSION=<token> node scripts/capture-mirror.mjs
//   DDR0_ORIGIN_IP=162.251.95.51 DDR0_ORIGIN_HOST=ddr0.com node scripts/capture-mirror.mjs <token> --force
//
// 为什么直连 IP：ddr0.com 的 CDN 到期后一律 512「CDN 套餐到期」，但源站还活着。
// 这里用 SNI=ddr0.com + Host 头直连源站，绕开 CDN。抓完把 mirror/ 一起打包，
// 插件之后完全不出网。
//
// 增量：manifest.json 里已有的 key 直接复用；加 --force 全量重抓。
import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'
import { fileURLToPath } from 'node:url'

const TOKEN = process.argv.slice(2).find((a) => !a.startsWith('--')) || process.env.DSH_DDR0_SESSION || ''
const IP = process.env.DDR0_ORIGIN_IP || '162.251.95.51'
const HOST = process.env.DDR0_ORIGIN_HOST || 'ddr0.com'
const ROOT = fileURLToPath(new URL('..', import.meta.url))
const OUT = path.join(ROOT, 'mirror')
const FILES = path.join(OUT, 'files')
const MANIFEST = path.join(OUT, 'manifest.json')
const CONC = Number(process.env.DDR0_CONC || 6)
const FORCE = process.argv.includes('--force')

if (!TOKEN) {
  console.error('缺少会话令牌：node scripts/capture-mirror.mjs <sessionToken>（或设 DSH_DDR0_SESSION）')
  console.error('令牌在 ~/.dsh/profiles/<profile>/plugin-data/ddr0-account/state.json 的 account.session')
  process.exit(2)
}


fs.mkdirSync(FILES, { recursive: true })
const manifest = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, 'utf8')) : []
const have = new Map(manifest.map((e) => [e.key, e]))
let seq = manifest.length ? Math.max(...manifest.map((e) => Number(String(e.file).split('.')[0]))) + 1 : 1

function request(pathWithSearch, method = 'GET', redirects = 0) {
  return new Promise((resolve) => {
    const req = https.request(
      {
        host: IP,
        servername: HOST,
        port: 443,
        path: pathWithSearch,
        method,
        rejectUnauthorized: false,
        headers: {
          Host: HOST,
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ddr0-offline-mirror/1.0',
          Accept: '*/*',
          ...(TOKEN ? { 'x-session-token': TOKEN } : {}),
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const body = Buffer.concat(chunks)
          const loc = res.headers.location
          if (res.statusCode >= 300 && res.statusCode < 400 && loc && redirects < 4) {
            const next = loc.startsWith('http') ? new URL(loc).pathname + new URL(loc).search : loc
            return resolve(request(next, method, redirects + 1))
          }
          resolve({ status: res.statusCode, headers: res.headers, body })
        })
      },
    )
    req.setTimeout(60000, () => req.destroy(new Error('timeout')))
    req.on('error', (e) => resolve({ status: 0, headers: {}, body: Buffer.alloc(0), error: e.message }))
    req.end()
  })
}

const extOf = (ct, p) => {
  if (ct.includes('application/json')) return 'json'
  if (ct.includes('text/html')) return 'html'
  if (ct.includes('javascript')) return 'js'
  if (ct.includes('text/css')) return 'css'
  if (ct.includes('image/png')) return 'png'
  if (ct.includes('image/jpeg')) return 'jpg'
  if (ct.includes('image/webp')) return 'webp'
  if (ct.includes('image/svg')) return 'svg'
  if (ct.includes('image/gif')) return 'gif'
  if (ct.includes('font')) return 'woff2'
  if (ct.includes('text/markdown') || ct.includes('text/plain')) return 'txt'
  const m = /\.([a-z0-9]{1,5})(?:\?|$)/i.exec(p)
  return m ? m[1].toLowerCase() : 'bin'
}

const stats = { hit: 0, fetched: 0, failed: 0, bytes: 0 }

async function fetchPath(p, { method = 'GET', force = FORCE, keepStatus = false } = {}) {
  const key = `${method} ${p}`
  if (!force && have.has(key)) { stats.hit++; return { key, entry: have.get(key) } }
  const r = await request(p, method)
  if (r.status === 0) { stats.failed++; return { key, entry: null, error: r.error } }
  if (r.status >= 400 && !keepStatus) { stats.failed++; return { key, entry: null, status: r.status } }
  const ct = String(r.headers['content-type'] || 'application/octet-stream')
  const file = `${String(seq++).padStart(5, '0')}.${extOf(ct, p)}`
  fs.writeFileSync(path.join(FILES, file), r.body)
  const entry = { key, method, path: p, status: r.status, contentType: ct, file, size: r.body.length, host: HOST }
  const idx = manifest.findIndex((e) => e.key === key)
  if (idx >= 0) manifest[idx] = entry; else manifest.push(entry)
  have.set(key, entry)
  stats.fetched++; stats.bytes += r.body.length
  return { key, entry, status: r.status, body: r.body }
}

async function pool(items, worker) {
  const queue = [...items]
  const workers = Array.from({ length: CONC }, async () => {
    while (queue.length) {
      const it = queue.shift()
      try { await worker(it) } catch (e) { console.error('worker err', e.message) }
    }
  })
  await Promise.all(workers)
}

const SECTIONS = ['agent', 'game', 'ppt', 'word', 'excel', 'draw', 'skill', 'desktop_app']
const SEEDS = [
  '/',
  '/api/bootstrap',
  '/api/gate',
  '/api/gate-keys',
  '/api/auth/me',
  '/api/my/favorites?limit=30&offset=0',
  ...SECTIONS.map((s) => `/api/community/category/${s}?limit=30&offset=0`),
]

console.log('== 1. 首页与列表 ==')
for (const p of SEEDS) {
  const r = await fetchPath(p)
  console.log(`  ${p} -> ${r.entry ? r.entry.status + ' ' + r.entry.size + 'B' : 'FAIL ' + (r.status || r.error)}`)
}

// 从已录列表里取作品 id
const ids = new Set()
for (const e of manifest) {
  if (!/^GET \/api\/(community\/category\/|my\/favorites)/.test(e.key)) continue
  let j
  try { j = JSON.parse(fs.readFileSync(path.join(FILES, e.file), 'utf8')) } catch { continue }
  for (const it of j.items || j.data?.items || []) if (it && it.id != null) ids.add(Number(it.id))
}
const workIds = [...ids].sort((a, b) => a - b)
console.log(`\n== 2. 作品 ${workIds.length} 个 ==`)

const extra = []
await pool(workIds, async (id) => {
  const det = await fetchPath(`/api/works/${id}`)
  let item = null
  if (det.entry) {
    try { item = JSON.parse(fs.readFileSync(path.join(FILES, det.entry.file), 'utf8')).item } catch {}
  }
  const jobs = [
    `/api/reactions/works/${id}/mine`,
    `/api/works/${id}/description-md`,
  ]
  if (item) {
    for (const v of new Set([item.default_version, item.latest_version].filter((v) => v != null))) {
      jobs.push(`/api/works/works/${id}/version/${v}/js`)
      jobs.push(`/api/works/works/${id}/version/${v}/decorator.js`)
      jobs.push(`/api/works/works/${id}/version/${v}/caps.js`)
      jobs.push(`/api/works/works/${id}/version/${v}/meta.json`)
    }
    for (const u of [item.code_url, item.thumb_url, item.image_url, item.author_avatar]) {
      if (typeof u === 'string' && u.startsWith('/')) extra.push(u)
    }
    for (const a of item.attachments || []) {
      for (const u of [a.url, a.src, a.path]) if (typeof u === 'string' && u.startsWith('/')) extra.push(u)
    }
  }
  const results = []
  for (const p of jobs) {
    const r = await fetchPath(p)
    if (r.entry) results.push(`${p.split('/').slice(-2).join('/')}=${r.entry.status}/${r.entry.size}`)
  }
  console.log(`  ${id}: ${results.join(' ') || 'no js'}`)
})

console.log(`\n== 3. 附加资源 ${extra.length} ==`)
await pool([...new Set(extra)], async (p) => { await fetchPath(p) })

// 合成 config.json（源站没有这个文件）
const configEntry = manifest.find((e) => e.key === 'GET /config.json')
if (!configEntry) {
  const body = Buffer.from(JSON.stringify({
    apiBaseUrl: '/offline-ddr0',
    site: { key: 'ddr0', name: 'ddr0', title: 'ddr0 离线镜像', offline: true },
    auth: { guest: true, required: false },
    community: { readable: true },
  }, null, 2))
  const file = `${String(seq++).padStart(5, '0')}.json`
  fs.writeFileSync(path.join(FILES, file), body)
  manifest.push({ key: 'GET /config.json', method: 'GET', path: '/config.json', status: 200, contentType: 'application/json', file, size: body.length, host: 'synthetic' })
}
// 删掉任何非 200 的条目，避免镜像把错误页端出去
const clean = manifest.filter((e) => e.status === 200)
const removed = manifest.length - clean.length
fs.writeFileSync(MANIFEST, JSON.stringify(clean, null, 2))
for (const e of manifest) if (e.status !== 200) { try { fs.unlinkSync(path.join(FILES, e.file)) } catch {} }

const total = clean.reduce((n, e) => n + e.size, 0)
console.log(`\n== 完成 ==`)
console.log(`条目 ${clean.length}（本次新抓 ${stats.fetched}，复用 ${stats.hit}，失败 ${stats.failed}，清掉非 200 ${removed}）`)
console.log(`总大小 ${(total / 1048576).toFixed(2)} MB  → ${OUT}`)
