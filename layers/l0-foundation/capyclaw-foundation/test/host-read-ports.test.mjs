/**
 * os.profile / os.surfaces 两个只读能力（2026-12-14）：探测、Host 契约、dsh 适配与内核门面。
 *
 * 背景：portal-hud-host 标准迁移后不再裸摸宿主上下文，profile 目录与已挂载工作台描述符
 * 必须来自 ABI 端口；这两个能力就是它 requires 的最小输入。测试钉住「形状对上才宣告、
 * 缺席返回空值不抛、只读投影不改宿主状态」三条不变量。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createKernel, createMemoryHost, createDshHost, assertHostContract } from '../runtime/index.mjs'
import { HOST_SERVICE_CONTRACT } from '../lib/host/contract.mjs'
import { detectDshCapabilities } from '../lib/host/caps.mjs'

/** 纯对象 ctx：getService 优先走 ctx.get，未提供返回 undefined。 */
const ctxWith = (services) => ({ get: (name) => services[name] })

test('能力探测：服务缺席或形状不对都不宣告', () => {
  const none = detectDshCapabilities(ctxWith({}))
  assert.equal(Object.hasOwn(none, 'os.profile'), false)
  assert.equal(Object.hasOwn(none, 'os.surfaces'), false)

  assert.equal(detectDshCapabilities(ctxWith({ profileContext: {} }))['os.profile'], undefined)
  assert.equal(detectDshCapabilities(ctxWith({ profileContext: { dir: '' } }))['os.profile'], '1.0.0')

  assert.equal(detectDshCapabilities(ctxWith({ toolHost: {} }))['os.surfaces'], undefined)
  assert.equal(detectDshCapabilities(ctxWith({ toolHost: { listSurfaces() {} } }))['os.surfaces'], '1.0.0')
})

test('Host 契约：两个端口各自只有一条只读方法', () => {
  assert.deepEqual(HOST_SERVICE_CONTRACT['os.profile'], ['profile', ['dir']])
  assert.deepEqual(HOST_SERVICE_CONTRACT['os.surfaces'], ['surfaces', ['list']])
})

test('dsh 适配器：profile.dir 归一字符串，surfaces.list 只转发数组', () => {
  const host = createDshHost(ctxWith({
    profileContext: { dir: 'C:/profiles/demo' },
    toolHost: { listSurfaces: () => [{ id: 'ppt-workbench', path: '/capyclaw/ppt/' }] },
  }))
  assertHostContract(host)
  assert.equal(host.profile().dir(), 'C:/profiles/demo')
  assert.deepEqual(host.surfaces().list(), [{ id: 'ppt-workbench', path: '/capyclaw/ppt/' }])

  /* listSurfaces 返回非数组时归一成空数组，不让调用方拿到 undefined 去迭代。 */
  const loose = createDshHost(ctxWith({ toolHost: { listSurfaces: () => 'nope' } }))
  assertHostContract(loose)
  assert.deepEqual(loose.surfaces().list(), [])
})

test('内核门面：内存宿主接入后委托，只读投影副本不污染宿主状态', async () => {
  const host = createMemoryHost({ profileDir: 'C:/profiles/demo', surfaces: [{ id: 'ppt-workbench' }] })
  const kernel = createKernel(null, {}, { host })
  try {
    assert.equal(kernel.os.caps.has('os.profile'), true)
    assert.equal(kernel.os.caps.has('os.surfaces'), true)
    assert.equal(kernel.os.profile.dir(), 'C:/profiles/demo')
    const rows = kernel.os.surfaces.list()
    assert.deepEqual(rows, [{ id: 'ppt-workbench' }])
    rows.push({ id: 'mutated' })
    assert.deepEqual(kernel.os.surfaces.list(), [{ id: 'ppt-workbench' }])
  } finally {
    await kernel.dispose()
    await kernel.os.net.dispose()
  }
})

test('内核门面：能力缺席时返回空串/空数组，不抛', async () => {
  const bare = createMemoryHost()
  const capabilities = bare.capabilities
  bare.capabilities = () => {
    const next = { ...capabilities() }
    delete next['os.profile']
    delete next['os.surfaces']
    return next
  }
  delete bare.profile
  delete bare.surfaces
  const kernel = createKernel(null, {}, { host: bare })
  try {
    assert.equal(kernel.os.caps.has('os.profile'), false)
    assert.equal(kernel.os.profile.dir(), '')
    assert.deepEqual(kernel.os.surfaces.list(), [])
  } finally {
    await kernel.dispose()
    await kernel.os.net.dispose()
  }
})
