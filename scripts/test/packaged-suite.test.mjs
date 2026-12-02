/**
 * 打包制品 + broker 的联调用例（不是打桩）。
 *
 * 钉三条不变量：
 *   1) 架构（afbea8a「工作台不再绑定固定端口」）：工作台是**宿主进程内的 cordis 行**
 *      （挂 ctx.webServer 前缀），没有端口、没有子进程。它**绝不能**出现在 broker 的
 *      services.json 里——否则 broker 会再拉一个子进程/绑端口，与宿主内行双开冲突。
 *   2) 2026-11-30：skills-service 退役后，没有任何套件需要 broker 独立进程，
 *      所以真实制品的 services.json 必须是空数组（留一条断言防止它悄悄复活）。
 *   3) broker 自身的「开机清单可启动 + 同版本复用不死循环」不依赖任何业务包：
 *      用临时目录里的夹具进程（fixture-server.mjs）验证，真实清单原样开机，
 *      再投递一次必须复用同一进程，而不是反复替换/重启。
 *
 * 制品不存在时 skip（干净的 CI 在 build 之前不跑它）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { installReaper } from './fixtures/reap.mjs'

installReaper()

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const SUITE = path.join(ROOT, 'artifacts/suites/ppt/package')
const BROKER_HOST = path.join(ROOT, 'layers/l1-drivers/capyclaw-service-broker/lib/host.mjs')

test('真实制品：工作台是宿主内 cordis 行；services.json 不含任何独立进程', async (t) => {
  const servicesFile = path.join(SUITE, 'services.json')
  if (!fs.existsSync(servicesFile)) {
    t.skip('未构建制品（artifacts/suites/ppt/package）')
    return
  }
  const { services } = JSON.parse(fs.readFileSync(servicesFile, 'utf8'))

  /* 不变量 1：工作台不得是 broker 子进程；它必须作为宿主内 cordis 行存在。 */
  assert.ok(!services.some((s) => s.id === 'ppt-workbench'),
    '工作台不得出现在 broker services.json（它是宿主内 cordis 行，进清单会双开/绑端口）')
  const patch = fs.readFileSync(path.join(SUITE, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /id:\s*ppt-workbench/, '工作台必须作为宿主内 cordis 行在 cordis.patch.yml 声明')

  /* 不变量 2：skills-service 退役后，制品不再声明任何独立进程。 */
  assert.deepEqual(services, [],
    'skills-service 退役后 services.json 必须为空；要加独立进程请同时更新 check-no-new-ports 与 l4 broker 用例')
})

test('broker：夹具清单可开机 + 同版本复用不死循环', async (t) => {
  if (!fs.existsSync(BROKER_HOST)) {
    t.skip('broker 源码不存在')
    return
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-fixture-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const fixture = path.join(dir, 'fixture-server.mjs')
  fs.writeFileSync(fixture, `import http from 'node:http'
const port = Number(process.argv[process.argv.indexOf('--port') + 1])
const server = http.createServer((req, res) => {
  if (req.url === '/healthz') {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ ok: true, service: 'fixture', pid: process.pid }))
    return
  }
  res.statusCode = 404
  res.end('not found')
})
server.listen(port, '127.0.0.1', () => console.log('fixture-ready ' + port + ' ' + process.pid))
`, 'utf8')

  const servicesFile = path.join(dir, 'services.json')
  const spec = {
    id: 'fixture',
    cmd: ['node', '${PACKAGE_DIR}/fixture-server.mjs', '--port', '${PORT}'],
    ports: { main: 'auto' },
    url: 'http://127.0.0.1:${PORT}',
    keepAlive: true,
    healthPath: '/healthz',
  }
  fs.writeFileSync(servicesFile, JSON.stringify({ services: [spec] }, null, 2), 'utf8')

  const { apply } = await import(pathToFileURL(BROKER_HOST).href)
  const provided = {}
  const ctx = { provide: (k, v) => { provided[k] = v; return () => {} } }
  await apply(ctx, { manifest: servicesFile, discoveryPath: path.join(dir, 'discovery.json'), logDir: path.join(dir, 'logs'), awaitBootMs: 20000 })
  const broker = provided.serviceBroker
  t.after(() => broker.stop('fixture'))

  const state = await broker.ready
  assert.equal(state.ok, true, `开机清单必须成功：${JSON.stringify(state.errors)}`)

  const row = (await broker.list()).find((s) => s.id === 'fixture')
  assert.ok(row?.url, '开机后注册表必须有 fixture 的实际地址')
  const health = await fetch(row.url.replace(/\/$/, '') + '/healthz').then((r) => r.json())
  assert.equal(health.ok, true, '夹具进程必须健康')
  assert.equal(health.service, 'fixture')

  /* 再投递一次同一条目：必须复用同一进程，不能再拉起/替换（否则就是死循环）。 */
  const again = await broker.start(spec)
  assert.equal(again.services?.[0]?.pid, health.pid, '同实例必须被复用而不是替换/重启')

  const log = path.join(dir, 'logs', 'service-fixture.log')
  assert.ok(fs.existsSync(log), '真实服务的日志必须落盘')
})