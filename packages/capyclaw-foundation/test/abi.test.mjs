import test from 'node:test'
import assert from 'node:assert/strict'

import {
  AbiError,
  ERROR_CODES,
  createPlugin,
  definePlugin,
  lifecycleHook,
  rawPlugin,
  satisfies,
  skillProvider,
  validateSchema,
} from '../abi/index.mjs'

test('skillProvider：产出自带 kind 的冻结描述符', () => {
  const descriptor = skillProvider({ skill: './skills/demo', rank: 500 })
  assert.equal(descriptor.kind, 'skill-provider@1')
  assert.ok(Object.isFrozen(descriptor))
  assert.equal(descriptor.rank, 500)
})

test('skillProvider：缺 skill 字段抛 E_SCHEMA', () => {
  assert.throws(() => skillProvider({}), (error) => {
    assert.ok(error instanceof AbiError)
    assert.equal(error.code, ERROR_CODES.E_SCHEMA)
    assert.match(error.message, /\$\.skill 必填/)
    return true
  })
})

test('skillProvider：未知字段被拒绝（拼写错误不会静默生效）', () => {
  assert.throws(() => skillProvider({ skill: './skills/demo', contrct: './x.json' }), (error) => {
    assert.equal(error.code, ERROR_CODES.E_SCHEMA)
    assert.match(error.message, /contrct 未知字段/)
    return true
  })
})

test('lifecycleHook：至少需要一个钩子', () => {
  assert.throws(() => lifecycleHook({}), (error) => {
    assert.equal(error.code, ERROR_CODES.E_SCHEMA)
    assert.match(error.message, /至少需要实现一个钩子/)
    return true
  })
  assert.doesNotThrow(() => lifecycleHook({ onStop() {} }))
})

test('definePlugin：解析 requires/provides 为结构化条目', () => {
  const spec = definePlugin({
    name: 'demo-plugin',
    requires: ['os.skills@^1', 'demo.runtime@>=1.2'],
    provides: ['demo.tools@1.0.0'],
    implements: [skillProvider({ skill: './skills/demo' })],
  })
  assert.equal(spec.kind, 'plugin')
  assert.equal(spec.apiVersion, 1)
  assert.deepEqual(spec.requires.map((entry) => entry.name), ['os.skills', 'demo.runtime'])
  assert.deepEqual(spec.provides.map((entry) => entry.range), ['1.0.0'])
})

test('definePlugin：插件名必须 kebab-case', () => {
  assert.throws(() => definePlugin({ name: 'Demo_Plugin', implements: [skillProvider({ skill: './s' })] }),
    (error) => error.code === ERROR_CODES.E_PLUGIN_SHAPE)
})

test('definePlugin：API 主版本不匹配直接拒绝', () => {
  assert.throws(() => definePlugin({ name: 'demo', apiVersion: 2, implements: [skillProvider({ skill: './s' })] }),
    (error) => {
      assert.equal(error.code, ERROR_CODES.E_ABI_MISMATCH)
      assert.match(error.message, /只支持 v1/)
      return true
    })
})

test('definePlugin：能力声明必须写成 name@range', () => {
  assert.throws(() => definePlugin({ name: 'demo', requires: ['os.skills'], implements: [skillProvider({ skill: './s' })] }),
    (error) => {
      assert.equal(error.code, ERROR_CODES.E_PLUGIN_SHAPE)
      assert.match(error.message, /必须写成 name@range/)
      return true
    })
})

test('definePlugin：必须实现至少一个接口', () => {
  assert.throws(() => definePlugin({ name: 'demo', implements: [] }),
    (error) => error.code === ERROR_CODES.E_PLUGIN_SHAPE)
})

test('rawPlugin：不得与其他接口混用', () => {
  assert.throws(() => definePlugin({
    name: 'demo',
    implements: [rawPlugin(() => {}), skillProvider({ skill: './s' })],
  }), (error) => {
    assert.equal(error.code, ERROR_CODES.E_PLUGIN_SHAPE)
    assert.match(error.message, /raw@1 不得与其他接口混用/)
    return true
  })
})

test('createPlugin：产出普通 Cordis 插件形状', () => {
  const plugin = createPlugin({
    name: 'demo',
    implements: [skillProvider({ skill: './skills/demo' })],
  }, new URL('./demo.mjs', import.meta.url).href)

  assert.equal(plugin.name, 'demo')
  assert.deepEqual(plugin.inject, ['os'])
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(plugin.spec.kind, 'plugin')

  assert.throws(() => plugin.apply({}), (error) => {
    assert.equal(error.code, ERROR_CODES.E_KERNEL_MISSING)
    return true
  })
})

test('createPlugin：缺少 baseUrl 时明确报错', () => {
  const plugin = createPlugin({ name: 'demo', implements: [skillProvider({ skill: './s' })] })
  assert.throws(() => plugin.apply({ os: { mount() {} } }), (error) => {
    assert.equal(error.code, ERROR_CODES.E_BASE_URL_MISSING)
    return true
  })
})

test('definePlugin：provides 必须是精确版本，不能写范围', () => {
  assert.throws(() => definePlugin({
    name: 'demo',
    provides: ['demo.tools@^1'],
    implements: [skillProvider({ skill: './s' })],
  }), (error) => {
    assert.equal(error.code, ERROR_CODES.E_PLUGIN_SHAPE)
    assert.match(error.message, /必须写精确版本/)
    return true
  })
})

test('satisfies：覆盖 ABI 用到的范围写法', () => {
  assert.equal(satisfies('1.2.3', '^1'), true)
  assert.equal(satisfies('1.2.3', '^1.2'), true)
  assert.equal(satisfies('2.0.0', '^1'), false)
  assert.equal(satisfies('0.2.5', '^0.2.0'), true)
  assert.equal(satisfies('0.3.0', '^0.2.0'), false)
  assert.equal(satisfies('1.2.9', '~1.2.3'), true)
  assert.equal(satisfies('1.3.0', '~1.2.3'), false)
  assert.equal(satisfies('1.9.0', '1.x'), true)
  assert.equal(satisfies('2.0.0', '1.x'), false)
  assert.equal(satisfies('1.2.3', '>=1.2'), true)
  assert.equal(satisfies('1.2.3', '1.2.3'), true)
  assert.equal(satisfies('1.2.4', '1.2.3'), false)
})

test('validateSchema：类型数组与对象必填', () => {
  const schema = {
    type: 'object',
    required: ['port'],
    additionalProperties: false,
    properties: { port: { type: ['number', 'string'] } },
  }
  assert.deepEqual(validateSchema({ port: 'auto' }, schema), [])
  assert.deepEqual(validateSchema({ port: 39315 }, schema), [])
  assert.equal(validateSchema({ port: true }, schema).length, 1)
  assert.equal(validateSchema({}, schema).length, 1)
  assert.equal(validateSchema({ port: 1, extra: 2 }, schema).length, 1)
})
