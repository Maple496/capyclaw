/**
 * service-broker P1 稳定性簇回归（真实子进程，不打桩）。
 *
 *   R1 specHash 复用前比较：改了 cmd/env 的 up 必须替换旧进程，而不是静默跑旧配置（P1-4）
 *   R2 control/start 死行：有可重放规格→真的拉起；无规格且未运行→409，不假装 ok（P1-5）
 *   R3 注册表跨进程锁：两个 engine 共享 discovery 并发 up，不得丢行（P1-2）
 *   R4 dispose 与在途 up 竞态：卸载后 up 必须拒绝，不得再 spawn（P1-10）
 *   R5 死 pid 身份短路：processIdentityAsync(死pid) 快速返回 null，不白烧 PowerShell（P1-3）
 *
 * POSIX 杀树/SIGKILL 升级（P1-7/8）为代码修复，本机 Windows 无法实测，见报告 §12。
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

const { ServiceEngine, processIdentityAsync } = await import(pathToFileURL(path.join(BROKER, 'lib/engine.mjs')).href)
const { createControlServer } = await import(pathToFileURL(path.join(BROKER, 'lib/control.mjs')).href)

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
function makeEngine(dir) {
  return new ServiceEngine({ discoveryPath: path.join(dir, 'services.json'), logDir: path.join(dir, 'logs'), log: () => {}, defaultWaitMs: 20000 })
}
function specFor(port, { id = 'svc', version = '1.0.0', mode = 'ok' } = {}) {
  return {
    id,
    cmd: [process.execPath, FIXTURE, '--port', String(port), '--mode', mode, '--version', version, '--id', id],
    ports: { main: port },
    url: 'http://127.0.0.1:${PORT}',
    healthPath: '/healthz',
    keepAlive: true,
  }
}
async function waitHealthy(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try { const r = await fetch(`http://127.0.0.1:${port}/healthz`); if (r.ok) return r.json() } catch { /* 未就绪 */ }
    if (Date.now() >= deadline) throw new Error(`未就绪: ${port}`)
    await new Promise((r) => setTimeout(r, 200))
  }
}
async function cleanup(engine, id) {
  try { const r = await engine.stop(id); if (r?.stopped) return } catch { /* 兜底 */ }
  const row = await engine.statusOf(id).catch(() => null)
  if (row?.pid) { try { process.kill(row.pid, 'SIGKILL') } catch { /* 已退出 */ } }
}

test('R1 specHash 变更：改 cmd 的 up 必须替换旧进程，同配置才复用（P1-4）', async (t) => {
  const dir = tmp(t, 'p1-spechash')
  const port = await freePort()
  const engine = makeEngine(dir)
  t.after(() => cleanup(engine, 'svc'))

  const first = await engine.up(specFor(port, { version: '1.0.0' }))
  assert.equal((await waitHealthy(port)).version, '1.0.0')

  /* 改了 --version（cmd 变 → specHash 变），无 expect.version：旧行为会静默复用跑旧配置。 */
  const second = await engine.up(specFor(port, { version: '2.0.0' }))
  assert.notEqual(second.pid, first.pid, '配置变更必须替换进程，而不是静默复用旧配置')
  assert.equal((await waitHealthy(port)).version, '2.0.0', '端口上必须真的是新配置')

  /* 同配置二次 up → 复用，不再重启。 */
  const third = await engine.up(specFor(port, { version: '2.0.0' }))
  assert.equal(third.pid, second.pid, '同配置必须复用')
})

