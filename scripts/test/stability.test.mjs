/**
 * 服务编排稳定性用例（真实子进程，不打桩）。
 *
 * 覆盖的生产故障形态：
 *   S1 慢启动：relay 在健康检查窗口内才就绪 —— 必须等到并收编。
 *   S2 启动即崩：必须给出可操作错误，且**崩溃原因必须留在日志里**。
 *   S3 监听后立刻退出：必须报「健康检查通过前退出」，并留下日志。
 *   S4 正常服务：stdout/stderr 必须落盘（现状是 stdio:'ignore'，全丢）。
 *   S5 并发 up：同一 id 只允许一个子进程。
 *   S6 注册表漂移：注册表写着 error/陈旧 pid，但端口上有健康实例 —— 必须收编并纠正注册表。
 *   S7 接管语义：不同版本的旧实例占着端口时，行为必须可预期（拒绝 or 接管），不能静默。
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
const BROKER_ENGINE = path.join(ROOT, 'layers/l1-drivers/capyclaw-service-broker/lib/engine.mjs')
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'flaky-workbench.mjs')

const { ServiceEngine } = await import(pathToFileURL(BROKER_ENGINE).href)

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 拿一个当前空闲的端口（绑定后退回，存在理论竞态，测试可接受）。 */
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

function makeEngine(dir, overrides = {}) {
  const logs = []
  const engine = new ServiceEngine({
    discoveryPath: path.join(dir, 'services.json'),
    logDir: path.join(dir, 'logs'),
    log: (msg) => logs.push(msg),
    defaultWaitMs: 20000,
    ...overrides,
  })
  return { engine, logs, logDir: path.join(dir, 'logs') }
}

function specFor(port, { id = 'test-workbench', mode = 'ok', delay = 0, version = '1.0.0', waitMs, expectVersion, fixtureId } = {}) {
  return {
    id,
    cmd: [process.execPath, FIXTURE, '--port', String(port), '--mode', mode, '--delay', String(delay), '--version', version, ...(fixtureId ? ['--id', fixtureId] : [])],
    ports: { main: port },
    url: 'http://127.0.0.1:${PORT}',
    healthPath: '/healthz',
    keepAlive: true,
    ...(expectVersion ? { expect: { version: expectVersion } } : {}),
    ...(waitMs ? { waitMs } : {}),
  }
}

