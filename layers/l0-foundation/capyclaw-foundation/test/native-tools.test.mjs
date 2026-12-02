import test from 'node:test'
import assert from 'node:assert/strict'

import { ERROR_CODES, createLoader, definePlugin, nativeTools } from '../abi/index.mjs'
import { createNativeToolsAdapter } from '../lib/adapters/native-tools.mjs'
import { detectDshCapabilities } from '../lib/host/caps.mjs'

/** 把测试用的普通对象 ctx 包成 Host 接口（native-tools 适配器只直接读 context.ctx.tools）。 */
function makeLoader(ctx = {}) {
  const adapter = createNativeToolsAdapter({ log: null })
  return createLoader({
    adapters: { 'native-tools@1': adapter },
    capabilities: { 'os.native-tools': '1.0.0' },
  })
}

function toolsCtx() {
  const registered = []
  const disposed = []
  const ctx = {
    tools: {
      register(tool) {
        registered.push(tool)
        return () => disposed.push(tool.name)
      },
    },
  }
  return { ctx, registered, disposed }
}

test('native-tools：注册工具并逆序反注册', () => {
  const { ctx, registered, disposed } = toolsCtx()
  const loader = makeLoader()
  const spec = definePlugin({
    name: 'demo-native-tools',
    requires: ['os.native-tools@^1'],
    implements: [nativeTools({
      provide: () => [
        { name: 'file_put', description: 'put', parameters: {}, handler: async () => 'ok' },
        { name: 'file_list', description: 'list', parameters: {}, handler: async () => 'ok' },
      ],
    })],
  })

  const handle = loader.mount(spec, {}, { ctx })
  assert.deepEqual(registered.map((tool) => tool.name), ['file_put', 'file_list'])
  handle.dispose()
  assert.deepEqual(disposed, ['file_list', 'file_put'])
})

test('native-tools：provide() 返回 { tools } 形状也接受', () => {
  const { ctx, registered } = toolsCtx()
  const loader = makeLoader()
  const spec = definePlugin({
    name: 'demo-native-wrapper',
    implements: [nativeTools({ provide: () => ({ tools: [{ name: 'only_one' }] }) })],
  })
  loader.mount(spec, {}, { ctx })
  assert.deepEqual(registered.map((tool) => tool.name), ['only_one'])
})

test('native-tools：provide() 返回非法形状 → E_ADAPTER_THREW 且提示数组/{tools}', () => {
  const { ctx } = toolsCtx()
  const loader = makeLoader()
  const spec = definePlugin({
    name: 'demo-native-bad',
    implements: [nativeTools({ provide: () => ({}) })],
  })
  assert.throws(() => loader.mount(spec, {}, { ctx }), (error) => {
    assert.equal(error.code, ERROR_CODES.E_ADAPTER_THREW)
    assert.match(error.message, /工具数组/)
    return true
  })
})

test('native-tools：中途注册失败会回收已注册的工具', () => {
  const registered = []
  const disposed = []
  let calls = 0
  const ctx = {
    tools: {
      register(tool) {
        calls += 1
        if (calls === 2) throw new Error('duplicate tool')
        registered.push(tool.name)
        return () => disposed.push(tool.name)
      },
    },
  }
  const loader = makeLoader()
  const spec = definePlugin({
    name: 'demo-native-partial',
    implements: [nativeTools({ provide: () => [{ name: 'a' }, { name: 'b' }] })],
  })
  assert.throws(() => loader.mount(spec, {}, { ctx }), (error) => {
    assert.equal(error.code, ERROR_CODES.E_ADAPTER_THREW)
    assert.match(error.message, /native|原生工具/)
    return true
  })
  assert.deepEqual(registered, ['a'])
  assert.deepEqual(disposed, ['a'])
})

test('native-tools：缺少 ctx.tools 时 E_CAP_MISSING', () => {
  const loader = makeLoader()
  const spec = definePlugin({
    name: 'demo-native-nohost',
    implements: [nativeTools({ provide: () => [] })],
  })
  assert.throws(() => loader.mount(spec, {}, {}), (error) => {
    assert.equal(error.code, ERROR_CODES.E_CAP_MISSING)
    assert.match(error.message, /ctx\.tools/)
    return true
  })
})

test('native-tools：能力声明缺失时挂载前就报 E_CAP_MISSING', () => {
  const { ctx } = toolsCtx()
  const loader = createLoader({
    adapters: { 'native-tools@1': createNativeToolsAdapter({ log: null }) },
    capabilities: {},
  })
  const spec = definePlugin({
    name: 'demo-native-gated',
    requires: ['os.native-tools@^1'],
    implements: [nativeTools({ provide: () => [] })],
  })
  assert.throws(() => loader.mount(spec, {}, { ctx }), (error) => {
    assert.equal(error.code, ERROR_CODES.E_CAP_MISSING)
    return true
  })
})

test('caps：有 tools.register 才宣告 os.native-tools', () => {
  const withTools = detectDshCapabilities({ get: (name) => (name === 'tools' ? { register() {} } : undefined) })
  assert.equal(withTools['os.native-tools'], '1.0.0')

  const withoutTools = detectDshCapabilities({ get: () => undefined })
  assert.equal(withoutTools['os.native-tools'], undefined)
})
