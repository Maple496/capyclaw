import test from 'node:test'
import assert from 'node:assert/strict'

import {
  AbiError,
  ERROR_CODES,
  createLoader,
  createPlugin,
  definePlugin,
  runtimeDriver,
  skillProvider,
  toolProvider,
} from '../abi/index.mjs'

/** 记录调用顺序的适配器。 */
function recorder(kind, events, options = {}) {
  return {
    kind,
    compile(impl, context) {
      if (options.failWhen?.(impl, context)) throw new Error('adapter boom')
      const label = impl.skill || impl.id || impl.namespace || impl.kind
      events.push(`compile:${label}`)
      return {
        async start() {
          if (options.failStartWhen?.(impl)) throw new Error('start boom')
          events.push(`start:${label}`)
        },
        dispose() {
          events.push(`dispose:${label}`)
        },
      }
    },
  }
}

function plugin(name, impls, extra = {}) {
  return definePlugin({ name, implements: impls, ...extra })
}

test('mount：注册插件、接口与能力，report 可观测', async () => {
  const events = []
  const loader = createLoader({ adapters: { 'skill-provider@1': recorder('skill-provider@1', events) } })
  const handle = loader.mount(
    plugin('demo', [skillProvider({ skill: './skills/demo' })], { provides: ['demo.tools@1.0.0'] }),
    {},
    { baseUrl: 'file:///tmp/demo/plugin.mjs' },
  )

  assert.deepEqual(handle.interfaces, ['skill-provider@1'])
  await handle.waitUntilReady()
  const report = loader.report()
  assert.equal(report.plugins.length, 1)
  assert.equal(report.plugins[0].name, 'demo')
  assert.equal(report.capabilities['demo.tools'], '1.0.0')
  assert.equal(events[0], 'compile:./skills/demo')
})

test('mount：同名插件重复挂载被拒绝', () => {
  const loader = createLoader({ adapters: { 'skill-provider@1': recorder('skill-provider@1', []) } })
  loader.mount(plugin('demo', [skillProvider({ skill: './a' })]))
  assert.throws(() => loader.mount(plugin('demo', [skillProvider({ skill: './b' })])), (error) => {
    assert.equal(error.code, ERROR_CODES.E_DUP_PLUGIN)
    return true
  })
})

test('mount：卸载后可以重新挂载（关掉插件再启用）', async () => {
  const events = []
  const loader = createLoader({ adapters: { 'skill-provider@1': recorder('skill-provider@1', events) } })
  const first = loader.mount(plugin('demo', [skillProvider({ skill: './a' })]))
  await first.dispose()
  assert.equal(loader.size, 0)
  const second = loader.mount(plugin('demo', [skillProvider({ skill: './a' })]))
  await second.waitUntilReady()
  assert.equal(loader.size, 1)
  assert.deepEqual(events, ['compile:./a', 'dispose:./a', 'compile:./a', 'start:./a'])
})

/* 2026-11-27 实测：宿主热重载是「停了马上再挂」。dispose 异步（关服务器、断订阅），
 * 旧实现在这段窗口里一律抛 E_DUP_PLUGIN → 僵尸名字，插件再也起不来，只能再 toggle 一次
 * （canvas-workbench 404 而 health 仍报 running 就是这么来的）。
 * 现在的语义是排队：新的先建立，start/publish 挂在旧 disposal 之后。 */
