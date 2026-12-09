import test from 'node:test'
import assert from 'node:assert/strict'
import * as foundationAbi from '@capyclaw/foundation/abi'
import { createDescriptorRegistry } from '../src/descriptors.mjs'
import { CONTROL_MODES, createToolHost } from '../src/index.mjs'

const base = {
  name: 'capyclaw.session.open',
  suite: 'capyclaw',
  capability: 'session.open',
  controlMode: 'interface',
  kind: 'control',
  produces: ['session:subsession'],
  consumes: [],
}

test('注册 + 发现：按 name/suite/controlMode', () => {
  const reg = createDescriptorRegistry()
  reg.register(base, { baseUrl: 'http://127.0.0.1:14502/capyclaw/capyclaw' })
  assert.equal(reg.size, 1)
  assert.equal(reg.discover({ name: 'capyclaw.session.open' }).length, 1)
  assert.equal(reg.discover({ suite: 'capyclaw' }).length, 1)
  assert.equal(reg.discover({ controlMode: 'interface' }).length, 1)
  assert.equal(reg.discover({ controlMode: 'browser' }).length, 0)
  assert.equal(reg.discover({ suite: 'ppt' }).length, 0)
})

test('produces/consumes 类型匹配（含 /* 通配）', () => {
  const reg = createDescriptorRegistry()
  reg.register({ ...base, name: 'ppt.export', suite: 'ppt', kind: 'write', produces: ['artifact:file/pptx'], consumes: ['artifact:deck'] })
  reg.register({ ...base, name: 'bilibili.publish', suite: 'browser', controlMode: 'browser', produces: [], consumes: ['artifact:file/*'] })
  assert.equal(reg.discover({ produces: 'artifact:file/pptx' }).length, 1)
  assert.equal(reg.discover({ consumes: 'artifact:deck' })[0].descriptor.name, 'ppt.export')
  // bilibili.publish 消费 artifact:file/*，应命中具体 pptx 类型
  assert.equal(reg.discover({ consumes: 'artifact:file/pptx' })[0].descriptor.name, 'bilibili.publish')
})

test('同名幂等覆盖（热重载不产生重复）', () => {
  const reg = createDescriptorRegistry()
  reg.register(base, { baseUrl: 'http://a' })
  reg.register({ ...base, kind: 'write' }, { baseUrl: 'http://b' })
  assert.equal(reg.size, 1)
  const entry = reg.discover({ name: base.name })[0]
  assert.equal(entry.baseUrl, 'http://b')
  assert.equal(entry.descriptor.kind, 'write')
})

test('结构兜底：缺 name/suite/非法 controlMode/kind 抛 DESCRIPTOR_INVALID', () => {
  const reg = createDescriptorRegistry()
  assert.throws(() => reg.register({ ...base, name: '' }), /DESCRIPTOR_INVALID|不合法/)
  assert.throws(() => reg.register({ ...base, suite: '' }), /不合法/)
  assert.throws(() => reg.register({ ...base, controlMode: 'magic' }), /不合法/)
  assert.throws(() => reg.register({ ...base, kind: 'delete' }), /不合法/)
})

test('注入深度校验器：ok:false 拒绝', () => {
  const reg = createDescriptorRegistry({ validate: (d) => (d.risk === 'high' && !d.confirm ? { ok: false, errors: ['risk:high 必须 confirm'] } : { ok: true }) })
  assert.throws(() => reg.register({ ...base, risk: 'high', confirm: false }), /confirm/)
  assert.doesNotThrow(() => reg.register({ ...base, risk: 'high', confirm: true }))
})

test('unregister + catalog', () => {
  const reg = createDescriptorRegistry()
  reg.register(base)
  assert.equal(reg.catalog().length, 1)
  assert.equal(reg.unregister(base.name), true)
  assert.equal(reg.unregister(base.name), false)
  assert.equal(reg.size, 0)
})

