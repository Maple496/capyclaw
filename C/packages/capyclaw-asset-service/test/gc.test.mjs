/**
 * asset-service 资源回收 + content-type 回归：
 *   file-store delete/gc（龄淘汰/总量 LRU/保 keepIds/孤儿 tmp）——此前只增不删磁盘无界
 *   content-type 保留 charset、POST 与 GET 一致、script 类转 text/plain
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

import { createFileAssetStore, createAssetRoutes, createAssetHost } from '../src/index.mjs'

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-gc-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
const age = (p, ms) => { const t = new Date(Date.now() - ms); fs.utimesSync(p, t, t) }

test('file-store delete：删 data+meta，has/get 归零', async (t) => {
  const dir = tmpDir(t)
  const store = createFileAssetStore({ dir })
  const a = await store.put(Buffer.from('delete-me'))
  assert.equal(store.has(a.id), true)
  assert.equal(await store.delete(a.id), true)
  assert.equal(store.has(a.id), false)
  assert.equal(store.get(a.id), null)
  assert.equal(fs.existsSync(path.join(dir, a.id + '.meta.json')), false)
  assert.equal(await store.delete(a.id), false, '重复删除返回 false')
})

test('file-store gc：总量 LRU 淘汰最旧、保 keepIds', async (t) => {
  const dir = tmpDir(t)
  const store = createFileAssetStore({ dir })
  const a = await store.put(Buffer.from('a'.repeat(100)))
  const b = await store.put(Buffer.from('b'.repeat(100)))
  const c = await store.put(Buffer.from('c'.repeat(100)))
  age(path.join(dir, a.id), 3000)
  age(path.join(dir, b.id), 2000)
  age(path.join(dir, c.id), 1000)
  const res = await store.gc({ maxBytes: 150, keepIds: [c.id] })
  assert.equal(res.removed, 2)
  assert.equal(res.freedBytes, 200)
  assert.equal(store.has(a.id), false)
  assert.equal(store.has(b.id), false)
  assert.equal(store.has(c.id), true, 'keepIds 必须保留')
})

test('file-store gc：maxAgeMs 龄淘汰 + 孤儿 tmp 清理', async (t) => {
  const dir = tmpDir(t)
  const store = createFileAssetStore({ dir })
  const old = await store.put(Buffer.from('old'))
  const fresh = await store.put(Buffer.from('fresh'))
  age(path.join(dir, old.id), 5000)
  const orphan = path.join(dir, `${'f'.repeat(64)}.tmp-123-456`)
  fs.writeFileSync(orphan, 'half-written')
  age(orphan, 2 * 3600 * 1000)
  const res = await store.gc({ maxAgeMs: 1000 })
  assert.equal(store.has(old.id), false, '超龄对象被淘汰')
  assert.equal(store.has(fresh.id), true, '新鲜对象保留')
  assert.equal(res.orphanTmpRemoved, 1, '崩溃残留 tmp 被清')
  assert.equal(fs.existsSync(orphan), false)
})

/* ---- content-type：真实 HTTP ---- */
async function withAssetServer(dir, fn) {
  const store = createFileAssetStore({ dir })
  const routes = createAssetRoutes({ assetStore: store })
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (!(await routes(req, res, u))) { res.writeHead(404); res.end() }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try { await fn(base) } finally { await new Promise((r) => server.close(r)) }
}

test('content-type 保留 charset，POST 与 GET 一致；html 转 text/plain', async (t) => {
  const dir = tmpDir(t)
  await withAssetServer(dir, async (base) => {
    const post = (body) => fetch(`${base}/assets`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, json: await r.json() }))
    const text = await post({ data: Buffer.from('hi').toString('base64'), contentType: 'text/plain; charset=utf-8' })
    assert.equal(text.status, 200)
    assert.equal(text.json.contentType, 'text/plain; charset=utf-8', 'POST 保留 charset')
    const get = await fetch(`${base}/assets/${text.json.id}`)
    assert.equal(get.headers.get('content-type'), 'text/plain; charset=utf-8', 'GET 与 POST 一致')
    const html = await post({ data: Buffer.from('<script>').toString('base64'), contentType: 'text/html' })
    assert.equal(html.json.contentType, 'text/plain; charset=utf-8', 'script 类转 text/plain')
  })
})

test('畸形百分号编码的 asset id → 400（不再冒成 500）', async (t) => {
  const dir = tmpDir(t)
  await withAssetServer(dir, async (base) => {
    for (const bad of ['/assets/%zz', '/assets/%E0%A4%A', '/assets/%']) {
      const r = await fetch(base + bad)
      assert.equal(r.status, 400, `${bad} 应回 400`)
      await r.text()
    }
  })
})

test('createAssetHost 暴露 gc/delete（file store）', async (t) => {
  const dir = tmpDir(t)
  const host = createAssetHost({ dir })
  assert.equal(typeof host.gc, 'function')
  assert.equal(typeof host.delete, 'function')
  const a = await host.put(Buffer.from('host-asset'))
  assert.equal(await host.delete(a.id), true)
  const res = await host.gc({ maxBytes: 0 })
  assert.equal(typeof res.removed, 'number')
})