test('mount：旧实例还在卸载中 → 排队而不是 E_DUP_PLUGIN，且新旧不并发', async () => {
  const events = []
  let releaseDispose
  const gate = new Promise((resolve) => { releaseDispose = resolve })
  const adapters = {
    'skill-provider@1': {
      kind: 'skill-provider@1',
      compile(impl) {
        const label = impl.skill
        events.push(`compile:${label}`)
        return {
          async start() { events.push(`start:${label}`) },
          async dispose() {
            events.push(`dispose-begin:${label}`)
            if (label === './slow') await gate
            events.push(`dispose-end:${label}`)
          },
        }
      },
    },
  }
  const loader = createLoader({ adapters })
  const first = loader.mount(plugin('demo', [skillProvider({ skill: './slow' })]))
  await first.waitUntilReady()

  const disposal = first.dispose() // 不 await：此刻记录处于 disposing
  let second
  assert.doesNotThrow(() => {
    second = loader.mount(plugin('demo', [skillProvider({ skill: './fresh' })]))
  }, '卸载未完成时重新挂载不该抛 E_DUP_PLUGIN')

  await Promise.resolve()
  assert.deepEqual(events.filter((e) => e.startsWith('start:')), ['start:./slow'], '旧实例收完之前新的不许 start')

  releaseDispose()
  await disposal
  await second.waitUntilReady()
  /* 顺序不变量：新的 start 必须排在旧的 dispose 收尾之后（否则两实例会抢同一路由前缀）。
   * 编译是同步的、可以更早，不构成约束。 */
  assert.ok(events.indexOf('dispose-end:./slow') < events.indexOf('start:./fresh'),
    `start 早于旧 dispose 收尾：${events.join(' → ')}`)
  assert.deepEqual(events.filter((e) => e.startsWith('start:')), ['start:./slow', 'start:./fresh'])
  assert.equal(loader.size, 1)
})

test('mount：启动失败的记录不占名字，可以直接重试', async () => {
  const adapter = recorder('skill-provider@1', [], { failStartWhen: (impl) => impl.skill === './bad' })
  const loader = createLoader({ adapters: { 'skill-provider@1': adapter } })
  const handle = loader.mount(plugin('demo', [skillProvider({ skill: './bad' })]))
  const result = await handle.result()
  assert.equal(result.ok, false)
  assert.equal(loader.size, 0, '启动失败后不应继续占用插件名')
  const retry = loader.mount(plugin('demo', [skillProvider({ skill: './good' })]))
  await retry.waitUntilReady()
  assert.equal(loader.size, 1)
})

test('createPlugin：disposer 登记到 ctx.effect（不依赖 apply 返回值）', () => {
  const effects = []
  const disposed = []
  const ctx = {
    os: { mount: () => ({ dispose: () => { disposed.push('x') } }) },
    effect: (callback) => { effects.push(callback) },
  }
  const definition = createPlugin({ name: 'demo', implements: [skillProvider({ skill: './s' })] }, 'file:///tmp/demo/plugin.mjs')
  definition.apply(ctx, {})
  assert.equal(effects.length, 1, 'apply 必须用 ctx.effect 登记卸载')
  const disposer = effects[0]()
  assert.equal(typeof disposer, 'function')
  disposer()
  assert.deepEqual(disposed, ['x'])
})

test('mount：缺少 os.* 能力时同步失败（E_CAP_MISSING）', () => {
  const loader = createLoader({
    adapters: { 'skill-provider@1': recorder('skill-provider@1', []) },
    capabilities: { 'os.skills': '1.0.0' },
  })
  assert.throws(
    () => loader.mount(plugin('demo', [skillProvider({ skill: './a' })], { requires: ['os.net@^1'] })),
    (error) => {
      assert.equal(error.code, ERROR_CODES.E_CAP_MISSING)
      assert.match(error.message, /os\.net@\^1/)
      return true
    },
  )
  assert.equal(loader.size, 0)
})

test('mount：接口已定义但适配器未就绪时明确报 E_KIND_UNAVAILABLE', () => {
  const loader = createLoader({ adapters: { 'skill-provider@1': recorder('skill-provider@1', []) } })
  assert.throws(
    () => loader.mount(plugin('demo', [toolProvider({ namespace: 'demo', provide: () => ({ TOOLS: [] }) })])),
    (error) => {
      assert.equal(error.code, ERROR_CODES.E_KIND_UNAVAILABLE)
      return true
    },
  )
  assert.equal(loader.size, 0)
})

