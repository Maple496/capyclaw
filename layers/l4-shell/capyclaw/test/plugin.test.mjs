import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, executeEnvironmentPlan } from '../index.js'

function harness({ bundles = [], installResult = { application: 'applied' } } = {}) {
  const tools = new Map()
  const calls = []
  const ctx = {
    profileContext: { dir: null },
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    pluginManager: {
      async listBundles() { return bundles },
      async installBundle(...args) { calls.push(['install', ...args]); return installResult },
      async setBundleEnabled(...args) { calls.push(['enable', ...args]); return { application: 'applied' } },
    },
  }
  const dispose = apply(ctx)
  return { tools, calls, dispose, ctx }
}

test('registers portable tools and defaults sync to read-only preview', async () => {
  const h = harness()
  const result = await h.tools.get('capyclaw_sync').execute({ platform: 'linux' })
  assert.equal(result.mode, 'preview')
  assert.equal(result.platform, 'linux')
  assert.equal(h.calls.length, 0)
  h.dispose()
  assert.equal(h.tools.size, 0)
})

test('explicit apply installs the planned package through the native manager', async () => {
  const h = harness()
  const plan = {
    manifest: { packages: [], bundles: [] },
    actions: [{ name: 'demo', spec: 'demo@1.2.3', action: 'install' }],
  }
  const results = await executeEnvironmentPlan(h.ctx, plan)
  assert.equal(results[0].ok, true)
  assert.equal(h.calls[0][0], 'install')
  assert.equal(h.calls[0][1], 'demo@1.2.3')
  // No `expected` guard: the manager rejects the install when any other direct dep is
  // touched by pnpm, which false-positives on dev profiles full of file:/link: deps.
  // saveExact pins the requested version; installBundle's after-read verifies the bundle.
  assert.equal(h.calls[0][2].expected, undefined)
  assert.equal(h.calls[0][2].saveExact, true)
})

test('does not re-enable bundles that are already enabled', async () => {
  const h = harness({ bundles: [{ name: 'already-on', enabled: true }] })
  const results = await executeEnvironmentPlan(h.ctx, {
    manifest: { bundles: ['already-on'] }, actions: [],
  })
  assert.deepEqual(results, [])
  assert.deepEqual(h.calls, [])
})

test('reports native installation failure rather than claiming success', async () => {
  const h = harness({ installResult: { application: 'failed', error: 'registry unavailable' } })
  const results = await executeEnvironmentPlan(h.ctx, {
    manifest: { bundles: [] },
    actions: [{ name: 'demo', spec: 'demo@1.2.3', action: 'install' }],
  })
  assert.equal(results[0].ok, false)
  assert.equal(results[0].error, 'registry unavailable')
})

function statefulHarness({ installEnables }) {
  const calls = []
  let bundles = []
  const ctx = {
    profileContext: { dir: null },
    tools: { register() { return () => {} } },
    pluginManager: {
      async listBundles() { return bundles },
      async installBundle(spec) {
        calls.push(['install', spec])
        if (installEnables) bundles = [{ name: 'demo', enabled: true }]
        return { application: 'applied' }
      },
      async setBundleEnabled(name, on) { calls.push(['enable', name, on]); return { application: 'applied' } },
    },
  }
  return { ctx, calls }
}

test('installs a package that is also a selected bundle and does not double-enable it', async () => {
  const { ctx, calls } = statefulHarness({ installEnables: true })
  const results = await executeEnvironmentPlan(ctx, {
    manifest: { bundles: ['demo'] },
    actions: [{ name: 'demo', spec: 'demo@1.2.3', action: 'install' }],
  })
  assert.equal(results.length, 1)
  assert.equal(results[0].action, 'install')
  assert.deepEqual(calls, [['install', 'demo@1.2.3']])
})

test('enables a selected bundle when installation did not already enable it', async () => {
  const { ctx, calls } = statefulHarness({ installEnables: false })
  const results = await executeEnvironmentPlan(ctx, {
    manifest: { bundles: ['demo'] },
    actions: [{ name: 'demo', spec: 'demo@1.2.3', action: 'install' }],
  })
  assert.deepEqual(calls, [['install', 'demo@1.2.3'], ['enable', 'demo', true]])
  assert.equal(results.some((r) => r.action === 'enable' && r.ok), true)
})

