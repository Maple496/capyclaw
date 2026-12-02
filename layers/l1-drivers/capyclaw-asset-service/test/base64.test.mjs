import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createAssetRoutes, createFileAssetStore } from '../src/index.mjs'

/* 真实 HTTP 往返 + 本地文件仓库：验证严格 base64 闸与「损坏资产不入库」。 */
async function withAssetServer(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-b64-'))
  const store = createFileAssetStore({ dir })
  const routes = createAssetRoutes({ assetStore: store })
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const handled = await routes(req, res, u)
    if (!handled) { res.writeHead(404); res.end() }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  try {
    await fn({
      dir,
      post: (body) => fetch(`${base}/assets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }).then(async (r) => ({ status: r.status, json: await r.json() })),
      get: (id) => fetch(`${base}/assets/${id}`),
    })
  } finally {
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('合法 base64 → 200 入库，GET 返回原始字节', async () => {
  await withAssetServer(async ({ post, get }) => {
    const data = Buffer.from('hello asset').toString('base64')
    const { status, json } = await post({ data, contentType: 'image/png' })
    assert.equal(status, 200)
    assert.equal(json.ok, true)
    assert.ok(json.id)
    const res = await get(json.id)
    assert.equal(res.status, 200)
    assert.equal(Buffer.from(await res.arrayBuffer()).toString(), 'hello asset')
  })
})

test('P0-7 非法字符 → 400，不入库', async () => {
  await withAssetServer(async ({ post, dir }) => {
    const { status, json } = await post({ data: '!!!not-base64!!!' })
    assert.equal(status, 400)
    assert.ok(json.error.includes('base64'))
    assert.deepEqual(fs.readdirSync(dir), [])
  })
})

test('P0-7 错误填充长度（非 4 倍数）→ 400', async () => {
  await withAssetServer(async ({ post }) => {
    const { status, json } = await post({ data: 'aGVsbG8' }) // 7 字符
    assert.equal(status, 400)
    assert.ok(json.error.includes('base64'))
  })
})

test('P0-7 非规范填充位（round-trip 不一致）→ 400', async () => {
  await withAssetServer(async ({ post }) => {
    // Buffer.from([0x41]) 的规范编码是 QQ==；QR== 低位非零，解码再编码会回到 QQ==。
    const { status, json } = await post({ data: 'QR==' })
    assert.equal(status, 400)
    assert.ok(json.error.includes('base64'))
  })
})

test('缺少 data → 400 缺少图片数据', async () => {
  await withAssetServer(async ({ post }) => {
    const { status, json } = await post({})
    assert.equal(status, 400)
    assert.ok(json.error.includes('缺少图片数据'))
  })
})

test('P0-7 拒绝后仓库保持干净，合法上传仍正常', async () => {
  await withAssetServer(async ({ post, dir }) => {
    await post({ data: '%%%%' })
    assert.deepEqual(fs.readdirSync(dir), [])
    const good = await post({ data: Buffer.from('ok').toString('base64') })
    assert.equal(good.status, 200)
    // 只有合法对象落盘（data + meta 两个文件）。
    assert.equal(fs.readdirSync(dir).length, 2)
  })
})