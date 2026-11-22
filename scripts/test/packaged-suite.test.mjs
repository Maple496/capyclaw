/**
 * 打包制品 + broker 的联调用例（不是打桩）。
 *
 * 钉两条不变量：
 *   1) 架构（afbea8a「工作台不再绑定固定端口」）：工作台是**宿主进程内的 cordis 行**
 *      （挂 ctx.webServer 前缀），没有端口、没有子进程。它**绝不能**出现在 broker 的
 *      services.json 里——否则 broker 会再拉一个子进程/绑端口，与宿主内行双开冲突。
 *      生成器（renderSuiteServices）只把真正的独立进程（skills-service）写进清单。
 *   2) 开机清单可启动 + 同版本复用不死循环：用生成器写出的**真实清单原样**开机
 *      （${PACKAGE_DIR} 展开到制品目录），服务必须就绪；再投递一次必须复用同一进程，
 *      而不是反复替换/重启。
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
const SUITE = path.join(ROOT, 'A/artifacts/suites/ppt/package')
const BROKER_HOST = path.join(ROOT, 'C/packages/capyclaw-service-broker/lib/host.mjs')

test('真实制品：工作台是宿主内 cordis 行（不进 broker 清单）；真实清单可开机且复用不死循环', async (t) => {
  const servicesFile = path.join(SUITE, 'services.json')
  if (!fs.existsSync(servicesFile)) {
    t.skip('未构建制品（A/artifacts/suites/ppt/package）')
    return
  }
  const { services } = JSON.parse(fs.readFileSync(servicesFile, 'utf8'))

  /* 不变量 1：工作台不得是 broker 子进程；它必须作为宿主内 cordis 行存在。 */
  assert.ok(!services.some((s) => s.id === 'ppt-workbench'),
    '工作台不得出现在 broker services.json（它是宿主内 cordis 行，进清单会双开/绑端口）')
  const patch = fs.readFileSync(path.join(SUITE, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /id:\s*ppt-workbench/, '工作台必须作为宿主内 cordis 行在 cordis.patch.yml 声明')

  /* 清单里真正的独立进程（skills-service）必须被声明且 keepAlive。 */
  const skills = services.find((s) => s.id === 'dsh-skills')
  assert.ok(skills, '制品必须声明 dsh-skills 独立进程')
  assert.equal(skills.keepAlive, true, 'dsh-skills 必须 keepAlive')
  assert.ok(fs.existsSync(path.join(SUITE, 'node_modules/@capyclaw/skills-service/server.mjs')),
    '制品必须捆绑 skills-service 入口（${PACKAGE_DIR} 可解析）')

  /* 不变量 2：用生成器的真实清单原样开机（PACKAGE_DIR 展开到制品目录，端口 auto 由 broker 分配）。 */
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-suite-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const { apply } = await import(pathToFileURL(BROKER_HOST).href)
  const provided = {}
  const ctx = { provide: (k, v) => { provided[k] = v; return () => {} } }
  await apply(ctx, { manifest: servicesFile, discoveryPath: path.join(dir, 'services.json'), logDir: path.join(dir, 'logs'), awaitBootMs: 20000 })
  const broker = provided.serviceBroker
  t.after(() => broker.stop('dsh-skills'))

  const state = await broker.ready
  assert.equal(state.ok, true, `开机清单必须成功：${JSON.stringify(state.errors)}`)

  const row = (await broker.list()).find((s) => s.id === 'dsh-skills')
  assert.ok(row?.url, '开机后注册表必须有 dsh-skills 的实际地址')
  const health = await fetch(row.url.replace(/\/$/, '') + '/healthz').then((r) => r.json())
  assert.equal(health.ok, true, '真实 skills-service 必须健康')

  /* 再投递一次同一清单条目：必须复用同一进程，不能再拉起/替换（否则就是死循环）。 */
  const again = await broker.start(skills)
  assert.equal(again.services?.[0]?.pid, health.pid, '同实例必须被复用而不是替换/重启')

  const log = path.join(dir, 'logs', 'service-dsh-skills.log')
  assert.ok(fs.existsSync(log), '真实服务的日志必须落盘')
})