test('createToolHost 暴露描述符面且自报与 package.json 契约一致（api 1.1.0 / version 0.3.1）', () => {
  const host = createToolHost()
  assert.equal(host.api.version, '1.1.0')
  assert.equal(host.version, '0.3.1')
  assert.ok(host.api.capabilities.includes('descriptors'))
  assert.ok(host.api.capabilities.includes('mode-gate'))
  host.registerCapabilityDescriptor(base, { baseUrl: 'http://x' })
  assert.equal(host.discoverCapabilities({ suite: 'capyclaw' }).length, 1)
  assert.equal(host.capabilityCatalog().length, 1)
  assert.equal(host.unregisterCapabilityDescriptor(base.name), true)
})

test('suite 可由 options 兜底（描述符未带 suite 时）', () => {
  const reg = createDescriptorRegistry()
  const { suite, ...noSuite } = base
  reg.register(noSuite, { suite: 'capyclaw' })
  assert.equal(reg.discover({ suite: 'capyclaw' }).length, 1)
})

test('listSurfaces：surface 投影成工作台行（单一真源，同路径去重）', () => {
  const reg = createDescriptorRegistry()
  const surface = { standalone: true, embeddable: true, embedPath: '/capyclaw/capyclaw', title: 'CapyClaw 子会话工作台' }
  reg.register({ ...base, surface })
  reg.register({ ...base, name: 'capyclaw.session.send', kind: 'write', surface })
  reg.register({ ...base, name: 'ppt.export', suite: 'ppt', kind: 'write', surface: { embeddable: true, embedPath: '/capyclaw/ppt/' } })
  // 无 surface 的能力不上墙
  reg.register({ ...base, name: 'capyclaw.session.list', kind: 'read' })
  // 既不可嵌入也不可独立 → 不投影
  reg.register({ ...base, name: 'hidden.tool', suite: 'hidden', surface: { embeddable: false, standalone: false, embedPath: '/capyclaw/hidden' } })
  const rows = reg.listSurfaces()
  assert.equal(rows.length, 2)
  const capy = rows.find((r) => r.suite === 'capyclaw')
  assert.equal(capy.id, 'capyclaw-workbench')
  assert.equal(capy.path, '/capyclaw/capyclaw/')
  assert.equal(capy.title, 'CapyClaw 子会话工作台')
  const ppt = rows.find((r) => r.suite === 'ppt')
  assert.equal(ppt.path, '/capyclaw/ppt/')
  assert.equal(ppt.title, 'ppt 工作台')
})

test('createToolHost 暴露 listSurfaces（墙/编排器同源）', () => {
  const host = createToolHost()
  host.registerCapabilityDescriptor({ ...base, surface: { embeddable: true, embedPath: '/capyclaw/capyclaw' } }, { baseUrl: 'http://x' })
  const rows = host.listSurfaces()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].path, '/capyclaw/capyclaw/')
})

/* controlMode 词表单一真源（2026-12-08）：tool-host 入口转出 foundation abi/control-mode.mjs 的那份，
 * 准入闸（check-app-standard R9）、桥模板、workbench@1 适配器、suite-kit capability 都用同一份；
 * 不得再各写一套（canvas/ppt 入口写成 controlMode:'canvas'/'ppt'，54 条描述符整批被拒且只 warn）。 */
test('CONTROL_MODES：入口导出的词表与 foundation abi 同一份，注册表拒收词表外值', () => {
  assert.deepEqual([...CONTROL_MODES], ['interface', 'browser'])
  assert.equal(CONTROL_MODES, foundationAbi.CONTROL_MODES, '必须是同一个对象（import 转出，不是复制）')
  const registry = createDescriptorRegistry()
  assert.throws(() => registry.register({ ...base, controlMode: 'canvas' }), (error) => {
    assert.equal(error.code, 'DESCRIPTOR_INVALID')
    assert.match(error.message, /controlMode 必须是 interface\|browser，收到 canvas/)
    return true
  })
  registry.register({ ...base, controlMode: 'browser' })
  assert.equal(registry.size, 1)
})
