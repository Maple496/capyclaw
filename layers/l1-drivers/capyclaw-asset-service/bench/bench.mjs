/**
 * @capyclaw/asset-service 持久基准 harness（纯 node，直接 import src，临时目录后端）。
 *
 * 用法：node bench/bench.mjs bench/metrics_before.json
 *       node bench/bench.mjs bench/metrics_after.json
 *
 * 测量项（每项 ≥30 次，取中位数/p95）：
 *   put_1mb_cold / put_5mb_cold     新对象写入吞吐（含 sha256 + 落盘 + meta）
 *   put_1mb_repeat / put_5mb_repeat 重复 put 去重判定路径（hash + stat + meta 处理）
 *   get_1mb / get_5mb               store.get 吞吐（读盘 + 完整性复核 + meta）
 *   http_get_1mb / http_get_5mb     真实 service-host app 上 GET /assets/<id> 全量往返
 *   http_head_1mb                   HEAD /assets/<id>（只回头部）
 *   raw_hash_5mb / raw_read_5mb / raw_stream_5mb  微基准：定位 hash/整块读/流式读各自成本
 *
 * 不改任何公共 API；before/after 用同一份 harness 同一组参数。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createFileAssetStore, createAssetRoutes, createAssetHost } from '../src/index.mjs'
import { createServiceApp } from '../../capyclaw-service-host/src/index.mjs'

const MB = 1024 * 1024
const outFile = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), 'metrics.json')

/* ---------- 统计 ---------- */
function stats(samplesMs) {
  const s = [...samplesMs].sort((a, b) => a - b)
  const at = (q) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]
  const median = at(0.5)
  return {
    n: s.length,
    medianMs: +median.toFixed(4),
    p95Ms: +at(0.95).toFixed(4),
    minMs: +s[0].toFixed(4),
    maxMs: +s[s.length - 1].toFixed(4),
  }
}
const now = () => Number(process.hrtime.bigint()) / 1e6

async function measure(name, n, warmup, fn, { bytes = 0 } = {}) {
  for (let i = 0; i < warmup; i++) await fn(i, true)
  const samples = []
  for (let i = 0; i < n; i++) {
    const t0 = now()
    await fn(i, false)
    samples.push(now() - t0)
  }
  const st = stats(samples)
  if (bytes > 0) st.mbPerSec = +((bytes / MB) / (st.medianMs / 1000)).toFixed(2)
  return [name, st]
}

