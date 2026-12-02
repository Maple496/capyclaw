/*
 * 弃用垫片（no-op shim）单测。
 *
 * caption-map-macos 自 0.2.0 起为空操作垫片：macOS 适配已并入 @capyclaw/caption-map
 * 0.4.0（单一真源）。本测试锁定垫片契约：
 *   - 仍按装载协议注册合法模块（id 不变），factory 返回 {name, apply}；
 *   - apply 是空操作：返回函数型 disposer，不改 DOM、不设聊天停靠 owner、不抛错；
 *   - 即便在 darwin 上也空操作（绝不与主包争抢标题栏所有权）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const SOURCE = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')

function load(platform) {
  const registered = []
  const html = { attrs: {}, getAttribute(k) { return k in this.attrs ? this.attrs[k] : null }, setAttribute(k, v) { this.attrs[k] = String(v) }, hasAttribute(k) { return k in this.attrs } }
  if (platform) html.attrs['data-platform'] = platform
  const doc = { documentElement: html, body: { children: [] }, createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }), querySelector: () => null, querySelectorAll: () => [] }
  const win = { __ModuleLoader__: { load(m) { registered.push(m) } } }
  new Function('window', 'document', 'console', SOURCE)(win, doc, { info() {}, warn() {}, log() {} })
  return { win, doc, registered }
}

test('垫片仍注册合法模块（id 不变），factory 返回 {name, apply}', () => {
  const { registered } = load('darwin')
  assert.equal(registered.length, 1)
  assert.equal(registered[0].id, '@capyclaw/caption-map-macos')
  const mod = registered[0].factory(() => { throw new Error('shim must not require anything') })
  assert.equal(mod.name, 'caption-map-macos')
  assert.equal(typeof mod.apply, 'function')
})

test('apply 空操作：返回函数型 disposer，不改 DOM、不设 owner、不抛错', () => {
  const { win, doc, registered } = load('darwin')
  const mod = registered[0].factory(() => ({}))
  const labels = []
  const ctx = { effect(fn, label) { labels.push(label); return fn() }, provide() { return () => {} } }
  let dispose
  assert.doesNotThrow(() => { dispose = mod.apply(ctx, {}) })
  assert.equal(typeof dispose, 'function')
  assert.doesNotThrow(() => dispose())
  assert.deepEqual(labels, [], '垫片不注册任何 effect')
  assert.equal(win.__CAPYCLAW_CHAT_DOCK_OWNER__, undefined, '垫片不设聊天停靠 owner')
  assert.equal(doc.documentElement.hasAttribute('data-windows-titlebar'), false, '垫片不改宿主属性')
})

test('win32 / 纯 web 上同样空操作（垫片在任何平台都不做事）', () => {
  for (const platform of ['win32', null]) {
    const { win, registered } = load(platform)
    const mod = registered[0].factory(() => ({}))
    const dispose = mod.apply({ effect() { throw new Error('shim must not register effects') } }, {})
    assert.equal(typeof dispose, 'function')
    assert.equal(win.__CAPYCLAW_CHAT_DOCK_OWNER__, undefined)
  }
})