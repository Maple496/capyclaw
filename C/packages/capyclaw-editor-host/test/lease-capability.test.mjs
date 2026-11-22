/**
 * editor-host 能力如实申报 + 租约端点硬化回归：
 *   能力标签不含未实现的 heartbeat；claim 空 id → 400；无 /heartbeat 端点。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createEditorHost, createEditorHostService } from '../src/index.mjs'

test('能力如实申报：只声明实现的 static/lease/status，不含 heartbeat', () => {
  const svc = createEditorHostService()
  assert.deepEqual([...svc.api.capabilities].sort(), ['lease', 'static', 'status'])
})

async function withHost(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'editor-host-p1-'))
  const host = createEditorHost({ id: 'ed', dir })
  const routes = host.routes()
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    for (const r of routes) { if (await r(req, res, u)) return }
    res.writeHead(404); res.end()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  try { await fn(port) } finally {
    await new Promise((r) => server.close(r))
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('claim 空 id → 400；合法 id → 200；不存在未申报的 /heartbeat', async () => {
  await withHost(async (port) => {
    const post = (body) => fetch(`http://127.0.0.1:${port}/claim`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, json: await r.json() }))
    assert.equal((await post({})).status, 400, '空 id 不得认领')
    assert.equal((await post({ id: 'win-1' })).status, 200)
    const hb = await fetch(`http://127.0.0.1:${port}/heartbeat`)
    assert.equal(hb.status, 404, '能力未申报 heartbeat，端点也不应存在')
  })
})