/** 等外部实例真的起来再断言：机器繁忙时固定 600ms 等待不够，会造成假失败。 */
async function waitHealthy(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`)
      if (res.ok) return await res.json()
    } catch { /* 还没起来 */ }
    if (Date.now() >= deadline) throw new Error(`外部实例未在预期时间内就绪: ${port}`)
    await new Promise((r) => setTimeout(r, 200))
  }
}

/**
 * 收尾必须真的把进程收掉：stop 可能因为 borrowed/身份校验失败而"成功返回但没杀"。
 * 测试里漏进程会占用端口、污染后续用例，所以失败路径要兜底 SIGKILL。
 */
async function cleanup(engine, id) {
  try {
    const result = await engine.stop(id)
    if (result?.stopped) return
  } catch { /* 落到兜底 */ }
  const row = await engine.statusOf(id).catch(() => null)
  if (row?.pid) {
    try { process.kill(row.pid, 'SIGKILL') } catch { /* 已退出 */ }
  }
}

function collectPids(dir) {
  const file = path.join(dir, 'services.json')
  if (!fs.existsSync(file)) return []
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  return Object.values(data.services || {}).map((row) => row.pid).filter(Boolean)
}

function readLog(logDir, id) {
  const file = path.join(logDir, `service-${id}.log`)
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
}

test('S1 慢启动：健康检查窗口内就绪 → 等到并收编', async (t) => {
  const dir = tmp(t, 'stab-slow')
  const { engine } = makeEngine(dir)
  t.after(() => cleanup(engine, 'test-workbench'))
  const port = await freePort()

  const row = await engine.up(specFor(port, { delay: 1200 }), { waitMs: 20000 })
  assert.equal(row.running, true)
  assert.equal(row.state, 'running')
  assert.ok(row.pid > 0, '应收编到真实 pid')

  const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json())
  assert.equal(health.ok, true)
})

test('S2 启动即崩：错误可操作，且崩溃原因必须落盘', async (t) => {
  const dir = tmp(t, 'stab-crash')
  const { engine, logDir } = makeEngine(dir)
  const port = await freePort()

  await assert.rejects(
    () => engine.up(specFor(port, { mode: 'crash' }), { waitMs: 6000 }),
    /健康检查通过前退出/,
  )

  const log = readLog(logDir, 'test-workbench')
  assert.ok(log !== null, '崩溃日志文件必须存在（当前 stdio:ignore 会丢掉一切）')
  assert.match(log, /simulated crash before listen/)
})

test('S3 监听后立刻退出：报错准确，日志含 boot 与退出证据', async (t) => {
  const dir = tmp(t, 'stab-listen-exit')
  const { engine, logDir } = makeEngine(dir)
  const port = await freePort()

  await assert.rejects(
    () => engine.up(specFor(port, { mode: 'listen-then-exit' }), { waitMs: 6000 }),
    /健康检查通过前退出|未通过健康检查/,
  )

  const log = readLog(logDir, 'test-workbench')
  assert.ok(log !== null, '日志文件必须存在')
  assert.match(log, /boot mode=listen-then-exit/)
})

test('S4 正常服务：stdout 必须落盘', async (t) => {
  const dir = tmp(t, 'stab-log')
  const { engine, logDir } = makeEngine(dir)
  t.after(() => cleanup(engine, 'test-workbench'))
  const port = await freePort()

  await engine.up(specFor(port))
  await new Promise((r) => setTimeout(r, 300))

  const log = readLog(logDir, 'test-workbench')
  assert.ok(log !== null, '日志文件必须存在')
  assert.match(log, /ready on/)
})

test('S5 并发 up：同一 id 只拉起一个进程', async (t) => {
  const dir = tmp(t, 'stab-concurrent')
  const { engine } = makeEngine(dir)
  t.after(() => cleanup(engine, 'test-workbench'))
  const port = await freePort()
  const spec = specFor(port)

  const [a, b] = await Promise.all([
    engine.up(spec, { waitMs: 20000 }),
    engine.up(spec, { waitMs: 20000 }),
  ])
  assert.equal(a.pid, b.pid, '两个并发 up 必须收编到同一个进程')

  const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json())
  assert.equal(health.pid, a.pid)
})

test('S6 注册表漂移：error 状态 + 陈旧 pid，端口上有健康实例 → 收编并纠正', async (t) => {
  const dir = tmp(t, 'stab-drift')
  const port = await freePort()

  // 外部起一个健康实例（模拟上一个 broker 留下、keepAlive 仍在跑的 relay）
  const { spawn } = await import('node:child_process')
  const child = spawn(process.execPath, [FIXTURE, '--port', String(port), '--mode', 'ok'], {
    stdio: 'ignore',
    detached: true,
  })
  child.unref()
  t.after(() => { try { process.kill(child.pid, 'SIGKILL') } catch { /* 已退出 */ } })
  await waitHealthy(port)

  // 注册表被写脏：error 状态、陈旧 pid
  const regFile = path.join(dir, 'services.json')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(regFile, JSON.stringify({
    version: 1,
    updatedAt: new Date(0).toISOString(),
    services: {
      'test-workbench': {
        id: 'test-workbench',
        state: 'error',
        url: `http://127.0.0.1:${port}`,
        pid: 999999,
        ports: { main: port },
        keepAlive: true,
        error: 'stale',
      },
    },
  }, null, 2))

  const { engine } = makeEngine(dir)
  const row = await engine.up(specFor(port))
  assert.equal(row.running, true)
  assert.equal(row.pid, child.pid, '应收编既有健康实例，而不是再起一个')

  const after = JSON.parse(fs.readFileSync(regFile, 'utf8')).services['test-workbench']
  assert.equal(after.state, 'running')
  assert.equal(after.pid, child.pid, '注册表必须被纠正为真实 pid')
})

