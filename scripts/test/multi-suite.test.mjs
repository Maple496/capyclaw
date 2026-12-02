/**
 * 多套件共存（用户的核心要求：装一个能跑，装多个互不影响）。
 *
 * 背景缺陷：cordis loader 用 `tree.store[id] ??= new Entry()` 建节点，**同 id 的
 * insert 会被折叠成一个实例**。历史上三个套件都 insert `service-broker`，如果各自带
 * 自己的 manifest，同时装多个时只有一个 broker 存活、只拉起其中一个套件的服务，
 * 其余套件的端口永远没人监听（工具"消失"）。现在 `service-broker` 行只由
 * `@capyclaw/core` 声明，套件只在 services.json 里列出自己的独立进程服务。
 *
 * 现在的契约：broker 不看自己属于哪个套件，而是合并当前 profile 下所有
 * `node_modules/@capyclaw/*-suite/services.json`。
 *
 *   M1 两个套件 → 一份合并清单，两个服务都能起；
 *   M2 同 id 且定义相同 → 去重（多套件重复申明同一公共服务不应报错）；
 *   M3 同 id 但定义不同 → 明确报冲突，不静默覆盖；
 *   M4 单套件布局（zip 内没有 *-suite 目录）→ 仍能退回套件根 discovery。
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
const MANIFEST = path.join(ROOT, 'layers/l1-drivers/capyclaw-service-broker/lib/manifest.mjs')
const HOST = path.join(ROOT, 'layers/l1-drivers/capyclaw-service-broker/lib/host.mjs')
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'flaky-workbench.mjs')

const { loadManifest, discoverSuites } = await import(pathToFileURL(MANIFEST).href)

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

/** 造一个"profile"：node_modules/@capyclaw/<suite>/services.json。 */
function stageProfile(t, suites) {
  const root = tmp(t, 'profile')
  for (const [name, services] of Object.entries(suites)) {
    const dir = path.join(root, 'node_modules', '@capyclaw', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `@capyclaw/${name}`, version: '1.0.0' }))
    fs.writeFileSync(path.join(dir, 'dsh-suite.json'), JSON.stringify({ name: `capyclaw-${name}` }))
    fs.writeFileSync(path.join(dir, 'services.json'), JSON.stringify({ services }, null, 2))
  }
  return root
}

function serviceSpec(id, port, { version = '1.0.0' } = {}) {
  return {
    id,
    cmd: [process.execPath, FIXTURE, '--port', String(port), '--version', version, '--id', id],
    ports: { main: port },
    url: 'http://127.0.0.1:${PORT}',
    healthPath: '/healthz',
    keepAlive: true,
  }
}

function withDiscoveryRoot(root, fn) {
  const prev = process.env.DSH_SUITE_DISCOVERY_ROOT
  process.env.DSH_SUITE_DISCOVERY_ROOT = root
  try { return fn() } finally {
    if (prev === undefined) delete process.env.DSH_SUITE_DISCOVERY_ROOT
    else process.env.DSH_SUITE_DISCOVERY_ROOT = prev
  }
}

test('M1 两个已安装套件 → 合并成一份清单', async (t) => {
  const a = await freePort()
  const b = await freePort()
  const root = stageProfile(t, {
    'alpha-suite': [serviceSpec('alpha-workbench', a)],
    'beta-suite': [serviceSpec('beta-workbench', b)],
  })

  const discovered = withDiscoveryRoot(root, () => discoverSuites())
  assert.equal(discovered.suites.length, 2, '必须发现两个套件')

  const services = withDiscoveryRoot(root, () => loadManifest())
  assert.deepEqual(services.map((s) => s.id).sort(), ['alpha-workbench', 'beta-workbench'])
  for (const s of services) assert.equal(s.cmd[0], process.execPath)
})

test('M2 同 id 同定义 → 去重，不报错', async (t) => {
  const a = await freePort()
  const shared = serviceSpec('shared-workbench', a)
  const root = stageProfile(t, {
    'alpha-suite': [shared],
    'beta-suite': [shared],
  })
  const services = withDiscoveryRoot(root, () => loadManifest())
  assert.equal(services.length, 1, '完全相同的声明应去重')
})

test('M3 同 id 不同定义 → 明确报冲突（不静默覆盖）', async (t) => {
  const a = await freePort()
  const b = await freePort()
  const root = stageProfile(t, {
    'alpha-suite': [serviceSpec('same-workbench', a)],
    'beta-suite': [serviceSpec('same-workbench', b)],
  })
  assert.throws(
    () => withDiscoveryRoot(root, () => loadManifest()),
    /服务 id 冲突/,
  )
})

