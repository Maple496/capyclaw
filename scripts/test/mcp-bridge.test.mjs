/**
 * stdio ↔ HTTP MCP 代理（冷启动 + 自愈）。
 *
 * 固定端口有两个死结：被别的软件占用就起不来；服务换端口后客户端还指着旧端口。
 * 这个代理不占端口：它从注册表读"当前真实端口"，端口变了自动重新解析。
 *
 * 更关键的是：它不再相信注册表里的 state —— 历史故障是"注册表写着 running、
 * 进程早没了"，代理对着死端口握手，会话里 0 个工具。现在代理自己验证健康、
 * 自己冷启动、自己心跳重启。
 *
 *   P1 initialize / tools/list 能正常转发
 *   P2 服务晚于客户端就绪 → 代理等待并最终成功
 *   P3 服务重启换了端口 → 代理重新解析后继续可用（不需要重启客户端）
 *   P4 服务彻底不可用且无启动规格 → 返回 JSON-RPC error，而不是静默挂死
 *   P5 冷启动：没有注册表、没有进程，只有安装清单 → 代理拉起来并登记
 *   P6 注册表残留（state=running 但端口是死的）→ 不被骗，重新拉起
 *   P7 会中自愈：上游进程被杀 → 下一次请求自动重启并继续
 *   P8 找不到安装清单 → 明确报错（不假装可用）
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { spawn } from 'node:child_process'

import { installReaper } from './fixtures/reap.mjs'

installReaper()

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const BRIDGE_SRC = fs.readFileSync(path.join(ROOT, 'A/build/mcp-stdio-bridge.mjs'), 'utf8')
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'flaky-workbench.mjs')

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`))
  /* Windows：刚被 kill 的子进程可能还占着日志句柄，删除会 EPERM。
   * 重试几次即可，删不掉也不该让用例失败。 */
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* 留给系统清理 */ }
  })
  return dir
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

async function startService(port, id = 'ppt-workbench') {
  const child = spawn(process.execPath, [FIXTURE, '--port', String(port), '--bridge', '--id', id], { stdio: 'ignore', detached: true })
  child.unref()
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`)
      if (res.ok) return child
    } catch { /* 还没起 */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('fixture 未就绪')
}

function writeRegistry(dir, id, port, state = 'running') {
  const file = path.join(dir, 'services.json')
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    services: { [id]: { id, state, url: `http://127.0.0.1:${port}`, pid: 0, ports: { main: port }, keepAlive: true } },
  }, null, 2))
  return file
}

/** 造一个"已安装套件"：profiles/test/node_modules/@fixture/fake-suite/services.json。 */
function writeSuiteManifest(home, id = 'ppt-workbench') {
  const suiteDir = path.join(home, 'profiles', 'test', 'node_modules', '@fixture', 'fake-suite')
  fs.mkdirSync(suiteDir, { recursive: true })
  fs.writeFileSync(path.join(suiteDir, 'services.json'), JSON.stringify({
    services: [{
      id,
      cmd: [process.execPath, FIXTURE, '--port', '${PORT}', '--bridge', '--id', id],
      ports: { main: 'auto' },
      url: 'http://127.0.0.1:${PORT}',
      keepAlive: true,
      healthPath: '/healthz',
    }],
  }, null, 2))
  return home
}

/** 起一个代理进程，返回 send()/close()。 */
function startBridge(registryFile, serviceId = 'ppt-workbench', extraEnv = {}) {
  const child = spawn(process.execPath, ['-e', BRIDGE_SRC, serviceId], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      DSH_DISCOVERY_FILE: registryFile,
      DSH_HOME: path.dirname(registryFile),
      DSH_MCP_BRIDGE_HEARTBEAT_MS: '1000',
      DSH_MCP_BRIDGE_START_TIMEOUT_MS: '15000',
      ...extraEnv,
    },
  })
  const waiters = []
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      try { waiters.shift()?.(JSON.parse(line)) } catch { /* 忽略坏行 */ }
    }
  })
  return {
    child,
    send(payload, timeoutMs = 30000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('代理响应超时')), timeoutMs)
        waiters.push((message) => { clearTimeout(timer); resolve(message) })
        child.stdin.write(`${JSON.stringify(payload)}\n`)
      })
    },
    close() { try { child.stdin.end() } catch { /* 已关闭 */ } try { child.kill() } catch { /* 已退出 */ } },
  }
}

const INIT = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
}

test('P1 代理转发 initialize / tools/list', async (t) => {
  const dir = tmp(t, 'bridge-p1')
  const port = await freePort()
  const svc = await startService(port)
  t.after(() => { try { process.kill(svc.pid, 'SIGKILL') } catch { /* 已退出 */ } })
  const registry = writeRegistry(dir, 'ppt-workbench', port)

  const bridge = startBridge(registry)
  t.after(() => bridge.close())

  const init = await bridge.send(INIT)
  assert.equal(init.result?.serverInfo?.name, 'ppt-workbench')

  const list = await bridge.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  assert.equal(list.result?.tools?.length, 2)
})

