/** host.mjs 宿主适配器：把 host.pluginManager（foundation workbench 适配器注入的 Cordis 服务）作为独立参数
 *  传给 createStoreWorkbench；setup() 端到端验证 /api/status hotApply 与安装/卸载优先热应用、缺席回退 CLI。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createToolHost } from '@capyclaw/tool-host/src'
import { createServiceHost } from '@capyclaw/service-host/src'
import { setup } from '../lib/host.mjs'
import { makeProfile, makeDshCli, makePluginManager, makeFetch, urlApp, quiet } from './helpers.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const hostSrc = readFileSync(path.join(HERE, '..', 'lib', 'host.mjs'), 'utf8')

test('host.mjs：把 host.pluginManager || null 作为独立参数传给 createStoreWorkbench（不放进 config）', () => {
  assert.match(hostSrc, /pluginManager:\s*host\?\.pluginManager\s*\|\|\s*null/)
  const call = hostSrc.slice(hostSrc.indexOf('createStoreWorkbench({'), hostSrc.indexOf('config: {'))
  assert.match(call, /pluginManager: host\?\.pluginManager \|\| null/)
})

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

async function statusOf(base) {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(base + '/api/status')
      if (res.ok) return await res.json()
    } catch { /* 还没 listen 完成 */ }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`workbench 未在 ${base} 就绪`)
}

/** 走真实 host.mjs setup（会调 setupSuiteWorkbenchHost + app.listen）：固定一个空闲端口便于探测。 */
async function startHost(t, { profile, pluginManager = null, spawn = null }) {
  const port = await freePort()
  const hostDir = mkdtempSync(path.join(tmpdir(), 'app-store-host-test-'))
  const catalogPath = path.join(hostDir, 'catalog.json')
  writeFileSync(catalogPath, JSON.stringify({ source: { id: 'test' }, apps: [urlApp('fake')] }))
  const host = {
    toolHost: createToolHost({}), serviceHost: createServiceHost({}),
    profileContext: { dir: profile.profileDir },
    ...(pluginManager ? { pluginManager } : {}),
  }
  const handle = await setup({
    host,
    os: { exec: { spawn } },
    log: quiet,
    config: {
      mountPath: '/capyclaw/store', port,
      statePath: path.join(hostDir, 's.json'), catalogUrl: false, catalogPath, repoRoot: hostDir, fetchImpl: makeFetch(),
    },
  })
  t.after(() => { try { handle.dispose() } catch { /* 已释放 */ } })
  const base = `http://127.0.0.1:${port}`
  return {
    base, status: await statusOf(base),
    post: async (pth, payload) => {
      const res = await fetch(base + pth, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
      return await res.json()
    },
  }
}

test('host.setup 注入 pluginManager：/api/status hotApply:true 且安装/卸载走热应用（不调用 os.exec.spawn）', async (t) => {
  const p = makeProfile()
  const manager = makePluginManager(p)
  let spawnCalls = 0
  const h = await startHost(t, { profile: p, pluginManager: manager, spawn: () => { spawnCalls++; throw new Error('不应调用 CLI') } })
  t.after(() => p.clean())
  assert.equal(h.status.hotApply, true)
  assert.deepEqual(h.status.capabilities, ['installNormalize', 'diagnostics', 'ops', 'catalogSchema', 'permissions', 'hotApply'])
  const installed = await h.post('/api/install', { id: 'fake' })
  assert.equal(installed.ok, true)
  assert.equal(installed.needsRestart, false); assert.equal(installed.hotEffectConfirmed, true); assert.equal(installed.restartReason, null)
  assert.equal(installed.record.application, 'applied')
  assert.equal(installed.record.command, 'plugin-manager install https://capyclaw.com/packages/capyclaw/capyclaw-fake-1.0.0.tgz')
  assert.equal(manager.calls.installBundle.length, 1)
  assert.deepEqual(manager.calls.installBundle[0].options, { enabled: true, expected: { name: '@capyclaw/fake', version: '1.0.0' } })
  assert.equal(spawnCalls, 0)
  const removed = await h.post('/api/uninstall', { id: 'fake', purgeData: false })
  assert.equal(removed.ok, true)
  assert.equal(removed.needsRestart, false); assert.equal(removed.hotEffectConfirmed, true); assert.equal(removed.restartReason, null)
  assert.equal(removed.application, 'applied'); assert.equal(removed.command, 'plugin-manager remove @capyclaw/fake')
  assert.deepEqual(manager.calls.removeBundle, ['@capyclaw/fake'])
  assert.equal(spawnCalls, 0)
})

test('host.setup 无 pluginManager：/api/status hotApply:false、capabilities 不追加 hotApply；安装回退 CLI（经 os.exec.spawn）', async (t) => {
  const p = makeProfile()
  const cli = makeDshCli(p)
  const h = await startHost(t, { profile: p, spawn: cli.spawn })
  t.after(() => p.clean())
  assert.equal(h.status.hotApply, false)
  assert.deepEqual(h.status.capabilities, ['installNormalize', 'diagnostics', 'ops', 'catalogSchema', 'permissions'])
  const installed = await h.post('/api/install', { id: 'fake' })
  assert.equal(installed.ok, true)
  assert.equal(installed.needsRestart, true); assert.equal(installed.hotEffectConfirmed, false); assert.equal(installed.restartReason, 'no-plugin-manager')
  assert.equal(installed.record.command, 'dsh plugin --profile test add https://capyclaw.com/packages/capyclaw/capyclaw-fake-1.0.0.tgz')
  assert.equal(cli.calls.length, 1)
  const line = cli.calls[0].args.map(String).join(' ')
  assert.match(line, /plugin --profile test add https:\/\/capyclaw\.com\/packages\/capyclaw\/capyclaw-fake-1\.0\.0\.tgz/)
  if (process.platform === 'win32') assert.match(cli.calls[0].cmd, /cmd(\.exe)?$/i, 'Windows 下 .cmd 经 cmd.exe 包装')
  else assert.equal(cli.calls[0].cmd, 'dsh')
})