test('M4 真实启动：一个 broker 同时拉起两个套件的服务，互不干扰', async (t) => {
  const a = await freePort()
  const b = await freePort()
  const root = stageProfile(t, {
    'alpha-suite': [serviceSpec('alpha-workbench', a, { version: '1.1.0' })],
    'beta-suite': [serviceSpec('beta-workbench', b, { version: '2.2.0' })],
  })

  const { apply } = await import(pathToFileURL(HOST).href)
  const provided = {}
  const ctx = { provide: (k, v) => { provided[k] = v; return () => {} } }

  process.env.DSH_SUITE_DISCOVERY_ROOT = root
  try {
    await apply(ctx, {
      discover: 'suites',
      discoveryPath: path.join(root, 'services.json'),
      logDir: path.join(root, 'logs'),
      awaitBootMs: 20000,
    })
  } finally {
    delete process.env.DSH_SUITE_DISCOVERY_ROOT
  }

  const broker = provided.serviceBroker
  t.after(async () => { try { await broker.engine.shutdown({ stopAll: true }) } catch { /* 忽略 */ } })

  const state = await broker.ready
  assert.equal(state.ok, true, `开机清单必须全部成功：${JSON.stringify(state.errors)}`)
  assert.equal(state.services.length, 2)

  const ha = await fetch(`http://127.0.0.1:${a}/healthz`).then((r) => r.json())
  const hb = await fetch(`http://127.0.0.1:${b}/healthz`).then((r) => r.json())
  assert.equal(ha.version, '1.1.0')
  assert.equal(hb.version, '2.2.0')
  assert.notEqual(ha.pid, hb.pid, '两个服务的进程必须互相独立')
})

test('M5 link 安装态：从套件内嵌 broker 反查所属 profile，发现同 profile 的全部套件', async (t) => {
  const home = tmp(t, 'fakehome')
  const profile = path.join(home, 'profiles', 'demo')
  const BROKER_SRC = path.join(ROOT, 'layers/l1-drivers/capyclaw-service-broker')
  const a = await freePort()
  const b = await freePort()

  /* alpha-suite 内嵌一份 broker（pnpm link 安装后的真实形态） */
  const alpha = path.join(profile, 'node_modules', '@capyclaw', 'alpha-suite')
  const embedded = path.join(alpha, 'node_modules', '@capyclaw', 'service-broker')
  fs.mkdirSync(path.dirname(embedded), { recursive: true })
  fs.cpSync(BROKER_SRC, embedded, { recursive: true, filter: (src) => !src.includes(`${path.sep}node_modules${path.sep}`) })
  fs.writeFileSync(path.join(alpha, 'dsh-suite.json'), JSON.stringify({ name: 'capyclaw-alpha-suite' }))
  fs.writeFileSync(path.join(alpha, 'services.json'), JSON.stringify({ services: [serviceSpec('alpha-workbench', a)] }))

  /* beta-suite 只是同 profile 里的另一个套件 */
  const beta = path.join(profile, 'node_modules', '@capyclaw', 'beta-suite')
  fs.mkdirSync(beta, { recursive: true })
  fs.writeFileSync(path.join(beta, 'dsh-suite.json'), JSON.stringify({ name: 'capyclaw-beta-suite' }))
  fs.writeFileSync(path.join(beta, 'services.json'), JSON.stringify({ services: [serviceSpec('beta-workbench', b)] }))

  const prevHome = process.env.DSH_HOME
  const prevRoot = process.env.DSH_SUITE_DISCOVERY_ROOT
  delete process.env.DSH_SUITE_DISCOVERY_ROOT
  process.env.DSH_HOME = home
  try {
    const mod = await import(pathToFileURL(path.join(embedded, 'lib', 'manifest.mjs')).href)
    const discovered = mod.discoverSuites()
    assert.equal(discovered.matched, true, '必须能反查到所属 profile')
    assert.equal(path.resolve(discovered.root), path.resolve(profile))
    assert.deepEqual(discovered.suites.map((s) => s.name).sort(), ['alpha-suite', 'beta-suite'])

    const services = mod.loadManifest()
    assert.deepEqual(services.map((s) => s.id).sort(), ['alpha-workbench', 'beta-workbench'])
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome
    if (prevRoot !== undefined) process.env.DSH_SUITE_DISCOVERY_ROOT = prevRoot
  }
})