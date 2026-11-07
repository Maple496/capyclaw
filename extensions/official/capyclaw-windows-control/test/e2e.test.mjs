/**
 * 真机端到端：拉起 relay → 等 windows-mcp 就绪 → 握手/工具列表/契约工具/只读调用。
 *
 * 默认跳过（需要 Windows + uv + 网络/Runtime 已缓存），显式打开：
 *   DSH_WINDOWS_MCP_E2E=1 node --test test/e2e.test.mjs
 * 国内网络首次运行建议同时给镜像：
 *   DSH_WINDOWS_MCP_MIRROR=https://registry.npmmirror.com/-/binary/python-build-standalone
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RELAY = path.join(HERE, '..', 'server', 'relay.mjs')
const PORT = Number(process.env.DSH_WINDOWS_MCP_E2E_PORT || 39668)
const BASE = `http://127.0.0.1:${PORT}`
const ENABLED = process.platform === 'win32' && process.env.DSH_WINDOWS_MCP_E2E === '1'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitReady(timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/healthz`)
      const body = await res.json()
      last = body
      if (body?.upstream?.ready) return body
    } catch { /* relay 还没起来 */ }
    await sleep(1000)
  }
  throw new Error(`relay 未在 ${timeoutMs}ms 内就绪：${JSON.stringify(last)}`)
}

async function rpc(method, params) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: `${method}-1`, method, params }),
  })
  const text = await res.text()
  return { status: res.status, text, body: parseBody(text) }
}

function parseBody(text) {
  const trimmed = String(text || '').trim()
  if (!trimmed) return null
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return JSON.parse(trimmed)
  const data = trimmed.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim())
  return data.length ? JSON.parse(data[data.length - 1]) : null
}

test('relay 端到端：健康、工具列表、契约工具、只读调用', {
  skip: ENABLED ? false : '设置 DSH_WINDOWS_MCP_E2E=1 且仅在 Windows 运行',
  timeout: 300000,
}, async (t) => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-windows-control-'))
  const child = spawn(process.execPath, [RELAY, '--port', String(PORT)], {
    env: { ...process.env, DSH_WINDOWS_MCP_LOG_DIR: logDir },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const output = []
  child.stdout.on('data', (chunk) => output.push(String(chunk)))
  child.stderr.on('data', (chunk) => output.push(String(chunk)))

  t.after(() => {
    if (child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    fs.rmSync(logDir, { recursive: true, force: true })
  })

  const health = await waitReady(240000)
  assert.equal(health.ok, true)
  assert.equal(health.contractVersion, '1.0.0')
  assert.ok(Number.isInteger(health.pid))
  assert.ok(output.length >= 0)

  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'windows-control-e2e', version: '0.0.0' },
  })
  assert.equal(init.status, 200)
  assert.ok(init.body?.result?.protocolVersion)

  const list = await rpc('tools/list', {})
  const tools = list.body?.result?.tools || []
  const names = tools.map((tool) => tool.name)
  assert.ok(names.includes('Snapshot'), `缺少 Snapshot：${names.join(',')}`)
  assert.ok(names.includes('PowerShell'), `缺少 PowerShell：${names.join(',')}`)
  assert.ok(names.includes('windows_capabilities'), `缺少契约工具：${names.join(',')}`)
  assert.equal(tools.length, 22)

  const caps = await rpc('tools/call', { name: 'windows_capabilities', arguments: {} })
  const payload = JSON.parse(caps.body.result.content[0].text)
  assert.equal(payload.contractVersion, '1.0.0')
  assert.equal(payload.plugin.name, 'windows-control')
  assert.ok(payload.toolCount >= 21)
  assert.equal(payload.policy.telemetry, false)

  const status = await rpc('tools/call', { name: 'ControlStatus', arguments: {} })
  assert.equal(status.body?.result?.isError, false)
  const state = JSON.parse(status.body.result.content[0].text)
  assert.ok(typeof state.state === 'string')

  const notFound = await fetch(`${BASE}/nope`)
  assert.equal(notFound.status, 404)
})
