import test from 'node:test'
import assert from 'node:assert/strict'
import { createLoader, definePlugin, lifecycleHook, runtimeDriver } from '../abi/index.mjs'
import { createLifecycleAdapter, createHookRegistry } from '../lib/adapters/lifecycle-hook.mjs'
import { createRuntimeDriverAdapter } from '../lib/adapters/runtime-driver.mjs'

const define = (name, provides = []) => definePlugin({ name, provides, implements: [lifecycleHook({ onStart() {} })] })

// Callback reentry must not see a half-initialized cleanup task.
test('startup rollback permits synchronous dispose reentry without internal TypeError', async () => {
  let handle, nested
  const loader = createLoader({ adapters: {
    'lifecycle-hook@1': createLifecycleAdapter({ hooks: createHookRegistry() }),
  } })
  handle = loader.mount(definePlugin({ name: 'reenter', implements: [lifecycleHook({
    onStart() { throw new Error('start failed') },
    onStop() { nested = handle.dispose() },
  })] }))
  await handle.ready
  await nested
  assert.equal(handle.status, 'disposed')
  assert.equal(loader.report().failures.length, 1)
  assert.equal(loader.size, 0)
})

test('compile rollback is visible to reentrant global shutdown', async () => {
  let finish, shutdown
  const pending = new Promise((resolve) => { finish = resolve })
  const loader = createLoader({ adapters: { 'lifecycle-hook@1': {
    compile(impl) {
      if (impl.onInstall) throw new Error('compile failed')
      return { dispose() { shutdown = loader.disposeAll(); return pending } }
    },
  } } })
  assert.throws(() => loader.mount(definePlugin({ name: 'rollback', implements: [
    lifecycleHook({ onStop() {} }), lifecycleHook({ onInstall() {} }),
  ] })), /compile failed/)
  let settled = false
  shutdown.then(() => { settled = true })
  await Promise.resolve()
  assert.equal(settled, false)
  finish()
  await shutdown
  assert.equal(loader.size, 0)
})

test('successful startup rollback releases capability-version reservations', async () => {
  const loader = createLoader({ adapters: { 'lifecycle-hook@1': { compile(_impl, { spec }) {
    return { start() { if (spec.name === 'broken') throw new Error('fail') }, dispose() {} }
  } } } })
  const handle = loader.mount(define('broken', ['demo.runtime@1.0.0']))
  await handle.ready
  assert.equal(loader.capability('demo.runtime'), null)
  const replacement = loader.mount(define('replacement', ['demo.runtime@2.0.0']))
  await replacement.waitUntilReady()
  assert.equal(loader.capability('demo.runtime'), '2.0.0')
  await loader.disposeAll()
})

test('broker stopped:false is a cleanup failure and retains service ownership', async () => {
  const host = { proc: () => ({ start: async () => ({ errors: [] }), stop: async () => ({ stopped: false, reason: 'borrowed' }) }) }
  const loader = createLoader({ adapters: {
    'runtime-driver@1': createRuntimeDriverAdapter({ host, config: {} }),
  } })
  const descriptor = (name) => definePlugin({ name, implements: [runtimeDriver({ id: 'owned', entry: './relay.mjs', port: 31001 })] })
  const handle = loader.mount(descriptor('owner'), {}, { baseUrl: import.meta.url })
  await handle.waitUntilReady()
  const result = await handle.dispose()
  assert.equal(result.ok, false)
  assert.match(result.errors[0].message, /borrowed/)
  assert.throws(() => loader.mount(descriptor('replacement'), {}, { baseUrl: import.meta.url }), /已被占用/)
})

test('runtime auto port is expanded by broker rather than passed as invalid port zero', async () => {
  let service
  const host = { proc: () => ({ start: async (spec) => { service = spec; return { errors: [] } }, stop() {} }) }
  const loader = createLoader({ adapters: { 'runtime-driver@1': createRuntimeDriverAdapter({ host, config: {} }) } })
  const handle = loader.mount(definePlugin({ name: 'automatic-port', implements: [runtimeDriver({ id: 'auto-relay', entry: './relay.mjs' })] }), {}, { baseUrl: import.meta.url })
  await handle.waitUntilReady()
  assert.equal(service.ports.main, 'auto')
  assert.equal(service.cmd[service.cmd.indexOf('--port') + 1], '${PORT}')
  await handle.dispose()
})
