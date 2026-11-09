import test from 'node:test'
import assert from 'node:assert/strict'
import { ERROR_CODES, definePlugin, httpRouter, createKernel, createMemoryHost, assertHostContract } from '../runtime/index.mjs'
import { assertHostBehavior, createMemoryBehaviorHost, createDshCombinationBehaviorHost } from './helpers/host-behavior.mjs'

test('shared Host behavior: memory reference (no real network/process claims)', (t) => assertHostBehavior(t, createMemoryBehaviorHost))
test('shared Host behavior: dsh adapter + real tool/service/editor sources + controlled child (not full dsh)', (t) => assertHostBehavior(t, createDshCombinationBehaviorHost))

test('Host capabilities are rechecked at mount; late services become visible', async () => {
  const host = createMemoryHost()
  const baseCapabilities = host.capabilities
  let netAvailable = false
  host.capabilities = () => {
    const capabilities = baseCapabilities()
    if (!netAvailable) {
      delete capabilities['os.net']
      delete capabilities['os.ui']
    }
    return capabilities
  }
  assertHostContract(host)
  const kernel = createKernel(null, {}, { host })
  try {
    const spec = definePlugin({
      name: 'late-net', requires: ['os.net@^1'],
      implements: [httpRouter({ mount: '/late', routes: () => {} })],
    })
    assert.throws(() => kernel.os.mount(spec), (error) => {
      assert.equal(error.code, ERROR_CODES.E_CAP_MISSING)
      return true
    })
    netAvailable = true
    assertHostContract(host)
    const handle = kernel.os.mount(spec)
    await handle.ready
    assert.equal(kernel.os.caps.has('os.net'), true)
    await handle.dispose()
  } finally {
    await kernel.dispose()
    await kernel.os.net.dispose()
  }
})
