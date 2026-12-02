/* 引用计数回归：modeGate.install 的 disposer 曾被 registerWithDsh / driver apply 丢弃，
 * 导致核心 mode_lock/mode_status 与 guard 在卸载后永驻（foundation conformance 3!==1 根因）。
 * 现在：每个安装方持一个引用，最后一个释放才真正摘除；先卸载者不得拆掉幸存者底座。 */
import './_isolated-home.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createToolHost, registerWithDsh } from '../src/index.mjs'

function fakeTools() {
  const names = new Map()
  const guards = []
  return {
    names,
    guards,
    register(tool) {
      assert.equal(names.has(tool.name), false, `重复注册 ${tool.name}`)
      names.set(tool.name, tool)
      return () => names.delete(tool.name)
    },
    guard(g) {
      guards.push(g)
      return () => {
        const i = guards.indexOf(g)
        if (i >= 0) guards.splice(i, 1)
      }
    },
  }
}

const coreNames = (t) => [...t.names.keys()].filter((n) => n === 'mode_lock' || n === 'mode_status')

test('install 引用计数：最后释放才摘核心工具与 guard', () => {
  const gate = createToolHost().modeGate
  const tools = fakeTools()
  const d1 = gate.install(tools)
  const d2 = gate.install(tools)
  assert.deepEqual(coreNames(tools).sort(), ['mode_lock', 'mode_status'])
  assert.equal(tools.guards.length, 1)
  d1()
  assert.deepEqual(coreNames(tools).sort(), ['mode_lock', 'mode_status'], '先卸载者不拆幸存者底座')
  assert.equal(tools.guards.length, 1)
  d2()
  assert.deepEqual(coreNames(tools), [])
  assert.equal(tools.guards.length, 0)
  d2() // 幂等
  assert.deepEqual(coreNames(tools), [])
})

test('registerWithDsh 卸载释放自己的 install 引用（单安装方⇒核心摘除）', () => {
  const tools = fakeTools()
  const ctx = { tools }
  const un = registerWithDsh(ctx, {
    TOOLS: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }],
    TOOL_IMPL: { ping: async () => ({ text: 'ok' }) },
  }, { namespace: 't', modeGate: createToolHost().modeGate })
  assert.ok(tools.names.has('t_ping'))
  assert.deepEqual(coreNames(tools).sort(), ['mode_lock', 'mode_status'])
  un()
  assert.equal(tools.names.has('t_ping'), false)
  assert.deepEqual(coreNames(tools), [], '最后一个安装方卸载后核心工具摘除')
  assert.equal(tools.guards.length, 0)
})

test('driver 与套件共享核心注册：套件先卸不摘，driver 后卸才摘', () => {
  const host = createToolHost()
  const tools = fakeTools()
  const driverDispose = host.modeGate.install(tools) // 模拟 lib/host.mjs apply
  const un = registerWithDsh({ tools }, {
    TOOLS: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }],
    TOOL_IMPL: { ping: async () => ({ text: 'ok' }) },
  }, { namespace: 's', modeGate: host.modeGate })
  un()
  assert.deepEqual(coreNames(tools).sort(), ['mode_lock', 'mode_status'], 'driver 仍活着⇒核心保留')
  driverDispose()
  assert.deepEqual(coreNames(tools), [])
  assert.equal(tools.guards.length, 0)
})
