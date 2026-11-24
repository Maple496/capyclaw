import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, executeEnvironmentPlan } from '../index.js'

// CapyClaw is the user's ONLY dependency-management tool. These tests prove it ALWAYS
// activates and degrades gracefully under faults (missing services, throwing registries,
// corrupt state, repeated restarts) instead of failing to load or crashing the host.

function toolsOnlyCtx() {
  const tools = new Map()
  return {
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    _tools: tools,
  }
}

test('activates with ONLY tools present (no pluginManager, no profileContext) and registers every tool', () => {
  const ctx = toolsOnlyCtx()
  let dispose
  assert.doesNotThrow(() => { dispose = apply(ctx) })
  for (const name of ['capyclaw_setup', 'capyclaw_manifest', 'capyclaw_status', 'capyclaw_export_environment', 'capyclaw_sync', 'capyclaw_health']) {
    assert.ok(ctx._tools.has(name), `tool ${name} must register even without pluginManager`)
  }
  dispose()
  assert.equal(ctx._tools.size, 0)
})

test('status/preview still work when pluginManager is absent (read-only degradation)', async () => {
  const ctx = toolsOnlyCtx()
  const dispose = apply(ctx)
  // capyclaw_status detects the real host OS (no override); it must still answer without a manager.
  const status = await ctx._tools.get('capyclaw_status').execute({})
  assert.ok(['windows', 'macos', 'linux'].includes(status.platform))
  assert.ok(Array.isArray(status.actions))
  // The planning tools accept a platform override and must degrade to a read-only preview.
  const preview = await ctx._tools.get('capyclaw_sync').execute({ platform: 'linux' })
  assert.equal(preview.mode, 'preview')
  assert.equal(preview.platform, 'linux')
  dispose()
})

test('a throwing tool registration does not abort activation of the remaining tools', () => {
  const tools = new Map()
  const ctx = {
    tools: {
      register(tool) {
        if (tool.name === 'capyclaw_manifest') throw new Error('duplicate tool left by a faulted prior instance')
        tools.set(tool.name, tool); return () => tools.delete(tool.name)
      },
    },
  }
  let dispose
  assert.doesNotThrow(() => { dispose = apply(ctx) })
  assert.ok(tools.has('capyclaw_status'))
  assert.ok(tools.has('capyclaw_sync'))
  assert.equal(tools.has('capyclaw_manifest'), false)
  dispose()
})

test('executeEnvironmentPlan reports a clean manager-unavailable failure instead of throwing', async () => {
  const ctx = toolsOnlyCtx()
  const plan = { manifest: { bundles: [] }, actions: [{ name: 'demo', spec: 'demo@1.0.0', action: 'install' }] }
  const results = await executeEnvironmentPlan(ctx, plan)
  assert.equal(results.length, 1)
  assert.equal(results[0].ok, false)
  assert.equal(results[0].error.code, 'manager-unavailable')
})

test('apply/dispose survives 200 restart cycles without leaking tools or throwing', () => {
  for (let i = 0; i < 200; i++) {
    const ctx = toolsOnlyCtx()
    const dispose = apply(ctx)
    assert.ok(ctx._tools.size >= 4)
    dispose()
    assert.equal(ctx._tools.size, 0)
  }
})

test('a ctx whose service property access throws (Cordis undeclared-service guard) never crashes apply', () => {
  const tools = new Map()
  const ctx = {
    tools: { register(t) { tools.set(t.name, t); return () => tools.delete(t.name) } },
    get pluginManager() { throw new Error('cannot get property "pluginManager" without inject') },
    get profileContext() { throw new Error('cannot get property "profileContext" without inject') },
    get webServer() { throw new Error('cannot get property "webServer" without inject') },
  }
  let dispose
  assert.doesNotThrow(() => { dispose = apply(ctx) })
  assert.ok(tools.has('capyclaw_status'))
  dispose()
})

test('findService resolves a cross-branch service from the root store (pluginManager not injected)', async () => {
  const tools = new Map()
  const calls = []
  const manager = { async listBundles() { return [] }, async installBundle(...a) { calls.push(a); return { application: 'applied' } } }
  const ctx = {
    tools: { register(t) { tools.set(t.name, t); return () => tools.delete(t.name) } },
    root: { store: { someKey: { name: 'pluginManager', value: manager } } },
  }
  const dispose = apply(ctx)
  const plan = { manifest: { bundles: [] }, actions: [{ name: 'demo', spec: 'demo@1.0.0', action: 'install' }] }
  const results = await executeEnvironmentPlan(ctx, plan)
  assert.equal(results[0].ok, true)
  assert.equal(calls.length, 1)
  dispose()
})

test('corrupt onboarding marker is tolerated and the wizard still reports state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capyclaw-robust-'))
  fs.writeFileSync(path.join(dir, '.capyclaw-environment.json'), '{this is not valid json', 'utf8')
  const tools = new Map()
  const ctx = {
    profileContext: { dir },
    tools: { register(t) { tools.set(t.name, t); return () => tools.delete(t.name) } },
  }
  const dispose = apply(ctx)
  const setup = await tools.get('capyclaw_setup').execute({ platform: 'windows' })
  assert.equal(setup.wizard.onboarded, false)
  dispose()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('sync apply with no manager returns a clean non-crashing result', async () => {
  const ctx = toolsOnlyCtx()
  const dispose = apply(ctx)
  const result = await ctx._tools.get('capyclaw_sync').execute({ apply: true, platform: 'windows' })
  // Either blocked (plan not ready) or applied-with-failure; never a thrown crash.
  assert.ok(result && typeof result === 'object')
  assert.notEqual(result.mode, undefined)
  dispose()
})