test('mount：未知 kind 在 loader 层被拒绝', () => {
  const loader = createLoader({ adapters: {} })
  const forged = {
    kind: 'plugin',
    name: 'demo',
    apiVersion: 1,
    requires: [],
    provides: [],
    implements: [{ kind: 'nope@1' }],
  }
  assert.throws(() => loader.mount(forged), (error) => {
    assert.equal(error.code, ERROR_CODES.E_KIND_UNKNOWN)
    return true
  })
})

test('mount：唯一性接口被第二个插件占用时报 E_DUP_INTERFACE', () => {
  const loader = createLoader({ adapters: { 'runtime-driver@1': recorder('runtime-driver@1', []) } })
  loader.mount(plugin('one', [runtimeDriver({ id: 'relay', entry: './server/relay.mjs' })]))
  assert.throws(
    () => loader.mount(plugin('two', [runtimeDriver({ id: 'relay', entry: './server/relay.mjs' })])),
    (error) => {
      assert.equal(error.code, ERROR_CODES.E_DUP_INTERFACE)
      assert.match(error.message, /runtime-driver@1:relay/)
      return true
    },
  )
})

test('mount：编译失败回滚已编译实例，且不登记插件', () => {
  const events = []
  const adapter = recorder('skill-provider@1', events, {
    failWhen: (impl) => impl.skill === './skills/bad',
  })
  const loader = createLoader({ adapters: { 'skill-provider@1': adapter } })

  assert.throws(() => loader.mount(plugin('demo', [
    skillProvider({ skill: './skills/good' }),
    skillProvider({ skill: './skills/bad' }),
  ])), (error) => {
    assert.equal(error.code, ERROR_CODES.E_ADAPTER_THREW)
    return true
  })

  assert.deepEqual(events, ['compile:./skills/good', 'dispose:./skills/good'])
  assert.equal(loader.size, 0)
})

test('dispose：按逆序释放，且可重复调用', () => {
  const events = []
  const loader = createLoader({ adapters: { 'skill-provider@1': recorder('skill-provider@1', events) } })
  const handle = loader.mount(plugin('demo', [
    skillProvider({ skill: './skills/a' }),
    skillProvider({ skill: './skills/b' }),
  ]))
  handle.dispose()
  assert.deepEqual(events, [
    'compile:./skills/a',
    'compile:./skills/b',
    'dispose:./skills/b',
    'dispose:./skills/a',
  ])
  handle.dispose()
  assert.equal(events.length, 4)
})

test('start：异步就绪失败记录进 report.failures，不污染挂载', async () => {
  const adapter = recorder('skill-provider@1', [], { failStartWhen: (impl) => impl.skill === './skills/bad' })
  const loader = createLoader({ adapters: { 'skill-provider@1': adapter } })
  const handle = loader.mount(plugin('demo', [skillProvider({ skill: './skills/bad' })]))

  assert.equal(loader.size, 1)
  await handle.ready
  const report = loader.report()
  assert.equal(report.failures.length, 1)
  assert.match(report.failures[0].message, /start boom/)
})

test('unresolved：跨插件能力只报告，不阻断挂载', () => {
  const loader = createLoader({ adapters: { 'skill-provider@1': recorder('skill-provider@1', []) } })
  loader.mount(plugin('demo', [skillProvider({ skill: './a' })], { requires: ['demo.runtime@^1'] }))
  const report = loader.report()
  assert.equal(report.unresolved.length, 1)
  assert.equal(report.unresolved[0].capability, 'demo.runtime')
})

test('disposeAll：关闭后拒绝新挂载', async () => {
  const loader = createLoader({ adapters: { 'runtime-driver@1': recorder('runtime-driver@1', []) } })
  loader.mount(plugin('one', [runtimeDriver({ id: 'relay', entry: './relay.mjs' })]))
  await loader.disposeAll()
  assert.equal(loader.size, 0)
  assert.throws(() => loader.mount(plugin('two', [runtimeDriver({ id: 'relay', entry: './relay.mjs' })])),
    (reason) => reason.code === ERROR_CODES.E_KERNEL_CLOSED)
})
