/**
 * 回归：编辑器不在线时必须“立刻失败”，而不是白等 12 秒。
 *
 * 2026-11-07 事故：owner 记录是 46 小时前的，但同进程 status 返回的 owner
 * 没有 age 字段，requireEditor 把 undefined 当 0 秒，写命令一路等到 12s 超时。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createMemoryBackend } from '@capyclaw/document-workbench/testing'

const { startRelay } = await import('../artifacts/plugin/capyclaw-canvas-workbench/server/relay.mjs')

let relay = null
let base = ''
let hostDir = ''

async function mcp(name, args = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const json = await res.json()
  const text = (json.result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
  return { text, isError: !!json.result?.isError, error: json.error }
}

test.before(async () => {
  hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-offline-'))
  relay = await startRelay({
    port: 0,
    hostDir,
    backend: createMemoryBackend({}),
    allowReuse: false,
    strictPort: true,
  })
  base = `http://127.0.0.1:${relay.port}`
})

test.after(async () => {
  if (relay) await relay.stop()
  if (hostDir) fs.rmSync(hostDir, { recursive: true, force: true })
})

test('没有编辑器时 healthz 暴露 editorState=unclaimed', async () => {
  const health = await fetch(`${base}/healthz`).then((r) => r.json())
  assert.equal(health.editorConnected, false)
  assert.equal(health.editorState, 'unclaimed')
  assert.equal(health.editorOwner, null)
  assert.equal(health.pendingAge, 0)
})

test('写工具在无编辑器时秒失败，并给出可读原因', async () => {
  const startedAt = Date.now()
  const result = await mcp('canvas_write_document', {
    blocks: [{ type: 'paragraph', text: '不应写入' }],
  })
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 3000, `应在 3s 内失败，实际 ${elapsed}ms`)
  assert.equal(result.isError, true)
  assert.match(result.text, /编辑器页面尚未连接|EDITOR_OFFLINE/)
})

test('claim 后 status 暴露 owner.state / epoch，healthz 变 live', async () => {
  const claim = await fetch(`${base}/api/desktop/works/canvas-bridge/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'tab-1', force: true, meta: { app: 'canvas-editor' } }),
  }).then((r) => r.json())
  assert.equal(claim.ok, true)
  assert.equal(claim.epoch, 1)

  const status = await fetch(`${base}/api/desktop/works/canvas-bridge/status`).then((r) => r.json())
  assert.equal(status.editor_state, 'live')
  assert.equal(status.owner.id, 'tab-1')
  assert.equal(status.owner.epoch, 1)
  assert.equal(status.owner.state, 'live')
  assert.equal(typeof status.owner.age, 'number')

  const health = await fetch(`${base}/healthz`).then((r) => r.json())
  assert.equal(health.editorState, 'live')
  assert.equal(health.editorConnected, true)
})
