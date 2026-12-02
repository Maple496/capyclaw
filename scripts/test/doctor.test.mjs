/**
 * 运维诊断器（bin/doctor.mjs）用例。
 *
 * 这是"用户说没工具"时第一手要看的东西，因此它自己必须可靠：
 *   D1 没有任何服务记录 → 明确指向 broker 未启动；
 *   D2 一切正常 → 报告健康、MCP 端点可用、带版本；
 *   D3 进程被杀 → 报"未存活"，并把日志尾部一起带出来。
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
const DOCTOR = path.join(ROOT, 'layers/l1-drivers/capyclaw-service-broker/bin/doctor.mjs')
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'flaky-workbench.mjs')

const { ServiceEngine } = await import(pathToFileURL(BROKER_ENGINE).href)
const { diagnose, render } = await import(pathToFileURL(DOCTOR).href)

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

test('D1 没有服务记录 → 指出 broker 可能没启动', async (t) => {
  const dir = tmp(t, 'doctor-empty')
  const report = await diagnose({ discoveryPath: path.join(dir, 'services.json'), logDir: path.join(dir, 'logs') })
  assert.equal(report.ok, false)
  assert.deepEqual(report.services, [])
  assert.match(report.summary, /broker/)
})

test('D2 正常服务 → 健康 + MCP 可用 + 版本可见', async (t) => {
  const dir = tmp(t, 'doctor-ok')
  const port = await freePort()
  const engine = new ServiceEngine({ discoveryPath: path.join(dir, 'services.json'), logDir: path.join(dir, 'logs'), log: () => {} })
  const row = await engine.up({
    id: 'test-workbench',
    cmd: [process.execPath, FIXTURE, '--port', String(port), '--bridge', '--version', '2.4.7'],
    ports: { main: port },
    url: 'http://127.0.0.1:${PORT}',
    healthPath: '/healthz',
    keepAlive: true,
  })
  t.after(async () => { try { await engine.stop('test-workbench') } catch { /* 忽略 */ } })
  assert.ok(row.pid > 0)

  const report = await diagnose({ discoveryPath: path.join(dir, 'services.json'), logDir: path.join(dir, 'logs') })
  assert.equal(report.ok, true, JSON.stringify(report.services[0]?.issues))
  const svc = report.services[0]
  assert.equal(svc.version, '2.4.7')
  assert.equal(svc.mcpOk, true, 'MCP initialize 必须被真正探测')
  assert.equal(svc.mcpToolCount, 2, 'tools/list 必须被真正调用（只探 initialize 证明不了工具可用）')
  assert.ok(svc.logFile, '必须能定位到服务日志')

  const text = render(report)
  assert.match(text, /test-workbench/)
  assert.match(text, /MCP: 可用（2 个工具）/)
})

test('D3 进程被杀 → 报未存活，并带日志尾部', async (t) => {
  const dir = tmp(t, 'doctor-dead')
  const port = await freePort()
  const engine = new ServiceEngine({ discoveryPath: path.join(dir, 'services.json'), logDir: path.join(dir, 'logs'), log: () => {} })
  const row = await engine.up({
    id: 'test-workbench',
    cmd: [process.execPath, FIXTURE, '--port', String(port), '--bridge'],
    ports: { main: port },
    url: 'http://127.0.0.1:${PORT}',
    healthPath: '/healthz',
    keepAlive: true,
  })
  try { process.kill(row.pid, 'SIGKILL') } catch { /* 已退出 */ }
  await new Promise((r) => setTimeout(r, 500))

  const report = await diagnose({ discoveryPath: path.join(dir, 'services.json'), logDir: path.join(dir, 'logs'), tailLines: 5 })
  assert.equal(report.ok, false)
  const issues = report.services[0].issues.join(' / ')
  assert.match(issues, /未存活|无响应/)
  assert.ok(report.services[0].logTail?.length, '必须带日志尾部，便于直接定位')
})