test('S8 broker 重启（跨进程）：上一代 broker 已死、服务仍活着 → 必须接管', async (t) => {
  const dir = tmp(t, 'stab-restart-x')
  const port = await freePort()
  const resultFile = path.join(dir, 'worker-result.json')

  const { spawn } = await import('node:child_process')
  const worker = spawn(process.execPath, [
    path.join(import.meta.dirname, 'fixtures', 'broker-worker.mjs'),
    '--engine', BROKER_ENGINE,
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
  assert.ok(fs.existsSync(resultFile), 'worker 必须产出结果文件（服务已被拉起）')
  const first = JSON.parse(fs.readFileSync(resultFile, 'utf8'))
  t.after(() => { try { process.kill(first.pid, 'SIGKILL') } catch { /* 已退出 */ } })

  // broker 进程已死，服务还活着：收据属于一个不存在的 broker。
  const healthy = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json())
  assert.equal(healthy.pid, first.pid, 'keepAlive 服务应当仍存活')

  const { engine } = makeEngine(dir)
  const row = await engine.up(specFor(port))
  assert.equal(row.running, true)
  assert.equal(row.pid, first.pid, '新 broker 必须接管上一代留下的健康实例')
  /* 收据身份已核验（adoptable）且 healthz 自报 pid 吻合 → 恢复 owned 权威。
   * 旧行为一律 borrowed，导致重启后服务停不掉、shutdown stopAll 也停不掉（P1-1）。 */
  assert.equal(row.ownership, 'owned', '收据可证明归属的跨重启接管应恢复 owned，而非 borrowed')
  const stopped = await engine.stop('test-workbench')
  assert.equal(stopped.stopped, true, '接管为 owned 后必须真的能停（回归 P1-1：重启后停不掉）')
})

test('S8b broker 重启（跨进程）+ 版本升级：必须替换旧实例，不得静默收编旧版本（P0）', async (t) => {
  const dir = tmp(t, 'stab-restart-upgrade')
  const port = await freePort()
  const resultFile = path.join(dir, 'worker-result.json')

  const { spawn } = await import('node:child_process')
  const worker = spawn(process.execPath, [
    path.join(import.meta.dirname, 'fixtures', 'broker-worker.mjs'),
    '--engine', BROKER_ENGINE,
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
  t.after(() => { try { process.kill(first.pid, 'SIGKILL') } catch { /* 已被 retire */ } })

  /* 上一代拉起的是 v1.0.0（夹具默认），broker 已死、服务还活着、收据还在。 */
  const healthy = await waitHealthy(port)
  assert.equal(healthy.version, '1.0.0')

  /* 新 broker 期望 v2.0.0：旧行为会静默收编 v1.0.0 并删收据，之后既升不了也停不掉。
   * 修复后必须凭收据证明归属 → 替换旧进程 → 拉起 v2.0.0。 */
  const { engine } = makeEngine(dir)
  t.after(() => cleanup(engine, 'test-workbench'))
  const row = await engine.up(specFor(port, { version: '2.0.0', expectVersion: '2.0.0' }))
  assert.equal(row.running, true)
  assert.notEqual(row.pid, first.pid, '必须替换旧版本进程，而不是收编它')
  assert.equal(row.ownership, 'owned', '新拉起的实例必须是 owned')
  const after = await waitHealthy(port)
  assert.equal(after.version, '2.0.0', '端口上必须真的是期望版本')
  assert.equal(after.pid, row.pid)

  /* 二次 up（同版本）应复用，不再重启。 */
  const again = await engine.up(specFor(port, { version: '2.0.0', expectVersion: '2.0.0' }))
  assert.equal(again.pid, row.pid, '同版本二次 up 必须复用')

  /* 升级链路闭环：现在必须能停。 */
  const stopped = await engine.stop('test-workbench')
  assert.equal(stopped.stopped, true, '升级后的实例必须能停（P0 闭环）')
})

test('S9 broker 重启（跨进程）+ 服务已死：不得被死收据永久卡住', async (t) => {
  const dir = tmp(t, 'stab-restart-dead')
  const port = await freePort()
  const resultFile = path.join(dir, 'worker-result.json')

  const { spawn } = await import('node:child_process')
  const worker = spawn(process.execPath, [
    path.join(import.meta.dirname, 'fixtures', 'broker-worker.mjs'),
    '--engine', BROKER_ENGINE,
    '--discovery', path.join(dir, 'services.json'),
    '--logdir', path.join(dir, 'logs'),
    '--result', resultFile,
    '--port', String(port),
    '--fixture', FIXTURE,
  ], { stdio: 'ignore' })
  await new Promise((resolve) => worker.on('exit', resolve))

  const first = JSON.parse(fs.readFileSync(resultFile, 'utf8'))
  // 把上一代留下的服务也杀掉：端口空出来，收据成为"可解析的死记录"
  try { process.kill(first.pid, 'SIGKILL') } catch { /* 已退出 */ }
  await new Promise((r) => setTimeout(r, 800))

  const { engine } = makeEngine(dir)
  const row = await engine.up(specFor(port))
  t.after(() => { try { process.kill(row.pid, 'SIGKILL') } catch { /* 已退出 */ } })
  assert.equal(row.running, true)
  assert.notEqual(row.pid, first.pid, '应当拉起一个新进程')
})

test('S7 端口被同 id 的旧实例占用：不得静默成功，也不得粗暴杀掉', async (t) => {
  const dir = tmp(t, 'stab-conflict')
  const port = await freePort()

  // 手起一个"旧版本"实例，不经过 broker（模拟升级后残留的 keepAlive relay）
  const { spawn } = await import('node:child_process')
  const child = spawn(process.execPath, [FIXTURE, '--port', String(port), '--mode', 'ok', '--version', '0.9.0'], {
    stdio: 'ignore',
    detached: true,
  })
  child.unref()
  t.after(() => { try { process.kill(child.pid, 'SIGKILL') } catch { /* 已退出 */ } })
  await waitHealthy(port)

  const { engine } = makeEngine(dir)
  const row = await engine.up(specFor(port, { version: '1.0.0' }))
  assert.equal(row.running, true)

  // 现有实现会直接收编这个"外来"实例（健康的），这点必须显式暴露：
  // 收编本身没错，但必须标成 borrowed，且 healthz 版本应与本次声明不同 —— 调用方要能发现。
  const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json())
  assert.equal(health.version, '0.9.0', '收编的是旧版本实例')
  assert.equal(row.ownership, 'borrowed', '非本引擎拉起的实例必须标记为 borrowed')
})

test('S10 套件升级：旧版本实例是本套件拉起的 → 必须自动替换，不能要求人工杀进程', async (t) => {
  const dir = tmp(t, 'stab-upgrade')
  const port = await freePort()

  const { engine: oldEngine } = makeEngine(dir)
  const oldRow = await oldEngine.up(specFor(port, { version: '1.0.0' }))
  t.after(() => { try { process.kill(oldRow.pid, 'SIGKILL') } catch { /* 已退出 */ } })

  const { engine: newEngine } = makeEngine(dir)
  const row = await newEngine.up(specFor(port, { version: '2.0.0', expectVersion: '2.0.0' }), { waitMs: 15000 })
  t.after(() => { try { process.kill(row.pid, 'SIGKILL') } catch { /* 已退出 */ } })

  assert.notEqual(row.pid, oldRow.pid, '旧版本进程必须被替换')
  const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json())
  assert.equal(health.version, '2.0.0', '端口上必须跑新版本')
  assert.equal(health.pid, row.pid)
})

test('S11 套件升级：旧版本实例来历不明 → 拒绝杀外部进程，给出可操作错误', async (t) => {
  const dir = tmp(t, 'stab-upgrade-foreign')
  const port = await freePort()

  const { spawn } = await import('node:child_process')
  const foreign = spawn(process.execPath, [FIXTURE, '--port', String(port), '--mode', 'ok', '--version', '0.9.0'], {
    stdio: 'ignore',
    detached: true,
  })
  foreign.unref()
  t.after(() => { try { process.kill(foreign.pid, 'SIGKILL') } catch { /* 已退出 */ } })
  await waitHealthy(port)

  const { engine } = makeEngine(dir)
  await assert.rejects(
    () => engine.up(specFor(port, { version: '1.0.0', expectVersion: '1.0.0' })),
    /无法证明它由本套件拉起/,
  )

  const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json())
  assert.equal(health.pid, foreign.pid, '外部进程不得被杀')
  assert.equal(health.version, '0.9.0')
})
test('S12 expect.version 与构建产物脱钩 → 拉起后立刻失败，不许进入替换循环', async (t) => {
  const dir = tmp(t, 'stab-expect-mismatch')
  const port = await freePort()
  const { engine } = makeEngine(dir)

  await assert.rejects(
    () => engine.up(specFor(port, { version: '1.0.0', expectVersion: '2.0.0' }), { waitMs: 8000 }),
    /自报版本 1\.0\.0 与 expect\.version 2\.0\.0 不一致/,
  )
  // 不许留下一个"已经起来但版本不对"的进程继续骗人
  const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json()).catch(() => null)
  assert.ok(!health || health.version === '2.0.0', '端口上不得留下错误版本的实例')
  if (health) { try { process.kill(health.pid, 'SIGKILL') } catch { /* 已退出 */ } }
})
test('S13 端口被另一个服务占用（健康但自报身份不同）→ 拒绝收编，不得张冠李戴', async (t) => {
  const dir = tmp(t, 'stab-foreign')
  const port = await freePort()

  const { spawn } = await import('node:child_process')
  const foreign = spawn(process.execPath, [FIXTURE, '--port', String(port), '--mode', 'ok', '--id', 'other-service'], {
    stdio: 'ignore',
    detached: true,
  })
  foreign.unref()
  t.after(() => { try { process.kill(foreign.pid, 'SIGKILL') } catch { /* 已退出 */ } })
  await waitHealthy(port)

  const { engine } = makeEngine(dir)
  await assert.rejects(
    () => engine.up(specFor(port), { waitMs: 20000 }),
    /被另一个服务占用|已被其他进程占用/,
  )

  const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json())
  assert.equal(health.pid, foreign.pid, '外部服务不得被收编或杀掉')
})
test('S14 keepAlive 守护：进程被杀后自动重启（不是躺平等人工）', async (t) => {
  const dir = tmp(t, 'stab-guard')
  const port = await freePort()
  const { engine } = makeEngine(dir)
  engine.startGuard({ intervalMs: 300, maxConsecutive: 3 })
  t.after(async () => { await engine.shutdown({ stopAll: true }) })

  const first = await engine.up(specFor(port))
  assert.ok(first.pid > 0)

  // 模拟崩溃 / 被杀
  try { process.kill(first.pid, 'SIGKILL') } catch { /* 已退出 */ }

  let restarted = null
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250))
    const row = await engine.statusOf('test-workbench')
    if (row?.state === 'running' && row.pid && row.pid !== first.pid) {
      const alive = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json()).catch(() => null)
      if (alive?.pid === row.pid) { restarted = row; break }
    }
  }
  assert.ok(restarted, '守护必须在 15s 内把服务拉回来')
  assert.notEqual(restarted.pid, first.pid)
})

