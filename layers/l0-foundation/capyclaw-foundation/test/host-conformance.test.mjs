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

test('os.web 只读端口：只给 origin，拿不到 webServer 本体', async () => {
  const host = createMemoryHost()
  const kernel = createKernel(null, {}, { host })
  try {
    /* 内存宿主的 web() 是注册器（没有 getOrigin）：origin 退化为空串，不抛错。 */
    assert.equal(kernel.os.web.origin(), '')
    assert.equal(kernel.os.web.register, undefined, '插件拿不到 webServer 本体')

    /* 宿主网页端口提供 getOrigin 时原样返回（尾斜杠交给使用方语义处理）。 */
    host.web = () => ({ register() {}, getOrigin: () => 'http://127.0.0.1:1234' })
    assert.equal(kernel.os.web.origin(), 'http://127.0.0.1:1234')

    /* 宿主实现抛错也只退化为空串：origin 是展示用 best-effort，不能让请求 500。 */
    host.web = () => { throw new Error('webServer 还没就绪') }
    assert.equal(kernel.os.web.origin(), '')
  } finally {
    await kernel.dispose()
    await kernel.os.net.dispose()
  }
})
