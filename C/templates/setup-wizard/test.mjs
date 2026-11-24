import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createJobEngine } from './jobs.mjs'
import { createWizardRoutes } from './routes.mjs'

const plan = { actions: [{ name: 'demo-pkg', action: 'install', spec: 'demo-pkg@1.0.0' }, { name: 'local-dev', action: 'keep', local: true }], manifest: { bundles: [] } }

function makeEngine() {
  return createJobEngine({
    runScan: async () => plan,
    runApply: async (p, { onProgress }) => {
      const results = []
      for (const a of p.actions.filter((x) => x.action !== 'keep')) {
        onProgress({ name: a.name, action: a.action, state: 'running', phase: 'installing' })
        onProgress({ name: a.name, action: a.action, state: 'done', application: 'applied' })
        results.push({ name: a.name, ok: true, application: 'applied' })
      }
      return results
    },
  })
}

async function withServer(handler, fn) {
  const server = http.createServer((req, res) => handler(req, res))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}/myplugin/setup/api/`
  try { return await fn(base) } finally { server.close() }
}
const json = (r) => r.json()

test('template: consent binding — apply without a completed scan is rejected', async () => {
  const engine = makeEngine()
  let consented = false
  const handler = createWizardRoutes({ prefix: '/myplugin/setup/api/', engine, state: () => ({ platform: 'windows', onboarded: false }), onConsent: () => { consented = true } })
  await withServer(handler, async (base) => {
    const bad = await fetch(base + 'apply', { method: 'POST', body: JSON.stringify({ scanId: 'nope' }) }).then(json)
    assert.equal(bad.ok, false)
    assert.match(bad.error, /completed scan/)
    assert.equal(consented, false)
  })
})

test('template: full scan -> consent -> progress flow over real HTTP', async () => {
  const engine = makeEngine()
  let consented = false; let dismissed = false
  const handler = createWizardRoutes({ prefix: '/myplugin/setup/api/', engine, state: () => ({ platform: 'windows', onboarded: false }), onConsent: () => { consented = true }, onDismiss: () => { dismissed = true } })
  await withServer(handler, async (base) => {
    const state = await fetch(base + 'state').then(json)
    assert.equal(state.ok, true); assert.equal(state.platform, 'windows'); assert.equal(state.onboarded, false)
    const { job: scan } = await fetch(base + 'scan', { method: 'POST', body: '{}' }).then(json)
    let s = scan
    for (let i = 0; i < 50 && s.status === 'running'; i++) { await new Promise((r) => setTimeout(r, 20)); s = (await fetch(base + 'jobs/' + scan.id).then(json)).job }
    assert.equal(s.status, 'done'); assert.ok(s.plan)
    const { job: apply } = await fetch(base + 'apply', { method: 'POST', body: JSON.stringify({ scanId: scan.id, exclude: [] }) }).then(json)
    assert.equal(consented, true)
    let a = apply
    for (let i = 0; i < 50 && a.status === 'running'; i++) { await new Promise((r) => setTimeout(r, 20)); a = (await fetch(base + 'jobs/' + apply.id).then(json)).job }
    assert.equal(a.status, 'done'); assert.equal(a.ok, true); assert.equal(a.percent, 100)
    assert.equal(a.items['demo-pkg'].state, 'done')
    assert.equal(a.items['local-dev'], undefined) // keep items never enter progress
    await fetch(base + 'dismiss', { method: 'POST', body: '{}' })
    assert.equal(dismissed, true)
  })
})

test('template: exclude filters an item out of the apply', async () => {
  const engine = makeEngine()
  const scan = engine.startScan()
  await new Promise((r) => setTimeout(r, 30))
  const apply = engine.startApply({ scanId: scan.id, exclude: ['demo-pkg'] })
  await new Promise((r) => setTimeout(r, 30))
  const done = engine.get(apply.id)
  assert.equal(done.status, 'done')
  assert.deepEqual(done.results, [])
})

test('template: single-flight apply guard', async () => {
  let release
  const engine = createJobEngine({ runScan: async () => plan, runApply: () => new Promise((r) => { release = r }) })
  const scan = engine.startScan()
  await new Promise((r) => setTimeout(r, 20))
  engine.startApply({ scanId: scan.id })
  assert.throws(() => engine.startApply({ scanId: scan.id }), /already running/)
  release([{ ok: true }])
})