test('export keeps exact registry pins (including scoped names) and omits machine-local link/file dependencies', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-export-'))
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      dependencies: { 'reg-pkg': '^1.0.0', 'local-pkg': 'link:../local-pkg', 'file-pkg': 'file:../file-pkg', '@scope/scoped-pkg': '^2.0.0' },
    }))
    for (const [name, version] of [['reg-pkg', '1.2.3'], ['local-pkg', '9.9.9'], ['file-pkg', '8.8.8'], ['@scope/scoped-pkg', '2.3.4']]) {
      fs.mkdirSync(path.join(dir, 'node_modules', name), { recursive: true })
      fs.writeFileSync(path.join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }))
    }
    const tools = new Map()
    const ctx = {
      profileContext: { dir },
      tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
      pluginManager: { async listBundles() { return [{ name: 'reg-pkg', enabled: true }, { name: '@scope/scoped-pkg', enabled: true }] } },
    }
    const dispose = apply(ctx)
    const outputPath = path.join(dir, 'exported.json')
    const result = await tools.get('capyclaw_export_environment').execute({ outputPath })
    const exported = JSON.parse(fs.readFileSync(outputPath, 'utf8'))
    assert.equal(result.ok, true)
    assert.equal(result.omittedLocalLinks, 2)
    // Scoped registry specs contain a '/' in the scope but are NOT machine-local paths.
    assert.deepEqual(exported.packages.map((p) => p.spec), ['reg-pkg@1.2.3', '@scope/scoped-pkg@2.3.4'])
    assert.deepEqual(exported.bundles, ['reg-pkg', '@scope/scoped-pkg'])
    dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('local development link dependencies are never replaced by registry versions, even with allowUpgrade', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-local-protect-'))
  try {
    const linkSpec = 'link:../my-dev-checkout'
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { 'dev-pkg': linkSpec } }))
    fs.mkdirSync(path.join(dir, 'node_modules', 'dev-pkg'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'node_modules', 'dev-pkg', 'package.json'), JSON.stringify({ name: 'dev-pkg', version: '9.9.9' }))
    const manifestPath = path.join(dir, 'want-old.json')
    fs.writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1, name: 'older registry set',
      packages: [{ name: 'dev-pkg', spec: 'dev-pkg@1.0.0' }], bundles: [],
    }))
    const calls = []
    const tools = new Map()
    const ctx = {
      profileContext: { dir },
      tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
      pluginManager: {
        async listBundles() { return [] },
        async installBundle(...args) { calls.push(['install', ...args]); return { application: 'applied' } },
        async setBundleEnabled(...args) { calls.push(['enable', ...args]); return { application: 'applied' } },
      },
    }
    const dispose = apply(ctx)
    const preview = await tools.get('capyclaw_sync').execute({ manifestPath })
    assert.equal(preview.mode, 'preview')
    assert.equal(preview.actions[0].action, 'keep')
    assert.equal(preview.actions[0].local, true)
    assert.equal(preview.actions[0].current, linkSpec)
    assert.deepEqual(preview.localPackages, [{ name: 'dev-pkg', spec: linkSpec }])
    const applied = await tools.get('capyclaw_sync').execute({ manifestPath, apply: true, allowUpgrade: true })
    assert.equal(applied.mode, 'applied')
    assert.equal(applied.ok, true)
    assert.deepEqual(calls, [])
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).dependencies['dev-pkg'], linkSpec)
    dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- desktop webServer discovery (cross-branch, late start) ----------
function webServerMock() {
  const routes = []
  return {
    routes,
    register(route) { routes.push(route); return () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1) } },
  }
}
function baseCtx() {
  const tools = new Map()
  return {
    tools,
    ctx: {
      profileContext: { dir: null },
      tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
      pluginManager: { async listBundles() { return [] } },
      root: { store: {} },
    },
  }
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms))

test('registers wizard routes when webServer is already in the root store (present at apply)', () => {
  const { ctx, tools } = baseCtx()
  const ws = webServerMock()
  ctx.root.store[Symbol('iso')] = { name: 'webServer', value: ws }
  const dispose = apply(ctx)
  assert.equal(ws.routes.length, 1)
  assert.equal(ws.routes[0].path, '/capyclaw/environment/api') // no trailing slash: real prefix match is p or p/<anything>
  assert.equal(ws.routes[0].kind, 'prefix')
  dispose()
  assert.equal(ws.routes.length, 0)
  assert.equal(tools.size, 0)
})

test('registers wizard routes when a cross-branch webServer starts AFTER apply (late desktop host)', async () => {
  const { ctx } = baseCtx()
  // No webServer at apply time and no ctx.get / ctx.inject: only the root-store re-scan can find it.
  const dispose = apply(ctx)
  const ws = webServerMock()
  assert.equal(ws.routes.length, 0)
  // The desktop host provides webServer in another isolation branch a moment later.
  ctx.root.store[Symbol('iso')] = { name: 'webServer', value: ws }
  await delay(700) // retry interval is 500ms
  assert.equal(ws.routes.length, 1)
  assert.equal(ws.routes[0].path, '/capyclaw/environment/api') // no trailing slash: real prefix match is p or p/<anything>
  dispose()
  assert.equal(ws.routes.length, 0)
})

test('capyclaw_status exposes wizard diagnostics; registration failure is reported, tools keep working', async () => {
  const { ctx, tools } = baseCtx()
  ctx.root.store[Symbol('iso')] = {
    name: 'webServer',
    value: { register() { throw new Error('route conflict') }, getOrigin() { return 'http://127.0.0.1:9999' } },
  }
  const dispose = apply(ctx)
  const status = await tools.get('capyclaw_status').execute({})
  assert.equal(status.wizard.webServerFound, true)
  assert.equal(status.wizard.routesRegistered, false)
  assert.equal(status.wizard.registerError, 'route conflict')
  assert.equal(status.wizard.origin, 'http://127.0.0.1:9999')
  assert.equal(status.wizard.apiPrefix, '/capyclaw/environment/api/')
  // Tools still work even though HTTP registration failed.
  const preview = await tools.get('capyclaw_sync').execute({ platform: 'linux' })
  assert.equal(preview.mode, 'preview')
  dispose()
})

