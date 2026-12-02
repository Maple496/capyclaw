import test from 'node:test'
import assert from 'node:assert/strict'
import { createLoader, definePlugin, lifecycleHook, runtimeDriver } from '../abi/index.mjs'

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const spec = (name, provides = []) => definePlugin({ name, provides, implements: [lifecycleHook({ onStart() {} })] })

// These tests deliberately control ordering instead of sleeping or relying on process scheduling.
test('dispose before scheduled start suppresses start', async () => {
  let starts = 0
  const loader = createLoader({ adapters: { 'lifecycle-hook@1': { compile: () => ({ start() { starts++ } }) } } })
  const handle = loader.mount(spec('never-start'))
  await handle.dispose()
  await handle.ready
  assert.equal(starts, 0)
  assert.equal(handle.status, 'disposed')
  await assert.rejects(handle.waitUntilReady(), /未就绪/)
})

test('dispose waits in-flight start and async stop; unique ID stays reserved', async () => {
  const entered = deferred(), started = deferred(), stopped = deferred()
  const order = []
  let signal
  const loader = createLoader({ adapters: { 'runtime-driver@1': { compile: () => ({
    async start(options) { signal = options.signal; entered.resolve(); await started.promise; order.push('started') },
    async dispose() { order.push('stop'); await stopped.promise; order.push('stopped') },
  }) } } })
  const driver = (name) => definePlugin({ name, implements: [runtimeDriver({ id: 'shared', entry: './relay.mjs' })] })
  const handle = loader.mount(driver('first'))
  await entered.promise
  const disposal = handle.dispose()
  assert.equal(disposal, handle.dispose())
  assert.equal(signal.aborted, true)
  assert.throws(() => loader.mount(driver('second')), /已被占用/)
  started.resolve()
  await handle.ready
  assert.deepEqual(order, ['started', 'stop'])
  assert.throws(() => loader.mount(driver('second')), /已被占用/)
  stopped.resolve()
  await disposal
  assert.deepEqual(order, ['started', 'stop', 'stopped'])
  const next = loader.mount(driver('second'))
  await next.dispose()
})

test('failed start rolls back and never publishes promised capabilities', async () => {
  const events = []
  const loader = createLoader({ adapters: { 'lifecycle-hook@1': { compile: () => ({
    start() { throw new Error('not operational') }, dispose() { events.push('rollback') },
  }) } } })
  const handle = loader.mount(spec('broken', ['demo.runtime@1.0.0']))
  assert.equal(loader.capability('demo.runtime'), null)
  await handle.ready
  assert.equal(handle.status, 'failed')
  assert.equal((await handle.result()).ok, false)
  await assert.rejects(handle.waitUntilReady(), /not operational/)
  assert.equal(loader.capability('demo.runtime'), null)
  assert.deepEqual(events, ['rollback'])
  await handle.dispose()
})

test('async cleanup rejection is recorded and remaining resources still close in reverse order', async () => {
  const order = []
  const loader = createLoader({ adapters: { 'lifecycle-hook@1': { compile(impl) {
    return { dispose: impl.onStop }
  } } } })
  const handle = loader.mount(definePlugin({ name: 'cleanup-errors', implements: [
    lifecycleHook({ onStop() { order.push('first') } }),
    lifecycleHook({ async onStop() { order.push('second'); throw new Error('stop rejected') } }),
  ] }))
  const result = await handle.dispose()
  assert.equal(result.ok, false)
  assert.deepEqual(order, ['second', 'first'])
  assert.equal(loader.report().failures[0].detail.plugin, 'cleanup-errors')
  assert.equal(handle.status, 'failed')
})

test('same-version providers have independent ownership and incompatible providers are rejected', async () => {
  const loader = createLoader({ adapters: { 'lifecycle-hook@1': { compile: () => ({}) } } })
  const one = loader.mount(spec('one', ['demo.shared@1.0.0']))
  const two = loader.mount(spec('two', ['demo.shared@1.0.0']))
  assert.throws(() => loader.mount(spec('wrong', ['demo.shared@2.0.0'])), /版本冲突/)
  await one.dispose()
  assert.equal(loader.capability('demo.shared'), '1.0.0')
  await two.dispose()
  assert.equal(loader.capability('demo.shared'), null)
  assert.throws(() => loader.mount(spec('reserved', ['os.proc@1.0.0'])), /保留能力/)
})

test('unresolved checks versions and consistent query/report views', async () => {
  const loader = createLoader({ adapters: { 'lifecycle-hook@1': { compile: () => ({}) } } })
  loader.mount(spec('provider', ['demo.shared@1.0.0']))
  loader.mount(definePlugin({ name: 'consumer', requires: ['demo.shared@^2'], implements: [lifecycleHook({ onStart() {} })] }))
  assert.equal(loader.report().unresolved[0].reason, 'incompatible')
  assert.equal(loader.report().capabilities['demo.shared'], loader.capability('demo.shared'))
  await loader.disposeAll()
})
