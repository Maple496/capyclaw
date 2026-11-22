/**
 * 内存宿主 P2 回归：有界化——
 *   app 提供 dispose() 摘除自己（原 state.apps 只增不减）
 *   assets 提供 delete()/gc() + 上限 LRU 淘汰（原 Map 只 put 不 delete）
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createMemoryHost } from '../lib/host/memory.mjs'

test('app.dispose 从 state.apps 摘除自己并清空路由', () => {
  const host = createMemoryHost()
  const a = host.http().createApp({ id: 'a' })
  const b = host.http().createApp({ id: 'b' })
  a.use(() => {})
  assert.equal(host.state.apps.length, 2)
  a.dispose()
  assert.equal(host.state.apps.length, 1)
  assert.equal(host.state.apps[0], b)
  assert.equal(a.routes.length, 0, 'dispose 应清空路由')
  a.dispose() // 幂等
  assert.equal(host.state.apps.length, 1)
})

test('assets 上限 LRU：超限淘汰最旧，get 命中刷新到队尾', async () => {
  const host = createMemoryHost({ maxAssets: 3 })
  const assets = host.assets()
  const first = await assets.put('1')
  await assets.put('2')
  await assets.put('3')
  /* 命中 first → 它变最新；再 put 应淘汰 '2' 而不是 first。 */
  assert.ok(assets.get(first.id))
  await assets.put('4')
  assert.equal(host.state.assets.size, 3, '不得超过上限')
  assert.ok(assets.get(first.id), '刚被 get 的资产不应被淘汰')
  assert.equal(host.state.assets.size, 3)
})

test('assets.delete / gc 显式回收', async () => {
  const host = createMemoryHost()
  const assets = host.assets()
  const a = await assets.put('a')
  await assets.put('b')
  assert.equal(assets.delete(a.id), true)
  assert.equal(assets.delete(a.id), false, '重复 delete 返回 false')
  assert.equal(assets.get(a.id), undefined)
  const result = assets.gc()
  assert.equal(result.removed, 1)
  assert.equal(host.state.assets.size, 0)
})

test('默认上限 1024：大量 put 不再无界增长', async () => {
  const host = createMemoryHost()
  const assets = host.assets()
  for (let i = 0; i < 1100; i++) await assets.put(`v${i}`)
  assert.ok(host.state.assets.size <= 1024, `应有界（实际 ${host.state.assets.size}）`)
})