test('R2 control/start 死行：可重放规格真启动；无规格未运行→409（P1-5）', async (t) => {
  const dir = tmp(t, 'p1-control')
  const port = await freePort()
  const engine = makeEngine(dir)
  const server = createControlServer(engine, { token: 'test-token' })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const cport = server.address().port
  t.after(async () => { await new Promise((r) => server.close(r)); await cleanup(engine, 'svc') })
  const call = (body) => fetch(`http://127.0.0.1:${cport}/control/start`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-broker-token': 'test-token' }, body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, json: await r.json() }))

  await engine.up(specFor(port))
  await engine.stop('svc')
  assert.equal((await engine.statusOf('svc')).state, 'stopped')

  /* 死行 + 内存有可重放规格 → 真的拉起来，而不是回 ok 假装。 */
  const restarted = await call({ id: 'svc' })
  assert.equal(restarted.status, 200)
  assert.equal(restarted.json.ok, true)
  assert.equal((await engine.statusOf('svc')).state, 'running', '死行必须被真的重启')

  /* 从未 up 过、无规格 → 409 可操作错误，而不是 200 假成功。 */
  const unknown = await call({ id: 'never-existed' })
  assert.equal(unknown.status, 409)
  assert.equal(unknown.json.ok, false)
})

test('R3 注册表跨进程锁：两 engine 共享 discovery 并发 up 不丢行（P1-2）', async (t) => {
  const dir = tmp(t, 'p1-lock')
  const e1 = makeEngine(dir)
  const e2 = makeEngine(dir)
  const ids = ['svc-a', 'svc-b', 'svc-c', 'svc-d']
  const ports = await Promise.all(ids.map(() => freePort()))
  t.after(async () => { for (const id of ids) { await cleanup(e1, id) } })

  /* 两个独立 engine（各自进程内锁）共享同一 discovery 文件，交叉并发 up。
   * 跨进程文件锁必须让读-改-写整体原子，否则并发覆盖会丢行。 */
  await Promise.all(ids.map((id, i) => (i % 2 ? e2 : e1).up(specFor(ports[i], { id }))))
  const rows = await e1.list()
  for (const id of ids) {
    assert.ok(rows.some((r) => r.id === id && r.state === 'running'), `并发 up 后 ${id} 不得丢失`)
  }
})

test('R4 dispose 竞态：卸载后 up 必须拒绝，不再 spawn（P1-10）', async (t) => {
  const dir = tmp(t, 'p1-dispose')
  const port = await freePort()
  const engine = makeEngine(dir)
  await engine.shutdown({ stopAll: false })
  await assert.rejects(() => engine.up(specFor(port)), /正在卸载/)
})

test('R5 死 pid 身份短路：快速返回 null，不白烧 PowerShell（P1-3）', async () => {
  const deadPid = 999999
  const t0 = Date.now()
  const identity = await processIdentityAsync(deadPid)
  const elapsed = Date.now() - t0
  assert.equal(identity, null)
  assert.ok(elapsed < 1500, `死 pid 身份查询应短路（实测 ${elapsed}ms），不应跑满 PowerShell 重试`)
})

test('R6 owned 接管必须保留收据：归属能跨多次重启延续，不只活一次', async (t) => {
  const dir = tmp(t, 'p1-receipt')
  const port = await freePort()
  const resultFile = path.join(dir, 'worker-result.json')
  const { spawn } = await import('node:child_process')
  const worker = spawn(process.execPath, [
    path.join(import.meta.dirname, 'fixtures', 'broker-worker.mjs'),
    '--engine', path.join(BROKER, 'lib/engine.mjs'),
    '--discovery', path.join(dir, 'services.json'),
    '--logdir', path.join(dir, 'logs'),
    '--result', resultFile,
    '--port', String(port),
    '--fixture', FIXTURE,
  ], { stdio: 'ignore' })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker 超时')), 30000)
    worker.on('exit', () => { clearTimeout(timer); resolve() })
  })
  const first = JSON.parse(fs.readFileSync(resultFile, 'utf8'))
  const engine = makeEngine(dir)
  t.after(() => cleanup(engine, 'test-workbench'))

  /* 上一代 broker 已死、服务活着、收据在 → adoptable 接管为 owned。 */
  const row = await engine.up(specFor(port, { id: 'test-workbench' }))
  assert.equal(row.pid, first.pid)
  assert.equal(row.ownership, 'owned')
  /* 关键：owned 接管后收据必须仍在（刷新到当前 broker），否则下一次重启就没有
   * 归属证明、退化成 borrowed。旧实现这里 removeReceipt，owned 只活一次重启。 */
  const receiptFile = path.join(dir, 'services.json.ownership', 'test-workbench.json')
  assert.ok(fs.existsSync(receiptFile), 'owned 接管必须保留收据供下次重启核验')
  const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'))
  assert.equal(receipt.state, 'spawned')
  assert.equal(receipt.pid, first.pid)
  assert.ok(receipt.identity, '收据必须带进程身份')
  assert.equal(receipt.brokerPid, process.pid, '收据应刷新到当前 broker 名下')
  /* 仍能停（owned 权威）。 */
  const stopped = await engine.stop('test-workbench')
  assert.equal(stopped.stopped, true)
})