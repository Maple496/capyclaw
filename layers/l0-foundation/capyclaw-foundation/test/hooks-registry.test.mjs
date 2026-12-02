/**
 * os.hooks 注册表（lifecycle-hook 适配器）的集成点测试（整改 P2-17）。
 * - run(phase,args) 按登记顺序触发钩子（安装器预留调用 API，仓内暂无自动调用方）。
 * - 未知阶段抛稳定错误码 E_SCHEMA（不再是裸 Error）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHookRegistry } from '../lib/adapters/lifecycle-hook.mjs'
import { ERROR_CODES, isAbiError } from '../abi/index.mjs'

test('os.hooks.run：按登记顺序触发 install 钩子并收集结果', async () => {
  const hooks = createHookRegistry()
  const order = []
  hooks.register('install', { plugin: 'a', run: async (args) => { order.push('a'); return args.tag } })
  hooks.register('install', { plugin: 'b', run: (args) => { order.push('b'); return `${args.tag}-b` } })
  const results = await hooks.run('install', { tag: 'x' })
  assert.deepEqual(order, ['a', 'b'])
  assert.deepEqual(results, [{ plugin: 'a', result: 'x' }, { plugin: 'b', result: 'x-b' }])
})

test('os.hooks.run：upgrade 阶段独立，空阶段返回空数组', async () => {
  const hooks = createHookRegistry()
  assert.deepEqual(await hooks.run('upgrade'), [])
  hooks.register('upgrade', { plugin: 'u', run: () => 42 })
  assert.deepEqual(await hooks.run('upgrade'), [{ plugin: 'u', result: 42 }])
  assert.deepEqual(hooks.list(), { install: [], upgrade: ['u'] })
})

test('os.hooks.register/run：未知阶段抛 AbiError(E_SCHEMA)，非裸 Error', () => {
  const hooks = createHookRegistry()
  assert.throws(() => hooks.register('bogus', { plugin: 'x', run() {} }), (error) => {
    assert.ok(isAbiError(error), '必须是 AbiError')
    assert.equal(error.code, ERROR_CODES.E_SCHEMA)
    return true
  })
  assert.rejects(() => hooks.run('bogus'), (error) => {
    assert.ok(isAbiError(error))
    assert.equal(error.code, ERROR_CODES.E_SCHEMA)
    return true
  })
})

test('os.hooks.register：返回的 remover 对称摘除', () => {
  const hooks = createHookRegistry()
  const remove = hooks.register('install', { plugin: 'a', run() {} })
  assert.deepEqual(hooks.list().install, ['a'])
  remove()
  assert.deepEqual(hooks.list().install, [])
})
