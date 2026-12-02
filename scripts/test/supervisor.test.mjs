/**
 * 自愈监督器（shared 基建能力）用例。
 *
 * 只盯"进程活着"不够：进程活着但服务不能用，是线上最常见的形态。
 * 监督器每轮并行探测三层：进程 / 健康端点 / MCP tools/list。
 *
 *   U1 进程活着但健康端点开始 500 → 连续不健康后自愈重启
 *   U2 健康端点正常但工具列表为空（构建产物缺 tools）→ 同样自愈重启
 *   U3 健康服务不得被误杀（探测正常时不能重启）
 *   U4 隔离：一个服务自愈重启，不得影响同一 broker 里的其他服务
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { installReaper } from './fixtures/reap.mjs'

installReaper()

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const ENGINE = path.join(ROOT, 'layers/l1-drivers/capyclaw-service-broker/lib/engine.mjs')
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'flaky-workbench.mjs')

const { ServiceEngine } = await import(pathToFileURL(ENGINE).href)

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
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

function engineFor(dir) {
  return new ServiceEngine({ discoveryPath: path.join(dir, 'services.json'), logDir: path.join(dir, 'logs'), log: () => {}, defaultWaitMs: 25000 })
}

function specFor(id, port, extraArgs = []) {
  return {
    id,
    cmd: [process.execPath, FIXTURE, '--port', String(port), '--id', id, ...extraArgs],
    ports: { main: port },
    url: 'http://127.0.0.1:${PORT}',
    healthPath: '/healthz',
    keepAlive: true,
  }
}

async function waitForPidChange(engine, id, oldPid, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const row = await engine.statusOf(id)
    if (row?.pid && row.pid !== oldPid && row.state === 'running') {
      const health = await fetch(`http://127.0.0.1:${row.ports.main}/healthz`).then((r) => r.json()).catch(() => null)
      if (health?.pid === row.pid) return row
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  return null
}

test('U1 进程活着但健康端点 500 → 自愈重启', async (t) => {
  const dir = tmp(t, 'sup-degrade')
  const port = await freePort()
  const engine = engineFor(dir)
  engine.startGuard({ intervalMs: 300, maxUnhealthy: 2, probeEveryMs: 300 })
  t.after(async () => { try { await engine.shutdown({ stopAll: true }) } catch { /* 忽略 */ } })

  const first = await engine.up(specFor('svc', port, ['--bridge', '--degrade-after', '2500']))
  assert.ok(first.pid > 0)

  const restarted = await waitForPidChange(engine, 'svc', first.pid)
  assert.ok(restarted, '健康端点持续 500 时必须自愈重启')
  assert.notEqual(restarted.pid, first.pid)
})

test('U2 健康端点正常但工具列表为空 → 自愈重启', async (t) => {
  const dir = tmp(t, 'sup-notools')
  const port = await freePort()
  const engine = engineFor(dir)
  engine.startGuard({ intervalMs: 300, maxUnhealthy: 2, probeEveryMs: 300 })
  t.after(async () => { try { await engine.shutdown({ stopAll: true }) } catch { /* 忽略 */ } })

  const first = await engine.up(specFor('svc', port, ['--bridge', '--mode', 'no-tools']))
  const restarted = await waitForPidChange(engine, 'svc', first.pid)
  assert.ok(restarted, '工具列表为空必须被判定为"服务不可用"并重启')
})

test('U3 健康服务不得被误杀', async (t) => {
  const dir = tmp(t, 'sup-healthy')
  const port = await freePort()
  const engine = engineFor(dir)
  engine.startGuard({ intervalMs: 300, maxUnhealthy: 2, probeEveryMs: 300 })
  t.after(async () => { try { await engine.shutdown({ stopAll: true }) } catch { /* 忽略 */ } })

  const first = await engine.up(specFor('svc', port, ['--bridge']))
  await new Promise((r) => setTimeout(r, 2500))
  const row = await engine.statusOf('svc')
  assert.equal(row.pid, first.pid, '健康服务被误重启了')
})

test('U4 隔离：一个服务自愈，另一个不受影响', async (t) => {
  const dir = tmp(t, 'sup-isolation')
  const badPort = await freePort()
  const goodPort = await freePort()
  const engine = engineFor(dir)
  engine.startGuard({ intervalMs: 300, maxUnhealthy: 2, probeEveryMs: 300 })
  t.after(async () => { try { await engine.shutdown({ stopAll: true }) } catch { /* 忽略 */ } })

  const bad = await engine.up(specFor('bad-svc', badPort, ['--bridge', '--degrade-after', '2500']))
  const good = await engine.up(specFor('good-svc', goodPort, ['--bridge']))

  const restarted = await waitForPidChange(engine, 'bad-svc', bad.pid)
  assert.ok(restarted, '坏服务应自愈')

  await new Promise((r) => setTimeout(r, 1500))
  const goodRow = await engine.statusOf('good-svc')
  assert.equal(goodRow.pid, good.pid, '好服务不得被坏服务的自愈波及')
  const health = await fetch(`http://127.0.0.1:${goodPort}/healthz`).then((r) => r.json())
  assert.equal(health.pid, good.pid)
})

test('U5 进程被杀 → 2 秒级复活（端口跟着重新分配）', async (t) => {
  const dir = tmp(t, 'sup-revive')
  const port = await freePort()
  const engine = engineFor(dir)
  engine.startGuard({ intervalMs: 500, maxUnhealthy: 2, probeEveryMs: 5000 })
  t.after(async () => { try { await engine.shutdown({ stopAll: true }) } catch { /* 忽略 */ } })

  const first = await engine.up(specFor('svc', port, ['--bridge']))
  const killedAt = Date.now()
  try { process.kill(first.pid, 'SIGKILL') } catch { /* 已退出 */ }

  const restarted = await waitForPidChange(engine, 'svc', first.pid, 15000)
  const elapsed = Date.now() - killedAt
  assert.ok(restarted, '进程被杀后必须自动复活')
  assert.ok(elapsed < 8000, `复活耗时 ${elapsed}ms 过长（目标 2s 级）`)
})