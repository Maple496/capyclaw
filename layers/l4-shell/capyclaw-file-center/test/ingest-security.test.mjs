import assert from 'node:assert/strict'
import test from 'node:test'

import { createIngest } from '../src/ingest.mjs'

test('putUrl 默认拒绝回环/内网地址（SSRF 防护）', async () => {
  const store = { put: async () => { throw new Error('不应走到入库') } }
  const ingest = createIngest(store)
  await assert.rejects(() => ingest.putUrl('http://127.0.0.1:9/x'), /拒绝访问内网\/回环地址/)
  await assert.rejects(() => ingest.putUrl('http://169.254.169.254/latest/meta-data/'), /拒绝访问内网\/回环地址/)
  await assert.rejects(() => ingest.putUrl('http://[::1]:9/x'), /拒绝访问内网\/回环地址/)
})

test('putUrl 显式 allowPrivateNetworks 才放行内网地址', async () => {
  const originalFetch = globalThis.fetch
  let fetched = null
  globalThis.fetch = async (url) => {
    fetched = String(url)
    return {
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'text/plain' }),
      arrayBuffer: async () => new TextEncoder().encode('ok').buffer,
      body: null,
    }
  }
  try {
    const store = { put: async (buffer, meta) => ({ name: meta.name, size: buffer.length }) }
    const ingest = createIngest(store, { allowPrivateNetworks: true })
    const out = await ingest.putUrl('http://127.0.0.1:9/x', { name: 'x.txt' })
    assert.equal(fetched, 'http://127.0.0.1:9/x')
    assert.equal(out.size, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('putPath 可按 allowedPathRoots 限制入库目录', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-roots-'))
  try {
    const allowed = path.join(root, 'allowed')
    fs.mkdirSync(allowed)
    fs.writeFileSync(path.join(allowed, 'ok.txt'), 'ok')
    fs.writeFileSync(path.join(root, 'no.txt'), 'no')
    const store = { put: async (buffer, meta) => ({ name: meta.name, size: buffer.length }) }
    const ingest = createIngest(store, { allowedPathRoots: [allowed] })
    const ok = await ingest.putPath(path.join(allowed, 'ok.txt'))
    assert.equal(ok.size, 2)
    await assert.rejects(() => ingest.putPath(path.join(root, 'no.txt')), /不在允许的入库目录内/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
