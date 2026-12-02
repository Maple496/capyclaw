/**
 * 资产地址回归：对象仓库返回的 `/assets/<sha>` 是站点根相对路径。
 * embedded 形态下文档/编辑器在 `/capyclaw/canvas/` 里，src 必须带上挂载前缀，
 * 否则 `<img>` 去请求站点根的 /assets → 404（2026-11-10 实测：图片能插、显示与导出全丢）。
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const WORKBENCH = path.resolve(import.meta.dirname, '..', 'artifacts', 'plugin', 'capyclaw-canvas-workbench')
const { BASE_PATH } = await import(pathToFileURL(path.join(WORKBENCH, 'server', 'constants.mjs')).href)
const { putAsset } = await import(pathToFileURL(path.join(WORKBENCH, 'server', 'bridge-client.mjs')).href)

const SHA = 'a'.repeat(64)

/** 起一个只认 `POST <basePath>/assets` 的假 relay，返回站点根相对的资产地址。 */
async function withAssetServer(fn) {
  const seen = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: SHA, url: `/assets/${SHA}` }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    return await fn({ port, seen })
  } finally {
    await new Promise((resolve) => server.close(resolve))
    delete process.env.CANVAS_BRIDGE_URL
  }
}

test('putAsset：standalone（无挂载前缀）保持 /assets/<sha>', async () => {
  await withAssetServer(async ({ port, seen }) => {
    process.env.CANVAS_BRIDGE_URL = `http://127.0.0.1:${port}${BASE_PATH}`
    const asset = await putAsset(Buffer.from('x'), 'image/png')
    assert.equal(asset.url, `/assets/${SHA}`)
    assert.equal(seen.at(-1)?.url, `${BASE_PATH}/assets`)
  })
})

test('putAsset：embedded 把 /capyclaw/canvas 前缀带进资产地址', async () => {
  await withAssetServer(async ({ port }) => {
    process.env.CANVAS_BRIDGE_URL = `http://127.0.0.1:${port}/capyclaw/canvas${BASE_PATH}`
    const asset = await putAsset(Buffer.from('x'), 'image/png')
    assert.equal(asset.url, `/capyclaw/canvas/assets/${SHA}`)
  })
})
