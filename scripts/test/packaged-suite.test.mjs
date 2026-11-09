/**
 * 打包制品 + broker 的联调用例（不是打桩）。
 *
 * 为什么需要：前面所有用例都用夹具服务，能覆盖编排逻辑，但覆盖不了
 * 「生成器写进 services.json 的 expect.version 与真实 relay 自报版本是否一致」。
 * 一旦不一致，每次启动都会把刚拉起的健康实例判成"旧版本"、替换、再替换——
 * 变成重启死循环。这条不变量必须由真实制品来钉。
 *
 * 制品不存在时 skip（干净的 CI 在 build 之前不跑它）。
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
const SUITE = path.join(ROOT, 'A/artifacts/suites/ppt/package')
const BROKER_HOST = path.join(ROOT, 'C/packages/capyclaw-service-broker/lib/host.mjs')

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

test('真实制品：expect.version 必须等于 relay 自报版本（否则会替换死循环）', async (t) => {
  const servicesFile = path.join(SUITE, 'services.json')
  if (!fs.existsSync(servicesFile)) {
    t.skip('未构建制品（A/artifacts/suites/ppt/package）')
    return
  }
  const { services } = JSON.parse(fs.readFileSync(servicesFile, 'utf8'))
  const workbench = services.find((s) => s.id === 'ppt-workbench')
  assert.ok(workbench, '制品必须声明 ppt-workbench 服务')
  assert.ok(workbench.expect?.version, '制品必须声明 expect.version')

  const relay = path.join(SUITE, 'node_modules/@capyclaw/ppt-workbench/server/relay.mjs')
  assert.ok(fs.existsSync(relay), '制品必须包含 relay 入口')
  const wbPkg = JSON.parse(fs.readFileSync(path.join(SUITE, 'node_modules/@capyclaw/ppt-workbench/package.json'), 'utf8'))
  assert.equal(workbench.expect.version, wbPkg.version,
    'expect.version 必须来自 workbench 包版本，否则运行时必然判成旧版本')

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-suite-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const port = await freePort()
  const manifest = path.join(dir, 'services.json')
  fs.writeFileSync(manifest, JSON.stringify({
    services: [{
      id: 'ppt-workbench',
      cmd: [process.execPath, relay, '--port', String(port), '--dir', path.join(dir, 'host')],
      ports: { main: port },
      url: 'http://127.0.0.1:${PORT}',
      keepAlive: true,
      healthPath: '/healthz',
      expect: { version: workbench.expect.version },
    }],
  }, null, 2))

  const { apply } = await import(pathToFileURL(BROKER_HOST).href)
  const provided = {}
  const ctx = { provide: (k, v) => { provided[k] = v; return () => {} } }
  await apply(ctx, { manifest, discoveryPath: path.join(dir, 'services.json'), logDir: path.join(dir, 'logs'), awaitBootMs: 20000 })
  const broker = provided.serviceBroker
  t.after(() => broker.stop('ppt-workbench'))

  const state = await broker.ready
  assert.equal(state.ok, true, `开机清单必须成功：${JSON.stringify(state.errors)}`)

  const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json())
  assert.equal(health.ok, true)
  assert.equal(health.version, workbench.expect.version, 'relay 自报版本必须与 expect 一致')

  /* 再 up 一次：同版本必须复用，不能再触发替换（否则就是替换死循环） */
  const again = await broker.start({
    id: 'ppt-workbench',
    cmd: [process.execPath, relay, '--port', String(port), '--dir', path.join(dir, 'host')],
    ports: { main: port },
    url: 'http://127.0.0.1:${PORT}',
    keepAlive: true,
    healthPath: '/healthz',
    expect: { version: workbench.expect.version },
  })
  assert.equal(again.services?.[0]?.pid, health.pid, '同版本实例必须被复用而不是替换')

  const log = path.join(dir, 'logs', 'service-ppt-workbench.log')
  assert.ok(fs.existsSync(log), '真实 relay 的日志必须落盘')
})