/* ---------- HTTP 客户端（keep-alive，量真实往返） ---------- */
const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 1000, maxSockets: 1 })
function httpRequest(base, method, p) {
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

/* ---------- 场景 ---------- */
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-bench-'))
const storeDir = path.join(tmpRoot, 'objects')
const hostDir = path.join(tmpRoot, 'host')
const metrics = {}

try {
  const store = createFileAssetStore({ dir: storeDir })
  const app = createServiceApp({ id: 'asset-bench', title: 'Asset Bench', version: '0.0.0' })
  app.use(createAssetRoutes({ assetStore: store }))
  const started = await app.listen({ port: 0, hostDir, lockFile: path.join(hostDir, 'b.lock'), strictPort: true })
  const base = `http://127.0.0.1:${started.port}`

  /* 基础 buffer：随机内容一次生成；cold put 每轮改前 8 字节保证 id 唯一（避免 randomBytes 成本混入）。 */
  const buf1 = crypto.randomBytes(1 * MB)
  const buf5 = crypto.randomBytes(5 * MB)
  const unique = (baseBuf, i) => {
    const b = Buffer.from(baseBuf) // 复制，避免污染热路径 buffer
    b.writeUInt32BE(0x5eed0000 + i, 0)
    b.writeUInt32BE(i, 4)
    return b
  }
  const fixed1 = await store.put(buf1, 'image/png')
  const fixed5 = await store.put(buf5, 'application/octet-stream')

  const scenarios = [
    await measure('put_1mb_cold', 30, 3, async (i) => { await store.put(unique(buf1, i), 'image/png') }, { bytes: 1 * MB }),
    await measure('put_5mb_cold', 30, 3, async (i) => { await store.put(unique(buf5, i), 'application/octet-stream') }, { bytes: 5 * MB }),
    await measure('put_1mb_repeat', 60, 5, async () => { await store.put(buf1, 'image/png') }, { bytes: 1 * MB }),
    await measure('put_5mb_repeat', 60, 5, async () => { await store.put(buf5, 'application/octet-stream') }, { bytes: 5 * MB }),
    await measure('get_1mb', 60, 5, async () => {
      const a = store.get(fixed1.id)
      if (!a || a.data.length !== 1 * MB) throw new Error('get_1mb 校验失败')
    }, { bytes: 1 * MB }),
    await measure('get_5mb', 60, 5, async () => {
      const a = store.get(fixed5.id)
      if (!a || a.data.length !== 5 * MB) throw new Error('get_5mb 校验失败')
    }, { bytes: 5 * MB }),
    await measure('http_get_1mb', 60, 5, async () => {
      const r = await httpRequest(base, 'GET', `/assets/${fixed1.id}`)
      if (r.status !== 200 || r.bytes !== 1 * MB) throw new Error(`http_get_1mb 异常: ${r.status}/${r.bytes}`)
    }, { bytes: 1 * MB }),
    await measure('http_get_5mb', 60, 5, async () => {
      const r = await httpRequest(base, 'GET', `/assets/${fixed5.id}`)
      if (r.status !== 200 || r.bytes !== 5 * MB) throw new Error(`http_get_5mb 异常: ${r.status}/${r.bytes}`)
    }, { bytes: 5 * MB }),
    await measure('http_head_1mb', 60, 5, async () => {
      const r = await httpRequest(base, 'HEAD', `/assets/${fixed1.id}`)
      if (r.status !== 200) throw new Error(`http_head_1mb 异常: ${r.status}`)
    }),
  ]

  /* 微基准：同一份 5MB 落盘对象，分别量 hash / 整块读 / 流式读的裸成本（定位瓶颈用）。 */
  const file5 = path.join(storeDir, fixed5.id)
  const data5 = fs.readFileSync(file5)
  scenarios.push(
    await measure('raw_hash_5mb', 40, 5, async () => { crypto.createHash('sha256').update(data5).digest('hex') }, { bytes: 5 * MB }),
    await measure('raw_read_5mb', 40, 5, async () => { const d = fs.readFileSync(file5); if (d.length !== 5 * MB) throw new Error('read') }, { bytes: 5 * MB }),
    await measure('raw_stream_5mb', 40, 5, async () => {
      await new Promise((resolve, reject) => {
        let bytes = 0
        const s = fs.createReadStream(file5)
        s.on('data', (c) => { bytes += c.length })
        s.on('end', () => (bytes === 5 * MB ? resolve() : reject(new Error('stream'))))
        s.on('error', reject)
      })
    }, { bytes: 5 * MB }),
  )

  for (const [name, st] of scenarios) metrics[name] = st

  /* ctx.assets 宿主 API 冒烟（mount/put/get 签名不变） */
  const host = createAssetHost({ dir: path.join(tmpRoot, 'host-store') })
  const a = await host.put(Buffer.from('bench-smoke'), 'text/plain')
  if (host.get(a.id).data.toString() !== 'bench-smoke') throw new Error('host smoke 失败')

  await app.close()
  agent.destroy()

  const report = {
    package: '@capyclaw/asset-service',
    label: path.basename(outFile).replace(/^metrics_?/, '').replace(/\.json$/, '') || 'run',
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    date: new Date().toISOString(),
    harness: 'bench/bench.mjs',
    metrics,
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n')
  console.log(`[asset-bench] ${Object.keys(metrics).length} 项指标 → ${outFile}`)
  for (const [name, st] of Object.entries(metrics)) {
    console.log(`  ${name.padEnd(20)} median ${String(st.medianMs).padStart(9)} ms  p95 ${String(st.p95Ms).padStart(9)} ms${st.mbPerSec ? `  ${st.mbPerSec} MB/s` : ''}`)
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}
