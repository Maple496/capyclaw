/**
 * service-broker 守护 P2 回归（真实子进程，不打桩）：
 *   G1 重启退避：崩溃循环不再每 2s 硬拉——间隔随失败次数翻倍（_lastRestart）
 *   G2 error 态不是终点：冷却（errorRetryMs）后按规格自动重试，恢复即回 running
 *   G2b 冷却期内不重试：error 行保持 error，不提前 spawn
 *
 * 用 --exit-after 1500 夹具（健康跑 1.5s 后退出）制造「起-死-起」循环：
 * up 的健康轮询（300ms）能先看到健康拿到 running 行，随后进程反复死亡触发守护。
 * 守护节奏调快（intervalMs 200）但退避窗口（2s/4s/8s）是真实时间，用例需 ~20-40s。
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
const BROKER = path.join(ROOT, 'layers/l1-drivers/capyclaw-service-broker')
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'flaky-workbench.mjs')

const { ServiceEngine } = await import(pathToFileURL(path.join(BROKER, 'lib/engine.mjs')).href)

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)) })
  })
}
function makeEngine(dir, logs) {
  return new ServiceEngine({
    discoveryPath: path.join(dir, 'services.json'),
    logDir: path.join(dir, 'logs'),
    log: (msg) => logs.push(msg),
    defaultWaitMs: 20000,
  })
}
function specFor(port, mode, extraArgs = []) {
  return {
    id: 'svc',
    cmd: [process.execPath, FIXTURE, '--port', String(port), '--mode', mode, '--id', 'svc', ...extraArgs],
    ports: { main: port },
    url: 'http://127.0.0.1:${PORT}',
    healthPath: '/healthz',
    keepAlive: true,
  }
}
const crashSpec = (port) => specFor(port, 'ok', ['--exit-after', '1500'])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function rowOf(engine, id) {
  return (await engine.list()).find((s) => s.id === id) || null
}
async function waitState(engine, id, state, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const row = await rowOf(engine, id)
    if (row?.state === state) return row
    if (Date.now() >= deadline) throw new Error(`等待 ${id} state=${state} 超时（当前 ${row?.state}）`)
    await sleep(200)
  }
}
async function cleanup(engine, id) {
  try { await engine.stop(id) } catch { /* 兜底 */ }
}

test('G1 重启退避：崩溃循环的重启间隔随失败次数拉长，不再每轮硬拉', async (t) => {
  const dir = tmp(t, 'guard-backoff')
  const port = await freePort()
  const logs = []
  const engine = makeEngine(dir, logs)
  t.after(async () => { await engine.shutdown(); await cleanup(engine, 'svc') })

  await engine.up(crashSpec(port))
  /* 夹具健康跑 1.5s 后退出 → 守护进入「起-死-起」循环。 */
  engine.startGuard({ intervalMs: 200, maxConsecutive: 3, probeEveryMs: 60000, requireTools: false })

  const t0 = Date.now()
  await waitState(engine, 'svc', 'error', 60000)
  const elapsed = Date.now() - t0
  const restarts = logs.filter((l) => l.includes('已自动重启')).length
  assert.ok(restarts >= 2, `应发生多次自动重启（实际 ${restarts}）`)
  /* 退避生效的直接证据：3 次失败要跨过 2s+4s 退避窗，总耗时不可能低于 5s；
   * 无退避的旧行为每 200ms 一轮硬拉，~1s 内就会打满 3 次。 */
  assert.ok(elapsed >= 5000, `退避应拉长崩溃循环节奏（实际 ${elapsed}ms，无退避会 <2s）`)
  assert.ok(logs.some((l) => l.includes('进入冷却')), '超限后应进入冷却而非永久放弃')
})

test('G2 error 态冷却后自动恢复：不再永久移出扫描', async (t) => {
  const dir = tmp(t, 'guard-recover')
  const port = await freePort()
  const logs = []
  const engine = makeEngine(dir, logs)
  t.after(async () => { await engine.shutdown(); await cleanup(engine, 'svc') })

  await engine.up(crashSpec(port))
  engine.startGuard({ intervalMs: 200, maxConsecutive: 2, probeEveryMs: 60000, requireTools: false, errorRetryMs: 1500 })
  await waitState(engine, 'svc', 'error', 60000)

  /* 换掉重启规格为健康模式（模拟故障排除），等冷却重试把它拉回来。 */
  engine._lastSpecs.set('svc', specFor(port, 'ok'))
  const row = await waitState(engine, 'svc', 'running', 20000)
  assert.ok(row.pid > 0)
  const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json())
  assert.equal(health.ok, true, '恢复后端口上必须是真健康的服务')
  assert.ok(logs.some((l) => l.includes('已从 error 态恢复')), '应记录 error 恢复日志')
})

test('G2b 冷却期内不重试：error 行保持 error，不提前 spawn', async (t) => {
  const dir = tmp(t, 'guard-cooldown')
  const port = await freePort()
  const logs = []
  const engine = makeEngine(dir, logs)
  t.after(async () => { await engine.shutdown(); await cleanup(engine, 'svc') })

  await engine.up(crashSpec(port))
  engine.startGuard({ intervalMs: 200, maxConsecutive: 2, probeEveryMs: 60000, requireTools: false, errorRetryMs: 60000 })
  const errRow = await waitState(engine, 'svc', 'error', 60000)
  const pidAtError = errRow.pid
  await sleep(1500)
  const still = await rowOf(engine, 'svc')
  assert.equal(still.state, 'error', '冷却未到期必须仍是 error')
  assert.equal(still.pid, pidAtError, '冷却期内不得再次 spawn')
  assert.ok(!logs.some((l) => l.includes('已从 error 态恢复')), '冷却期内不得发生恢复')
})