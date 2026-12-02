/**
 * 端口契约 parity 测试：ENGINE_PORT_METHODS 是端口面单一真源（engine.mjs 导出），
 * tools/kernel/ports.mjs import 派生转发包装。本测试注入假 playwright 建真引擎，核对：
 *   ① 清单冻结、无重复；② 端口面键集合 == 清单（不多不少，表面不变）；
 *   ③ 引擎实例真实实现清单每个方法；④ 端口方法转发到绑定引擎（实例/解析器两形态）；
 *   ⑤ 未绑定调用 → 结构化 ENGINE_UNBOUND。
 * 不拉真浏览器；不改任何既有契约/规则测试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createBrowserEngine, ENGINE_PORT_METHODS } from '../src/mcp/engine.mjs'
import { createKernelPorts, setEngine } from '../src/mcp/tools/kernel/ports.mjs'

/* 端口面冻结快照：钉死「端口面完全不变」。增删端口方法须同步 engine.mjs 清单并更新此处，
   使表面变化成为显式、可审查的决定，而不是悄悄漂移。 */
const EXPECTED_SURFACE = [
  'navigate', 'snapshot', 'click', 'fill', 'press', 'select', 'scroll', 'act', 'drag',
  'wait', 'history', 'tabsAction', 'screenshot', 'screenshotBuffer',
  'evaluate', 'upload', 'close', 'status', 'actionLog',
]

/* 最小假 playwright：只够 createBrowserEngine 装配（懒启动，不拉真浏览器）。 */
function fakePlaywright() {
  function makePage() {
    return {
      _url: 'about:blank',
      url() { return this._url },
      on() {}, once() {},
      async close() {},
      async goto(u) { this._url = u; return null },
      async waitForLoadState() {},
      async waitForTimeout() {},
      async evaluate() { return { entries: [], lines: [], url: this._url, title: '', total: 0 } },
      async screenshot() { return Buffer.from('png') },
    }
  }
  function makeContext() {
    const pages = [makePage()]
    return {
      pages: () => pages,
      on() {},
      async newPage() { const p = makePage(); pages.push(p); return p },
      async close() {},
    }
  }
  return { chromium: { async launchPersistentContext() { return makeContext() } } }
}
function noopOps() {
  return { platform: process.platform, selfPid: 1, list: async () => [], kill: async () => {} }
}

test('ENGINE_PORT_METHODS：冻结、非空、无重复', () => {
  assert.ok(Object.isFrozen(ENGINE_PORT_METHODS), '清单应冻结')
  assert.ok(Array.isArray(ENGINE_PORT_METHODS) && ENGINE_PORT_METHODS.length > 0)
  assert.equal(new Set(ENGINE_PORT_METHODS).size, ENGINE_PORT_METHODS.length, '方法名不应重复')
})

test('端口面 == 冻结快照（表面完全不变）', () => {
  assert.deepEqual([...ENGINE_PORT_METHODS].sort(), [...EXPECTED_SURFACE].sort())
})

test('createKernelPorts().engine 键集合 == ENGINE_PORT_METHODS（不多不少）', () => {
  const ports = createKernelPorts()
  assert.deepEqual(Object.keys(ports.engine).sort(), [...ENGINE_PORT_METHODS].sort())
})

test('引擎实例真实实现清单每个方法（注入假 playwright）', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-parity-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const engine = await createBrowserEngine({
    hostDir: home,
    config: { headless: true, restoreTabs: false, reapOrphans: false },
    playwright: fakePlaywright(),
    processOps: noopOps(),
  })
  for (const m of ENGINE_PORT_METHODS) {
    assert.equal(typeof engine[m], 'function', `引擎缺少端口方法 ${m}`)
  }
  await engine.close()
})

test('端口方法转发到绑定引擎（实例形态 + 解析器形态）', async () => {
  for (const bind of [(stub) => stub, (stub) => () => stub]) {
    const calls = []
    const stub = {}
    for (const m of ENGINE_PORT_METHODS) {
      stub[m] = (...args) => { calls.push(m); return `ret:${m}:${args.join(',')}` }
    }
    setEngine(bind(stub))
    const ports = createKernelPorts()
    for (const m of ENGINE_PORT_METHODS) {
      const r = await ports.engine[m]('a', 'b')
      assert.equal(r, `ret:${m}:a,b`, `端口 ${m} 应原样转发参数与返回值`)
    }
    assert.equal(calls.length, ENGINE_PORT_METHODS.length)
    setEngine(null)
  }
})

test('未绑定引擎调用端口方法 → ENGINE_UNBOUND', async () => {
  setEngine(null)
  const ports = createKernelPorts()
  await assert.rejects(
    () => ports.engine.status(),
    (e) => e.code === 'ENGINE_UNBOUND',
  )
})

/* 回归：browser_upload 的 handler 调 ctx.engine.upload。曾因 upload 不在
   ENGINE_PORT_METHODS 而经 relay 路径必抛 TypeError；此用例钉死端口可达且参数原样转发。 */
test('browser_upload 端口可达且转发参数（回归）', async () => {
  const calls = []
  const stub = {
    async upload(args) {
      calls.push(args)
      return { count: args.files.length, target: 'input[type=file]', uploaded: args.files, tab: 0, snapshot: { text: '' } }
    },
  }
  setEngine(stub)
  try {
    const ports = createKernelPorts()
    assert.equal(typeof ports.engine.upload, 'function', '端口面必须暴露 upload')
    const out = await ports.engine.upload({ ref: 'e1', files: ['a.txt', 'b.txt'] })
    assert.equal(out.count, 2)
    assert.deepEqual(calls[0], { ref: 'e1', files: ['a.txt', 'b.txt'] })
  } finally {
    setEngine(null)
  }
})