test('P2 服务晚于客户端就绪 → 代理等待后成功（不靠重启客户端）', async (t) => {
  const dir = tmp(t, 'bridge-p2')
  writeSuiteManifest(dir)   // 有规格但禁用自启动：只做等待
  const port = await freePort()
  const registry = writeRegistry(dir, 'ppt-workbench', port, 'starting')  // 先写"未就绪"

  const bridge = startBridge(registry, 'ppt-workbench', { DSH_MCP_BRIDGE_NO_SPAWN: '1' })
  t.after(() => bridge.close())

  /* 1.2 秒后才真正起服务并登记 */
  setTimeout(async () => {
    const svc = await startService(port)
    t.after(() => { try { process.kill(svc.pid, 'SIGKILL') } catch { /* 已退出 */ } })
    writeRegistry(dir, 'ppt-workbench', port, 'running')
  }, 1200)

  const init = await bridge.send(INIT, 30000)
  assert.equal(init.result?.serverInfo?.name, 'ppt-workbench')
})

test('P3 服务换端口后代理自动重新解析', async (t) => {
  const dir = tmp(t, 'bridge-p3')
  const portA = await freePort()
  const svcA = await startService(portA)
  const registry = writeRegistry(dir, 'ppt-workbench', portA)

  const bridge = startBridge(registry)
  t.after(() => bridge.close())
  t.after(() => { try { process.kill(svcA.pid, 'SIGKILL') } catch { /* 已退出 */ } })

  const first = await bridge.send(INIT)
  assert.equal(first.result?.serverInfo?.name, 'ppt-workbench')

  /* 杀掉旧实例，换端口重启并更新注册表 */
  try { process.kill(svcA.pid, 'SIGKILL') } catch { /* 已退出 */ }
  const portB = await freePort()
  const svcB = await startService(portB)
  t.after(() => { try { process.kill(svcB.pid, 'SIGKILL') } catch { /* 已退出 */ } })
  writeRegistry(dir, 'ppt-workbench', portB)

  const list = await bridge.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, 30000)
  assert.equal(list.result?.tools?.length, 2, '换端口后必须仍然可用')
})

test('P4 服务不可用且无启动规格 → 返回 JSON-RPC error，不静默挂死', async (t) => {
  const dir = tmp(t, 'bridge-p4')
  const port = await freePort()
  const registry = writeRegistry(dir, 'ppt-workbench', port)

  const bridge = startBridge(registry)
  t.after(() => bridge.close())

  const reply = await bridge.send({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} }, 20000)
  assert.equal(reply.id, 7)
  assert.ok(reply.error, '必须是明确的 JSON-RPC error')
  assert.match(reply.error.message, /安装清单/, '错误必须指出找不到安装清单')
})

/* ---------------- 冷启动 / 自愈（历史故障的直接回归） ---------------- */

function registryRow(registryFile, id = 'ppt-workbench') {
  try { return JSON.parse(fs.readFileSync(registryFile, 'utf8')).services?.[id] } catch { return null }
}

test('P5 冷启动：无注册表无进程，只有安装清单 → 代理自己拉起来并登记', async (t) => {
  const dir = tmp(t, 'bridge-p5')
  writeSuiteManifest(dir)
  const registry = path.join(dir, 'services.json')   // 故意不存在

  const bridge = startBridge(registry)
  t.after(() => bridge.close())

  const init = await bridge.send(INIT, 30000)
  assert.equal(init.result?.serverInfo?.name, 'ppt-workbench')

  const list = await bridge.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, 30000)
  assert.equal(list.result?.tools?.length, 2, '冷启动后必须真的能用')

  const row = registryRow(registry)
  assert.ok(row, '必须把拉起的实例登记进注册表')
  assert.equal(row.state, 'running')
  assert.equal(row.ownership, 'bridge')
  assert.ok(row.pid > 0)
  t.after(() => { try { process.kill(row.pid, 'SIGKILL') } catch { /* 已退出 */ } })
})

test('P6 注册表残留（state=running 但端口是死的）→ 不被骗，重新拉起', async (t) => {
  const dir = tmp(t, 'bridge-p6')
  writeSuiteManifest(dir)
  const deadPort = await freePort()
  const registry = writeRegistry(dir, 'ppt-workbench', deadPort, 'running')  // 假的 running

  const bridge = startBridge(registry)
  t.after(() => bridge.close())

  const init = await bridge.send(INIT, 30000)
  assert.equal(init.result?.serverInfo?.name, 'ppt-workbench')

  const row = registryRow(registry)
  assert.notEqual(row.ports?.main, deadPort, '必须换到真的活着的端口')
  assert.ok(row.pid > 0)
  t.after(() => { try { process.kill(row.pid, 'SIGKILL') } catch { /* 已退出 */ } })
})

test('P7 会中自愈：上游被杀 → 下一次请求自动重启并继续', async (t) => {
  const dir = tmp(t, 'bridge-p7')
  writeSuiteManifest(dir)
  const registry = path.join(dir, 'services.json')

  const bridge = startBridge(registry)
  t.after(() => bridge.close())

  const first = await bridge.send(INIT, 30000)
  assert.equal(first.result?.serverInfo?.name, 'ppt-workbench')
  const before = registryRow(registry)
  assert.ok(before?.pid > 0)

  try { process.kill(before.pid, 'SIGKILL') } catch { /* 已退出 */ }
  await new Promise((r) => setTimeout(r, 500))

  const list = await bridge.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, 30000)
  assert.equal(list.result?.tools?.length, 2, '上游被杀后必须自愈')

  const after = registryRow(registry)
  assert.notEqual(after?.pid, before.pid, '必须真的是新进程')
  t.after(() => { try { process.kill(after.pid, 'SIGKILL') } catch { /* 已退出 */ } })
})