test('S15 日志轮转：超过上限后旧日志转 .1，且新日志继续可写', async (t) => {
  const dir = tmp(t, 'stab-rotate')
  const port = await freePort()
  const { engine, logDir } = makeEngine(dir, { maxLogBytes: 32 })
  t.after(() => cleanup(engine, 'test-workbench'))

  const first = await engine.up(specFor(port))
  await engine.stop('test-workbench')
  await new Promise((r) => setTimeout(r, 200))
  const second = await engine.up(specFor(port))
  assert.notEqual(second.pid, first.pid)

  const rotated = path.join(logDir, 'service-test-workbench.log.1')
  assert.ok(fs.existsSync(rotated), '超过上限的旧日志必须被轮转到 .1')
  const current = fs.readFileSync(path.join(logDir, 'service-test-workbench.log'), 'utf8')
  assert.match(current, /spawn:/, '新日志必须继续写入')
})

test('S16 doctor：进程被杀后能明确报告不存活，而不是假装健康', async (t) => {
  const dir = tmp(t, 'stab-doctor')
  const port = await freePort()
  const { engine } = makeEngine(dir)
  t.after(() => cleanup(engine, 'test-workbench'))

  const row = await engine.up(specFor(port))
  const healthy = await engine.doctor('test-workbench')
  assert.equal(healthy.healthy, true, `刚起好的服务应当健康：${healthy.issues}`)

  try { process.kill(row.pid, 'SIGKILL') } catch { /* 已退出 */ }
  await new Promise((r) => setTimeout(r, 500))
  const dead = await engine.doctor('test-workbench')
  assert.equal(dead.healthy, false)
  assert.ok(dead.issues.some((issue) => /不存活|无响应/.test(issue)), `问题描述必须可操作：${dead.issues}`)
})