test('capyclaw_status reports routesRegistered true when webServer accepted the route', async () => {
  const { ctx, tools } = baseCtx()
  const ws = webServerMock()
  ctx.root.store[Symbol('iso')] = { name: 'webServer', value: ws }
  const dispose = apply(ctx)
  const status = await tools.get('capyclaw_status').execute({})
  assert.equal(status.wizard.routesRegistered, true)
  assert.equal(status.wizard.webServerFound, true)
  assert.equal(status.wizard.registerError, null)
  dispose()
})

test('registers wizard routes on EVERY webServer instance (GUI may be served by any of them)', async () => {
  const { ctx, tools } = baseCtx()
  const a = webServerMock()
  const b = webServerMock()
  ctx.root.store[Symbol('isoA')] = { name: 'webServer', value: a }
  ctx.root.store[Symbol('isoB')] = { name: 'webServer', value: b }
  const dispose = apply(ctx)
  assert.equal(a.routes.length, 1)
  assert.equal(b.routes.length, 1)
  const status = await tools.get('capyclaw_status').execute({})
  assert.equal(status.wizard.servers, 2)
  assert.equal(status.wizard.routesRegistered, true)
  dispose()
  assert.equal(a.routes.length, 0)
  assert.equal(b.routes.length, 0)
})

test('a dead first webServer does not block registration on the live GUI server', async () => {
  const { ctx, tools } = baseCtx()
  // First instance accepts the route but is not the live GUI server; second is the GUI one.
  const dead = webServerMock()
  const gui = webServerMock()
  ctx.root.store[Symbol('dead')] = { name: 'webServer', value: dead }
  ctx.root.store[Symbol('gui')] = { name: 'webServer', value: gui }
  const dispose = apply(ctx)
  assert.equal(gui.routes.length, 1) // the GUI server got the route too
  assert.equal(gui.routes[0].path, '/capyclaw/environment/api') // no trailing slash
  const status = await tools.get('capyclaw_status').execute({})
  assert.equal(status.wizard.routesRegistered, true)
  dispose()
})

test('same server surfaced as two wrappers (same origin) registers once without a duplicate error', async () => {
  const { ctx, tools } = baseCtx()
  const shared = webServerMock()
  const wrapperA = { register: (r) => shared.register(r), getOrigin: () => 'http://127.0.0.1:7777' }
  const wrapperB = { register: (r) => shared.register(r), getOrigin: () => 'http://127.0.0.1:7777' }
  ctx.root.store[Symbol('a')] = { name: 'webServer', value: wrapperA }
  ctx.root.store[Symbol('b')] = { name: 'webServer', value: wrapperB }
  const dispose = apply(ctx)
  assert.equal(shared.routes.length, 1) // one router, registered once despite two wrappers
  const status = await tools.get('capyclaw_status').execute({})
  assert.equal(status.wizard.routesRegistered, true)
  assert.equal(status.wizard.registerError, null)
  assert.deepEqual(status.wizard.origins, ['http://127.0.0.1:7777'])
  dispose()
  assert.equal(shared.routes.length, 0)
})

test('a duplicate prefix held by another fiber is NOT latched as success; the timer re-registers once it frees', async () => {
  const { ctx, tools } = baseCtx()
  // Self-update scenario: the PREVIOUS fiber still holds the prefix (register throws
  // duplicate) until its async close releases it. The new fiber must not claim success while
  // it has no live route, and must not latch the key — otherwise the re-check timer would skip
  // it forever and the wizard would stay dead until a host restart (the reported symptom).
  let held = true
  const routes = []
  ctx.root.store[Symbol('s')] = {
    name: 'webServer',
    value: {
      routes,
      register(route) {
        if (held) throw new Error('webserver: duplicate prefix route "/capyclaw/environment/api/"')
        routes.push(route)
        return () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1) }
      },
      getOrigin() { return 'http://127.0.0.1:8888' },
    },
  }
  const dispose = apply(ctx)
  let status = await tools.get('capyclaw_status').execute({})
  assert.equal(status.wizard.routesRegistered, false, 'no live route yet — must not claim success')
  assert.match(status.wizard.registerError, /duplicate/i)
  assert.ok(status.wizard.duplicateWait >= 1, 'recorded that it is waiting for the prefix to free')
  // The old fiber's disposer releases the prefix; the 500ms re-check timer must now register
  // OUR resource (not skip the key).
  held = false
  await delay(700) // retry interval is 500ms
  status = await tools.get('capyclaw_status').execute({})
  assert.equal(status.wizard.routesRegistered, true, 'timer re-registered once the prefix freed')
  assert.equal(routes.length, 1)
  assert.equal(status.wizard.registerError, null)
  dispose()
  assert.equal(routes.length, 0)
})
